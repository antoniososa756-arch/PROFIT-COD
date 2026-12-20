const auth = require("../middlewares/auth");
const express = require("express");
const crypto = require("crypto");
const db = require("../db");
const router = express.Router();

async function autoStartTrial(userId) {
  try {
    const u = await db.get("SELECT plan_status, trial_started_at FROM users WHERE id = $1", [userId]);
    if (u?.trial_started_at || u?.plan_status === "active") return; // ya tiene trial o plan
    const now = new Date();
    // 7 días gratis, o hasta 120 pedidos (lo que llegue primero -- el tope de
    // pedidos lo aplica planCheck.js de forma independiente a esta fecha).
    const trialEndsAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const cycleStart  = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    await db.run(
      `UPDATE users SET plan = 'starter', plan_status = 'trial', plan_expires_at = $1,
       trial_started_at = $2, billing_cycle_start = $3 WHERE id = $4`,
      [trialEndsAt, now.toISOString(), cycleStart, userId]
    );
  } catch(e) { console.error("autoStartTrial error:", e.message); }
}

router.get("/connect", async (req, res) => {
  let { shop, token } = req.query;
  if (!shop || !token) return res.status(400).send("Faltan parámetros");

  const jwt = require("jsonwebtoken");
  let user;
  try {
    user = jwt.verify(token, process.env.JWT_SECRET);
  } catch(e) {
    return res.status(401).send("Token inválido");
  }

  shop = shop.replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
  if (!shop.includes(".myshopify.com")) shop = shop + ".myshopify.com";

  const state = Buffer.from(JSON.stringify({ userId: user.id, shop })).toString("base64");
  const redirectUri = process.env.SHOPIFY_REDIRECT_URI;
  const scopes = process.env.SHOPIFY_SCOPES;
  const installUrl = `https://${shop}/admin/oauth/authorize?client_id=${process.env.SHOPIFY_API_KEY}&scope=${scopes}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  res.redirect(installUrl);
});

router.get("/callback", async (req, res) => {
  let { shop, hmac, code, state } = req.query;
  if (!shop || !hmac || !code || !state) return res.redirect("/?shopify=error&msg=params");

  shop = shop.replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();

  const query = { ...req.query };
  delete query.hmac; delete query.signature;
  const message = Object.keys(query).sort().map(k => `${k}=${query[k]}`).join("&");
  const generatedHmac = crypto.createHmac("sha256", process.env.SHOPIFY_API_SECRET).update(message).digest("hex");
  if (generatedHmac !== hmac) return res.redirect("/?shopify=error&msg=hmac");

  let userId;
  try {
    const decoded = JSON.parse(Buffer.from(state, "base64").toString("utf8"));
    userId = decoded.userId;
  } catch(e) {
    return res.redirect("/?shopify=error&msg=state");
  }

  try {
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: process.env.SHOPIFY_API_KEY, client_secret: process.env.SHOPIFY_API_SECRET, code }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.redirect("/?shopify=error&msg=token");

    const accessToken = tokenData.access_token;
    const appSecret = process.env.SHOPIFY_API_SECRET;

    const shopRes = await fetch(`https://${shop}/admin/api/2024-10/shop.json`, {
      headers: { "X-Shopify-Access-Token": accessToken }
    });
    const shopData = await shopRes.json();
    const shopName = shopData.shop?.name || shop;

    // Verificar límite de plan (solo para clientes, admin ilimitado)
    const userRow = await db.get("SELECT role, plan FROM users WHERE id = $1", [userId]);
    if (userRow?.role !== "admin") {
      const planLimits = { free: 0, basic: 1, pro: 4, business: 10 };
      const limit = planLimits[userRow?.plan || "free"] ?? 0;
      const existingShops = await db.get(
        "SELECT COUNT(*) as cnt FROM shops WHERE user_id = $1 AND status = 'active' AND shop_domain != $2",
        [userId, shop]
      );
      if (parseInt(existingShops?.cnt || 0) >= limit) {
        return res.redirect("/?shopify=error&msg=plan_limit");
      }
    }

    await db.run(
      `INSERT INTO shops (user_id, shop_domain, shop_name, access_token, app_secret, status, last_sync)
       VALUES ($1, $2, $3, $4, $5, 'active', now()::text)
       ON CONFLICT(user_id, shop_domain) DO UPDATE SET
         access_token = EXCLUDED.access_token,
         app_secret = EXCLUDED.app_secret,
         shop_name = CASE WHEN shops.shop_name IS NULL OR shops.shop_name = '' THEN EXCLUDED.shop_name ELSE shops.shop_name END,
         status = 'active',
         last_sync = now()::text`,
      [userId, shop, shopName, accessToken, appSecret]
    );

    const webhookUrl = `${process.env.APP_URL}/api/shopify/webhooks/orders`;
    const topics = ["orders/create", "orders/updated", "fulfillments/create", "fulfillments/update"];
    for (const topic of topics) {
      await fetch(`https://${shop}/admin/api/2024-10/webhooks.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
        body: JSON.stringify({ webhook: { topic, address: webhookUrl, format: "json" } }),
      }).catch(() => {});
    }

    // Auto-arrancar trial de 30 días si el usuario aún no tiene trial ni plan activo
    await autoStartTrial(userId);

    res.redirect("/?shopify=connected");
  } catch (err) {
    console.error("Shopify callback error:", err);
    res.redirect("/?shopify=error&msg=server");
  }
});

// POST /api/shopify/reactivar/:id — reactiva una tienda conectada con Client ID +
// Client secret pidiendo un token nuevo a Shopify (sin pegar nada). Las
// conectadas con Access Token antiguo responden necesitaToken.
router.post("/reactivar/:id", auth, async (req, res) => {
  try {
    const { pedirTokenClientCredentials, asegurarColumnas } = require("../utils/shopify-token");
    await asegurarColumnas(db);
    const t = await db.get("SELECT id, shop_domain, client_id, app_secret FROM shops WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    if (!t) return res.status(404).json({ error: "Tienda no encontrada" });
    if (!t.client_id) return res.status(400).json({ necesitaToken: true });
    const tk = await pedirTokenClientCredentials(t.shop_domain, t.client_id, t.app_secret);
    await db.run(`UPDATE shops SET access_token = $1, token_expires_at = $2, status = 'active', last_sync = now()::text WHERE id = $3`, [tk.accessToken, tk.expiresAt, t.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(401).json({ error: e.message });
  }
});

router.post("/connect-token", auth, async (req, res) => {
  let { shop, accessToken, appSecret, clientId, clientSecret } = req.body;
  const userId = req.user.id;
  clientId = String(clientId || "").trim();
  clientSecret = String(clientSecret || "").trim();
  const conCredenciales = !!(clientId && clientSecret);
  if (!shop || (!accessToken && !conCredenciales)) return res.status(400).json({ error: "Debes proporcionar el dominio y el Client ID + Client secret de la app (o un access token)" });
if (!appSecret) appSecret = process.env.SHOPIFY_API_SECRET || "";

  appSecret = appSecret.trim();
  shop = shop.replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
  if (!shop.includes(".myshopify.com")) shop = shop + ".myshopify.com";
  accessToken = String(accessToken || "").trim();

  try {
    // Apps del Dev Dashboard (nuevas): token de 24 h pedido con Client ID +
    // Client secret, que se renueva solo (ver utils/shopify-token.js). El
    // Client secret es también el que firma los webhooks.
    let tokenExpira = null;
    const { pedirTokenClientCredentials, asegurarColumnas } = require("../utils/shopify-token");
    await asegurarColumnas(db);
    if (conCredenciales) {
      try {
        const tk = await pedirTokenClientCredentials(shop, clientId, clientSecret);
        accessToken = tk.accessToken;
        tokenExpira = tk.expiresAt;
        appSecret = clientSecret;
      } catch (e) {
        return res.status(401).json({ error: e.message });
      }
    }

    const response = await fetch(`https://${shop}/admin/api/2024-10/shop.json`, {
      headers: { "X-Shopify-Access-Token": accessToken },
    });
    if (!response.ok) {
      let detalle = "";
      try { detalle = JSON.stringify((await response.json()).errors || ""); } catch (e) {}
      if (/non-expiring/i.test(detalle))
        return res.status(401).json({ error: "Shopify ya no acepta Access Tokens permanentes para esta app (apps creadas desde el 1 de diciembre de 2026). Conecta la tienda con el Client ID y el Client secret de la app." });
      return res.status(401).json({ error: "No autorizado por Shopify" });
    }

    const data = await response.json();
    const myshopifyDomain = data.shop.myshopify_domain.toLowerCase();

    await db.run(
      `INSERT INTO shops (user_id, shop_domain, access_token, app_secret, status, last_sync, client_id, token_expires_at)
       VALUES ($1, $2, $3, $4, 'active', now()::text, $5, $6)
       ON CONFLICT(user_id, shop_domain) DO UPDATE SET
         access_token = EXCLUDED.access_token,
         app_secret = EXCLUDED.app_secret,
         client_id = EXCLUDED.client_id,
         token_expires_at = EXCLUDED.token_expires_at,
         status = 'active',
         last_sync = now()::text`,
      [userId, myshopifyDomain, accessToken, appSecret, conCredenciales ? clientId : null, tokenExpira]
    );

    const webhookUrl = `${process.env.APP_URL}/api/shopify/webhooks/orders`;
    const topics = ["orders/create", "orders/updated", "fulfillments/create", "fulfillments/update"];
    for (const topic of topics) {
      await fetch(`https://${shop}/admin/api/2024-10/webhooks.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
        body: JSON.stringify({ webhook: { topic, address: webhookUrl, format: "json" } }),
      });
    }

    // Auto-arrancar la prueba de ProfitCOD si aún no tiene prueba ni plan activo.
    // Conectando desde WhatBot no: el cliente puede tener solo WhatBot y debe
    // conservar la prueba de ProfitCOD para cuando entre a ProfitCOD.
    if (req.body.desde !== "whatbot") await autoStartTrial(userId);

    res.json({ ok: true, shop: { name: data.shop.name, domain: myshopifyDomain, status: "active", lastSync: new Date().toISOString() } });

    // Importar pedidos históricos en segundo plano al conectar tienda nueva
    const shopRow = await db.get(`SELECT id FROM shops WHERE user_id = $1 AND shop_domain = $2`, [userId, myshopifyDomain]);
    if (shopRow) {
      (async () => {
        try {
          const _now = new Date();
          const _desde = new Date(_now.getFullYear(), _now.getMonth() - 1, 1).toISOString().split("T")[0];
          console.log(`Importando pedidos históricos para ${myshopifyDomain} desde ${_desde}...`);
          let importUrl = `https://${myshopifyDomain}/admin/api/2024-10/orders.json?status=any&limit=250&created_at_min=${_desde}T00:00:00Z`;
          let importado = 0;
          while (importUrl) {
            const ir = await fetch(importUrl, { headers: { "X-Shopify-Access-Token": accessToken } });
            if (!ir.ok) break;
            const { orders: ords } = await ir.json();
            for (const o of ords) {
              const cn = o.customer ? `${o.customer.first_name||""} ${o.customer.last_name||""}`.trim() : "Desconocido";
              await db.run(
                `INSERT INTO orders (shop_id, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, raw_json)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                 ON CONFLICT(order_id) DO NOTHING`,
                [shopRow.id, String(o.id), o.name||String(o.order_number), cn,
                 mapSyncStatus(o), o.financial_status||null,
                 o.fulfillments?.[0]?.tracking_number||null,
                 o.total_price, o.currency, o.created_at, JSON.stringify(o)]
              );
              importado++;
            }
            const lh = ir.headers.get("Link")||"";
            const nm = lh.match(/<([^>]+)>;\s*rel="next"/);
            importUrl = nm ? nm[1] : null;
          }
          console.log(`✅ Importados ${importado} pedidos históricos para ${myshopifyDomain}`);
        } catch(e) {
          console.error(`Error importando históricos ${myshopifyDomain}:`, e.message);
        }
      })();
    }

  } catch (err) {
    console.error("Shopify connect-token error:", err);
    res.status(500).json({ error: "Error conectando con Shopify" });
  }
});

