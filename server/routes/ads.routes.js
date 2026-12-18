const express = require("express");
const auth = require("../middlewares/auth");
const db = require("../db");
const router = express.Router();

router.get("/", auth, async (req, res) => {
  const { shop, month, year } = req.query;
  const userId = req.user.id;
  if (!shop || !month || !year) return res.status(400).json({ error: "Faltan parámetros" });

  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const to   = `${year}-${String(month).padStart(2, "0")}-31`;

  try {
    const rows = await db.all(
      `SELECT date, meta, tiktok FROM ads
       WHERE user_id = ? AND shop_domain = ? AND date >= ? AND date <= ?
       ORDER BY date ASC`,
      [userId, shop, from, to]
    );
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

router.post("/", auth, async (req, res) => {
  const { shop, date, type, spend } = req.body;
  const userId = req.user.id;
  if (!shop || !date || !type) return res.status(400).json({ error: "Faltan parámetros" });

  const col = type === "tiktok" ? "tiktok" : "meta";

  try {
    await db.run(
      `INSERT INTO ads (user_id, shop_domain, date, ${col}) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, shop_domain, date) DO UPDATE SET ${col} = EXCLUDED.${col}`,
      [userId, shop, date, parseFloat(spend) || 0]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error guardando" }); }
});

// ── Meta Ads automático (ver server/meta-ads.js) ───────────────────────────
const meta = require("../meta-ads");
// Cuenta de apoyo: solo ve y toca los accesos de Facebook que conectó ella y
// las conexiones hechas con ellos (nunca los del dueño). null = dueño/admin.
const soloDe = req => (req.user.own_id && req.user.own_id !== req.user.id) ? req.user.own_id : null;
const filtroConexiones = req => soloDe(req) ? ` AND acceso_id IN (SELECT id FROM meta_ads_accesos WHERE creado_por = ${parseInt(soloDe(req)) || 0})` : "";

// Conexiones de la cuenta (sin el token)
router.get("/meta/conexiones", auth, async (req, res) => {
  try {
    await meta.ensureTablaOauth();
    const rows = await db.all(
      `SELECT id, ad_account_id, nombre, moneda, shop_domain, filtro_campana, last_sync, last_error, origen,
              (SELECT a.nombre FROM meta_ads_accesos a WHERE a.id = meta_ads_cuentas.acceso_id) AS acceso_nombre,
              (SELECT s.shop_name FROM shops s WHERE s.user_id = meta_ads_cuentas.user_id AND s.shop_domain = meta_ads_cuentas.shop_domain
                 AND s.status <> 'deleted' ORDER BY (s.status = 'active') DESC, s.id DESC LIMIT 1) AS shop_name
       FROM meta_ads_cuentas WHERE user_id = ?${filtroConexiones(req)} ORDER BY shop_domain, id`, [req.user.id]);
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

// Token a usar: el de un acceso de Facebook (facebook: true + acceso_id) o uno pegado
async function tokenDe(req) {
  if (req.body?.facebook) return (await meta.tokenAcceso(req.user.id, parseInt(req.body?.acceso_id) || 0, soloDe(req))) || "";
  return String(req.body?.token || "").trim();
}

// Accesos de Facebook de la cuenta + enlaces para conectar uno nuevo o reconectar cada uno
router.get("/meta/oauth", auth, async (req, res) => {
  try {
    const est = await meta.estadoOauth(req.user.id, soloDe(req));
    if (est.configurado) {
      est.url = meta.oauthUrl(req.user.id, null, soloDe(req));
      est.accesos = est.accesos.map(a => ({ ...a, url_reconectar: meta.oauthUrl(req.user.id, a.id, soloDe(req)) }));
    }
    res.json(est);
  } catch (e) { res.status(500).json({ error: "Error" }); }
});

// Enlace (7 días) para que un socio conecte su Facebook a esta cuenta
router.get("/meta/enlace", auth, async (req, res) => {
  if (!meta.oauthConfigurado()) return res.status(400).json({ error: "Conectar con Facebook no está activado" });
  res.json({ url: meta.enlaceSocio(req.user.id) });
});

// Quitar un acceso de Facebook (y las conexiones hechas con él)
router.delete("/meta/accesos/:id", auth, async (req, res) => {
  try { await meta.quitarAcceso(req.user.id, parseInt(req.params.id) || 0, soloDe(req)); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: "Error BD" }); }
});

// Cuentas publicitarias de todos los accesos de Facebook
router.get("/meta/cuentas-facebook", auth, async (req, res) => {
  try {
    const r = await meta.cuentasDeAccesos(req.user.id, soloDe(req));
    // Marcar las ocultas y a qué tienda(s) está ya conectada cada una
    const ocultas = new Set((await db.all("SELECT ad_account_id FROM meta_ads_ocultas WHERE user_id = ?", [req.user.id])).map(x => x.ad_account_id));
    const con = await db.all(
      `SELECT c.ad_account_id, COALESCE((SELECT s.shop_name FROM shops s WHERE s.user_id = c.user_id AND s.shop_domain = c.shop_domain AND s.status <> 'deleted' ORDER BY (s.status = 'active') DESC LIMIT 1), c.shop_domain) AS tienda
       FROM meta_ads_cuentas c WHERE c.user_id = ?`, [req.user.id]);
    const conectadaA = {};
    for (const c of con) (conectadaA[c.ad_account_id] ||= []).push(c.tienda);
    r.cuentas = r.cuentas.map(c => ({ ...c, oculta: ocultas.has(c.id), conectada_a: conectadaA[c.id] || [] }));
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ocultar / volver a mostrar una cuenta publicitaria en la lista para elegir
router.post("/meta/ocultas", auth, async (req, res) => {
  const cuenta = meta.normalizarCuenta(req.body?.ad_account_id);
  if (!cuenta) return res.status(400).json({ error: "Cuenta no válida" });
  try {
    await meta.ensureTablaOauth();
    if (req.body?.ocultar) await db.run("INSERT INTO meta_ads_ocultas (user_id, ad_account_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [req.user.id, cuenta]);
    else await db.run("DELETE FROM meta_ads_ocultas WHERE user_id = ? AND ad_account_id = ?", [req.user.id, cuenta]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

// Cuentas publicitarias que ve un código de acceso pegado
router.post("/meta/cuentas", auth, async (req, res) => {
  const token = await tokenDe(req);
  if (token.length < 20) return res.status(400).json({ error: "Pega el código de acceso de Meta" });
  try { res.json(await meta.cuentasDelToken(token)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Nueva conexión: cuenta publicitaria -> tienda (+ filtro opcional por nombre de campaña)
router.post("/meta/conexiones", auth, async (req, res) => {
  const token = await tokenDe(req);
  const origen = req.body?.facebook ? "facebook" : "token";
  const cuenta = meta.normalizarCuenta(req.body?.ad_account_id);
  const shop = String(req.body?.shop || "").trim().toLowerCase();
  const filtro = String(req.body?.filtro_campana || "").trim() || null;
  if (token.length < 20) return res.status(400).json({ error: "Pega el código de acceso de Meta" });
  if (!cuenta) return res.status(400).json({ error: "Elige la cuenta publicitaria" });
  if (!shop) return res.status(400).json({ error: "Elige la tienda" });
  try {
    await meta.ensureTablaOauth();
    const tienda = await db.get("SELECT id, shop_domain FROM shops WHERE user_id = ? AND lower(shop_domain) = ? AND status <> 'deleted'", [req.user.id, shop]);
    if (!tienda) return res.status(400).json({ error: "Tienda no encontrada" });
    let info;
    try { info = await meta.infoCuenta(token, cuenta); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const dominio = tienda.shop_domain;
    const dup = await db.get(
      "SELECT id FROM meta_ads_cuentas WHERE user_id = ? AND ad_account_id = ? AND shop_domain = ? AND COALESCE(lower(filtro_campana),'') = ?",
      [req.user.id, cuenta, dominio, (filtro || "").toLowerCase()]);
    if (dup) return res.status(409).json({ error: "Esa cuenta ya está conectada a esta tienda con el mismo filtro" });
    await db.run(
      `INSERT INTO meta_ads_cuentas (user_id, ad_account_id, nombre, moneda, token_cifrado, shop_domain, filtro_campana, created_at, origen, acceso_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, cuenta, info.name || null, info.currency || null, meta.cifrar(token), dominio, filtro, new Date().toISOString(), origen,
       req.body?.facebook ? (parseInt(req.body?.acceso_id) || null) : null]);
    // Histórico de 90 días en segundo plano
    meta.sincronizarUsuario(req.user.id, 90).catch(e => console.error("[META ADS] histórico:", e.message));
    res.json({ ok: true, nombre: info.name, moneda: info.currency });
  } catch (e) { res.status(500).json({ error: "Error guardando" }); }
});

router.delete("/meta/conexiones/:id", auth, async (req, res) => {
  try {
    await meta.ensureTabla();
    await meta.ensureTablaOauth();
    await db.run("DELETE FROM meta_ads_cuentas WHERE id = ? AND user_id = ?" + filtroConexiones(req), [parseInt(req.params.id) || 0, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

// Sincronizar ya (días: 2 por defecto, máx. 365)
router.post("/meta/sincronizar", auth, async (req, res) => {
  const dias = Math.min(365, Math.max(1, parseInt(req.body?.dias) || 2));
  try { res.json(await meta.sincronizarUsuario(req.user.id, dias)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
