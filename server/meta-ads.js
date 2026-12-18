// Gasto de Meta Ads automático (Gastos Ads > columna Meta).
//
// El cliente pega un código de acceso de Meta (token de un usuario del
// sistema de su Business Manager con el permiso ads_read) y elige qué
// cuenta publicitaria va a qué tienda. Si una cuenta publicitaria lleva
// anuncios de varias tiendas, cada conexión puede llevar un filtro: solo
// cuentan las campañas cuyo nombre contiene ese texto.
//
// Cada hora se pide a Meta el gasto diario de hoy y ayer (Meta lo corrige
// unas horas después) y se guarda en ads.meta, sumando todas las conexiones
// de la misma tienda. Al conectar se trae también el histórico (90 días).
// Lo que manda es Meta: el gasto de un día que Meta devuelve sustituye al
// apuntado a mano. Gasto sin IVA y en la moneda de la cuenta publicitaria.
const db = require("./db");
const { cifrar, descifrar } = require("./incidencias-mrw");

const API = `https://graph.facebook.com/${process.env.META_API_VERSION || "v24.0"}`;

async function ensureTabla() {
  if (global.__metaAdsTabla) return;
  await db.run(`CREATE TABLE IF NOT EXISTS meta_ads_cuentas (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    ad_account_id TEXT NOT NULL,
    nombre TEXT,
    moneda TEXT,
    token_cifrado TEXT NOT NULL,
    shop_domain TEXT NOT NULL,
    filtro_campana TEXT,
    last_sync TEXT,
    last_error TEXT,
    created_at TEXT
  )`);
  global.__metaAdsTabla = true;
}

function normalizarCuenta(id) {
  const n = String(id || "").trim().replace(/^act_/i, "").replace(/\D/g, "");
  return n ? `act_${n}` : "";
}

async function graph(path, token, params = {}) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
  if (token) url.searchParams.set("access_token", token);
  return graphUrl(url.toString());
}
async function graphUrl(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = j.error || {};
    const err = new Error(traducirError(e) || `Meta respondió HTTP ${r.status}`);
    err.meta = e;
    throw err;
  }
  return j;
}
function traducirError(e) {
  if (!e || !e.message) return "";
  if (e.code === 190) return "El código de acceso no es válido o ha caducado. Genera uno nuevo en Meta y vuelve a pegarlo.";
  if (e.code === 200 || e.code === 10 || e.code === 100 && /permission/i.test(e.message)) return "El código no tiene permiso para leer esta cuenta publicitaria (hace falta ads_read y tener la cuenta asignada al usuario del sistema).";
  if (e.code === 17 || e.code === 4 || e.code === 80004) return "Meta ha limitado las consultas por ahora; se reintentará solo.";
  return `Meta: ${e.message}`;
}

// Cuentas publicitarias que ve un token (para elegir en el formulario)
// Con token de persona: me/adaccounts. Con token de usuario del sistema
// (Inicio de sesión para empresas, no caduca): me/assigned_ad_accounts o las
// cuentas del negocio del cliente. Se prueba en ese orden hasta que alguna
// devuelva cuentas.
async function cuentasDelToken(token) {
  const campos = { fields: "name,account_id,currency,account_status", limit: "200" };
  const leer = async (path) => {
    const out = [];
    let j = await graph(path, token, campos);
    for (let i = 0; i < 10; i++) {
      for (const a of j.data || []) out.push({ id: `act_${a.account_id}`, nombre: a.name, moneda: a.currency, activa: a.account_status === 1 });
      if (!j.paging?.next) break;
      j = await graphUrl(j.paging.next);
    }
    return out;
  };
  let primerError = null;
  const rutas = ["me/adaccounts", "me/assigned_ad_accounts"];
  try {
    const me = await graph("me", token, { fields: "client_business_id" });
    if (me.client_business_id) rutas.push(`${me.client_business_id}/owned_ad_accounts`, `${me.client_business_id}/client_ad_accounts`);
  } catch {}
  for (const r of rutas) {
    try {
      const out = await leer(r);
      if (out.length) return out;
    } catch (e) { if (!primerError) primerError = e; }
  }
  if (primerError && primerError.meta?.code === 190) throw primerError;
  return [];
}

async function infoCuenta(token, cuenta) {
  return graph(cuenta, token, { fields: "name,currency,account_status" });
}

