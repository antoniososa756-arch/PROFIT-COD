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

// Conexiones de la cuenta (sin el token)
router.get("/meta/conexiones", auth, async (req, res) => {
  try {
    await meta.ensureTablaOauth();
    const rows = await db.all(
      `SELECT id, ad_account_id, nombre, moneda, shop_domain, filtro_campana, last_sync, last_error, origen
       FROM meta_ads_cuentas WHERE user_id = ? ORDER BY shop_domain, id`, [req.user.id]);
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: "Error BD" }); }
});

// Token a usar: el de "Conectar con Facebook" (facebook: true) o uno pegado
async function tokenDe(req) {
  if (req.body?.facebook) return (await meta.tokenFacebook(req.user.id)) || "";
  return String(req.body?.token || "").trim();
}

// Estado de "Conectar con Facebook" + enlace para conectar/reconectar
router.get("/meta/oauth", auth, async (req, res) => {
  try {
    const est = await meta.estadoOauth(req.user.id);
    if (est.configurado) est.url = meta.oauthUrl(req.user.id);
    res.json(est);
  } catch (e) { res.status(500).json({ error: "Error" }); }
});

// Cuentas publicitarias que ve un código de acceso (o la cuenta de Facebook conectada)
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
      `INSERT INTO meta_ads_cuentas (user_id, ad_account_id, nombre, moneda, token_cifrado, shop_domain, filtro_campana, created_at, origen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, cuenta, info.name || null, info.currency || null, meta.cifrar(token), dominio, filtro, new Date().toISOString(), origen]);
    // Histórico de 90 días en segundo plano
    meta.sincronizarUsuario(req.user.id, 90).catch(e => console.error("[META ADS] histórico:", e.message));
    res.json({ ok: true, nombre: info.name, moneda: info.currency });
  } catch (e) { res.status(500).json({ error: "Error guardando" }); }
});

router.delete("/meta/conexiones/:id", auth, async (req, res) => {
  try {
    await meta.ensureTabla();
    await db.run("DELETE FROM meta_ads_cuentas WHERE id = ? AND user_id = ?", [parseInt(req.params.id) || 0, req.user.id]);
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
