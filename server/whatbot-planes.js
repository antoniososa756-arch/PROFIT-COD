// =====================================================================
// WHATBOT — Planes de facturación (independientes de los de ProfitCOD)
// La cuenta del usuario es la misma; lo que va aparte es el pago: tener
// ProfitCOD no incluye WhatBot ni al revés. Cada uno se contrata por su lado.
// Stripe: claves propias de WhatBot (pueden ser de la misma cuenta de Stripe
// que ProfitCOD o de otra). Los productos y precios se crean solos en Stripe
// a partir del nombre y el precio del plan. Las suscripciones llevan
// metadata app=whatbot para que la facturación de ProfitCOD las ignore.
// =====================================================================
const express = require("express");
const db = require("./db");
const { cifrar, descifrar } = require("./incidencias-mrw");

const URL_PUBLICA = process.env.PUBLIC_URL || "https://profitcod.com";
const WEBHOOK_RUTA = "/api/whatsapp/stripe";
const INTERVALOS = { month: "mes", year: "año" };

let tablasListas = false;
async function ensureTablas() {
  if (tablasListas) return;
  await db.run(`CREATE TABLE IF NOT EXISTS wa_pago_config (
    id INTEGER PRIMARY KEY,
    stripe_public_key TEXT DEFAULT '',
    stripe_secret_key TEXT DEFAULT '',
    stripe_webhook_secret TEXT DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await db.run(`INSERT INTO wa_pago_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_planes (
    id SERIAL PRIMARY KEY,
    nombre TEXT NOT NULL,
    descripcion TEXT DEFAULT '',
    precio NUMERIC(10,2) NOT NULL DEFAULT 0,
    intervalo TEXT NOT NULL DEFAULT 'month',
    caracteristicas TEXT DEFAULT '',
    destacado BOOLEAN DEFAULT false,
    activo BOOLEAN DEFAULT true,
    orden INTEGER DEFAULT 0,
    stripe_product_id TEXT,
    stripe_price_id TEXT,
    stripe_price_importe NUMERIC(10,2),
    stripe_price_intervalo TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_suscripciones (
    user_id INTEGER PRIMARY KEY,
    plan_id INTEGER,
    estado TEXT DEFAULT 'inactive',
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    periodo_fin TIMESTAMPTZ,
    cancela_al_final BOOLEAN DEFAULT false,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  tablasListas = true;
}

// ---------------- Configuración de Stripe ----------------
const leerClave = (v) => { if (!v) return ""; try { return descifrar(v) || ""; } catch { return ""; } };
async function config() {
  await ensureTablas();
  const r = await db.get("SELECT * FROM wa_pago_config WHERE id = 1");
  return {
    publica: r?.stripe_public_key || "",
    secreta: leerClave(r?.stripe_secret_key),
    webhook: leerClave(r?.stripe_webhook_secret),
  };
}
async function stripeCliente() {
  const c = await config();
  if (!c.secreta) { const e = new Error("Los pagos de WhatBot aún no están configurados."); e.status = 503; throw e; }
  return require("stripe")(c.secreta);
}
const enmascarar = (v) => (v ? v.slice(0, 7) + "••••••••••••" + v.slice(-4) : "");

// Precio de Stripe del plan: se crea (o se rehace) si falta, si cambió el
// importe o el intervalo, o si ya no existe en la cuenta (claves cambiadas).
// Los precios de Stripe no se pueden editar: se crea uno nuevo y el viejo se
// archiva (quien ya pagaba con el viejo sigue con él hasta que cambie).
async function precioStripe(stripe, plan) {
  const importe = Number(plan.precio);
  if (plan.stripe_price_id && Number(plan.stripe_price_importe) === importe && plan.stripe_price_intervalo === plan.intervalo) {
    const p = await stripe.prices.retrieve(plan.stripe_price_id).catch(() => null);
    if (p && p.active) return p.id;
  }
  let producto = plan.stripe_product_id ? await stripe.products.retrieve(plan.stripe_product_id).catch(() => null) : null;
  if (!producto || producto.deleted) {
    producto = await stripe.products.create({ name: `WhatBot ${plan.nombre}`, metadata: { app: "whatbot", wa_plan_id: String(plan.id) } });
  } else if (producto.name !== `WhatBot ${plan.nombre}` || !producto.active) {
    await stripe.products.update(producto.id, { name: `WhatBot ${plan.nombre}`, active: true }).catch(() => {});
  }
  const precio = await stripe.prices.create({
    product: producto.id, currency: "eur", unit_amount: Math.round(importe * 100),
    recurring: { interval: plan.intervalo }, metadata: { app: "whatbot", wa_plan_id: String(plan.id) },
  });
  if (plan.stripe_price_id && plan.stripe_price_id !== precio.id) await stripe.prices.update(plan.stripe_price_id, { active: false }).catch(() => {});
  await db.run(
    "UPDATE wa_planes SET stripe_product_id = $1, stripe_price_id = $2, stripe_price_importe = $3, stripe_price_intervalo = $4 WHERE id = $5",
    [producto.id, precio.id, importe, plan.intervalo, plan.id]
  );
  return precio.id;
}

// ---------------- Suscripción del usuario ----------------
const ACTIVOS = ["active", "trialing"];
async function suscripcionDe(userId) {
  await ensureTablas();
  return db.get("SELECT * FROM wa_suscripciones WHERE user_id = $1", [userId]);
}

// Plan de WhatBot al que corresponde una suscripción de Stripe
async function planDeSub(sub) {
  const meta = parseInt(sub.metadata?.wa_plan_id, 10);
  const priceId = sub.items?.data?.[0]?.price?.id;
  if (priceId) {
    const p = await db.get("SELECT id FROM wa_planes WHERE stripe_price_id = $1", [priceId]);
    if (p) return p.id;
  }
  if (meta) return meta;
  const prod = sub.items?.data?.[0]?.price?.product;
  if (prod) {
    const p = await db.get("SELECT id FROM wa_planes WHERE stripe_product_id = $1", [typeof prod === "string" ? prod : prod.id]);
    if (p) return p.id;
  }
  return null;
}
const finPeriodo = (sub) => {
  const t = sub?.items?.data?.[0]?.current_period_end || sub?.current_period_end;
  return t ? new Date(t * 1000).toISOString() : null;
};

// Guarda en ProfitCOD el estado de una suscripción de Stripe de WhatBot
async function guardarSub(userId, sub) {
  const planId = await planDeSub(sub);
  const cliente = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  await db.run(
    `INSERT INTO wa_suscripciones (user_id, plan_id, estado, stripe_customer_id, stripe_subscription_id, periodo_fin, cancela_al_final, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (user_id) DO UPDATE SET plan_id = COALESCE(EXCLUDED.plan_id, wa_suscripciones.plan_id), estado = EXCLUDED.estado,
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, wa_suscripciones.stripe_customer_id),
       stripe_subscription_id = EXCLUDED.stripe_subscription_id, periodo_fin = EXCLUDED.periodo_fin,
       cancela_al_final = EXCLUDED.cancela_al_final, updated_at = now()`,
    [userId, planId, sub.status, cliente || null, sub.id, finPeriodo(sub), !!(sub.cancel_at_period_end || sub.cancel_at)]
  );
}

// Si ProfitCOD no tiene el estado al día (aviso de Stripe perdido), se pregunta a Stripe
async function sincronizar(userId, s) {
  if (!s?.stripe_subscription_id) return s;
  const vencida = !s.periodo_fin || new Date(s.periodo_fin) < new Date();
  if (ACTIVOS.includes(s.estado) && !vencida) return s;
  try {
    const stripe = await stripeCliente();
    const sub = await stripe.subscriptions.retrieve(s.stripe_subscription_id);
    await guardarSub(userId, sub);
    return suscripcionDe(userId);
  } catch { return s; }
}

// ¿Tiene el usuario WhatBot pagado? (para limitar el acceso cuando se abra a clientes)
async function tienePlan(userId) {
  const s = await sincronizar(userId, await suscripcionDe(userId));
  return !!(s && ACTIVOS.includes(s.estado) && s.periodo_fin && new Date(s.periodo_fin) > new Date());
}

// ---------------- Formato ----------------
const aPlan = (p, admin) => ({
  id: p.id, nombre: p.nombre, descripcion: p.descripcion || "", precio: Number(p.precio), intervalo: p.intervalo,
  caracteristicas: String(p.caracteristicas || "").split("\n").map((x) => x.trim()).filter(Boolean),
  destacado: !!p.destacado, activo: !!p.activo, orden: p.orden || 0,
  ...(admin ? { en_stripe: !!p.stripe_price_id, suscriptores: Number(p.suscriptores || 0) } : {}),
});
function limpiarPlan(b) {
  const nombre = String(b.nombre || "").trim().slice(0, 60);
  if (!nombre) return { error: "Ponle un nombre al plan." };
  const precio = Math.round(Number(String(b.precio ?? "").replace(",", ".")) * 100) / 100;
  if (!(precio >= 0.5)) return { error: "El precio tiene que ser de al menos 0,50 €." };
  if (precio > 99999) return { error: "Precio demasiado alto." };
  const intervalo = INTERVALOS[b.intervalo] ? b.intervalo : "month";
  const caracteristicas = (Array.isArray(b.caracteristicas) ? b.caracteristicas : String(b.caracteristicas || "").split("\n"))
    .map((x) => String(x).trim().slice(0, 120)).filter(Boolean).slice(0, 20).join("\n");
  return { nombre, precio, intervalo, caracteristicas, descripcion: String(b.descripcion || "").trim().slice(0, 200),
    destacado: !!b.destacado, activo: b.activo !== false, orden: parseInt(b.orden, 10) || 0 };
}
const fallo = (res, e) => res.status(e.status || 500).json({ error: e.raw?.message || e.message || "Error" });

// ---------------- Rutas (con auth) ----------------
const router = express.Router();
const soloAdmin = (req, res, next) => (req.user?.role === "admin" ? next() : res.status(403).json({ error: "Solo el administrador" }));

// Planes a la venta + plan del usuario
router.get("/estado", async (req, res) => {
  try {
    await ensureTablas();
    const c = await config();
    const planes = await db.all("SELECT * FROM wa_planes WHERE activo = true ORDER BY orden, precio, id");
    let s = await sincronizar(req.user.id, await suscripcionDe(req.user.id));
    let plan = null;
    if (s?.plan_id) {
      const p = await db.get("SELECT * FROM wa_planes WHERE id = $1", [s.plan_id]);
      if (p) plan = aPlan(p);
    }
    const activa = !!(s && ACTIVOS.includes(s.estado));
    res.json({
      pagos_listos: !!c.secreta,
      planes: planes.map((p) => aPlan(p)),
      suscripcion: s && s.stripe_subscription_id ? {
        plan, activa, estado: s.estado, periodo_fin: s.periodo_fin, cancela_al_final: !!s.cancela_al_final,
        puede_gestionar: !!s.stripe_customer_id,
      } : null,
    });
  } catch (e) { fallo(res, e); }
});

// Contratar o cambiar de plan
router.post("/suscribir", async (req, res) => {
  try {
    await ensureTablas();
    const plan = await db.get("SELECT * FROM wa_planes WHERE id = $1 AND activo = true", [parseInt(req.body.plan_id, 10) || 0]);
    if (!plan) return res.status(404).json({ error: "Ese plan ya no está disponible." });
    const stripe = await stripeCliente();
    const priceId = await precioStripe(stripe, plan);
    const user = await db.get("SELECT id, email, stripe_customer_id FROM users WHERE id = $1", [req.user.id]);
    const s = await suscripcionDe(req.user.id);
    const meta = { app: "whatbot", userId: String(req.user.id), wa_plan_id: String(plan.id) };

    // Ya tiene una suscripción en curso: se cambia el precio de esa misma
    if (s?.stripe_subscription_id) {
      const sub = await stripe.subscriptions.retrieve(s.stripe_subscription_id).catch(() => null);
      if (sub && ["active", "trialing", "past_due"].includes(sub.status)) {
        const item = sub.items?.data?.[0];
        if (item?.price?.id === priceId) {
          if (sub.cancel_at_period_end) {
            const upd = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
            await guardarSub(req.user.id, upd);
            return res.json({ ok: true, msg: "Has reactivado tu plan: ya no se cancelará." });
          }
          return res.json({ ok: true, msg: "Ya tienes este plan." });
        }
        // Subir: se cobra ya la diferencia de los días que quedan. Bajar: sin
        // cobro ni devolución; el precio nuevo se paga desde la próxima renovación.
        const actual = (item?.price?.unit_amount || 0) / 100;
        const sube = Number(plan.precio) > actual;
        const upd = await stripe.subscriptions.update(sub.id, {
          items: [{ id: item.id, price: priceId }],
          proration_behavior: sube ? "always_invoice" : "none",
          ...(sube ? { payment_behavior: "pending_if_incomplete" } : {}),
          cancel_at_period_end: false,
          metadata: meta,
          expand: ["latest_invoice"],
        });
        if (upd.pending_update) {
          const url = upd.latest_invoice?.hosted_invoice_url;
          if (url) return res.json({ url });
          return res.status(402).json({ error: "No se pudo cobrar la diferencia. Revisa tu método de pago e inténtalo de nuevo." });
        }
        await guardarSub(req.user.id, upd);
        return res.json({ ok: true, msg: sube ? `Ya tienes el plan ${plan.nombre}. Se ha cobrado la diferencia de los días que quedan.` : `Ya tienes el plan ${plan.nombre}. Desde la próxima renovación pagarás ${Number(plan.precio).toFixed(2).replace(".", ",")} €.` });
      }
    }

    // Cliente de Stripe: el de WhatBot, o el de ProfitCOD si las dos usan la misma cuenta de Stripe
    let cliente = s?.stripe_customer_id || null;
    if (cliente) {
      const ok = await stripe.customers.retrieve(cliente).catch(() => null);
      if (!ok || ok.deleted) cliente = null;
    }
    if (!cliente && user?.stripe_customer_id) {
      const ok = await stripe.customers.retrieve(user.stripe_customer_id).catch(() => null);
      if (ok && !ok.deleted) cliente = ok.id;
    }
    if (!cliente) cliente = (await stripe.customers.create({ email: user.email, metadata: { userId: String(req.user.id) } })).id;
    await db.run(
      `INSERT INTO wa_suscripciones (user_id, stripe_customer_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET stripe_customer_id = EXCLUDED.stripe_customer_id, updated_at = now()`,
      [req.user.id, cliente]
    );
    const sesion = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: cliente,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${URL_PUBLICA}/whatbot/plan?wbpago=ok`,
      cancel_url: `${URL_PUBLICA}/whatbot/plan?wbpago=cancelado`,
      metadata: meta,
      subscription_data: { metadata: meta },
      allow_promotion_codes: true,
    });
    res.json({ url: sesion.url });
  } catch (e) { fallo(res, e); }
});

// Portal de Stripe: tarjeta, facturas y cancelar
router.post("/portal", async (req, res) => {
  try {
    const s = await suscripcionDe(req.user.id);
    if (!s?.stripe_customer_id) return res.status(400).json({ error: "Aún no tienes ningún plan de WhatBot." });
    const stripe = await stripeCliente();
    const p = await stripe.billingPortal.sessions.create({ customer: s.stripe_customer_id, return_url: `${URL_PUBLICA}/whatbot/plan` });
    res.json({ url: p.url });
  } catch (e) { fallo(res, e); }
});

// ---- Administrador ----
router.get("/admin/config", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const c = await config();
    res.json({
      stripe_public_key: c.publica, stripe_secret_key: enmascarar(c.secreta), stripe_webhook_secret: enmascarar(c.webhook),
      webhook_url: URL_PUBLICA + WEBHOOK_RUTA,
      modo: c.secreta ? (c.secreta.startsWith("sk_live") || c.secreta.startsWith("rk_live") ? "live" : "test") : null,
    });
  } catch (e) { fallo(res, e); }
});

router.put("/admin/config", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const act = await db.get("SELECT * FROM wa_pago_config WHERE id = 1");
    const b = req.body || {};
    const nueva = (v) => (typeof v === "string" && v.trim() && !v.includes("••") ? v.trim() : null);
    const pub = typeof b.stripe_public_key === "string" ? b.stripe_public_key.trim() : act.stripe_public_key;
    const sec = nueva(b.stripe_secret_key), wh = nueva(b.stripe_webhook_secret);
    if (pub && !/^pk_(live|test)_/.test(pub)) return res.status(400).json({ error: "La clave publicable empieza por pk_live_ o pk_test_." });
    if (sec && !/^(sk|rk)_(live|test)_/.test(sec)) return res.status(400).json({ error: "La clave secreta empieza por sk_live_ o sk_test_ (o rk_ si es restringida)." });
    if (wh && !/^whsec_/.test(wh)) return res.status(400).json({ error: "El secreto del webhook empieza por whsec_." });
    if (sec) {
      try { await require("stripe")(sec).balance.retrieve(); }
      catch (e) { return res.status(400).json({ error: "Stripe no acepta esa clave secreta: " + (e.raw?.message || e.message) }); }
    }
    await db.run(
      "UPDATE wa_pago_config SET stripe_public_key = $1, stripe_secret_key = $2, stripe_webhook_secret = $3, updated_at = now() WHERE id = 1",
      [pub || "", sec ? cifrar(sec) : act.stripe_secret_key, wh ? cifrar(wh) : act.stripe_webhook_secret]
    );
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

router.get("/admin/planes", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(`SELECT p.*, (SELECT COUNT(*) FROM wa_suscripciones s WHERE s.plan_id = p.id AND s.estado IN ('active','trialing','past_due')) AS suscriptores
      FROM wa_planes p ORDER BY p.orden, p.precio, p.id`);
    res.json(filas.map((p) => aPlan(p, true)));
  } catch (e) { fallo(res, e); }
});

router.post("/admin/planes", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const d = limpiarPlan(req.body || {});
    if (d.error) return res.status(400).json({ error: d.error });
    const r = await db.get(
      `INSERT INTO wa_planes (nombre, descripcion, precio, intervalo, caracteristicas, destacado, activo, orden)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [d.nombre, d.descripcion, d.precio, d.intervalo, d.caracteristicas, d.destacado, d.activo, d.orden]
    );
    res.json({ ok: true, id: r.id });
  } catch (e) { fallo(res, e); }
});

router.put("/admin/planes/:id", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const p = await db.get("SELECT * FROM wa_planes WHERE id = $1", [req.params.id]);
    if (!p) return res.status(404).json({ error: "Plan no encontrado" });
    const d = limpiarPlan(req.body || {});
    if (d.error) return res.status(400).json({ error: d.error });
    await db.run(
      `UPDATE wa_planes SET nombre=$1, descripcion=$2, precio=$3, intervalo=$4, caracteristicas=$5, destacado=$6, activo=$7, orden=$8, updated_at=now() WHERE id=$9`,
      [d.nombre, d.descripcion, d.precio, d.intervalo, d.caracteristicas, d.destacado, d.activo, d.orden, p.id]
    );
    // Nombre del producto en Stripe al día (el precio se rehace al contratar)
    if (p.stripe_product_id && p.nombre !== d.nombre) {
      stripeCliente().then((s) => s.products.update(p.stripe_product_id, { name: `WhatBot ${d.nombre}` })).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

router.delete("/admin/planes/:id", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const p = await db.get("SELECT * FROM wa_planes WHERE id = $1", [req.params.id]);
    if (!p) return res.status(404).json({ error: "Plan no encontrado" });
    const n = await db.get("SELECT COUNT(*) AS n FROM wa_suscripciones WHERE plan_id = $1 AND estado IN ('active','trialing','past_due')", [p.id]);
    if (Number(n?.n) > 0) {
      await db.run("UPDATE wa_planes SET activo = false, updated_at = now() WHERE id = $1", [p.id]);
      return res.json({ ok: true, ocultado: true });
    }
    await db.run("DELETE FROM wa_planes WHERE id = $1", [p.id]);
    if (p.stripe_product_id) {
      stripeCliente().then(async (s) => {
        if (p.stripe_price_id) await s.prices.update(p.stripe_price_id, { active: false }).catch(() => {});
        await s.products.update(p.stripe_product_id, { active: false }).catch(() => {});
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

router.get("/admin/suscriptores", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(`SELECT s.user_id, u.email, p.nombre AS plan, s.estado, s.periodo_fin, s.cancela_al_final, s.updated_at
      FROM wa_suscripciones s JOIN users u ON u.id = s.user_id LEFT JOIN wa_planes p ON p.id = s.plan_id
      WHERE s.stripe_subscription_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 500`);
    res.json(filas);
  } catch (e) { fallo(res, e); }
});

// ---------------- Webhook de Stripe (sin auth; firmado) ----------------
async function usuarioDeSub(sub) {
  const meta = parseInt(sub.metadata?.userId, 10);
  if (meta) return meta;
  const f = await db.get("SELECT user_id FROM wa_suscripciones WHERE stripe_subscription_id = $1", [sub.id]);
  return f?.user_id || null;
}
async function webhook(req, res) {
  let evento;
  try {
    await ensureTablas();
    const c = await config();
    if (!c.secreta || !c.webhook) return res.status(503).send("Pagos de WhatBot sin configurar");
    const stripe = require("stripe")(c.secreta);
    evento = stripe.webhooks.constructEvent(req.rawBody || "", req.headers["stripe-signature"], c.webhook);
    const o = evento.data.object;
    if (evento.type === "checkout.session.completed") {
      if (o.mode === "subscription" && o.metadata?.app === "whatbot" && o.subscription) {
        const sub = await stripe.subscriptions.retrieve(typeof o.subscription === "string" ? o.subscription : o.subscription.id);
        const uid = parseInt(o.metadata.userId, 10);
        if (uid) { await guardarSub(uid, sub); console.log(`[WHATBOT PAGOS] Plan contratado: user ${uid}`); }
      }
    } else if (/^customer\.subscription\./.test(evento.type)) {
      // Solo las de WhatBot (si la cuenta de Stripe es la misma, llegan también las de ProfitCOD)
      const conocida = await db.get("SELECT user_id FROM wa_suscripciones WHERE stripe_subscription_id = $1", [o.id]);
      if (o.metadata?.app === "whatbot" || conocida) {
        const uid = await usuarioDeSub(o);
        if (uid) {
          await guardarSub(uid, o);
          if (evento.type === "customer.subscription.deleted") console.log(`[WHATBOT PAGOS] Plan cancelado: user ${uid}`);
        }
      }
    }
    res.json({ received: true });
  } catch (e) {
    if (!evento) return res.status(400).send("Firma no válida: " + e.message);
    console.error("[WHATBOT PAGOS] Webhook:", e.message);
    res.status(500).send("Error");
  }
}

// ¿Es de WhatBot esta factura de Stripe? (la facturación de ProfitCOD las salta)
function esFacturaWhatbot(inv) {
  const m = inv?.parent?.subscription_details?.metadata || inv?.subscription_details?.metadata || inv?.metadata || {};
  if (m.app === "whatbot") return true;
  return (inv?.lines?.data || []).some((l) => l.metadata?.app === "whatbot" || l.price?.metadata?.app === "whatbot" || l.pricing?.price_details?.price_metadata?.app === "whatbot");
}

module.exports = { router, webhook, tienePlan, esFacturaWhatbot, ensureTablas, INTERVALOS };