// Gasto por día [{fecha, gasto}] de una conexión entre dos fechas (YYYY-MM-DD,
// en la zona horaria de la cuenta publicitaria).
async function gastoPorDia(token, cuenta, desde, hasta, filtro) {
  const params = {
    fields: filtro ? "campaign_name,spend" : "spend",
    level: filtro ? "campaign" : "account",
    time_increment: "1",
    time_range: { since: desde, until: hasta },
    limit: "500",
  };
  const porDia = {};
  const f = filtro ? filtro.toLowerCase() : null;
  let j = await graph(`${cuenta}/insights`, token, params);
  for (let i = 0; i < 50; i++) {
    for (const r of j.data || []) {
      if (f && !String(r.campaign_name || "").toLowerCase().includes(f)) continue;
      const fecha = r.date_start;
      porDia[fecha] = (porDia[fecha] || 0) + (parseFloat(r.spend) || 0);
    }
    if (!j.paging?.next) break;
    j = await graphUrl(j.paging.next);
  }
  return porDia;
}

function fechaMadrid(d) {
  return d.toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" });
}

// Sincroniza todas las conexiones de un usuario para los últimos `dias` días.
// Suma por tienda y día todas sus conexiones y guarda en ads.meta.
async function sincronizarUsuario(userId, dias = 2) {
  await ensureTabla();
  const conexiones = await db.all("SELECT * FROM meta_ads_cuentas WHERE user_id = ?", [userId]);
  if (!conexiones.length) return { ok: true, dias: 0 };
  const hasta = fechaMadrid(new Date());
  const desde = fechaMadrid(new Date(Date.now() - (Math.max(1, dias) - 1) * 86400000));
  const total = {}; // shop -> fecha -> gasto
  const tiendasOk = new Set(), tiendasError = new Set();
  for (const c of conexiones) {
    try {
      const porDia = await gastoPorDia(descifrar(c.token_cifrado), c.ad_account_id, desde, hasta, c.filtro_campana);
      const t = (total[c.shop_domain] ||= {});
      for (const [fecha, g] of Object.entries(porDia)) t[fecha] = (t[fecha] || 0) + g;
      tiendasOk.add(c.shop_domain);
      await db.run("UPDATE meta_ads_cuentas SET last_sync = ?, last_error = NULL WHERE id = ?", [new Date().toISOString(), c.id]);
    } catch (e) {
      tiendasError.add(c.shop_domain);
      await db.run("UPDATE meta_ads_cuentas SET last_error = ? WHERE id = ?", [String(e.message).slice(0, 400), c.id]);
    }
  }
  let guardados = 0;
  for (const [shop, porFecha] of Object.entries(total)) {
    // Si alguna conexión de esta tienda falló, no se escribe (la suma saldría corta)
    if (tiendasError.has(shop)) continue;
    for (const [fecha, gasto] of Object.entries(porFecha)) {
      await db.run(
        `INSERT INTO ads (user_id, shop_domain, date, meta) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, shop_domain, date) DO UPDATE SET meta = EXCLUDED.meta`,
        [userId, shop, fecha, Math.round(gasto * 100) / 100]
      );
      guardados++;
    }
  }
  return { ok: tiendasError.size === 0, guardados, errores: [...tiendasError] };
}

let corriendo = false;
// dias = 2 (cada hora: hoy y ayer) o 90 (cada 10 h: repaso de 3 meses por si
// Meta corrige gasto antiguo). Si ya hay una vuelta en marcha, la de 90 días
// espera a que acabe (hasta 15 min); la de cada hora simplemente se salta.
async function sincronizarTodas(dias = 2) {
  if (corriendo && dias > 2) {
    for (let i = 0; i < 90 && corriendo; i++) await new Promise(r => setTimeout(r, 10000));
  }
  if (corriendo) return;
  corriendo = true;
  try {
    await ensureTabla();
    const users = await db.all("SELECT DISTINCT user_id FROM meta_ads_cuentas");
    for (const u of users) {
      try { await sincronizarUsuario(u.user_id, dias); }
      catch (e) { console.error(`[META ADS] usuario ${u.user_id}:`, e.message); }
    }
  } finally { corriendo = false; }
}