// GET /api/shopify/diagnostico/:id — prueba la conexión de una tienda contra
// Shopify y dice qué falla (antes, si Shopify rechazaba los pedidos, el sync se
// lo saltaba en silencio y la tienda salía "Activa" sin traer nada).
router.get("/diagnostico/:id", auth, async (req, res) => {
  try {
    const t = await db.get("SELECT id, shop_domain, access_token, status, client_id FROM shops WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    if (!t) return res.status(404).json({ error: "Tienda no encontrada" });
    const H = { "X-Shopify-Access-Token": t.access_token };
    const base = `https://${t.shop_domain}/admin/api/2024-10`;
    const probar = async (url) => {
      try {
        const r = await fetch(url, { headers: H });
        let body = null; try { body = await r.json(); } catch (e) {}
        return { ok: r.ok, status: r.status, body, error: r.ok ? null : (typeof body?.errors === "string" ? body.errors : JSON.stringify(body?.errors || body || "")) };
      } catch (e) { return { ok: false, status: 0, error: e.message }; }
    };
    const inicioMes = new Date(); inicioMes.setUTCDate(1); inicioMes.setUTCHours(0, 0, 0, 0);
    // Misma lectura por GraphQL: las apps nuevas (Dev Dashboard) pueden tener
    // los datos protegidos solo por GraphQL y REST responder 403.
    const gql = (async () => {
      try {
        const r = await fetch(`https://${t.shop_domain}/admin/api/2025-01/graphql.json`, {
          method: "POST", headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ query: "{ orders(first: 1, reverse: true) { edges { node { name email shippingAddress { name province countryCodeV2 } } } } }" }),
        });
        const b = await r.json().catch(() => null);
        const errs = b?.errors ? (Array.isArray(b.errors) ? b.errors.map(e => e.message).join(" | ") : JSON.stringify(b.errors)) : null;
        const nodo = b?.data?.orders?.edges?.[0]?.node || null;
        return { ok: r.ok && !errs && !!b?.data?.orders, status: r.status, error: errs, con_direccion: !!nodo?.shippingAddress, ejemplo: nodo ? nodo.name : null };
      } catch (e) { return { ok: false, status: 0, error: e.message }; }
    })();
    const [shop, scopes, count, countMes, uno, graphql] = await Promise.all([
      probar(`${base}/shop.json`),
      probar(`https://${t.shop_domain}/admin/oauth/access_scopes.json`),
      probar(`${base}/orders/count.json?status=any`),
      probar(`${base}/orders/count.json?status=any&created_at_min=${inicioMes.toISOString()}`),
      probar(`${base}/orders.json?status=any&limit=1`),
      gql,
    ]);
    const permisos = (scopes.body?.access_scopes || []).map(s => s.handle);
    const enBD = await db.get(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE created_at::timestamptz >= $2)::int AS mes, MAX(created_at) AS ultimo
         FROM orders o WHERE COALESCE(o.shop_domain, (SELECT shop_domain FROM shops WHERE id = o.shop_id)) = $1`,
      [t.shop_domain, inicioMes.toISOString()]
    );
    // Conclusión en lenguaje claro
    let problema = null;
    if (!shop.ok) problema = shop.status === 401 ? "Shopify rechaza el token de la app (caducado o app desinstalada). Vuelve a conectar la tienda." : `Shopify no responde bien a los datos de la tienda (HTTP ${shop.status}): ${shop.error}`;
    else if (permisos.length && !permisos.some(p => /^(read|write)_orders$/.test(p))) problema = "La app de Shopify no tiene el permiso de pedidos (read_orders). En Shopify, en la configuración de la app, añade read_orders, vuelve a instalar/publicar la versión y reconecta la tienda.";
    else if (!uno.ok && /protected customer data|not approved to access/i.test(uno.error || "") && graphql.ok) problema = "Shopify bloquea los pedidos por la vía antigua (REST) pero sí los entrega por GraphQL. Es un tema de ProfitCOD, no de la configuración de la app: avisa al soporte.";
    else if (!uno.ok && /protected customer data|not approved to access/i.test(uno.error || "")) problema = "Shopify bloquea los pedidos porque la app no tiene acceso a «Datos protegidos de clientes». En el panel de la app (Dev Dashboard / Configuración de la app) activa el acceso a datos protegidos de clientes (nombre, dirección, teléfono, email), guarda y vuelve a publicar la versión.";
    else if (!uno.ok) problema = `Shopify rechaza la lectura de pedidos (HTTP ${uno.status}): ${uno.error}`;
    else if ((countMes.body?.count || 0) > 0 && (enBD?.mes || 0) === 0) problema = "Shopify sí devuelve pedidos pero aún no se han guardado. Pulsa «Sincronizar» o espera 1-2 minutos.";
    res.json({
      tienda: t.shop_domain, estado: t.status, tipo_conexion: t.client_id ? "Client ID + secret" : "Access token",
      shop: { ok: shop.ok, status: shop.status, error: shop.error, nombre: shop.body?.shop?.name || null },
      permisos,
      pedidos_shopify_total: count.ok ? count.body?.count : null,
      pedidos_shopify_mes: countMes.ok ? countMes.body?.count : null,
      lectura_pedidos: { ok: uno.ok, status: uno.status, error: uno.error },
      lectura_graphql: graphql,
      pedidos_profitcod_total: enBD?.n || 0, pedidos_profitcod_mes: enBD?.mes || 0, ultimo_pedido_profitcod: enBD?.ultimo || null,
      problema,
    });
  } catch (e) {
    console.error("Diagnostico tienda:", e);
    res.status(500).json({ error: "Error en el diagnóstico" });
  }
});

router.get("/stores", auth, async (req, res) => {
  const userId = req.user.id;
  const showAll = req.query.all === 'true';
  // ?mes=YYYY-MM (Gastos Ads): activas + desactivadas que ese mes tienen
  // pedidos (hora de Madrid) o gasto de ads apuntado; nunca las borradas.
  const mes = String(req.query.mes || "");
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) {
    const [y, m] = mes.split("-").map(Number);
    const desde = `${mes}-01`;
    const hasta = `${mes}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
    try {
      const rows = await db.all(
        `SELECT id, shop_domain AS domain, shop_name, status, last_sync, created_at, notification_color FROM shops WHERE user_id = $1
           AND (status = 'active' OR (status <> 'deleted' AND (
             EXISTS (SELECT 1 FROM orders o WHERE o.shop_id IN (SELECT s2.id FROM shops s2 WHERE s2.shop_domain = shops.shop_domain)
                       AND (o.created_at::timestamptz AT TIME ZONE 'Europe/Madrid')::date BETWEEN $2::date AND $3::date)
             OR EXISTS (SELECT 1 FROM ads a WHERE a.user_id = shops.user_id AND a.shop_domain = shops.shop_domain
                       AND a.date >= $2::text AND a.date <= $3::text AND COALESCE(a.meta, 0) + COALESCE(a.tiktok, 0) > 0))))
           ORDER BY created_at DESC`,
        [userId, desde, hasta]
      );
      return res.json(rows || []);
    } catch (e) { return res.status(500).json({ error: "Error obteniendo tiendas" }); }
  }
  try {
    const rows = await db.all(
      `SELECT id, shop_domain AS domain, shop_name, status, last_sync, created_at, notification_color FROM shops WHERE user_id = $1 ${showAll ? '' : "AND status = 'active'"} ORDER BY created_at DESC`,
      [userId]
    );
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: "Error obteniendo tiendas" }); }
});

