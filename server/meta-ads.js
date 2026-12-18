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
  url.searchParams.set("access_token", token);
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
async function cuentasDelToken(token) {
  const out = [];
  let j = await graph("me/adaccounts", token, { fields: "name,account_id,currency,account_status", limit: "200" });
  for (let i = 0; i < 10; i++) {
    for (const a of j.data || []) out.push({ id: `act_${a.account_id}`, nombre: a.name, moneda: a.currency, activa: a.account_status === 1 });
    if (!j.paging?.next) break;
    j = await graphUrl(j.paging.next);
  }
  return out;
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
async function sincronizarTodas() {
  if (corriendo) return;
  corriendo = true;
  try {
    await ensureTabla();
    const users = await db.all("SELECT DISTINCT user_id FROM meta_ads_cuentas");
    for (const u of users) {
      try { await sincronizarUsuario(u.user_id, 2); }
      catch (e) { console.error(`[META ADS] usuario ${u.user_id}:`, e.message); }
    }
  } finally { corriendo = false; }
}

module.exports = { ensureTabla, normalizarCuenta, cuentasDelToken, infoCuenta, sincronizarUsuario, sincronizarTodas, cifrar };