// ── "Conectar con Facebook" (OAuth con la app de ProfitCOD) ────────────────
// Una sola app (META_APP_ID / META_APP_SECRET en Render) para todos. Con
// META_LOGIN_CONFIG_ID se usa el Inicio de sesión para empresas: token de
// usuario del sistema del negocio del cliente, sin caducidad. Sin él, token
// de persona de ~60 días.
//
// Una cuenta de ProfitCOD puede tener VARIOS accesos (meta_ads_accesos):
// p. ej. el Facebook/negocio del dueño y el de su socio, que no pueden darse
// permisos entre ellos. Cada conexión cuenta->tienda guarda con qué acceso
// se hizo (acceso_id) y al reconectar ese acceso se renueva en sus
// conexiones. El socio conecta el suyo con un enlace (7 días) sin entrar en
// ProfitCOD. Mientras la app esté en desarrollo solo funciona para personas
// con rol en la app; para cualquier cliente hace falta el acceso avanzado.
const jwt = require("jsonwebtoken");
const REDIRECT = process.env.META_REDIRECT_URI || "https://profitcod.com/api/meta-oauth/callback";

async function ensureTablaOauth() {
  await ensureTabla();
  if (global.__metaAdsOauth) return;
  await db.run(`ALTER TABLE meta_ads_cuentas ADD COLUMN IF NOT EXISTS origen TEXT`);
  await db.run(`ALTER TABLE meta_ads_cuentas ADD COLUMN IF NOT EXISTS acceso_id INTEGER`);
  await db.run(`CREATE TABLE IF NOT EXISTS meta_ads_accesos (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    clave TEXT NOT NULL,
    nombre TEXT,
    token_cifrado TEXT NOT NULL,
    expira TEXT,
    updated_at TEXT,
    UNIQUE (user_id, clave)
  )`);
  // Quién conectó cada acceso: una cuenta de apoyo solo ve y toca los suyos
  await db.run(`ALTER TABLE meta_ads_accesos ADD COLUMN IF NOT EXISTS creado_por INTEGER`).catch(() => {});
  // Cuentas publicitarias que el usuario ha ocultado de la lista para elegir
  // (Meta sigue dando acceso a cuentas de conexiones anteriores)
  await db.run(`CREATE TABLE IF NOT EXISTS meta_ads_ocultas (user_id INTEGER NOT NULL, ad_account_id TEXT NOT NULL, PRIMARY KEY (user_id, ad_account_id))`);
  // Paso del acceso único anterior (meta_ads_oauth) a la tabla de accesos
  await db.run(`CREATE TABLE IF NOT EXISTS meta_ads_oauth (user_id INTEGER PRIMARY KEY, token_cifrado TEXT NOT NULL, expira TEXT, fb_nombre TEXT, updated_at TEXT)`);
  await db.run(`INSERT INTO meta_ads_accesos (user_id, clave, nombre, token_cifrado, expira, updated_at)
    SELECT user_id, 'antiguo', fb_nombre, token_cifrado, expira, updated_at FROM meta_ads_oauth
    ON CONFLICT (user_id, clave) DO NOTHING`);
  await db.run(`DELETE FROM meta_ads_oauth`);
  await db.run(`UPDATE meta_ads_cuentas c SET acceso_id = a.id FROM meta_ads_accesos a
    WHERE c.acceso_id IS NULL AND c.origen = 'facebook' AND a.user_id = c.user_id AND a.clave = 'antiguo'`);
  global.__metaAdsOauth = true;
}

function oauthConfigurado() {
  return !!(process.env.META_APP_ID && process.env.META_APP_SECRET);
}

// reconectar: id del acceso a renovar (su botón Reconectar); sin él, se añade
// o renueva el acceso de quien inicie sesión.
function oauthUrl(userId, reconectar = null, creadoPor = null) {
  const state = jwt.sign({ uid: userId, p: "meta-ads", r: reconectar || undefined, c: creadoPor || undefined }, process.env.JWT_SECRET, { expiresIn: "30m" });
  const u = new URL(`https://www.facebook.com/${process.env.META_API_VERSION || "v24.0"}/dialog/oauth`);
  u.searchParams.set("client_id", process.env.META_APP_ID);
  u.searchParams.set("redirect_uri", REDIRECT);
  u.searchParams.set("state", state);
  if (process.env.META_LOGIN_CONFIG_ID) {
    // Inicio de sesión con Facebook para empresas: config_id sustituye a scope
    u.searchParams.set("config_id", process.env.META_LOGIN_CONFIG_ID);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("override_default_response_type", "true");
  }
  else u.searchParams.set("scope", "ads_read");
  return u.toString();
}

