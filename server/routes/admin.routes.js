const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const db = require("../db");
const auth = require("../middlewares/auth");
const router = express.Router();

function admin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Solo admin" });
  next();
}

// GET /api/admin/cex-diagnostico?email=... — envíos de Correos Express de una
// cuenta y sus estados en la API pública de Correos (la que usa la web de
// correosexpress.es). Para preparar la sincronización: qué fases y textos
// salen, con ejemplos, y cómo vienen marcados desde Shopify.
router.get("/cex-diagnostico", auth, admin, async (req, res) => {
  try {
    const email = String(req.query.email || "").trim().toLowerCase();
    const u = await db.get("SELECT id, email FROM users WHERE lower(email) = $1", [email]);
    if (!u) return res.status(404).json({ error: "Cuenta no encontrada" });
    const rows = await db.all(
      `SELECT o.id, o.order_number, btrim(o.tracking_number) AS trk, o.carrier, o.fulfillment_status, o.created_at, o.mrw_rejected,
              lower(COALESCE(substring(o.raw_json from '"tracking_company":"([^"]*)"'), '')) AS tc,
              COALESCE(substring(o.raw_json from '"tracking_url":"([^"]*)"'), '') AS turl
         FROM orders o
        WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
          AND COALESCE(btrim(o.tracking_number), '') <> ''
          AND (o.created_at::timestamptz) > now() - interval '120 days'
        ORDER BY o.created_at DESC`,
      [u.id]
    );
    // Resumen de cómo vienen los seguimientos de la cuenta
    const formato = t => /^[0-9]+$/.test(t) ? `${t.length} dígitos` : /^[0-9A-Za-z]+$/.test(t) ? `${t.length} alfanum.` : "otro";
    const resumen = {};
    for (const r of rows) {
      const k = `${r.tc || "(sin agencia en Shopify)"} | ${formato(r.trk)} | carrier=${r.carrier || "NULL"}`;
      resumen[k] = (resumen[k] || 0) + 1;
    }
    // Candidatos de Correos Express: marcados así en Shopify o 16 dígitos sin agencia CTT/MRW
    const cands = rows.filter(r => /correos|cex/.test(r.tc + " " + r.turl.toLowerCase()) || (/^[0-9]{16}$/.test(r.trk) && !/ctt|mrw/.test(r.tc)));
    // Muestra repartida por estado ProfitCOD (máx. 70 consultas)
    const porEstado = {};
    for (const r of cands) (porEstado[r.fulfillment_status || "?"] ||= []).push(r);
    const muestra = [];
    while (muestra.length < 70 && Object.values(porEstado).some(a => a.length)) {
      for (const a of Object.values(porEstado)) if (a.length && muestra.length < 70) muestra.push(a.shift());
    }
    const estados = {}; // fase|texto -> { n, ejemplos }
    const errores = [];
    let i = 0;
    async function worker() {
      while (i < muestra.length) {
        const r = muestra[i++];
        try {
          const resp = await fetch(`https://api1.correos.es/digital-services/searchengines/api/v1/envios?text=${encodeURIComponent(r.trk)}&language=ES`, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" } });
          const j = await resp.json();
          const ev = j?.shipment?.[0]?.events || [];
          if (!ev.length) { errores.push(`${r.trk}: sin eventos (${resp.status})`); continue; }
          ev.forEach((e, idx) => {
            const k = `fase ${e.phase}${e.desPhase ? " (" + e.desPhase + ")" : ""} · ${e.summaryText}`;
            const x = (estados[k] ||= { n: 0, ultimo: 0, ejemplos: [], profitcod: {} });
            x.n++;
            if (idx === ev.length - 1) { x.ultimo++; x.profitcod[r.fulfillment_status] = (x.profitcod[r.fulfillment_status] || 0) + 1; }
            if (x.ejemplos.length < 3 && !x.ejemplos.includes(r.trk)) x.ejemplos.push(r.trk);
          });
        } catch (e) { errores.push(`${r.trk}: ${e.message}`); }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    res.json({
      cuenta: u.email, pedidos_con_seguimiento_120d: rows.length, candidatos_cex: cands.length, consultados: muestra.length,
      formatos: resumen,
      estados_correos: Object.entries(estados).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => ({ estado: k, veces: v.n, como_ultimo: v.ultimo, estado_profitcod_actual: v.profitcod, ejemplos: v.ejemplos })),
      errores: errores.slice(0, 15),
    });
  } catch (e) {
    console.error("CEX diagnóstico:", e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/admin/cex-web?path=/SeguimientoSinCP/... — lee una página de la web
// de seguimiento de Correos Express (s.correosexpress.com) DESDE EL SERVIDOR,
// para ver qué devuelve (estados como "Devuelto" que la API de Correos no da).
// Solo admin, solo GET y solo ese dominio.
router.get("/cex-web", auth, admin, async (req, res) => {
  const p = String(req.query.path || "");
  if (!p.startsWith("/")) return res.status(400).json({ error: "path debe empezar por /" });
  const url = "https://s.correosexpress.com" + p;
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    const r = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "text/html,application/json,*/*", "Accept-Language": "es-ES,es;q=0.9" } });
    clearTimeout(to);
    const body = await r.text();
    res.json({ url, final_url: r.url, status: r.status, ms: Date.now() - t0, content_type: r.headers.get("content-type"), set_cookie: r.headers.get("set-cookie"), length: body.length, body: body.slice(0, 30000) });
  } catch (e) {
    res.json({ url, error: e.message, cause: e.cause?.code || e.cause?.message || null, ms: Date.now() - t0 });
  }
});

router.get("/users", auth, admin, async (req, res) => {
  try {
    const rows = await db.all("SELECT id, email, role, active, created_at, parent_user_id, permissions FROM users ORDER BY created_at DESC");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

router.delete("/users/:id", auth, admin, async (req, res) => {
  try {
    await db.run("DELETE FROM users WHERE id = ?", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

router.post("/reset-password/:id", auth, admin, async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: "Contraseña inválida" });
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, req.params.id]);
    if (!result.changes) return res.status(404).json({ error: "Usuario no encontrado" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error servidor" }); }
});

router.post("/impersonate/:id", auth, admin, async (req, res) => {
  try {
    const user = await db.get("SELECT id, email, role FROM users WHERE id = ?", [req.params.id]);
    if (!user) return res.status(404).json({ error: "Usuario no encontrado" });
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, impersonatedBy: req.user.id, isImpersonated: true },
      process.env.JWT_SECRET,
      { expiresIn: "2h" }
    );
    res.json({ token });
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

// POST /api/admin/users/:id/grant-free-days — regala N días de acceso a un cliente.
// Requiere la contraseña de la PROPIA cuenta admin como confirmación de seguridad
// (no la del cliente) antes de tocar su plan.
router.post("/users/:id/grant-free-days", auth, admin, async (req, res) => {
  const { adminPassword, days } = req.body || {};
  const extraDays = Number.isInteger(days) && days > 0 ? days : 15;
  if (!adminPassword) return res.status(400).json({ error: "Falta la contraseña de administrador" });
  try {
    const adminRow = await db.get("SELECT password_hash FROM users WHERE id = ?", [req.user.id]);
    const match = adminRow && await bcrypt.compare(adminPassword, adminRow.password_hash);
    if (!match) return res.status(401).json({ error: "Contraseña de administrador incorrecta" });

    const target = await db.get("SELECT id, role, plan, plan_expires_at, stripe_subscription_id FROM users WHERE id = ?", [req.params.id]);
    if (!target) return res.status(404).json({ error: "Usuario no encontrado" });
    if (target.role !== "cliente") return res.status(400).json({ error: "Solo se puede aplicar a cuentas de cliente" });

    const now = new Date();
    const base = target.plan_expires_at && new Date(target.plan_expires_at) > now ? new Date(target.plan_expires_at) : now;
    const newExpiry = new Date(base.getTime() + extraDays * 24 * 60 * 60 * 1000).toISOString();
    // Si no tenía plan (o quedó en "free" tras cancelar), le damos Starter — la app
    // bloquea el acceso a cualquier cuenta con plan "free" sin importar la fecha.
    const newPlan = target.plan && target.plan !== "free" ? target.plan : "starter";
    // Si ya es cliente de pago real (tiene suscripción de Stripe), se queda "active"
    // con los límites normales de su plan. Si no, usamos "trial" — ese estado no
    // aplica el límite de pedidos del plan (ver planCheck.js), que es justo lo que
    // se espera de "días gratis": acceso sin fricción, no forzar el tope de 120/420/...
    const newStatus = target.stripe_subscription_id ? "active" : "trial";

    // Días regalados = sin límite de pedidos mientras duren: se usa la misma
    // gracia que el botón "Desbloquear" (plan_overage_grace_until), que salta
    // el tope de 120 de Starter en prueba y el bloqueo por exceso. Al vencer,
    // si sigue por encima del límite, vuelve a bloquearse solo.
    await db.run(
      "UPDATE users SET plan = ?, plan_status = ?, plan_expires_at = ?, plan_overage_grace_until = ? WHERE id = ?",
      [newPlan, newStatus, newExpiry, newExpiry, target.id]
    );
    res.json({ ok: true, plan: newPlan, status: newStatus, plan_expires_at: newExpiry });
  } catch (e) { res.status(500).json({ error: "Error servidor" }); }
});

// POST /api/admin/users/:id/importar-historico — trae los pedidos de los
// últimos 6 meses de las tiendas del cliente (ver utils/importar-historico.js).
const _importando = new Set();
router.post("/users/:id/importar-historico", auth, admin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: "Usuario no válido" });
  if (_importando.has(id)) return res.status(409).json({ error: "Ya se está sincronizando esta cuenta, espera a que termine" });
  _importando.add(id);
  try {
    const target = await db.get("SELECT id, role FROM users WHERE id = $1", [id]);
    if (!target) return res.status(404).json({ error: "Usuario no encontrado" });
    if (target.role !== "cliente") return res.status(400).json({ error: "Solo cuentas de cliente" });
    const r = await require("../utils/importar-historico").importarHistorico(db, id, 6);
    console.log(`[HISTORICO] user ${id}:`, JSON.stringify(r));
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally { _importando.delete(id); }
});

// POST /api/admin/users/:id/unlock-overage — concede 15 días de acceso completo
// (sin importar cuántos pedidos tenga) a quien está bloqueado por superar el
// límite de su plan. Es una gracia TEMPORAL, no un desbloqueo permanente:
// plan_overage_locked no se toca, así que al vencer la ventana, si sigue
// excedido, vuelve a bloquearse solo (ver planCheck.js). Cada clic reinicia
// la ventana a 15 días desde ahora, sin acumular.
router.post("/users/:id/unlock-overage", auth, admin, async (req, res) => {
  try {
    const graceUntil = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
    const result = await db.run("UPDATE users SET plan_overage_grace_until = ? WHERE id = ?", [graceUntil, req.params.id]);
    if (!result.changes) return res.status(404).json({ error: "Usuario no encontrado" });
    res.json({ ok: true, grace_until: graceUntil });
  } catch (e) { res.status(500).json({ error: "Error servidor" }); }
});

router.patch("/users/:id/status", auth, admin, async (req, res) => {
  try {
    const user = await db.get("SELECT id, role, active FROM users WHERE id = ?", [req.params.id]);
    if (!user) return res.status(404).json({ error: "Usuario no encontrado" });
    if (user.role === "admin") return res.status(403).json({ error: "No se puede desactivar un administrador" });
    const newStatus = req.body.active ? 1 : 0;
    await db.run("UPDATE users SET active = ? WHERE id = ?", [newStatus, req.params.id]);
    res.json({ ok: true, active: newStatus });
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

// ── Permisos de cuentas apoyo ──────────────────────────────────
// Accesible por admin (cualquier apoyo) o por el cliente padre del apoyo
router.patch("/users/:id/permissions", auth, async (req, res) => {
  const isAdmin  = req.user.role === "admin";
  const isClient = req.user.role === "cliente";
  if (!isAdmin && !isClient) return res.status(403).json({ error: "Sin permisos" });

  const VALID = ["metricas","gestion-ecom","rentabilidad","tiendas","productos","pedidos","reclamos","facturas","informes","exprod","pfactura","ayuda","reembolsos_widget"];
  const { permissions } = req.body || {};
  if (!Array.isArray(permissions)) return res.status(400).json({ error: "permissions debe ser un array" });
  const clean = permissions.filter(p => VALID.includes(p));

  try {
    const target = await db.get("SELECT id, role, parent_user_id FROM users WHERE id = ?", [req.params.id]);
    if (!target) return res.status(404).json({ error: "Usuario no encontrado" });
    if (target.role !== "apoyo") return res.status(400).json({ error: "Solo se pueden editar permisos de cuentas apoyo" });
    if (isClient && target.parent_user_id !== req.user.id)
      return res.status(403).json({ error: "No es tu cuenta de apoyo" });

    await db.run("UPDATE users SET permissions = ? WHERE id = ?", [JSON.stringify(clean), target.id]);
    // Tiendas: null/ausente = todas; array = solo esas (de la cuenta padre)
    let tiendas = null;
    if (Array.isArray(req.body.tiendas)) {
      const propias = await db.all("SELECT /*todas-las-tiendas*/ lower(shop_domain) AS d, bool_or(status = 'active') AS activa FROM shops WHERE user_id = ? AND status <> 'deleted' GROUP BY 1", [target.parent_user_id]);
      const validas = new Set(propias.map(r => r.d));
      tiendas = [...new Set(req.body.tiendas.map(d => String(d).toLowerCase()))].filter(d => validas.has(d));
      if (!tiendas.length) return res.status(400).json({ error: "Elige al menos una tienda" });
      // Todas las activas marcadas = todas (también las que se conecten luego)
      if (propias.filter(r => r.activa).every(r => tiendas.includes(r.d))) tiendas = null;
    }
    if (req.body.tiendas !== undefined)
      await db.run("UPDATE users SET allowed_shops = ? WHERE id = ?", [tiendas ? JSON.stringify(tiendas) : null, target.id]);
    res.json({ ok: true, permissions: clean, tiendas });
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

// Tiendas de la cuenta padre de un apoyo y cuáles tiene permitidas (null = todas)
router.get("/users/:id/tiendas", auth, async (req, res) => {
  const isAdmin  = req.user.role === "admin";
  const isClient = req.user.role === "cliente";
  if (!isAdmin && !isClient) return res.status(403).json({ error: "Sin permisos" });
  try {
    const target = await db.get("SELECT id, role, parent_user_id, allowed_shops FROM users WHERE id = ?", [req.params.id]);
    if (!target || target.role !== "apoyo") return res.status(404).json({ error: "Cuenta de apoyo no encontrada" });
    if (isClient && Number(target.parent_user_id) !== Number(req.user.id)) return res.status(403).json({ error: "No es tu cuenta de apoyo" });
    let permitidas = null;
    try { const t = JSON.parse(target.allowed_shops || "null"); if (Array.isArray(t) && t.length) permitidas = t; } catch {}
    // Solo las tiendas activas (las desactivadas solo si ya estaban permitidas,
    // para poder quitarlas)
    const tiendas = await db.all(
      `SELECT /*todas-las-tiendas*/ DISTINCT ON (lower(shop_domain)) lower(shop_domain) AS domain, shop_name, status FROM shops
        WHERE user_id = ? AND (status = 'active' OR (status <> 'deleted' AND lower(shop_domain) = ANY(?::text[])))
        ORDER BY lower(shop_domain), (status = 'active') DESC`,
      [target.parent_user_id, permitidas || []]);
    res.json({ tiendas, permitidas });
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

// Listar apoyo de un cliente (para Mi equipo)
// Cambiar la contraseña de la propia cuenta (cliente o admin). Pide la actual.
// Una cuenta apoyo no: su req.user.id es el del cliente padre (ver auth.js),
// así que cambiaría la contraseña del cliente.
router.post("/my-password", auth, async (req, res) => {
  if (req.user.role !== "cliente" && req.user.role !== "admin") return res.status(403).json({ error: "Sin permisos" });
  const { current, password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: "La contraseña nueva debe tener al menos 6 caracteres" });
  try {
    const row = await db.get("SELECT password_hash FROM users WHERE id = ?", [req.user.id]);
    const ok = row && current && await bcrypt.compare(current, row.password_hash);
    if (!ok) return res.status(401).json({ error: "La contraseña actual no es correcta" });
    const hash = await bcrypt.hash(password, 12);
    await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error servidor" }); }
});

// Un cliente cambia la contraseña de una de SUS cuentas apoyo
router.post("/my-apoyo/:id/password", auth, async (req, res) => {
  if (req.user.role !== "cliente") return res.status(403).json({ error: "Sin permisos" });
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
  try {
    const target = await db.get("SELECT id, role, parent_user_id FROM users WHERE id = ?", [req.params.id]);
    if (!target || target.role !== "apoyo" || Number(target.parent_user_id) !== Number(req.user.id))
      return res.status(403).json({ error: "No es tu cuenta de apoyo" });
    const hash = await bcrypt.hash(password, 12);
    await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, target.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error servidor" }); }
});

router.get("/my-apoyo", auth, async (req, res) => {
  const isAdmin  = req.user.role === "admin";
  const isClient = req.user.role === "cliente";
  if (!isAdmin && !isClient) return res.status(403).json({ error: "Sin permisos" });
  try {
    const parentId = isAdmin ? (req.query.parent_id || null) : req.user.id;
    if (!parentId) return res.json([]);
    const rows = await db.all(
      "SELECT id, email, role, active, permissions FROM users WHERE role = 'apoyo' AND parent_user_id = ? ORDER BY created_at DESC",
      [parentId]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: "Error DB" }); }
});

// ── Configuración de pagos (Stripe + PayPal) ──────────────────
router.get("/payment-config", auth, admin, async (req, res) => {
  try {
    const row = await db.get("SELECT * FROM payment_config WHERE id = 1");
    const mask = v => v ? v.slice(0, 6) + "••••••••••••" : "";
    res.json({
      stripe_public_key:       row?.stripe_public_key       || "",
      stripe_secret_key:       mask(row?.stripe_secret_key),
      stripe_webhook_secret:   mask(row?.stripe_webhook_secret),
      stripe_price_starter:    row?.stripe_price_starter    || "",
      stripe_price_growth:     row?.stripe_price_growth     || "",
      stripe_price_pro:        row?.stripe_price_pro        || "",
      stripe_price_business:   row?.stripe_price_business   || "",
      paypal_client_id:        row?.paypal_client_id        || "",
      paypal_secret:           mask(row?.paypal_secret),
      paypal_env:              row?.paypal_env              || "live",
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put("/payment-config", auth, admin, async (req, res) => {
  try {
    const {
      stripe_public_key, stripe_secret_key, stripe_webhook_secret,
      stripe_price_starter, stripe_price_growth, stripe_price_pro, stripe_price_business,
      paypal_client_id, paypal_secret, paypal_env
    } = req.body;
    const current = await db.get("SELECT * FROM payment_config WHERE id = 1");
    const val  = (newVal, oldVal) => (newVal && !newVal.includes("••")) ? newVal : (oldVal || "");
    const plain = (newVal, oldVal) => newVal || oldVal || "";
    await db.run(
      `UPDATE payment_config SET
        stripe_public_key = $1, stripe_secret_key = $2, stripe_webhook_secret = $3,
        stripe_price_starter = $4, stripe_price_growth = $5, stripe_price_pro = $6, stripe_price_business = $7,
        paypal_client_id = $8, paypal_secret = $9, paypal_env = $10, updated_at = now()::text
       WHERE id = 1`,
      [
        val(stripe_public_key,     current?.stripe_public_key),
        val(stripe_secret_key,     current?.stripe_secret_key),
        val(stripe_webhook_secret, current?.stripe_webhook_secret),
        plain(stripe_price_starter,  current?.stripe_price_starter),
        plain(stripe_price_growth,   current?.stripe_price_growth),
        plain(stripe_price_pro,      current?.stripe_price_pro),
        plain(stripe_price_business, current?.stripe_price_business),
        val(paypal_client_id,      current?.paypal_client_id),
        val(paypal_secret,         current?.paypal_secret),
        paypal_env || current?.paypal_env || "live",
      ]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