router.get("/stores/:id/secret", auth, async (req, res) => {
  try {
    const row = await db.get("SELECT app_secret FROM shops WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: "No encontrada" });
    res.json({ app_secret: row.app_secret });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.patch("/stores/:id/name", auth, async (req, res) => {
  const { shop_name } = req.body;
  try {
    await db.run("UPDATE shops SET shop_name = $1 WHERE id = $2 AND user_id = $3", [shop_name, req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.patch("/stores/:id/color", auth, async (req, res) => {
  const { color } = req.body;
  if (!color || !/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: "Color inválido" });
  try {
    await db.run("UPDATE shops SET notification_color = $1 WHERE id = $2 AND user_id = $3", [color, req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.post("/disable/:id", auth, async (req, res) => {
  try {
    await db.run("UPDATE shops SET status = 'inactive' WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.post("/rename/:id", auth, async (req, res) => {
  const { name } = req.body;
  try {
    await db.run("UPDATE shops SET shop_name = $1 WHERE id = $2 AND user_id = $3", [name, req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.get("/secret/:id", auth, async (req, res) => {
  try {
    const row = await db.get("SELECT app_secret FROM shops WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: "No encontrada" });
    res.json({ app_secret: row.app_secret });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.delete("/delete/:id", auth, async (req, res) => {
  // Soft delete: nunca borrar la tienda ni sus pedidos.
  // Los pedidos históricos deben seguir contando para facturación.
  try {
    const result = await db.run(
      "UPDATE shops SET status = 'deleted' WHERE id = $1 AND user_id = $2",
      [req.params.id, req.user.id]
    );
    if (!result.changes) return res.status(404).json({ error: "Tienda no encontrada" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error eliminando tienda" }); }
});

function mapSyncStatus(o) {
  if (o.cancelled_at) return "cancelado";
  if (o.financial_status === "refunded") return "devuelto";
  if (o.fulfillment_status === "fulfilled") return "enviado";
  if (o.fulfillment_status === "partial") return "en_preparacion";
  return "pendiente";
}

router.post("/sync-orders", auth, async (req, res) => {
  const userId = req.user.id;
  try {
    const shops = await db.all("SELECT id, shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'", [userId]);
    if (!shops.length) return res.json({ ok: true, synced: 0 });

    let total = 0;
    for (const shop of shops) {
      try {
        const lastOrder = await db.get(
          `SELECT created_at FROM orders
           WHERE COALESCE(shop_domain, (SELECT shop_domain FROM shops WHERE id = shop_id)) = $1
           ORDER BY created_at DESC LIMIT 1`,
          [shop.shop_domain]
        );
        const since = lastOrder?.created_at
          ? new Date(new Date(lastOrder.created_at).getTime() - 60 * 60 * 1000).toISOString()
          : (() => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth() - 1, 1).toISOString().split("T")[0] + "T00:00:00Z"; })();
        let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=any&limit=250&created_at_min=${since}`;

        while (url) {
          const r = await fetch(url, {
            headers: { "X-Shopify-Access-Token": shop.access_token },
          });
          if (!r.ok) break;

          const { orders } = await r.json();

          for (const o of orders) {
            const customerName = o.customer ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim() : "Desconocido";
            await db.run(
              `INSERT INTO orders (shop_id, shop_domain, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, cancelled_at, raw_json)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
               ON CONFLICT(order_id) DO UPDATE SET
                 shop_domain = EXCLUDED.shop_domain,
                 fulfillment_status = CASE
                   -- Estados finales (incluidos los de Envío manual, sin
                   -- seguimiento) no se pisan con el de Shopify
                   WHEN orders.fulfillment_status IN ('entregado','devuelto','destruido','cancelado') AND EXCLUDED.fulfillment_status <> 'cancelado'
                   THEN orders.fulfillment_status
                   WHEN orders.tracking_number IS NOT NULL
                   THEN orders.fulfillment_status
                   ELSE EXCLUDED.fulfillment_status
                 END,
                 financial_status = EXCLUDED.financial_status,
                 tracking_number = COALESCE(EXCLUDED.tracking_number, orders.tracking_number),
                 cancelled_at = EXCLUDED.cancelled_at,
                 raw_json = EXCLUDED.raw_json`,
              [shop.id, shop.shop_domain, String(o.id), o.name || String(o.order_number), customerName, mapSyncStatus(o), o.financial_status || null, o.fulfillments?.[0]?.tracking_number || null, o.total_price, o.currency, o.created_at, o.cancelled_at || null, JSON.stringify(o)]
            );
            total++;
          }

          const linkHeader = r.headers.get("Link") || "";
          const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
          url = nextMatch ? nextMatch[1] : null;
        }

        await db.run("UPDATE shops SET last_sync = now()::text WHERE id = $1", [shop.id]);
      } catch (e) { console.error("Sync error for shop", shop.shop_domain, e.message); }
    }
    console.log(`Sync completado: ${total} pedidos`);
    res.json({ ok: true, synced: total });
  } catch (e) {
    console.error("Error sync:", e.message);
    res.json({ ok: false, error: e.message });
  }
});

router.get("/products", auth, async (req, res) => {
  const userId = req.user.id;
  try {
    const shops = await db.all(
      "SELECT id, shop_domain, shop_name, access_token FROM shops WHERE user_id = $1 AND status = 'active'",
      [userId]
    );
    if (!shops.length) return res.json([]);

    const result = [];
    for (const shop of shops) {
      try {
        const r = await fetch(
          `https://${shop.shop_domain}/admin/api/2024-10/products.json?limit=250`,
          { headers: { "X-Shopify-Access-Token": shop.access_token } }
        );
        if (!r.ok) { console.error("Shopify products error:", shop.shop_domain, r.status); continue; }
        const json = await r.json();
        const allProducts = json.products || [];
        const activeProducts = allProducts.filter(p => p.status === "active");
        result.push({
          shop_domain: shop.shop_domain,
          shop_name: shop.shop_name || shop.shop_domain,
          products: activeProducts.map(p => ({
            id: p.id,
            title: p.title,
            image: p.image?.src || null,
            variants: (p.variants || []).map(v => ({
              id: v.id,
              title: v.title,
              sku: v.sku || "-",
              price: v.price
            }))
          }))
        });
      } catch(e) { console.error("Products error:", shop.shop_domain, e.message); }
    }
    res.json(result);
  } catch(e) { res.status(500).json({ error: "Error obteniendo productos" }); }
});

router.get("/stock", auth, async (req, res) => {
  try {
    // stock efectivo = base + movimientos; si el producto está en un grupo se agregan todos los miembros
    const rows = await db.all(
      `WITH
       -- Neto de movimientos por grupo
       group_mov AS (
         SELECT pgm.group_id,
           SUM(CASE WHEN sm.movement_type='salida' THEN -sm.units ELSE sm.units END) AS net
         FROM product_group_members pgm
         JOIN stock_movements sm ON sm.product_id = pgm.product_id AND sm.user_id = pgm.user_id
         WHERE pgm.user_id = $1
         GROUP BY pgm.group_id
       ),
       -- Base de stock por grupo (suma de todos los miembros)
       group_base AS (
         SELECT pgm.group_id,
           SUM(COALESCE(ps.stock, 0)) AS base
         FROM product_group_members pgm
         LEFT JOIN productos_stock ps ON ps.product_id = pgm.product_id AND ps.user_id = pgm.user_id
         WHERE pgm.user_id = $1
         GROUP BY pgm.group_id
       ),
       -- Movimientos individuales (no agrupados)
       indiv_mov AS (
         SELECT sm.product_id,
           SUM(CASE WHEN sm.movement_type='salida' THEN -sm.units ELSE sm.units END) AS net
         FROM stock_movements sm
         WHERE sm.user_id = $1
           AND sm.product_id NOT IN (SELECT product_id FROM product_group_members WHERE user_id = $1)
         GROUP BY sm.product_id
       )
       -- Productos en grupo
       SELECT ps.shop_domain, ps.product_id, ps.stock_minimo, ps.costo_compra,
              COALESCE(gb.base,0) + COALESCE(gm.net,0) AS stock,
              pgm.group_id, pg.name AS group_name
       FROM productos_stock ps
       JOIN product_group_members pgm ON pgm.product_id = ps.product_id AND pgm.user_id = $1
       JOIN product_groups pg ON pg.id = pgm.group_id
       LEFT JOIN group_base gb ON gb.group_id = pgm.group_id
       LEFT JOIN group_mov gm ON gm.group_id = pgm.group_id
       WHERE ps.user_id = $1

       UNION ALL

       -- Productos sin grupo, con fila en productos_stock
       SELECT ps.shop_domain, ps.product_id, ps.stock_minimo, ps.costo_compra,
              COALESCE(ps.stock,0) + COALESCE(im.net,0) AS stock,
              NULL AS group_id, NULL AS group_name
       FROM productos_stock ps
       LEFT JOIN indiv_mov im ON im.product_id = ps.product_id
       WHERE ps.user_id = $1
         AND ps.product_id NOT IN (SELECT product_id FROM product_group_members WHERE user_id = $1)

       UNION ALL

       -- Productos solo en movimientos (sin productos_stock, sin grupo)
       SELECT sm.shop_domain, sm.product_id, 5, 0,
              SUM(CASE WHEN sm.movement_type='salida' THEN -sm.units ELSE sm.units END) AS stock,
              NULL, NULL
       FROM stock_movements sm
       WHERE sm.user_id = $1
         AND sm.product_id NOT IN (SELECT product_id FROM productos_stock WHERE user_id = $1)
         AND sm.product_id NOT IN (SELECT product_id FROM product_group_members WHERE user_id = $1)
       GROUP BY sm.shop_domain, sm.product_id`,
      [req.user.id]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: "Error stock" }); }
});

router.post("/stock", auth, async (req, res) => {
  const { shop_domain, product_id, stock, stock_minimo, costo_compra } = req.body;
  const userId = req.user.id;
  try {
    await db.run(
      `INSERT INTO productos_stock (user_id, shop_domain, product_id, stock, stock_minimo, costo_compra)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT(user_id, shop_domain, product_id) DO UPDATE SET
         stock = COALESCE(EXCLUDED.stock, productos_stock.stock),
         stock_minimo = COALESCE(EXCLUDED.stock_minimo, productos_stock.stock_minimo),
         costo_compra = COALESCE(EXCLUDED.costo_compra, productos_stock.costo_compra)`,
      [userId, shop_domain, product_id, stock ?? null, stock_minimo ?? null, costo_compra ?? null]
    );

    // Si se actualizó costo_compra, propagarlo a todos los miembros del grupo
    if (costo_compra != null) {
      const groupRow = await db.get(
        `SELECT group_id FROM product_group_members WHERE user_id = $1 AND product_id = $2`,
        [userId, String(product_id)]
      );
      if (groupRow?.group_id) {
        const members = await db.all(
          `SELECT product_id, shop_domain FROM product_group_members WHERE user_id = $1 AND group_id = $2`,
          [userId, groupRow.group_id]
        );
        for (const m of members) {
          if (String(m.product_id) === String(product_id) && m.shop_domain === shop_domain) continue;
          await db.run(
            `INSERT INTO productos_stock (user_id, shop_domain, product_id, costo_compra)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT(user_id, shop_domain, product_id) DO UPDATE SET costo_compra = EXCLUDED.costo_compra`,
            [userId, m.shop_domain, m.product_id, costo_compra]
          );
        }
      }
    }

    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: "Error guardando stock" }); }
});

router.get("/variantes-config", auth, async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT shop_domain, variant_id, unidades_por_venta FROM productos_variantes_config WHERE user_id = $1",
      [req.user.id]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

router.post("/variantes-config", auth, async (req, res) => {
  const { shop_domain, variant_id, unidades_por_venta } = req.body;
  try {
    await db.run(
      `INSERT INTO productos_variantes_config (user_id, shop_domain, variant_id, unidades_por_venta)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT(user_id, shop_domain, variant_id) DO UPDATE SET unidades_por_venta = EXCLUDED.unidades_por_venta`,
      [req.user.id, shop_domain, variant_id, parseInt(unidades_por_venta)||1]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

// POST /api/shopify/sync-stock-movements
// Processes orders and logs stock movements (salida/devolucion), adjusting stock for new ones.
// from: YYYY-MM-DD, defaults to first day of current month
router.post("/sync-stock-movements", auth, async (req, res) => {
  const userId = req.user.id;
  const defaultFrom = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid'}).format(new Date()).slice(0,8) + '01';
  const from = req.body.from || defaultFrom;

  const SHIPPED = ['enviado','en_transito','entregado','franquicia','en_preparacion','destruido','devuelto'];

  try {
    // Build variant → uds_por_venta map
    const varRows = await db.all(
      "SELECT variant_id, unidades_por_venta FROM productos_variantes_config WHERE user_id = $1",
      [userId]
    );
    const varMap = {};
    varRows.forEach(v => { varMap[String(v.variant_id)] = parseInt(v.unidades_por_venta) || 1; });

    // Get unprocessed orders (not yet in stock_movements) in shipped/returned states
    const orders = await db.all(
      `SELECT o.order_id, o.order_number, o.fulfillment_status,
              (o.created_at::timestamptz AT TIME ZONE 'Europe/Madrid')::date AS movement_date,
              COALESCE(o.shop_domain, s.shop_domain) AS shop_domain,
              o.raw_json
       FROM orders o
       LEFT JOIN shops s ON s.id = o.shop_id
       WHERE (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted')
         AND o.fulfillment_status = ANY($2::text[])
         AND o.raw_json IS NOT NULL
         AND (o.created_at::timestamptz AT TIME ZONE 'Europe/Madrid')::date >= $3::date
         AND NOT EXISTS (
           SELECT 1 FROM stock_movements sm
           WHERE sm.user_id = $1 AND sm.order_id = o.order_id
             AND sm.movement_type = CASE WHEN o.fulfillment_status = 'devuelto' THEN 'devolucion' ELSE 'salida' END
         )`,
      [userId, SHIPPED, from]
    );

    let applied = 0;
    for (const order of orders) {
      let raw;
      try { raw = typeof order.raw_json === "string" ? JSON.parse(order.raw_json) : order.raw_json; } catch { continue; }
      if (!Array.isArray(raw?.line_items) || raw.line_items.length === 0) continue;

      const isDevuelto = order.fulfillment_status === "devuelto";
      // salida for all shipped (including devuelto which was physically sent)
      // devolucion only for devuelto
      const typesToProcess = isDevuelto ? ["salida", "devolucion"] : ["salida"];

      // Group units by product
      const productUnits = {};
      for (const item of raw.line_items) {
        const pid = String(item.product_id || "");
        const vid = String(item.variant_id || "");
        if (!pid || pid === "null") continue;
        const uds = varMap[vid] || 1;
        const qty = parseInt(item.quantity) || 1;
        productUnits[pid] = (productUnits[pid] || 0) + uds * qty;
      }

      for (const [pid, units] of Object.entries(productUnits)) {
        for (const movType of typesToProcess) {
          const r = await db.run(
            `INSERT INTO stock_movements (user_id, shop_domain, product_id, order_id, order_number, movement_type, units, movement_date)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT(user_id, order_id, product_id, movement_type) DO NOTHING`,
            [userId, order.shop_domain || "", pid, order.order_id, order.order_number, movType, units, order.movement_date]
          );
          if (r.changes > 0) {
            applied++;
          }
        }
      }
    }

    res.json({ ok: true, applied });
  } catch(e) { console.error("sync-stock-movements error:", e); res.status(500).json({ error: "Error sincronizando movimientos" }); }
});

// GET /api/shopify/stock-history?product_id=X  OR  ?group_id=Y
router.get("/stock-history", auth, async (req, res) => {
  const userId = req.user.id;
  const { product_id, group_id } = req.query;
  if (!product_id && !group_id) return res.status(400).json({ error: "Falta product_id o group_id" });
  try {
    let rows;
    if (group_id) {
      rows = await db.all(
        `SELECT
           fecha,
           COALESCE(SUM(pedidos_enviados),0)  AS pedidos_enviados,
           COALESCE(SUM(uds_salida),0)         AS uds_salida,
           COALESCE(SUM(pedidos_devueltos),0)  AS pedidos_devueltos,
           COALESCE(SUM(uds_devolucion),0)     AS uds_devolucion,
           COALESCE(SUM(uds_entrada),0)        AS uds_entrada
         FROM (
           -- Movimientos de pedidos (salidas y devoluciones)
           SELECT
             TO_CHAR(sm.movement_date, 'YYYY-MM-DD') AS fecha,
             COUNT(*) FILTER (WHERE sm.movement_type = 'salida')     AS pedidos_enviados,
             COALESCE(SUM(sm.units) FILTER (WHERE sm.movement_type = 'salida'), 0)     AS uds_salida,
             COUNT(*) FILTER (WHERE sm.movement_type = 'devolucion') AS pedidos_devueltos,
             COALESCE(SUM(sm.units) FILTER (WHERE sm.movement_type = 'devolucion'), 0) AS uds_devolucion,
             0 AS uds_entrada
           FROM stock_movements sm
           JOIN product_group_members pgm ON pgm.product_id = sm.product_id AND pgm.user_id = sm.user_id
           WHERE sm.user_id = $1 AND pgm.group_id = $2
           GROUP BY sm.movement_date
           UNION ALL
           -- Entradas de mercancía
           SELECT
             TO_CHAR(em.created_at::timestamptz AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS fecha,
             0, 0, 0, 0,
             SUM(em.cantidad) AS uds_entrada
           FROM entradas_mercancia em
           JOIN product_group_members pgm ON pgm.product_id = em.product_id AND pgm.user_id = em.user_id
           WHERE em.user_id = $1 AND pgm.group_id = $2
           GROUP BY TO_CHAR(em.created_at::timestamptz AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD')
         ) combined
         GROUP BY fecha
         ORDER BY fecha DESC
         LIMIT 90`,
        [userId, parseInt(group_id)]
      );
    } else {
      rows = await db.all(
        `SELECT
           fecha,
           COALESCE(SUM(pedidos_enviados),0)  AS pedidos_enviados,
           COALESCE(SUM(uds_salida),0)         AS uds_salida,
           COALESCE(SUM(pedidos_devueltos),0)  AS pedidos_devueltos,
           COALESCE(SUM(uds_devolucion),0)     AS uds_devolucion,
           COALESCE(SUM(uds_entrada),0)        AS uds_entrada
         FROM (
           -- Movimientos de pedidos
           SELECT
             TO_CHAR(movement_date, 'YYYY-MM-DD') AS fecha,
             COUNT(*) FILTER (WHERE movement_type = 'salida')     AS pedidos_enviados,
             COALESCE(SUM(units) FILTER (WHERE movement_type = 'salida'), 0)     AS uds_salida,
             COUNT(*) FILTER (WHERE movement_type = 'devolucion') AS pedidos_devueltos,
             COALESCE(SUM(units) FILTER (WHERE movement_type = 'devolucion'), 0) AS uds_devolucion,
             0 AS uds_entrada
           FROM stock_movements
           WHERE user_id = $1 AND product_id = $2
           GROUP BY movement_date
           UNION ALL
           -- Entradas de mercancía
           SELECT
             TO_CHAR(created_at::timestamptz AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS fecha,
             0, 0, 0, 0,
             SUM(cantidad) AS uds_entrada
           FROM entradas_mercancia
           WHERE user_id = $1 AND product_id = $2
           GROUP BY TO_CHAR(created_at::timestamptz AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD')
         ) combined
         GROUP BY fecha
         ORDER BY fecha DESC
         LIMIT 90`,
        [userId, product_id]
      );
    }
    res.json(rows || []);
  } catch(e) { console.error("stock-history:", e.message); res.status(500).json({ error: "Error historial" }); }
});

// ── Product Groups (stock compartido) ────────────────────────────────────────

// GET /api/shopify/product-groups
router.get("/product-groups", auth, async (req, res) => {
  const userId = req.user.id;
  try {
    const groups = await db.all(
      `SELECT pg.id, pg.name,
              json_agg(json_build_object('product_id', pgm.product_id, 'shop_domain', pgm.shop_domain) ORDER BY pgm.product_id) AS members
       FROM product_groups pg
       LEFT JOIN product_group_members pgm ON pgm.group_id = pg.id
       WHERE pg.user_id = $1
       GROUP BY pg.id, pg.name
       ORDER BY pg.name`,
      [userId]
    );
    // json_agg returns [null] when no members — clean that up
    const clean = groups.map(g => ({
      ...g,
      members: (g.members || []).filter(m => m && m.product_id),
    }));
    res.json(clean);
  } catch(e) { console.error("product-groups GET:", e); res.status(500).json({ error: "Error" }); }
});

// POST /api/shopify/product-groups  { name }
router.post("/product-groups", auth, async (req, res) => {
  const userId = req.user.id;
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "Falta nombre" });
  try {
    const row = await db.get(
      `INSERT INTO product_groups (user_id, name) VALUES ($1, $2)
       ON CONFLICT(user_id, name) DO UPDATE SET name=EXCLUDED.name
       RETURNING id, name`,
      [userId, name.trim()]
    );
    res.json(row);
  } catch(e) { console.error("product-groups POST:", e); res.status(500).json({ error: "Error creando grupo" }); }
});

// POST /api/shopify/product-groups/:id/members  { product_id, shop_domain }
router.post("/product-groups/:id/members", auth, async (req, res) => {
  const userId = req.user.id;
  const groupId = parseInt(req.params.id);
  const { product_id, shop_domain } = req.body;
  if (!product_id || !shop_domain) return res.status(400).json({ error: "Faltan datos" });
  try {
    // Verify group belongs to user
    const grp = await db.get("SELECT id FROM product_groups WHERE id=$1 AND user_id=$2", [groupId, userId]);
    if (!grp) return res.status(404).json({ error: "Grupo no encontrado" });

    await db.run(
      `INSERT INTO product_group_members (group_id, user_id, product_id, shop_domain)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT(user_id, product_id) DO UPDATE SET group_id=EXCLUDED.group_id, shop_domain=EXCLUDED.shop_domain`,
      [groupId, userId, product_id, shop_domain]
    );
    res.json({ ok: true });
  } catch(e) { console.error("product-groups members POST:", e); res.status(500).json({ error: "Error añadiendo miembro" }); }
});

// DELETE /api/shopify/product-groups/:id/members/:productId
router.delete("/product-groups/:id/members/:productId", auth, async (req, res) => {
  const userId = req.user.id;
  const groupId = parseInt(req.params.id);
  const productId = req.params.productId;
  try {
    await db.run(
      `DELETE FROM product_group_members WHERE group_id=$1 AND user_id=$2 AND product_id=$3`,
      [groupId, userId, productId]
    );
    // If group is now empty, delete it
    const count = await db.get(
      `SELECT COUNT(*) AS c FROM product_group_members WHERE group_id=$1`,
      [groupId]
    );
    if (parseInt(count?.c || 0) === 0) {
      await db.run("DELETE FROM product_groups WHERE id=$1 AND user_id=$2", [groupId, userId]);
    }
    res.json({ ok: true });
  } catch(e) { console.error("product-groups members DELETE:", e); res.status(500).json({ error: "Error eliminando miembro" }); }
});

// DELETE /api/shopify/product-groups/:id  (delete entire group)
router.delete("/product-groups/:id", auth, async (req, res) => {
  const userId = req.user.id;
  const groupId = parseInt(req.params.id);
  try {
    await db.run("DELETE FROM product_groups WHERE id=$1 AND user_id=$2", [groupId, userId]);
    res.json({ ok: true });
  } catch(e) { console.error("product-groups DELETE:", e); res.status(500).json({ error: "Error eliminando grupo" }); }
});

// ─────────────────────────────────────────────────────────────────────────────

router.post("/entrada-mercancia", auth, async (req, res) => {
  const { shop_domain, product_id, product_name, cantidad, stock_anterior } = req.body;
  const userId = req.user.id;
  const qty = parseInt(cantidad) || 0;
  // stock_anterior es el valor MOSTRADO (base + movimientos), solo para el historial
  const stock_nuevo_display = (parseInt(stock_anterior) || 0) + qty;

  try {
    // Registrar la entrada en el historial (valores de display, para info del usuario)
    await db.run(
      `INSERT INTO entradas_mercancia (user_id, shop_domain, product_id, product_name, cantidad, stock_anterior, stock_nuevo, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now()::text)`,
      [userId, shop_domain, product_id, product_name, qty, parseInt(stock_anterior) || 0, stock_nuevo_display]
    );

    // Comprobar si el producto pertenece a un grupo
    const groupRow = await db.get(
      `SELECT group_id FROM product_group_members WHERE user_id = $1 AND product_id = $2`,
      [userId, product_id]
    );

    if (groupRow?.group_id) {
      // El stock visible = SUM(productos_stock.stock de todos los miembros) + movimientos netos
      // Los movimientos ya están contabilizados automáticamente, NO los podemos tocar.
      // Solo hay que incrementar la BASE (productos_stock) en qty.
      // Para ello: obtenemos la base actual del grupo y sumamos qty al producto ingresado.
      const currentBase = await db.get(
        `SELECT COALESCE(SUM(ps.stock), 0) AS base
         FROM product_group_members pgm
         LEFT JOIN productos_stock ps ON ps.product_id = pgm.product_id AND ps.user_id = pgm.user_id
         WHERE pgm.user_id = $1 AND pgm.group_id = $2`,
        [userId, groupRow.group_id]
      );
      const newGroupBase = (parseInt(currentBase?.base) || 0) + qty;

      // Ponemos el nuevo total de base en el producto ingresado y 0 en los demás
      // (así SUM = newGroupBase → stock visible = newGroupBase + movimientos = correcto)
      const members = await db.all(
        `SELECT product_id, shop_domain FROM product_group_members WHERE user_id = $1 AND group_id = $2`,
        [userId, groupRow.group_id]
      );
      for (const m of members) {
        const baseVal = String(m.product_id) === String(product_id) ? newGroupBase : 0;
        await db.run(
          `INSERT INTO productos_stock (user_id, shop_domain, product_id, stock, stock_minimo)
           VALUES ($1, $2, $3, $4, 5)
           ON CONFLICT(user_id, shop_domain, product_id) DO UPDATE SET stock = EXCLUDED.stock`,
          [userId, m.shop_domain, m.product_id, baseVal]
        );
      }
    } else {
      // Producto sin grupo: incrementar su base actual en qty
      const currentRow = await db.get(
        `SELECT COALESCE(stock, 0) AS stock FROM productos_stock WHERE user_id = $1 AND product_id = $2`,
        [userId, product_id]
      );
      const newBase = (parseInt(currentRow?.stock) || 0) + qty;
      await db.run(
        `INSERT INTO productos_stock (user_id, shop_domain, product_id, stock, stock_minimo)
         VALUES ($1, $2, $3, $4, 5)
         ON CONFLICT(user_id, shop_domain, product_id) DO UPDATE SET stock = EXCLUDED.stock`,
        [userId, shop_domain, product_id, newBase]
      );
    }

    res.json({ ok: true, stock_nuevo: stock_nuevo_display });
  } catch(e) {
    console.error("entrada-mercancia error:", e);
    res.status(500).json({ error: "Error guardando entrada" });
  }
});

router.get("/entradas-mercancia", auth, async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT * FROM entradas_mercancia WHERE user_id = $1 ORDER BY id DESC LIMIT 100",
      [req.user.id]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

router.get("/informes-ingresos", auth, async (req, res) => {
  const { mes } = req.query;
  try {
    const rows = await db.all(
      "SELECT shop_domain, columna, nombre, valor FROM informes_ingresos_manuales WHERE user_id = $1 AND mes = $2",
      [req.user.id, mes]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

router.post("/informes-ingresos", auth, async (req, res) => {
  const { shop_domain, mes, columna, nombre, valor } = req.body;
  try {
    await db.run(
      `INSERT INTO informes_ingresos_manuales (user_id, shop_domain, mes, columna, nombre, valor)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT(user_id, shop_domain, mes, columna) DO UPDATE SET nombre=EXCLUDED.nombre, valor=EXCLUDED.valor`,
      [req.user.id, shop_domain, mes, columna, nombre || '', parseFloat(valor)||0]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

router.get("/precios-globales", auth, async (req, res) => {
  try {
    const row = await db.get("SELECT * FROM gastos_fijos_precios_globales WHERE user_id = $1", [req.user.id]);
    let precios_agencia = {}, comisiones_agencia = {};
    try { precios_agencia = row?.precios_agencia ? JSON.parse(row.precios_agencia) : {}; } catch (e) {}
    try { comisiones_agencia = row?.comisiones_agencia ? JSON.parse(row.comisiones_agencia) : {}; } catch (e) {}
    res.json({ ...(row || { precio_mrw: 0, precio_logistica: 0 }), precios_agencia, comisiones_agencia });
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

router.post("/precios-globales", auth, async (req, res) => {
  const { precio_mrw, precio_logistica, precios_agencia, comisiones_agencia } = req.body;
  // precios_agencia y comisiones_agencia son opcionales: si no vienen, se
  // conservan los guardados.
  let pa = null;
  if (precios_agencia && typeof precios_agencia === "object") {
    pa = {};
    for (const [k, v] of Object.entries(precios_agencia)) if (/^[a-z0-9_]{1,20}$/.test(k)) pa[k] = parseFloat(v) || 0;
  }
  // Comisión de cobro contra reembolso por agencia: { mrw: { fijo: €/pedido, pct: % del importe } }
  let ca = null;
  if (comisiones_agencia && typeof comisiones_agencia === "object") {
    ca = {};
    for (const [k, v] of Object.entries(comisiones_agencia)) {
      if (!/^[a-z0-9_]{1,20}$/.test(k) || !v || typeof v !== "object") continue;
      ca[k] = { fijo: Math.max(0, parseFloat(v.fijo) || 0), pct: Math.min(100, Math.max(0, parseFloat(v.pct) || 0)) };
    }
  }
  try {
    await db.run(`ALTER TABLE gastos_fijos_precios_globales ADD COLUMN IF NOT EXISTS comisiones_agencia TEXT`).catch(() => {});
    await db.run(
      `INSERT INTO gastos_fijos_precios_globales (user_id, precio_mrw, precio_logistica, precios_agencia, comisiones_agencia)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT(user_id) DO UPDATE SET precio_mrw=EXCLUDED.precio_mrw, precio_logistica=EXCLUDED.precio_logistica,
         precios_agencia=COALESCE(EXCLUDED.precios_agencia, gastos_fijos_precios_globales.precios_agencia),
         comisiones_agencia=COALESCE(EXCLUDED.comisiones_agencia, gastos_fijos_precios_globales.comisiones_agencia)`,
      [req.user.id, parseFloat(precio_mrw)||0, parseFloat(precio_logistica)||0, pa ? JSON.stringify(pa) : null, ca ? JSON.stringify(ca) : null]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: "Error" }); }
});

// ── Sync de recuperación: día 1 de cada mes revisa el mes anterior completo ──
async function syncRecuperacion() {
  const now = new Date();
  if (now.getDate() !== 1) return; // Solo ejecutar el día 1

  const primerDiaMesAnterior = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString();
  const primerDiaMesActual   = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

  console.log(`🔄 Sync recuperación: revisando ${primerDiaMesAnterior.slice(0,7)}`);

  try {
    const shops = await db.all(`SELECT id, shop_domain, access_token FROM shops WHERE status = 'active'`);

    for (const shop of shops) {
      try {
        let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=any&limit=250&created_at_min=${primerDiaMesAnterior}&created_at_max=${primerDiaMesActual}`;

        while (url) {
          const r = await fetch(url, { headers: { "X-Shopify-Access-Token": shop.access_token } });
          if (!r.ok) break;

          const { orders } = await r.json();
          for (const o of orders) {
            const customerName = o.customer
              ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim()
              : "Desconocido";
            await db.run(
              `INSERT INTO orders (shop_id, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, raw_json)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
               ON CONFLICT(order_id) DO NOTHING`,
              [shop.id, String(o.id), o.name || String(o.order_number), customerName,
               mapSyncStatus(o), o.financial_status || null,
               o.fulfillments?.[0]?.tracking_number || null,
               o.total_price, o.currency, o.created_at, JSON.stringify(o)]
            );
          }

          const linkHeader = r.headers.get("Link") || "";
          const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
          url = nextMatch ? nextMatch[1] : null;
        }
      } catch(e) {
        console.error(`Recuperación error shop ${shop.shop_domain}:`, e.message);
      }
    }
    console.log(`✅ Sync recuperación completado`);
  } catch(e) {
    console.error("Sync recuperación error:", e.message);
  }
}

router.post("/sync-cancelados", auth, async (req, res) => {
  const userId = req.user.id;
  try {
    const shops = await db.all("SELECT id, shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'", [userId]);
    if (!shops.length) return res.json({ ok: true, updated: 0 });

    res.json({ ok: true, msg: "Sincronización de cancelados iniciada en segundo plano" });

    let total = 0;
    for (const shop of shops) {
      try {
        let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=cancelled&limit=250&created_at_min=2026-02-01T00:00:00Z`;
        while (url) {
          const r = await fetch(url, {
            headers: { "X-Shopify-Access-Token": shop.access_token },
          });
          if (!r.ok) break;
          const { orders } = await r.json();
          for (const o of orders) {
            const exists = await db.get("SELECT id FROM orders WHERE order_id = $1", [String(o.id)]);
            if (exists) {
              await db.run(
                `UPDATE orders SET raw_json = $1, fulfillment_status = 'cancelado', updated_at = now()::text WHERE order_id = $2`,
                [JSON.stringify(o), String(o.id)]
              );
              total++;
            }
          }
          const linkHeader = r.headers.get("Link") || "";
          const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
          url = nextMatch ? nextMatch[1] : null;
        }
      } catch(e) { console.error("Sync cancelados error:", shop.shop_domain, e.message); }
    }
    console.log(`Sync cancelados completado: ${total} pedidos actualizados`);
  } catch(e) {
    console.error("Error sync cancelados:", e.message);
  }
});

// Ejecutar cada 24 horas, el día 1 se activa solo
setInterval(syncRecuperacion, 24 * 60 * 60 * 1000);
// También ejecutar al arrancar el servidor (por si reinició el día 1)
syncRecuperacion();

// ── Token Extractor — flujo OAuth con credenciales propias del usuario ────────
const tokenExtractStates = new Map();

router.post("/token-extract/start", (req, res) => {
  const { shop, apiKey, apiSecret } = req.body;
  if (!shop || !apiKey || !apiSecret) return res.status(400).json({ error: "Faltan datos" });

  const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let shopDomain = shop.trim().replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
  if (!shopDomain.includes(".myshopify.com")) shopDomain += ".myshopify.com";

  tokenExtractStates.set(state, { shop: shopDomain, apiKey: apiKey.trim(), apiSecret: apiSecret.trim() });
  setTimeout(() => tokenExtractStates.delete(state), 10 * 60 * 1000);

  const redirectUri = `${process.env.APP_URL}/api/shopify/token-extract/callback`;
  const authUrl = `https://${shopDomain}/admin/oauth/authorize?client_id=${apiKey.trim()}&scope=read_orders,write_orders&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;

  res.json({ authUrl });
});

router.get("/token-extract/callback", async (req, res) => {
  const { shop, code, state } = req.query;
  const stored = tokenExtractStates.get(state);
  if (!stored) return res.send(tokenResultPage(null, "Sesión expirada o estado inválido. Cierra esta pestaña e inténtalo de nuevo."));
  tokenExtractStates.delete(state);

  try {
    const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: stored.apiKey, client_secret: stored.apiSecret, code })
    });
    const data = await response.json();
    if (!data.access_token) return res.send(tokenResultPage(null, `Error de Shopify: ${JSON.stringify(data)}`));
    res.send(tokenResultPage(data.access_token, null, shop));
  } catch (err) {
    res.send(tokenResultPage(null, err.message));
  }
});

function tokenResultPage(token, error, shop) {
  const isOk = !!token;
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Token obtenido — PROFIT COD</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%2316a34a'/><text x='50%25' y='54%25' dominant-baseline='middle' text-anchor='middle' font-family='Arial Black,sans-serif' font-weight='900' font-size='20' fill='white'>P</text></svg>">
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#f9fafb;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
    .card{background:#111827;border:1px solid #1f2937;border-radius:16px;padding:40px 36px;max-width:560px;width:100%;text-align:center}
    .icon{width:56px;height:56px;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px;font-size:26px}
    .icon.ok{background:rgba(34,197,94,.15);color:#22c55e}
    .icon.err{background:rgba(239,68,68,.15);color:#ef4444}
    h2{font-size:20px;font-weight:700;margin-bottom:8px}
    .sub{font-size:14px;color:#6b7280;margin-bottom:28px}
    .token-box{background:#0d1117;border:1px solid #1f2937;border-radius:10px;padding:16px;font-family:'Courier New',monospace;font-size:13px;color:#a3e635;word-break:break-all;text-align:left;margin-bottom:16px;line-height:1.6}
    .shop-label{font-size:12px;color:#6b7280;margin-bottom:6px;text-align:left}
    .btn{display:inline-flex;align-items:center;gap:8px;height:44px;padding:0 26px;border-radius:999px;font-size:14px;font-weight:700;cursor:pointer;border:none;font-family:inherit;transition:opacity .15s}
    .btn-green{background:#22c55e;color:#000}
    .btn-green:hover{opacity:.88}
    .btn-ghost{background:#1f2937;color:#f9fafb;margin-top:10px}
    .btn-ghost:hover{opacity:.8}
    .error-box{background:rgba(239,68,68,.08);border:1px solid rgba(239,68,68,.3);border-radius:10px;padding:16px;font-size:13px;color:#fca5a5;text-align:left;word-break:break-all;margin-bottom:20px}
    .copied{color:#22c55e;font-size:12px;font-weight:600;margin-top:8px;height:16px}
  </style>
</head>
<body>
<div class="card">
  ${isOk ? `
  <div class="icon ok">✓</div>
  <h2>Token obtenido con éxito</h2>
  <p class="sub">${shop ? `Tienda: <strong>${shop}</strong>` : 'Copia el token y úsalo para conectar tu tienda.'}</p>
  <p class="shop-label">Access Token</p>
  <div class="token-box" id="tokenBox">${token}</div>
  <p class="copied" id="copiedMsg"></p>
  <button class="btn btn-green" onclick="copyToken()">
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
    Copiar token
  </button>
  <br/>
  <button class="btn btn-ghost" onclick="window.close()">Cerrar esta pestaña</button>
  ` : `
  <div class="icon err">✕</div>
  <h2>Error al obtener el token</h2>
  <p class="sub">Revisa tus credenciales e inténtalo de nuevo.</p>
  <div class="error-box">${error || 'Error desconocido'}</div>
  <button class="btn btn-ghost" onclick="window.close()">Cerrar</button>
  `}
</div>
<script>
function copyToken(){
  navigator.clipboard.writeText(document.getElementById('tokenBox').textContent.trim()).then(()=>{
    const m=document.getElementById('copiedMsg');
    m.textContent='¡Copiado!';
    setTimeout(()=>m.textContent='',2000);
  });
}
</script>
</body>
</html>`;
}

// ── Registrar webhooks en todas las tiendas activas ────────────────────────
router.post("/register-webhooks", auth, async (req, res) => {
  const appUrl = process.env.APP_URL;
  if (!appUrl) return res.status(500).json({ error: "APP_URL no configurada" });

  const shops = await db.all(
    "SELECT shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'",
    [req.user.id]
  );

  const webhookUrl = `${appUrl}/api/shopify/webhooks/orders`;
  const topics = ["orders/create", "orders/updated", "fulfillments/create", "fulfillments/update"];
  const results = [];

  for (const shop of shops) {
    // Eliminar webhooks existentes con la misma URL para evitar duplicados
    try {
      const listRes = await fetch(
        `https://${shop.shop_domain}/admin/api/2024-10/webhooks.json?limit=250`,
        { headers: { "X-Shopify-Access-Token": shop.access_token } }
      );
      const listData = await listRes.json();
      for (const wh of listData.webhooks || []) {
        if (wh.address === webhookUrl) {
          await fetch(
            `https://${shop.shop_domain}/admin/api/2024-10/webhooks/${wh.id}.json`,
            { method: "DELETE", headers: { "X-Shopify-Access-Token": shop.access_token } }
          );
        }
      }
    } catch {}

    for (const topic of topics) {
      try {
        const r = await fetch(`https://${shop.shop_domain}/admin/api/2024-10/webhooks.json`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": shop.access_token },
          body: JSON.stringify({ webhook: { topic, address: webhookUrl, format: "json" } }),
        });
        const data = await r.json();
        results.push({ shop: shop.shop_domain, topic, ok: !!data.webhook?.id, id: data.webhook?.id });
      } catch (e) {
        results.push({ shop: shop.shop_domain, topic, ok: false, error: e.message });
      }
    }
  }

  res.json({ ok: true, webhookUrl, results });
});

// Lista todos los webhooks registrados en Shopify para cada tienda activa
router.get("/list-webhooks", auth, async (req, res) => {
  const shops = await db.all(
    "SELECT shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'",
    [req.user.id]
  );
  const result = [];
  for (const shop of shops) {
    try {
      const r = await fetch(
        `https://${shop.shop_domain}/admin/api/2024-10/webhooks.json?limit=250`,
        { headers: { "X-Shopify-Access-Token": shop.access_token } }
      );
      const data = await r.json();
      result.push({ shop: shop.shop_domain, webhooks: data.webhooks || [] });
    } catch (e) {
      result.push({ shop: shop.shop_domain, error: e.message });
    }
  }
  res.json(result);
});

// Elimina un webhook específico de Shopify
router.delete("/webhook/:shopDomain/:webhookId", auth, async (req, res) => {
  const { shopDomain, webhookId } = req.params;
  const shop = await db.get(
    "SELECT access_token FROM shops WHERE shop_domain = $1 AND user_id = $2 AND status = 'active'",
    [shopDomain, req.user.id]
  );
  if (!shop) return res.status(404).json({ error: "Tienda no encontrada" });
  try {
    await fetch(
      `https://${shopDomain}/admin/api/2024-10/webhooks/${webhookId}.json`,
      { method: "DELETE", headers: { "X-Shopify-Access-Token": shop.access_token } }
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── COD Tracker Script Tag (instalación automática) ──────────────────────────

async function getShopForUser(userId, shopDomain) {
  return db.get(
    "SELECT access_token FROM shops WHERE user_id = $1 AND LOWER(shop_domain) = $2 AND status = 'active'",
    [userId, shopDomain.toLowerCase()]
  );
}

async function listCodScriptTags(shopDomain, accessToken) {
  const appUrl = process.env.APP_URL || "https://profit-cod.onrender.com";
  const srcPrefix = `${appUrl}/api/cod-tracker/script.js`;
  const r = await fetch(
    `https://${shopDomain}/admin/api/2024-10/script_tags.json?limit=250`,
    { headers: { "X-Shopify-Access-Token": accessToken } }
  );
  if (!r.ok) return { tags: [], error: r.status };
  const data = await r.json();
  const tags = (data.script_tags || []).filter(t => t.src && t.src.startsWith(srcPrefix));
  return { tags };
}

// Detecta el script aunque se haya pegado a mano directo en el tema (en vez
// de instalado por la API de Script Tags) -- lee el HTML público de la
// tienda, sin necesitar ningún token ni permiso, y busca la referencia.
async function detectManualCodScript(shopDomain) {
  try {
    const r = await fetch(`https://${shopDomain}/`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return false;
    const html = await r.text();
    return html.includes("/api/cod-tracker/script.js");
  } catch (e) {
    return false;
  }
}

router.get("/cod-script/status", auth, require("../middlewares/leadsAccess"), async (req, res) => {
  const userId = req.user.id;
  const shops = await db.all(
    "SELECT shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'",
    [userId]
  );
  const result = [];
  for (const shop of shops) {
    const [{ tags, error }, manual] = await Promise.all([
      listCodScriptTags(shop.shop_domain, shop.access_token),
      detectManualCodScript(shop.shop_domain),
    ]);
    result.push({
      shop: shop.shop_domain,
      installed: tags.length > 0 || manual,
      manual: manual && tags.length === 0,
      scopeError: error === 403,
    });
  }
  res.json(result);
});

router.post("/cod-script/install/:shopDomain", auth, require("../middlewares/leadsAccess"), async (req, res) => {
  const shop = await getShopForUser(req.user.id, req.params.shopDomain);
  if (!shop) return res.status(404).json({ error: "Tienda no encontrada" });

  const shopDomain = req.params.shopDomain.toLowerCase();
  const appUrl = process.env.APP_URL || "https://profit-cod.onrender.com";
  const scriptSrc = `${appUrl}/api/cod-tracker/script.js?shop=${shopDomain}`;

  // Eliminar tags existentes del mismo script
  const { tags, error } = await listCodScriptTags(shopDomain, shop.access_token);
  if (error === 403) return res.status(403).json({ error: "scope_missing", hint: "Reconecta la tienda para conceder el permiso write_script_tags" });
  for (const tag of tags) {
    await fetch(
      `https://${shopDomain}/admin/api/2024-10/script_tags/${tag.id}.json`,
      { method: "DELETE", headers: { "X-Shopify-Access-Token": shop.access_token } }
    ).catch(() => {});
  }

  const cr = await fetch(
    `https://${shopDomain}/admin/api/2024-10/script_tags.json`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": shop.access_token },
      body: JSON.stringify({ script_tag: { event: "onload", src: scriptSrc } }),
    }
  );
  const cd = await cr.json();
  if (cd.script_tag) return res.json({ ok: true, id: cd.script_tag.id });
  res.status(500).json({ error: "Error al instalar", details: cd.errors });
});

router.delete("/cod-script/uninstall/:shopDomain", auth, require("../middlewares/leadsAccess"), async (req, res) => {
  const shop = await getShopForUser(req.user.id, req.params.shopDomain);
  if (!shop) return res.status(404).json({ error: "Tienda no encontrada" });

  const shopDomain = req.params.shopDomain.toLowerCase();
  const { tags } = await listCodScriptTags(shopDomain, shop.access_token);
  for (const tag of tags) {
    await fetch(
      `https://${shopDomain}/admin/api/2024-10/script_tags/${tag.id}.json`,
      { method: "DELETE", headers: { "X-Shopify-Access-Token": shop.access_token } }
    ).catch(() => {});
  }
  res.json({ ok: true, removed: tags.length });
});

module.exports = router;