// Enlace para un socio: abre Facebook y deja su acceso en esta cuenta
function enlaceSocio(userId) {
  const k = jwt.sign({ uid: userId, p: "meta-enlace" }, process.env.JWT_SECRET, { expiresIn: "7d" });
  return `${new URL(REDIRECT).origin}/api/meta-oauth/start?k=${encodeURIComponent(k)}`;
}
// GET /api/meta-oauth/start?k=... (sin auth)
function oauthStart(req, res) {
  let st;
  try { st = jwt.verify(String(req.query.k || ""), process.env.JWT_SECRET); } catch { st = null; }
  if (!st || st.p !== "meta-enlace" || !st.uid) return res.type("html").send(paginaCierre(false, "Este enlace ha caducado. Pide uno nuevo a quien te lo envió."));
  if (!oauthConfigurado()) return res.type("html").send(paginaCierre(false, "La conexión con Facebook no está disponible ahora mismo."));
  res.redirect(oauthUrl(st.uid));
}

function paginaCierre(ok, texto) {
  const datos = JSON.stringify({ tipo: "meta-oauth", ok, texto });
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ProfitCOD</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:90vh;text-align:center;padding:20px;">
<div><div style="font-size:40px;">${ok ? "✅" : "⚠️"}</div><p>${texto.replace(/</g, "&lt;")}</p><p style="color:#888;font-size:13px;">Puedes cerrar esta ventana.</p></div>
<script>try{window.opener&&window.opener.postMessage(${datos.replace(/</g, "\\u003c")},location.origin);}catch(e){}if(window.opener)setTimeout(function(){window.close();},${ok ? 1200 : 6000});</script>
</body></html>`;
}

// GET /api/meta-oauth/callback (sin auth: lo llama Facebook; el usuario va en state)
async function oauthCallback(req, res) {
  res.type("html");
  try {
    if (req.query.error) return res.send(paginaCierre(false, "Has cancelado la conexión con Facebook."));
    let st;
    try { st = jwt.verify(String(req.query.state || ""), process.env.JWT_SECRET); } catch { st = null; }
    if (!st || st.p !== "meta-ads" || !st.uid) return res.send(paginaCierre(false, "Enlace caducado. Vuelve a pulsar «Conectar con Facebook»."));
    const corto = await graph("oauth/access_token", "", {
      client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET,
      redirect_uri: REDIRECT, code: String(req.query.code || ""),
    });
    // Inicio de sesión para empresas: el código ya da un token sin caducidad.
    // Inicio de sesión normal: se canjea por uno de ~60 días.
    let token = corto.access_token, expira = corto.expires_in ? new Date(Date.now() + corto.expires_in * 1000).toISOString() : null;
    if (!process.env.META_LOGIN_CONFIG_ID) {
      const largo = await graph("oauth/access_token", "", {
        grant_type: "fb_exchange_token", client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET, fb_exchange_token: corto.access_token,
      });
      token = largo.access_token || token;
      expira = largo.expires_in ? new Date(Date.now() + largo.expires_in * 1000).toISOString() : null;
    }
    // Quién es: negocio del cliente (token de empresa) o persona
    let me = {};
    try { me = await graph("me", token, { fields: "id,name,client_business_id" }); }
    catch { try { me = await graph("me", token, { fields: "id,name" }); } catch {} }
    let nombre = me.name || null;
    if (me.client_business_id) {
      try { nombre = (await graph(me.client_business_id, token, { fields: "name" })).name || nombre; } catch {}
    }
    const claveBase = me.client_business_id ? `negocio:${me.client_business_id}` : (me.id ? `persona:${me.id}` : `x:${Date.now()}`);
    // Cuenta de apoyo: clave propia, así nunca toca el acceso del dueño aunque sea el mismo negocio
    const clave = st.c ? `${claveBase}:apoyo:${parseInt(st.c) || 0}` : claveBase;
    await ensureTablaOauth();
    const cif = cifrar(token);
    const ahora = new Date().toISOString();
    let acceso = null;
    const reconectar = parseInt(st.r) || 0;
    if (reconectar) acceso = await db.get("SELECT id FROM meta_ads_accesos WHERE id = ? AND user_id = ?", [reconectar, st.uid]);
    // Una cuenta de apoyo (st.c) nunca renueva ni se junta con accesos ajenos
    const mismo = await db.get("SELECT id FROM meta_ads_accesos WHERE user_id = ? AND clave = ?", [st.uid, clave]);
    if (st.c && acceso) { const a2 = await db.get("SELECT creado_por FROM meta_ads_accesos WHERE id = ?", [acceso.id]); if (a2?.creado_por !== st.c) acceso = null; }
    if (acceso && mismo && mismo.id !== acceso.id) {
      // Ya había otro acceso con esta misma clave: se juntan en él
      await db.run("UPDATE meta_ads_cuentas SET acceso_id = ? WHERE acceso_id = ?", [mismo.id, acceso.id]);
      await db.run("DELETE FROM meta_ads_accesos WHERE id = ?", [acceso.id]);
      acceso = mismo;
    }
    acceso = acceso || mismo;
    if (acceso) {
      await db.run("UPDATE meta_ads_accesos SET clave = ?, nombre = ?, token_cifrado = ?, expira = ?, updated_at = ? WHERE id = ?",
        [clave, nombre, cif, expira, ahora, acceso.id]);
    } else {
      acceso = await db.get(
        `INSERT INTO meta_ads_accesos (user_id, clave, nombre, token_cifrado, expira, updated_at, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [st.uid, clave, nombre, cif, expira, ahora, st.c || null]);
    }
    // Renovar el token en las conexiones hechas con este acceso
    await db.run("UPDATE meta_ads_cuentas SET token_cifrado = ?, last_error = NULL WHERE acceso_id = ?", [cif, acceso.id]);
    return res.send(paginaCierre(true, `Conectado con Facebook${nombre ? " (" + nombre + ")" : ""}. Ya puedes cerrar esta ventana.`));
  } catch (e) {
    console.error("[META ADS] OAuth:", e.message);
    return res.send(paginaCierre(false, e.message || "No se pudo conectar con Facebook."));
  }
}

// soloDe: id de la cuenta de apoyo que pregunta -> solo los accesos que conectó ella
const filtroAccesos = soloDe => soloDe ? " AND creado_por = " + (parseInt(soloDe) || 0) : "";
async function estadoOauth(userId, soloDe = null) {
  await ensureTablaOauth();
  const accesos = await db.all("SELECT id, nombre, expira, updated_at FROM meta_ads_accesos WHERE user_id = ?" + filtroAccesos(soloDe) + " ORDER BY id", [userId]);
  return { configurado: oauthConfigurado(), accesos: accesos || [] };
}
async function tokenAcceso(userId, accesoId, soloDe = null) {
  await ensureTablaOauth();
  const r = await db.get("SELECT token_cifrado FROM meta_ads_accesos WHERE id = ? AND user_id = ?" + filtroAccesos(soloDe), [accesoId, userId]);
  return r ? descifrar(r.token_cifrado) : null;
}
// Cuentas publicitarias de todos los accesos (sin repetir), con su acceso
async function cuentasDeAccesos(userId, soloDe = null) {
  await ensureTablaOauth();
  const accesos = await db.all("SELECT id, nombre, token_cifrado FROM meta_ads_accesos WHERE user_id = ?" + filtroAccesos(soloDe) + " ORDER BY id", [userId]);
  const vistas = new Set(), out = [], errores = [];
  for (const a of accesos) {
    try {
      for (const c of await cuentasDelToken(descifrar(a.token_cifrado))) {
        if (vistas.has(c.id)) continue;
        vistas.add(c.id);
        out.push({ ...c, acceso_id: a.id, acceso_nombre: a.nombre });
      }
    } catch (e) { errores.push(`${a.nombre || "Acceso " + a.id}: ${e.message}`); }
  }
  return { cuentas: out, errores };
}
async function quitarAcceso(userId, accesoId, soloDe = null) {
  await ensureTablaOauth();
  if (soloDe && !(await db.get("SELECT 1 FROM meta_ads_accesos WHERE id = ? AND user_id = ?" + filtroAccesos(soloDe), [accesoId, userId]))) return;
  await db.run("DELETE FROM meta_ads_cuentas WHERE user_id = ? AND acceso_id = ?", [userId, accesoId]);
  await db.run("DELETE FROM meta_ads_accesos WHERE user_id = ? AND id = ?", [userId, accesoId]);
}

module.exports = { ensureTabla, ensureTablaOauth, normalizarCuenta, cuentasDelToken, infoCuenta, sincronizarUsuario, sincronizarTodas, cifrar,
  oauthConfigurado, oauthUrl, oauthCallback, oauthStart, enlaceSocio, estadoOauth, tokenAcceso, cuentasDeAccesos, quitarAcceso };
