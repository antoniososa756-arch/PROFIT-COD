// =====================================================================
// WHATBOT — WhatsApp Cloud API (Meta)
//
// - Conexion de numeros con el "Registro insertado" de Meta (Embedded
//   Signup): el navegador abre la ventana de Facebook con el config_id
//   (META_WA_CONFIG_ID) y nos devuelve un "code" + waba_id + phone_number_id.
//   Aqui se canjea el code por un token de usuario del sistema (no caduca),
//   se suscribe la app a la cuenta de WhatsApp (para recibir el webhook) y se
//   registra el numero en la Cloud API.
// - Webhook (/api/whatsapp/webhook): Meta avisa de mensajes entrantes y de
//   estados (enviado / entregado / leido / fallido). Firma X-Hub-Signature-256
//   con META_APP_SECRET.
// - Chats: contactos + mensajes guardados en la BD; responder con texto libre
//   dentro de la ventana de 24 h.
//
// De momento solo para la cuenta admin (WhatBot en construccion).
// =====================================================================
const express = require("express");
const crypto = require("crypto");
const db = require("./db");
const { cifrar, descifrar } = require("./incidencias-mrw");

const VERSION = process.env.META_API_VERSION || "v24.0";
const API = `https://graph.facebook.com/${VERSION}`;
const CONFIG_ID = process.env.META_WA_CONFIG_ID || "1690609719179182";
const VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || "profitcod_whatbot_webhook";

let tablasListas = false;
async function ensureTablas() {
  if (tablasListas) return;
  await db.run(`CREATE TABLE IF NOT EXISTS wa_conexiones (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    waba_id TEXT NOT NULL,
    phone_number_id TEXT NOT NULL UNIQUE,
    numero TEXT,
    nombre TEXT,
    token_cifrado TEXT NOT NULL,
    pin_cifrado TEXT,
    estado TEXT DEFAULT 'activo',
    calidad TEXT,
    nombre_estado TEXT,
    coexistencia BOOLEAN DEFAULT false,
    last_error TEXT,
    created_at TEXT
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_contactos (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    conexion_id INTEGER NOT NULL,
    wa_id TEXT NOT NULL,
    nombre TEXT,
    ultimo_entrante TEXT,
    ultimo_at TEXT,
    ultimo_texto TEXT,
    ultimo_de TEXT,
    no_leidos INTEGER DEFAULT 0,
    created_at TEXT,
    UNIQUE (conexion_id, wa_id)
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_mensajes (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    conexion_id INTEGER NOT NULL,
    contacto_id INTEGER NOT NULL,
    direccion TEXT NOT NULL,
    tipo TEXT,
    texto TEXT,
    wamid TEXT UNIQUE,
    estado TEXT,
    error TEXT,
    por TEXT,
    created_at TEXT
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS wa_mensajes_contacto_idx ON wa_mensajes (contacto_id, id)`);
  await db.run(`ALTER TABLE wa_contactos ADD COLUMN IF NOT EXISTS bot_pausado BOOLEAN DEFAULT false`);
  // Respuestas automaticas: titulo + palabras clave (opcional) + bloques (texto/imagen/audio/documento)
  await db.run(`CREATE TABLE IF NOT EXISTS wa_respuestas (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    titulo TEXT NOT NULL,
    palabras TEXT,
    bloques TEXT NOT NULL,
    created_at TEXT,
    updated_at TEXT
  )`);
  // Archivos de las respuestas (imagen/audio/documento): Meta los descarga por un enlace publico con token
  await db.run(`CREATE TABLE IF NOT EXISTS wa_media (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    nombre TEXT,
    mime TEXT,
    datos TEXT NOT NULL,
    created_at TEXT
  )`);
  // Plantillas predeterminadas: el admin las crea y cualquier usuario las usa como base
  await db.run(`CREATE TABLE IF NOT EXISTS wa_modelos (
    id SERIAL PRIMARY KEY,
    titulo TEXT NOT NULL,
    datos TEXT NOT NULL,
    media TEXT,
    created_at TEXT
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_plantillas_info (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    conexion_id INTEGER NOT NULL,
    nombre TEXT NOT NULL,
    idioma TEXT NOT NULL,
    tipo TEXT,
    media TEXT,
    UNIQUE (conexion_id, nombre, idioma)
  )`);
  // Webhook de Shopify: flujos (enlace -> template) y sus envios
  await db.run(`CREATE TABLE IF NOT EXISTS wa_flujos (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    conexion_id INTEGER NOT NULL,
    nombre TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    activo BOOLEAN DEFAULT false,
    template TEXT,
    idioma TEXT,
    config TEXT,
    muestra TEXT,
    muestra_at TEXT,
    created_at TEXT,
    updated_at TEXT
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_flujo_envios (
    id SERIAL PRIMARY KEY,
    flujo_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    clave TEXT NOT NULL,
    pedido TEXT,
    telefono TEXT,
    payload TEXT,
    enviar_at TEXT,
    estado TEXT,
    motivo TEXT,
    wamid TEXT,
    enviado_at TEXT,
    created_at TEXT,
    UNIQUE (flujo_id, clave)
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS wa_flujo_envios_cola_idx ON wa_flujo_envios (estado, enviar_at)`);
  await db.run(`ALTER TABLE wa_flujo_envios ADD COLUMN IF NOT EXISTS shop_domain TEXT`);
  await db.run(`ALTER TABLE wa_flujo_envios ADD COLUMN IF NOT EXISTS acciones TEXT`);
  tablasListas = true;
}

// ---------------- Graph API ----------------
async function graph(metodo, ruta, token, cuerpo) {
  const url = `${API}/${ruta}`;
  const opts = { method: metodo, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) };
  if (cuerpo) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(cuerpo); }
  const r = await fetch(url, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = j.error || {};
    const err = new Error(e.error_user_msg || e.message || `Meta respondió HTTP ${r.status}`);
    err.meta = e;
    throw err;
  }
  return j;
}

async function canjearCodigo(code) {
  const url = new URL(`${API}/oauth/access_token`);
  url.searchParams.set("client_id", process.env.META_APP_ID || "");
  url.searchParams.set("client_secret", process.env.META_APP_SECRET || "");
  url.searchParams.set("code", code);
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error((j.error && j.error.message) || "Meta no devolvió el acceso");
  return j.access_token;
}

async function infoNumero(phoneId, token) {
  return graph("GET", `${phoneId}?fields=display_phone_number,verified_name,quality_rating,name_status,code_verification_status,platform_type`, token);
}

const ahora = () => new Date().toISOString();
const soloDigitos = (s) => String(s || "").replace(/\D/g, "");

// ---------------- Conectar un numero ----------------
async function conectar(userId, { code, waba_id, phone_number_id, coexistencia }) {
  await ensureTablas();
  if (!code || !waba_id || !phone_number_id) throw new Error("Faltan datos de la conexión (vuelve a intentarlo)");
  const wabaId = soloDigitos(waba_id), phoneId = soloDigitos(phone_number_id);

  const token = await canjearCodigo(code);

  // Recibir el webhook de esta cuenta de WhatsApp en nuestra app
  await graph("POST", `${wabaId}/subscribed_apps`, token);

  let info = await infoNumero(phoneId, token).catch(() => ({}));
  let pin = null, errorRegistro = null;
  // Numeros nuevos: hay que registrarlos en la Cloud API (con un PIN de 2 pasos).
  // Los de la app WhatsApp Business (coexistencia) ya estan activos: no se registran.
  if (!coexistencia) {
    pin = String(crypto.randomInt(100000, 1000000));
    try {
      await graph("POST", `${phoneId}/register`, token, { messaging_product: "whatsapp", pin });
      info = await infoNumero(phoneId, token).catch(() => info);
    } catch (e) {
      // "ya registrado" no es un error real
      if (!/already registered|ya est/i.test(e.message)) errorRegistro = e.message;
    }
  }

  const fila = {
    numero: info.display_phone_number || "",
    nombre: info.verified_name || "",
    calidad: info.quality_rating || "",
    nombre_estado: info.name_status || "",
  };
  const existe = await db.get(`SELECT id, user_id FROM wa_conexiones WHERE phone_number_id = ?`, [phoneId]);
  if (existe && existe.user_id !== userId) throw new Error("Este número ya está conectado en otra cuenta de ProfitCOD");
  if (existe) {
    await db.run(
      `UPDATE wa_conexiones SET waba_id = ?, numero = ?, nombre = ?, token_cifrado = ?, pin_cifrado = COALESCE(?, pin_cifrado),
         estado = 'activo', calidad = ?, nombre_estado = ?, coexistencia = ?, last_error = ? WHERE id = ?`,
      [wabaId, fila.numero, fila.nombre, cifrar(token), pin ? cifrar(pin) : null, fila.calidad, fila.nombre_estado, !!coexistencia, errorRegistro, existe.id]
    );
    return existe.id;
  }
  const r = await db.get(
    `INSERT INTO wa_conexiones (user_id, waba_id, phone_number_id, numero, nombre, token_cifrado, pin_cifrado, estado, calidad, nombre_estado, coexistencia, last_error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'activo', ?, ?, ?, ?, ?) RETURNING id`,
    [userId, wabaId, phoneId, fila.numero, fila.nombre, cifrar(token), pin ? cifrar(pin) : null, fila.calidad, fila.nombre_estado, !!coexistencia, errorRegistro, ahora()]
  );
  return r.id;
}

// ---------------- Webhook ----------------
function firmaValida(req) {
  const secreto = process.env.META_APP_SECRET;
  const firma = req.get("x-hub-signature-256") || "";
  if (!secreto || !req.rawBody || !firma.startsWith("sha256=")) return false;
  const esperado = "sha256=" + crypto.createHmac("sha256", secreto).update(req.rawBody).digest("hex");
  const a = Buffer.from(firma), b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function textoDeMensaje(m) {
  switch (m.type) {
    case "text": return m.text?.body || "";
    case "button": return m.button?.text || m.button?.payload || "";
    case "interactive": return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || "";
    case "image": return "📷 Imagen" + (m.image?.caption ? `: ${m.image.caption}` : "");
    case "video": return "🎬 Vídeo" + (m.video?.caption ? `: ${m.video.caption}` : "");
    case "audio": return m.audio?.voice ? "🎤 Nota de voz" : "🎵 Audio";
    case "document": return "📄 " + (m.document?.filename || "Documento");
    case "sticker": return "Sticker";
    case "location": return "📍 Ubicación";
    case "contacts": return "👤 Contacto";
    case "reaction": return `Reacción ${m.reaction?.emoji || ""}`.trim();
    default: return `[${m.type || "mensaje"}]`;
  }
}

// Antes de escribir a un numero: si aun no hay chat con el, cuenta como chat nuevo
// del plan de WhatBot (error si ya llego al limite del mes)
async function permitirChatNuevo(con, waId) {
  const ya = await db.get(`SELECT 1 FROM wa_contactos WHERE conexion_id = ? AND wa_id = ?`, [con.id, String(waId)]);
  if (!ya) await require("./whatbot-planes").comprobarChatNuevo(con.user_id);
}

async function contactoDe(con, waId, nombre) {
  const r = await db.get(
    `INSERT INTO wa_contactos (user_id, conexion_id, wa_id, nombre, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conexion_id, wa_id) DO UPDATE SET nombre = COALESCE(EXCLUDED.nombre, wa_contactos.nombre)
     RETURNING id`,
    [con.user_id, con.id, waId, nombre || null, ahora()]
  );
  return r.id;
}

// ---------------- Respuestas automaticas ----------------
const URL_PUBLICA = process.env.PUBLIC_URL || "https://profitcod.com";
const normalizar = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
const listaPalabras = (s) => String(s || "").split(/[,\n]/).map(normalizar).filter(Boolean);

// Que respuesta toca: boton de template (payload "wbr_<id>", o texto igual al titulo / palabra clave)
// o texto escrito igual a una palabra clave
async function buscarRespuesta(userId, m) {
  const esBoton = m.type === "button" || m.type === "interactive";
  const payload = m.button?.payload || m.interactive?.button_reply?.id || m.interactive?.list_reply?.id || "";
  const textoBoton = m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || "";
  const idPayload = /^wbr_(\d+)$/.exec(payload);
  if (idPayload) {
    const r = await db.get(`SELECT * FROM wa_respuestas WHERE id = ? AND user_id = ?`, [Number(idPayload[1]), userId]);
    if (r) return r;
  }
  const candidato = normalizar(esBoton ? (textoBoton || payload) : (m.type === "text" ? m.text?.body : ""));
  if (!candidato) return null;
  const todas = await db.all(`SELECT * FROM wa_respuestas WHERE user_id = ? ORDER BY id`, [userId]);
  return todas.find((r) => listaPalabras(r.palabras).includes(candidato) || (esBoton && normalizar(r.titulo) === candidato)) || null;
}

function cuerpoBloque(b) {
  const link = b.media ? `${URL_PUBLICA}/api/whatsapp/media/${b.media}` : "";
  if (b.tipo === "texto") return { type: "text", text: { body: String(b.texto || "").slice(0, 4096), preview_url: true } };
  if (b.tipo === "imagen") return { type: "image", image: { link, ...(b.texto ? { caption: String(b.texto).slice(0, 1024) } : {}) } };
  if (b.tipo === "audio") return { type: "audio", audio: { link } };
  if (b.tipo === "documento") return { type: "document", document: { link, filename: b.nombre || "documento", ...(b.texto ? { caption: String(b.texto).slice(0, 1024) } : {}) } };
  return null;
}
function resumenBloque(b) {
  if (b.tipo === "texto") return String(b.texto || "");
  if (b.tipo === "imagen") return "📷 Imagen" + (b.texto ? ": " + b.texto : "");
  if (b.tipo === "audio") return "🎵 Audio";
  if (b.tipo === "documento") return "📄 " + (b.nombre || "Documento") + (b.texto ? ": " + b.texto : "");
  return "";
}
const valido = (b) => (b.tipo === "texto" ? String(b.texto || "").trim() : b.media);

async function enviarBloques(con, cid, waId, resp) {
  const bloques = JSON.parse(resp.bloques || "[]").filter(valido);
  const token = descifrar(con.token_cifrado);
  for (const b of bloques) {
    const cuerpo = cuerpoBloque(b);
    if (!cuerpo) continue;
    const at = ahora();
    let wamid = null, estado = "enviado", error = null;
    try {
      const r = await graph("POST", `${con.phone_number_id}/messages`, token, { messaging_product: "whatsapp", recipient_type: "individual", to: waId, ...cuerpo });
      wamid = r.messages && r.messages[0] && r.messages[0].id;
    } catch (e) { estado = "failed"; error = (e.meta && e.meta.code ? e.meta.code + ": " : "") + e.message; }
    const txt = resumenBloque(b);
    await db.run(
      `INSERT INTO wa_mensajes (user_id, conexion_id, contacto_id, direccion, tipo, texto, wamid, estado, error, por, created_at)
       VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?)`,
      [con.user_id, con.id, cid, b.tipo, txt, wamid, estado, error, "🤖 " + resp.titulo, at]);
    await db.run(`UPDATE wa_contactos SET ultimo_at = ?, ultimo_texto = ?, ultimo_de = 'bot' WHERE id = ?`, [at, txt.slice(0, 300), cid]);
    if (estado === "failed") break; // si falla uno, no seguir mandando el resto
  }
}

// ---------------- Acciones en Shopify de los botones de los flujos ----------------
const SHOPIFY_API = "2024-10";
async function tiendaShopify(userId, dominio, orderId) {
  let dom = dominio;
  if (!dom) {
    // Sin cabecera de Shopify (JSON pegado a mano): buscar el pedido en ProfitCOD
    const o = await db.get(
      `SELECT COALESCE(o.shop_domain, s.shop_domain) AS d FROM orders o JOIN shops s ON s.id = o.shop_id
       WHERE o.order_id::text = ? AND s.user_id = ? LIMIT 1`, [String(orderId), userId]).catch(() => null);
    dom = o && o.d;
  }
  if (!dom) throw new Error("No se sabe de qué tienda es el pedido");
  const t = await db.get(`SELECT shop_domain, access_token FROM shops WHERE shop_domain = ? AND user_id = ? AND COALESCE(status, '') <> 'deleted' LIMIT 1`, [dom, userId]);
  if (!t || !t.access_token) throw new Error(`La tienda ${dom} no está conectada a ProfitCOD`);
  return t;
}
async function shopifyFetch(t, ruta, cuerpo) {
  const r = await fetch(`https://${t.shop_domain}/admin/api/${SHOPIFY_API}/${ruta}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": t.access_token },
    body: JSON.stringify(cuerpo), signal: AbortSignal.timeout(20000) });
  const txt = await r.text();
  let j = {}; try { j = JSON.parse(txt); } catch (_) {}
  if (!r.ok) {
    const e = typeof j.errors === "string" ? j.errors : j.error || Object.values(j.errors || {}).flat().join(", ");
    throw new Error(/fulfill/i.test(e) ? "el pedido ya está preparado o enviado y Shopify no deja cancelarlo" : `Shopify respondió ${r.status}${e ? ": " + e : ""}`);
  }
  return j;
}
async function accionShopify(envio, userId, b, i) {
  const hechas = JSON.parse(envio.acciones || "{}");
  if (hechas[i] && !String(hechas[i]).startsWith("⚠️")) return; // ya se hizo (el cliente puede pulsar varias veces)
  try {
    const t = await tiendaShopify(userId, envio.shop_domain, envio.clave);
    if (b.accion === "etiqueta") {
      const j = await shopifyFetch(t, "graphql.json", { query: "mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }",
        variables: { id: "gid://shopify/Order/" + envio.clave, tags: [b.etiqueta] } });
      const err = (j.errors && j.errors[0] && j.errors[0].message) || j.data?.tagsAdd?.userErrors?.[0]?.message;
      if (err) throw new Error(err);
      hechas[i] = `🏷️ Etiqueta "${b.etiqueta}" añadida en Shopify`;
    } else if (b.accion === "cancelar") {
      await shopifyFetch(t, `orders/${encodeURIComponent(envio.clave)}/cancel.json`, { reason: "customer", email: false, restock: true });
      hechas[i] = "❌ Pedido cancelado en Shopify";
    }
  } catch (e) {
    hechas[i] = "⚠️ " + (b.accion === "cancelar" ? "No se pudo cancelar: " : "No se pudo poner la etiqueta: ") + e.message;
    console.error("[whatbot] accion shopify:", e.message);
  }
  await db.run(`UPDATE wa_flujo_envios SET acciones = ? WHERE id = ?`, [JSON.stringify(hechas), envio.id]);
}
// Boton de un template enviado por un flujo (payload wbf_<envio>_<boton>)
async function botonDeFlujo(con, m) {
  const payload = m.button?.payload || m.interactive?.button_reply?.id || "";
  const x = /^wbf_(\d+)_(\d+)$/.exec(payload);
  if (!x) return null;
  const envio = await db.get(`SELECT * FROM wa_flujo_envios WHERE id = ? AND user_id = ?`, [Number(x[1]), con.user_id]);
  const f = envio && await db.get(`SELECT config FROM wa_flujos WHERE id = ?`, [envio.flujo_id]);
  if (!f) return null;
  const b = limpiarConfig(JSON.parse(f.config || "{}")).botones[x[2]];
  if (!b) return null;
  if (b.accion) await accionShopify(envio, con.user_id, b, x[2]);
  return { respuesta: b.respuesta ? await db.get(`SELECT * FROM wa_respuestas WHERE id = ? AND user_id = ?`, [b.respuesta, con.user_id]) : null };
}

async function responderAutomatico(con, cid, waId, m) {
  const boton = await botonDeFlujo(con, m); // la accion en Shopify se hace aunque el bot este en pausa
  const ct = await db.get(`SELECT bot_pausado FROM wa_contactos WHERE id = ?`, [cid]);
  if (ct && ct.bot_pausado) return;
  const resp = (boton && boton.respuesta) || await buscarRespuesta(con.user_id, m);
  if (!resp) return;
  const conCompleta = await db.get(`SELECT * FROM wa_conexiones WHERE id = ?`, [con.id]);
  await enviarBloques(conCompleta, cid, waId, resp);
}

async function procesarCambio(value) {
  const phoneId = value?.metadata?.phone_number_id;
  if (!phoneId) return;
  const con = await db.get(`SELECT id, user_id FROM wa_conexiones WHERE phone_number_id = ?`, [String(phoneId)]);
  if (!con) return;

  const nombres = {};
  for (const c of value.contacts || []) nombres[c.wa_id] = c.profile?.name || null;

  for (const m of value.messages || []) {
    const waId = m.from;
    const cid = await contactoDe(con, waId, nombres[waId]);
    const texto = textoDeMensaje(m);
    const at = m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : ahora();
    const ins = await db.get(
      `INSERT INTO wa_mensajes (user_id, conexion_id, contacto_id, direccion, tipo, texto, wamid, estado, created_at)
       VALUES (?, ?, ?, 'in', ?, ?, ?, 'recibido', ?) ON CONFLICT (wamid) DO NOTHING RETURNING id`,
      [con.user_id, con.id, cid, m.type || "text", texto, m.id, at]
    );
    if (!ins) continue; // repetido (Meta reintenta)
    await db.run(
      `UPDATE wa_contactos SET ultimo_entrante = ?, ultimo_at = ?, ultimo_texto = ?, ultimo_de = 'cliente', no_leidos = no_leidos + 1 WHERE id = ?`,
      [at, at, texto.slice(0, 300), cid]
    );
    try { await responderAutomatico(con, cid, waId, m); } catch (e) { console.error("[whatbot] respuesta automatica:", e.message); }
  }

  const ORDEN = { enviado: 1, sent: 1, delivered: 2, read: 3, failed: 4 };
  for (const s of value.statuses || []) {
    const e0 = s.errors && s.errors[0];
    const err = e0 ? `${e0.code}: ${e0.title || e0.message || ""}${e0.error_data && e0.error_data.details && e0.error_data.details !== e0.title ? " — " + e0.error_data.details : ""}` : null;
    const actual = await db.get(`SELECT id, estado FROM wa_mensajes WHERE wamid = ?`, [s.id]);
    if (!actual) continue;
    // No retroceder (a veces "delivered" llega despues de "read")
    if ((ORDEN[actual.estado] || 0) > (ORDEN[s.status] || 0) && s.status !== "failed") continue;
    await db.run(`UPDATE wa_mensajes SET estado = ?, error = COALESCE(?, error) WHERE id = ?`, [s.status, err, actual.id]);
  }
}

function webhookVerificar(req, res) {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === VERIFY_TOKEN) {
    return res.status(200).send(String(req.query["hub.challenge"] || ""));
  }
  res.sendStatus(403);
}

async function webhookRecibir(req, res) {
  if (!firmaValida(req)) return res.sendStatus(401);
  res.sendStatus(200); // responder rapido; Meta reintenta si tardamos
  try {
    // Comentarios y mensajes de Facebook / Instagram (seccion Comentarios)
    if (req.body?.object === "page" || req.body?.object === "instagram") return await require("./whatbot-social").procesarWebhook(req.body);
    await ensureTablas();
    for (const entry of req.body?.entry || []) {
      for (const ch of entry.changes || []) {
        if (ch.field === "messages") await procesarCambio(ch.value);
      }
    }
  } catch (e) {
    console.error("[whatbot] webhook:", e.message);
  }
}

// ---------------- API para el panel ----------------
const router = express.Router();

// Acceso: ver acceso() en whatbot-planes.js (admin y su apoyo siempre; clientes con plan de WhatBot)
router.use(async (req, res, next) => {
  const a = await require("./whatbot-planes").acceso(req.user).catch(() => ({ ok: false, motivo: "Error" }));
  if (a.ok) return next();
  res.status(a.abierto ? 402 : 403).json({ code: a.sin_plan ? "PLAN_WHATBOT" : undefined, error: a.motivo });
});

// Comentarios de Facebook / Instagram y Messenger
router.use("/social", require("./whatbot-social").router);

router.get("/config", (req, res) => {
  res.json({ configurado: !!(process.env.META_APP_ID && process.env.META_APP_SECRET), app_id: process.env.META_APP_ID || "", config_id: CONFIG_ID, version: VERSION });
});

router.post("/conectar", async (req, res) => {
  try {
    const id = await conectar(req.user.id, req.body || {});
    const c = await db.get(`SELECT last_error FROM wa_conexiones WHERE id = ?`, [id]);
    res.json({ ok: true, id, aviso: c?.last_error || null });
  } catch (e) {
    console.error("[whatbot] conectar:", e.message);
    res.status(400).json({ error: e.message });
  }
});

router.get("/conexiones", async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(
      `SELECT id, waba_id, phone_number_id, numero, nombre, estado, calidad, nombre_estado, coexistencia, last_error, created_at
       FROM wa_conexiones WHERE user_id = ? ORDER BY id`, [req.user.id]);
    res.json(filas);
  } catch (e) { res.status(500).json({ error: "Error cargando las conexiones" }); }
});

// Refresca nombre, calidad y estado desde Meta
router.post("/conexiones/:id/actualizar", async (req, res) => {
  try {
    await ensureTablas();
    const c = await db.get(`SELECT * FROM wa_conexiones WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!c) return res.status(404).json({ error: "No encontrado" });
    const info = await infoNumero(c.phone_number_id, descifrar(c.token_cifrado));
    await db.run(`UPDATE wa_conexiones SET numero = ?, nombre = ?, calidad = ?, nombre_estado = ?, last_error = NULL WHERE id = ?`,
      [info.display_phone_number || c.numero, info.verified_name || c.nombre, info.quality_rating || "", info.name_status || "", c.id]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.delete("/conexiones/:id", async (req, res) => {
  try {
    await ensureTablas();
    const c = await db.get(`SELECT * FROM wa_conexiones WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!c) return res.status(404).json({ error: "No encontrado" });
    // Dejar de recibir el webhook de esa cuenta (si falla, se borra igual)
    try { await graph("DELETE", `${c.waba_id}/subscribed_apps`, descifrar(c.token_cifrado)); } catch {}
    await db.run(`DELETE FROM wa_mensajes WHERE conexion_id = ?`, [c.id]);
    await db.run(`DELETE FROM wa_contactos WHERE conexion_id = ?`, [c.id]);
    await db.run(`DELETE FROM wa_conexiones WHERE id = ?`, [c.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/chats", async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(
      `SELECT ct.id, ct.wa_id, ct.nombre, ct.ultimo_entrante, ct.ultimo_at, ct.ultimo_texto, ct.ultimo_de, ct.no_leidos, ct.created_at, ct.bot_pausado, ct.conexion_id,
              cx.numero AS numero_negocio, cx.nombre AS nombre_negocio
       FROM wa_contactos ct JOIN wa_conexiones cx ON cx.id = ct.conexion_id
       WHERE ct.user_id = ? ORDER BY ct.ultimo_at DESC NULLS LAST LIMIT 500`, [req.user.id]);
    res.json(filas);
  } catch (e) { res.status(500).json({ error: "Error cargando los chats" }); }
});

// Buscador de la barra superior de WhatBot: chats por nombre o por parte del número
// La búsqueda ignora tildes: "maria" encuentra "María".
const CON_TILDE = "áéíóúàèìòùäëïöüâêîôûãõçÁÉÍÓÚÀÈÌÒÙÄËÏÖÜÂÊÎÔÛÃÕÇ";
const SIN_TILDE = "aeiouaeiouaeiouaeiouaocAEIOUAEIOUAEIOUAEIOUAOC";
const sinTildes = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
router.get("/chats/buscar", async (req, res) => {
  try {
    await ensureTablas();
    const q = String(req.query.q || "").trim().slice(0, 60);
    const digitos = soloDigitos(q);
    if (q.length < 2) return res.json([]);
    const filas = await db.all(
      `SELECT ct.id, ct.wa_id, ct.nombre, ct.ultimo_texto, ct.ultimo_at, ct.no_leidos
       FROM wa_contactos ct
       WHERE ct.user_id = ? AND (translate(ct.nombre, ?, ?) ILIKE ? OR (? <> '' AND ct.wa_id LIKE ?))
       ORDER BY ct.ultimo_at DESC NULLS LAST LIMIT 15`,
      [req.user.id, CON_TILDE, SIN_TILDE, "%" + sinTildes(q).replace(/[\\%_]/g, (c) => "\\" + c) + "%",
       digitos.length >= 3 ? digitos : "", "%" + digitos + "%"]);
    res.json(filas);
  } catch (e) { res.status(500).json({ error: "Error buscando chats" }); }
});

router.get("/chats/:id/mensajes", async (req, res) => {
  try {
    await ensureTablas();
    const ct = await db.get(`SELECT id FROM wa_contactos WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!ct) return res.status(404).json({ error: "No encontrado" });
    const filas = await db.all(
      `SELECT id, direccion, tipo, texto, estado, error, por, created_at FROM wa_mensajes WHERE contacto_id = ? ORDER BY id DESC LIMIT 300`, [ct.id]);
    await db.run(`UPDATE wa_contactos SET no_leidos = 0 WHERE id = ?`, [ct.id]);
    res.json(filas.reverse());
  } catch (e) { res.status(500).json({ error: "Error cargando los mensajes" }); }
});

// Envios ya hechos (uid del navegador): si llega repetido no se manda otra vez a Meta
const enviosRecientes = new Map();
router.post("/chats/:id/enviar", async (req, res) => {
  const uid = String(req.body?.uid || "").slice(0, 40);
  if (uid) {
    const ahoraMs = Date.now();
    for (const [k, t] of enviosRecientes) if (ahoraMs - t > 10 * 60 * 1000) enviosRecientes.delete(k);
    const clave = req.user.id + ":" + uid;
    if (enviosRecientes.has(clave)) return res.json({ ok: true, repetido: true });
    enviosRecientes.set(clave, ahoraMs);
  }
  try {
    await ensureTablas();
    const texto = String(req.body?.texto || "").trim();
    if (!texto) return res.status(400).json({ error: "Escribe un mensaje" });
    if (texto.length > 4096) return res.status(400).json({ error: "El mensaje es demasiado largo (máx. 4096)" });
    const ct = await db.get(
      `SELECT ct.*, cx.phone_number_id, cx.token_cifrado FROM wa_contactos ct JOIN wa_conexiones cx ON cx.id = ct.conexion_id
       WHERE ct.id = ? AND ct.user_id = ?`, [req.params.id, req.user.id]);
    if (!ct) return res.status(404).json({ error: "No encontrado" });
    // Fuera de la ventana de 24 h Meta solo deja enviar templates aprobados
    if (!ct.ultimo_entrante || Date.now() - new Date(ct.ultimo_entrante).getTime() > 24 * 3600 * 1000) {
      return res.status(400).json({ error: "Han pasado más de 24 h desde el último mensaje del cliente: solo puedes escribirle con un template aprobado." });
    }
    const r = await graph("POST", `${ct.phone_number_id}/messages`, descifrar(ct.token_cifrado), {
      messaging_product: "whatsapp", recipient_type: "individual", to: ct.wa_id, type: "text", text: { body: texto, preview_url: true },
    });
    const wamid = r.messages && r.messages[0] && r.messages[0].id;
    const at = ahora();
    const por = req.user.email || "Admin";
    const m = await db.get(
      `INSERT INTO wa_mensajes (user_id, conexion_id, contacto_id, direccion, tipo, texto, wamid, estado, por, created_at)
       VALUES (?, ?, ?, 'out', 'text', ?, ?, 'enviado', ?, ?) RETURNING id`,
      [req.user.id, ct.conexion_id, ct.id, texto, wamid || null, por, at]);
    await db.run(`UPDATE wa_contactos SET ultimo_at = ?, ultimo_texto = ?, ultimo_de = 'agente' WHERE id = ?`, [at, texto.slice(0, 300), ct.id]);
    res.json({ ok: true, id: m.id });
  } catch (e) {
    console.error("[whatbot] enviar:", e.message);
    res.status(400).json({ error: e.message });
  }
});

// ---------------- API: respuestas automaticas ----------------
function limpiarBloques(lista) {
  const TIPOS = ["texto", "imagen", "audio", "documento"];
  return (Array.isArray(lista) ? lista : []).slice(0, 10)
    .filter((b) => b && TIPOS.includes(b.tipo))
    .map((b) => ({ tipo: b.tipo, texto: String(b.texto || "").slice(0, 4096), media: b.media ? String(b.media).replace(/[^a-f0-9]/gi, "").slice(0, 64) : null, nombre: b.nombre ? String(b.nombre).slice(0, 200) : null }));
}

router.get("/respuestas", async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(`SELECT id, titulo, palabras, bloques, created_at, updated_at FROM wa_respuestas WHERE user_id = ? ORDER BY id DESC`, [req.user.id]);
    res.json(filas.map((r) => ({ ...r, bloques: JSON.parse(r.bloques || "[]") })));
  } catch (e) { res.status(500).json({ error: "Error cargando las respuestas" }); }
});

async function guardarRespuesta(req, res, id) {
  try {
    await ensureTablas();
    const titulo = String(req.body?.titulo || "").trim().slice(0, 200);
    if (!titulo) return res.status(400).json({ error: "Pon un título" });
    const bloques = limpiarBloques(req.body?.bloques);
    if (!bloques.filter(valido).length) return res.status(400).json({ error: "Añade al menos un mensaje de respuesta (con texto o archivo)" });
    const palabras = String(req.body?.palabras || "").slice(0, 1000);
    const at = ahora();
    if (id) {
      const r = await db.get(`UPDATE wa_respuestas SET titulo = ?, palabras = ?, bloques = ?, updated_at = ? WHERE id = ? AND user_id = ? RETURNING id`,
        [titulo, palabras, JSON.stringify(bloques), at, id, req.user.id]);
      if (!r) return res.status(404).json({ error: "No encontrada" });
      return res.json({ ok: true, id: r.id });
    }
    const r = await db.get(`INSERT INTO wa_respuestas (user_id, titulo, palabras, bloques, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      [req.user.id, titulo, palabras, JSON.stringify(bloques), at, at]);
    res.json({ ok: true, id: r.id });
  } catch (e) { res.status(500).json({ error: "Error guardando la respuesta" }); }
}
router.post("/respuestas", (req, res) => guardarRespuesta(req, res, null));
router.put("/respuestas/:id", (req, res) => guardarRespuesta(req, res, Number(req.params.id)));

router.post("/respuestas/:id/duplicar", async (req, res) => {
  try {
    await ensureTablas();
    const r = await db.get(`SELECT * FROM wa_respuestas WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!r) return res.status(404).json({ error: "No encontrada" });
    const at = ahora();
    const n = await db.get(`INSERT INTO wa_respuestas (user_id, titulo, palabras, bloques, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      [req.user.id, (r.titulo + " (copia)").slice(0, 200), "", r.bloques, at, at]);
    res.json({ ok: true, id: n.id });
  } catch (e) { res.status(500).json({ error: "Error duplicando" }); }
});

router.delete("/respuestas/:id", async (req, res) => {
  try {
    await ensureTablas();
    await db.run(`DELETE FROM wa_respuestas WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error eliminando" }); }
});

// Subir un archivo para una respuesta (base64). Limites de WhatsApp: imagen 5 MB, audio 16 MB, documento 100 MB;
// aqui maximo 8 MB por archivo.
router.post("/media", async (req, res) => {
  try {
    await ensureTablas();
    const { nombre, mime, base64 } = req.body || {};
    if (!base64) return res.status(400).json({ error: "Falta el archivo" });
    const datos = String(base64).replace(/^data:[^,]*,/, "");
    const bytes = Math.floor(datos.length * 3 / 4);
    if (bytes > 8 * 1024 * 1024) return res.status(400).json({ error: "El archivo es demasiado grande (máximo 8 MB)" });
    const token = crypto.randomBytes(24).toString("hex");
    await db.run(`INSERT INTO wa_media (user_id, token, nombre, mime, datos, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, token, String(nombre || "archivo").slice(0, 200), String(mime || "application/octet-stream").slice(0, 100), datos, ahora()]);
    res.json({ ok: true, token, url: `${URL_PUBLICA}/api/whatsapp/media/${token}` });
  } catch (e) { res.status(500).json({ error: "Error subiendo el archivo" }); }
});

// Pausar / reanudar las respuestas automaticas para un cliente
router.post("/chats/:id/bot", async (req, res) => {
  try {
    await ensureTablas();
    const r = await db.get(`UPDATE wa_contactos SET bot_pausado = ? WHERE id = ? AND user_id = ? RETURNING id`, [!!req.body?.pausado, req.params.id, req.user.id]);
    if (!r) return res.status(404).json({ error: "No encontrado" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error" }); }
});

// ---------------- Templates y nuevo chat ----------------
// Texto visible de un template (cuerpo); los que llevan variables {{1}} aun no se pueden enviar desde aqui
function cuerpoTemplate(t) {
  const b = (t.components || []).find((x) => x.type === "BODY");
  return b ? b.text || "" : "";
}
function tieneVariables(t) {
  return (t.components || []).some((x) => /\{\{\s*[\w.]+\s*\}\}/.test(x.text || "") || (x.type === "HEADER" && x.format && x.format !== "TEXT"));
}

router.get("/plantillas", async (req, res) => {
  try {
    await ensureTablas();
    const cons = await db.all(`SELECT id, waba_id, numero, nombre, token_cifrado FROM wa_conexiones WHERE user_id = ? ORDER BY id`, [req.user.id]);
    const out = [];
    for (const c of cons) {
      try {
        const r = await graph("GET", `${c.waba_id}/message_templates?fields=name,language,status,category,components&limit=200`, descifrar(c.token_cifrado));
        for (const t of r.data || []) {
          if (t.status !== "APPROVED") continue;
          out.push({ conexion_id: c.id, numero: c.numero, nombre: t.name, idioma: t.language, categoria: t.category, texto: cuerpoTemplate(t), variables: tieneVariables(t) });
        }
      } catch (e) { console.error("[whatbot] plantillas:", e.message); }
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: "Error cargando los templates" }); }
});

// Empezar un chat con un numero que aun no ha escrito: Meta exige un template aprobado
router.post("/nuevo-chat", async (req, res) => {
  try {
    await ensureTablas();
    const { conexion_id, telefono, plantilla, idioma, texto } = req.body || {};
    const waId = soloDigitos(telefono);
    if (waId.length < 8 || waId.length > 15) return res.status(400).json({ error: "Escribe el número completo con el prefijo del país (por ejemplo +34 600 000 000)" });
    if (!plantilla || !idioma) return res.status(400).json({ error: "Elige un template" });
    const con = await db.get(`SELECT * FROM wa_conexiones WHERE id = ? AND user_id = ?`, [conexion_id, req.user.id]);
    if (!con) return res.status(404).json({ error: "Número de WhatsApp no encontrado" });
    try { await permitirChatNuevo(con, waId); } catch (e) { return res.status(e.status || 402).json({ error: e.message }); }
    const r = await graph("POST", `${con.phone_number_id}/messages`, descifrar(con.token_cifrado), {
      messaging_product: "whatsapp", to: waId, type: "template", template: { name: plantilla, language: { code: idioma } },
    });
    const wamid = r.messages && r.messages[0] && r.messages[0].id;
    const realWa = (r.contacts && r.contacts[0] && r.contacts[0].wa_id) || waId;
    const cid = await contactoDe(con, realWa, null);
    const at = ahora();
    const cuerpo = String(texto || "").trim() || `[Template: ${plantilla}]`;
    await db.run(
      `INSERT INTO wa_mensajes (user_id, conexion_id, contacto_id, direccion, tipo, texto, wamid, estado, por, created_at)
       VALUES (?, ?, ?, 'out', 'template', ?, ?, 'enviado', ?, ?)`,
      [req.user.id, con.id, cid, cuerpo, wamid || null, req.user.email || "Admin", at]);
    await db.run(`UPDATE wa_contactos SET ultimo_at = ?, ultimo_texto = ?, ultimo_de = 'agente' WHERE id = ?`, [at, cuerpo.slice(0, 300), cid]);
    res.json({ ok: true, contacto_id: cid });
  } catch (e) {
    console.error("[whatbot] nuevo-chat:", e.message);
    res.status(400).json({ error: e.message });
  }
});

// ---------------- Templates (sincronizados con Meta) ----------------
const RE_VAR = /\{\{\s*([^{}]*?)\s*\}\}/g;
const nombresVars = (s) => [...String(s || "").matchAll(RE_VAR)].map((m) => m[1]);
// Ejemplos que Meta pide al crear un template con variables
const EJEMPLOS_VAR = { nombre: "María", pedido: "#1001", total: "49,90 €", productos: "Camiseta azul x1", direccion: "Calle Mayor 1",
  ciudad: "Madrid", cp: "28001", telefono: "+34 600 000 000", seguimiento: "1234567890", tienda: "Mi Tienda" };

// Ejemplo por el nombre de la variable (#precio1#, #direccion21#…), como los de BotSailor
const PISTAS_EJ = [[/product|articulo/, "Camiseta azul x1"], [/direccion2|address2|piso/, "2º B"], [/direcc|address|calle/, "Calle Mayor 1"],
  [/telef|phone|movil/, "+34 600 000 000"], [/seguim|tracking/, "1234567890"], [/ciudad|city|localidad/, "Madrid"], [/zip|^cp|postal/, "28001"],
  [/provincia|province/, "Madrid"], [/total|precio|price|importe/, "49,90"], [/pedido|order/, "#1001"], [/tienda|shop|store/, "Mi Tienda"], [/nombre|name|cliente/, "María"]];
const ejemploVar = (v) => EJEMPLOS_VAR[v] || (PISTAS_EJ.find((p) => p[0].test(v)) || [])[1] || "ejemplo";
const aLlaves = (t) => String(t || "").replace(/#([a-zA-Z][a-zA-Z0-9_]*)#/g, (m, v) => "{{" + v.toLowerCase() + "}}");

async function conexionDe(userId, id) {
  const c = await db.get(`SELECT * FROM wa_conexiones WHERE id = ? AND user_id = ?`, [id, userId]);
  if (!c) { const e = new Error("Número de WhatsApp no encontrado"); e.status = 404; throw e; }
  return c;
}

// Sube un archivo a Meta (subida reanudable) y devuelve el "handle" que exige el ejemplo de cabecera
async function subirHandle(token, buffer, mime, nombre) {
  const appId = process.env.META_APP_ID || "";
  const u = new URL(`${API}/${appId}/uploads`);
  u.searchParams.set("file_name", nombre || "archivo");
  u.searchParams.set("file_length", String(buffer.length));
  u.searchParams.set("file_type", mime || "application/octet-stream");
  const r1 = await fetch(u, { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
  const j1 = await r1.json().catch(() => ({}));
  if (!j1.id) throw new Error((j1.error && j1.error.message) || "Meta no aceptó el archivo de la cabecera");
  const r2 = await fetch(`${API}/${j1.id}`, { method: "POST", headers: { Authorization: `OAuth ${token}`, file_offset: "0" }, body: buffer, signal: AbortSignal.timeout(60000) });
  const j2 = await r2.json().catch(() => ({}));
  if (!j2.h) throw new Error((j2.error && j2.error.message) || "Meta no aceptó el archivo de la cabecera");
  return j2.h;
}

const FORMATOS = ["NONE", "TEXT", "IMAGE", "VIDEO", "DOCUMENT"];
// Convierte lo que manda el editor en los "components" de Meta (con variables por nombre: {{nombre}})
async function componentesDesde(userId, token, d, original) {
  const err = (m) => { const e = new Error(m); e.status = 400; throw e; };
  const comps = [];
  const h = d.cabecera || {};
  const fmt = FORMATOS.includes(h.formato) ? h.formato : "NONE";
  if (fmt === "TEXT") {
    const t = String(h.texto || "").trim();
    if (!t) err("Escribe el texto de la cabecera o quita la cabecera");
    if (t.length > 60) err("La cabecera admite como máximo 60 caracteres");
    if (nombresVars(t).length) err("La cabecera no puede llevar variables");
    comps.push({ type: "HEADER", format: "TEXT", text: t });
  } else if (fmt !== "NONE") {
    let handle;
    if (h.media) {
      const m = await db.get(`SELECT nombre, mime, datos FROM wa_media WHERE token = ? AND (user_id = ? OR token IN (SELECT media FROM wa_modelos WHERE media IS NOT NULL))`, [h.media, userId]);
      if (!m) err("No se encontró el archivo de la cabecera; vuelve a subirlo");
      handle = await subirHandle(token, Buffer.from(m.datos, "base64"), m.mime, m.nombre);
    } else {
      // Editando sin cambiar el archivo: Meta exige el ejemplo otra vez, se reutiliza el que ya tenia
      const prev = (original?.components || []).find((x) => x.type === "HEADER" && x.format === fmt);
      const url = prev?.example?.header_handle?.[0];
      if (!url) err("Sube el archivo de la cabecera");
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) err("No se pudo reutilizar el archivo anterior; vuelve a subirlo");
      handle = await subirHandle(token, Buffer.from(await r.arrayBuffer()), r.headers.get("content-type") || "", "cabecera");
    }
    comps.push({ type: "HEADER", format: fmt, example: { header_handle: [handle] } });
  }

  const cuerpo = aLlaves(d.cuerpo).trim();
  if (!cuerpo) err("Escribe el mensaje");
  if (cuerpo.length > 1024) err("El mensaje admite como máximo 1024 caracteres");
  const vars = nombresVars(cuerpo);
  const posicional = vars.length > 0 && vars.every((v) => /^\d+$/.test(v));
  if (!posicional) for (const v of vars) if (!/^[a-z][a-z0-9_]*$/.test(v)) err(`La variable {{${v}}} no es válida: usa minúsculas, números y guion bajo`);
  if (/^\{\{[^{}]*\}\}/.test(cuerpo) || /\{\{[^{}]*\}\}\s*$/.test(cuerpo)) err("Meta no permite que el mensaje empiece o termine con una variable: añade texto antes y después");
  const body = { type: "BODY", text: cuerpo };
  const unicas = [...new Set(vars)];
  if (posicional) {
    // Templates antiguos con {{1}}, {{2}}…: Meta exige que vayan seguidas desde el 1
    const nums = unicas.map(Number).sort((x, y) => x - y);
    if (nums.some((n, i) => n !== i + 1)) err("Las variables numeradas deben ir seguidas: {{1}}, {{2}}, {{3}}…");
    body.example = { body_text: [nums.map((n) => "ejemplo " + n)] };
  } else if (unicas.length) body.example = { body_text_named_params: unicas.map((v) => ({ param_name: v, example: ejemploVar(v) })) };
  comps.push(body);

  const pie = String(d.pie || "").trim();
  if (pie) {
    if (pie.length > 60) err("El pie admite como máximo 60 caracteres");
    if (nombresVars(pie).length) err("El pie no puede llevar variables");
    comps.push({ type: "FOOTER", text: pie });
  }

  const botones = [];
  let nUrl = 0, nTel = 0;
  for (const b of Array.isArray(d.botones) ? d.botones : []) {
    const texto = String(b.texto || "").trim();
    if (!texto) err("Hay un botón sin texto");
    if (texto.length > 25) err(`El botón "${texto}" supera los 25 caracteres`);
    if (b.tipo === "respuesta") botones.push({ type: "QUICK_REPLY", text: texto });
    else if (b.tipo === "url") {
      const url = String(b.url || "").trim();
      if (!/^https?:\/\/\S+$/i.test(url) || url.includes("{{")) err(`El botón "${texto}" necesita un enlace válido (https://…)`);
      if (++nUrl > 2) err("Máximo 2 botones de enlace");
      botones.push({ type: "URL", text: texto, url });
    } else if (b.tipo === "telefono") {
      const tel = soloDigitos(b.telefono);
      if (tel.length < 8) err(`El botón "${texto}" necesita un teléfono con prefijo del país`);
      if (++nTel > 1) err("Máximo 1 botón de llamada");
      botones.push({ type: "PHONE_NUMBER", text: texto, phone_number: "+" + tel });
    }
  }
  if (botones.length > 10) err("Máximo 10 botones");
  if (botones.length) comps.push({ type: "BUTTONS", buttons: botones });
  return { comps, nombrados: unicas.length > 0 && !posicional };
}

router.get("/templates", async (req, res) => {
  try {
    await ensureTablas();
    const cons = await db.all(`SELECT id, waba_id, numero, nombre, token_cifrado FROM wa_conexiones WHERE user_id = ? ORDER BY id`, [req.user.id]);
    const out = [], errores = [];
    for (const c of cons) {
      try {
        let ruta = `${c.waba_id}/message_templates?fields=id,name,language,status,category,components,rejected_reason,parameter_format&limit=100`;
        for (let pag = 0; ruta && pag < 10; pag++) {
          const r = await graph("GET", ruta, descifrar(c.token_cifrado));
          for (const t of r.data || []) out.push({ ...t, conexion_id: c.id, numero: c.numero });
          const sig = r.paging && r.paging.next;
          ruta = sig ? sig.slice(sig.indexOf(`${c.waba_id}/`)) : null;
        }
      } catch (e) { errores.push(`${c.numero}: ${e.message}`); }
    }
    const info = await db.all(`SELECT conexion_id, nombre, idioma, tipo FROM wa_plantillas_info WHERE user_id = ?`, [req.user.id]);
    const tipoDe = new Map(info.map((i) => [`${i.conexion_id}|${i.nombre}|${i.idioma}`, i.tipo]));
    for (const t of out) t.tipo = tipoDe.get(`${t.conexion_id}|${t.name}|${t.language}`) || "automatico";
    res.json({ templates: out, conexiones: cons.map((c) => ({ id: c.id, numero: c.numero, nombre: c.nombre })), errores });
  } catch (e) { res.status(500).json({ error: "Error cargando los templates" }); }
});

router.post("/templates", async (req, res) => {
  try {
    await ensureTablas();
    const d = req.body || {};
    const con = await conexionDe(req.user.id, d.conexion_id);
    const token = descifrar(con.token_cifrado);
    const nombre = String(d.nombre || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!nombre) return res.status(400).json({ error: "Ponle un nombre al template" });
    if (nombre.length > 512) return res.status(400).json({ error: "El nombre es demasiado largo" });
    const categoria = ["MARKETING", "UTILITY"].includes(d.categoria) ? d.categoria : "MARKETING";
    const idioma = String(d.idioma || "es").replace(/[^A-Za-z_]/g, "") || "es";
    const { comps, nombrados } = await componentesDesde(req.user.id, token, d, null);
    const cuerpo = { name: nombre, language: idioma, category: categoria, components: comps };
    if (nombrados) cuerpo.parameter_format = "NAMED";
    const r = await graph("POST", `${con.waba_id}/message_templates`, token, cuerpo);
    await guardarInfo(req.user.id, con.id, nombre, idioma, { tipo: d.tipo === "respuesta" ? "respuesta" : "automatico", media: d.cabecera?.media || null });
    res.json({ ok: true, id: r.id, estado: r.status, nombre });
  } catch (e) {
    console.error("[whatbot] crear template:", e.message);
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Editar: Meta solo deja cambiar el contenido (no el nombre ni el idioma) y limita las ediciones de los aprobados
router.put("/templates/:tid", async (req, res) => {
  try {
    await ensureTablas();
    const d = req.body || {};
    const con = await conexionDe(req.user.id, d.conexion_id);
    const token = descifrar(con.token_cifrado);
    const tid = soloDigitos(req.params.tid);
    const original = await graph("GET", `${tid}?fields=id,name,language,status,category,components`, token);
    if (!d.idioma) d.idioma = original.language;
    const { comps, nombrados } = await componentesDesde(req.user.id, token, d, original);
    const cuerpo = { components: comps };
    if (nombrados) cuerpo.parameter_format = "NAMED";
    if (["MARKETING", "UTILITY"].includes(d.categoria) && d.categoria !== original.category) cuerpo.category = d.categoria;
    await graph("POST", tid, token, cuerpo);
    if (original.name && d.idioma) await guardarInfo(req.user.id, con.id, original.name, d.idioma, { media: d.cabecera?.media || undefined });
    res.json({ ok: true });
  } catch (e) {
    console.error("[whatbot] editar template:", e.message);
    res.status(e.status || 400).json({ error: e.message });
  }
});

router.delete("/templates/:tid", async (req, res) => {
  try {
    await ensureTablas();
    const con = await conexionDe(req.user.id, req.query.conexion_id);
    const nombre = String(req.query.nombre || "").replace(/[^a-z0-9_]/g, "");
    if (!nombre) return res.status(400).json({ error: "Falta el nombre del template" });
    await graph("DELETE", `${con.waba_id}/message_templates?name=${nombre}&hsm_id=${soloDigitos(req.params.tid)}`, descifrar(con.token_cifrado));
    await db.run(`DELETE FROM wa_plantillas_info WHERE conexion_id = ? AND nombre = ?`, [con.id, nombre]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});


async function guardarInfo(userId, conexionId, nombre, idioma, { tipo, media }) {
  await db.run(
    `INSERT INTO wa_plantillas_info (user_id, conexion_id, nombre, idioma, tipo, media) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (conexion_id, nombre, idioma) DO UPDATE SET
       tipo = COALESCE(EXCLUDED.tipo, wa_plantillas_info.tipo), media = COALESCE(EXCLUDED.media, wa_plantillas_info.media)`,
    [userId, conexionId, nombre, idioma, tipo || null, media || null]);
}

// Mover un template entre "Templates automaticos" y "Templates respuestas" (solo en ProfitCOD; en Meta es el mismo)
router.post("/templates/tipo", async (req, res) => {
  try {
    await ensureTablas();
    const { conexion_id, nombre, idioma, tipo } = req.body || {};
    const con = await conexionDe(req.user.id, conexion_id);
    await guardarInfo(req.user.id, con.id, String(nombre || ""), String(idioma || ""), { tipo: tipo === "respuesta" ? "respuesta" : "automatico" });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// Template de Meta por nombre e idioma (cache 5 min: los flujos envian muchos seguidos)
const cacheTemplates = new Map();
async function templateDe(con, token, nombre, idioma) {
  const clave = `${con.id}|${nombre}|${idioma}`;
  const c = cacheTemplates.get(clave);
  if (c && Date.now() - c.at < 5 * 60000) return c.t;
  const lista = await graph("GET", `${con.waba_id}/message_templates?name=${encodeURIComponent(String(nombre || ""))}&fields=name,language,status,components,parameter_format&limit=50`, token);
  const t = (lista.data || []).find((x) => x.name === nombre && x.language === idioma) || null;
  if (t && t.status === "APPROVED") cacheTemplates.set(clave, { t, at: Date.now() });
  return t;
}

// Envia un template aprobado a un contacto y lo deja en el chat.
// valores: { variable: texto }. payloads: { indice del boton: payload que nos devuelve Meta al pulsarlo }.
async function enviarTemplate(con, ct, nombre, idioma, valores, { por, payloads, relleno } = {}) {
  const err = (m, s = 400) => { const e = new Error(m); e.status = s; return e; };
  const token = descifrar(con.token_cifrado);
  const t = await templateDe(con, token, nombre, idioma);
  if (!t) throw err("Ese template ya no existe en Meta", 404);
  if (t.status !== "APPROVED") throw err("Ese template aún no está aprobado por Meta");
  valores = valores || {};

  const comps = [];
  const H = (t.components || []).find((x) => x.type === "HEADER");
  if (H && ["IMAGE", "VIDEO", "DOCUMENT"].includes(H.format)) {
    const info = await db.get(`SELECT media FROM wa_plantillas_info WHERE conexion_id = ? AND nombre = ? AND idioma = ?`, [con.id, t.name, t.language]);
    const link = info?.media ? `${URL_PUBLICA}/api/whatsapp/media/${info.media}` : H.example?.header_handle?.[0];
    if (!link) throw err("No se encontró el archivo de la cabecera de este template");
    const k = H.format.toLowerCase();
    comps.push({ type: "header", parameters: [{ type: k, [k]: { link } }] });
  }
  const B = (t.components || []).find((x) => x.type === "BODY");
  let texto = B ? B.text || "" : "";
  const vars = [...new Set(nombresVars(texto))];
  if (vars.length) {
    const val = (v) => String(valores[v] ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim() || relleno || "";
    const falta = vars.filter((v) => !val(v));
    if (falta.length) throw err("Rellena: " + falta.map((v) => "{{" + v + "}}").join(", "));
    const posicional = vars.every((v) => /^\d+$/.test(v));
    const orden = posicional ? vars.map(Number).sort((a, b) => a - b).map(String) : vars;
    comps.push({ type: "body", parameters: orden.map((v) => posicional
      ? { type: "text", text: val(v).slice(0, 1000) }
      : { type: "text", parameter_name: v, text: val(v).slice(0, 1000) }) });
    texto = texto.replace(RE_VAR, (m, v) => val(v) || m);
  }
  // Botones de respuesta rapida: el payload dice que hacer al pulsarlo (wbr_<respuesta> o wbf_<envio>_<boton>)
  const BT = (t.components || []).find((x) => x.type === "BUTTONS");
  (BT?.buttons || []).forEach((b, i) => {
    const payload = payloads && payloads[i];
    if (b.type === "QUICK_REPLY" && payload) comps.push({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload }] });
  });

  const cuerpo = { messaging_product: "whatsapp", to: ct.wa_id, type: "template", template: { name: t.name, language: { code: t.language } } };
  if (comps.length) cuerpo.template.components = comps;
  const r = await graph("POST", `${con.phone_number_id}/messages`, token, cuerpo);
  const wamid = (r.messages && r.messages[0] && r.messages[0].id) || null;
  const at = ahora();
  const visible = texto.trim() || `[Template: ${t.name}]`;
  await db.run(
    `INSERT INTO wa_mensajes (user_id, conexion_id, contacto_id, direccion, tipo, texto, wamid, estado, por, created_at)
     VALUES (?, ?, ?, 'out', 'template', ?, ?, 'enviado', ?, ?)`,
    [con.user_id, con.id, ct.id, visible, wamid, por || "Admin", at]);
  await db.run(`UPDATE wa_contactos SET ultimo_at = ?, ultimo_texto = ?, ultimo_de = ? WHERE id = ?`, [at, visible.slice(0, 300), por && por.startsWith("⚡") ? "bot" : "agente", ct.id]);
  return { wamid, texto: visible };
}

// Enviar un template aprobado dentro de un chat (sirve aunque hayan pasado las 24 h)
router.post("/chats/:id/template", async (req, res) => {
  try {
    await ensureTablas();
    const ct = await db.get(`SELECT * FROM wa_contactos WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!ct) return res.status(404).json({ error: "Chat no encontrado" });
    const con = await conexionDe(req.user.id, ct.conexion_id);
    const { nombre, idioma } = req.body || {};
    // Desde el chat solo se mandan "Templates respuestas"; los automáticos usan datos del pedido de Shopify
    const info = await db.get(`SELECT tipo FROM wa_plantillas_info WHERE conexion_id = ? AND nombre = ? AND idioma = ?`, [con.id, String(nombre || ""), String(idioma || "")]);
    if (!info || info.tipo !== "respuesta") return res.status(400).json({ error: "Desde el chat solo se pueden enviar Templates respuestas" });
    await enviarTemplate(con, ct, String(nombre || ""), String(idioma || ""), (req.body && req.body.valores) || {}, { por: req.user.email || "Admin" });
    res.json({ ok: true });
  } catch (e) {
    console.error("[whatbot] enviar template:", e.message);
    res.status(e.status || 400).json({ error: e.message });
  }
});

// ---------------- Plantillas predeterminadas (las crea el admin, las ven todos) ----------------
router.get("/modelos", async (req, res) => {
  try {
    await ensureTablas();
    const filas = await db.all(`SELECT id, titulo, datos, media FROM wa_modelos ORDER BY titulo`);
    res.json(filas.map((f) => ({ id: f.id, titulo: f.titulo, datos: JSON.parse(f.datos || "{}") })));
  } catch (e) { res.status(500).json({ error: "Error cargando las plantillas predeterminadas" }); }
});

router.post("/modelos", async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ error: "Solo el administrador" });
    await ensureTablas();
    const { titulo, datos } = req.body || {};
    const t = String(titulo || "").trim().slice(0, 120);
    if (!t) return res.status(400).json({ error: "Ponle un título" });
    if (!datos || !String(datos.cuerpo || "").trim()) return res.status(400).json({ error: "La plantilla necesita un mensaje" });
    const limpio = {
      nombre: String(datos.nombre || "").slice(0, 500), idioma: String(datos.idioma || "es").slice(0, 10),
      categoria: datos.categoria === "UTILITY" ? "UTILITY" : "MARKETING",
      cabecera: { formato: FORMATOS.includes(datos.cabecera?.formato) ? datos.cabecera.formato : "NONE", texto: String(datos.cabecera?.texto || "").slice(0, 60), media: datos.cabecera?.media || null },
      cuerpo: String(datos.cuerpo).slice(0, 1024), pie: String(datos.pie || "").slice(0, 60),
      botones: (Array.isArray(datos.botones) ? datos.botones : []).slice(0, 10).map((b) => ({ tipo: b.tipo, texto: String(b.texto || "").slice(0, 25), url: b.url || "", telefono: b.telefono || "" })),
    };
    const r = await db.get(`INSERT INTO wa_modelos (titulo, datos, media, created_at) VALUES (?, ?, ?, ?) RETURNING id`, [t, JSON.stringify(limpio), limpio.cabecera.media, ahora()]);
    res.json({ ok: true, id: r.id });
  } catch (e) { res.status(500).json({ error: "Error guardando la plantilla" }); }
});

router.delete("/modelos/:id", async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ error: "Solo el administrador" });
    await ensureTablas();
    await db.run(`DELETE FROM wa_modelos WHERE id = ?`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error" }); }
});

// ---------------- Webhook de Shopify (flujos) ----------------
// Cada flujo tiene un enlace secreto (/api/whatsapp/flujo/<token>) que se pega en
// Shopify > Configuracion > Notificaciones > Webhooks. Cuando Shopify manda el pedido:
// se guarda como muestra (para asignar los campos), se comprueban las condiciones y
// se pone en cola para enviar el template pasados X minutos.
const PREFIJOS = { ES: "34", PT: "351", IT: "39", FR: "33", DE: "49", GB: "44", IE: "353", BE: "32", NL: "31", AT: "43", CH: "41", PL: "48",
  RO: "40", GR: "30", VE: "58", MX: "52", CO: "57", AR: "54", CL: "56", PE: "51", EC: "593", US: "1", CA: "1", DO: "1", PR: "1", BR: "55",
  UY: "598", PY: "595", BO: "591", CR: "506", PA: "507", GT: "502", HN: "504", SV: "503", NI: "505", MA: "212" };
const TELEFONOS_PEDIDO = ["shipping_address>phone", "billing_address>phone", "customer>phone", "phone", "customer>default_address>phone"];
const OPERADORES = ["igual", "distinto", "contiene", "no_contiene", "empieza", "vacio", "no_vacio", "mayor", "menor"];
const FORMATEADORES = ["", "lista"];

// "billing_address>phone", "line_items>0>name" o "line_items>*>name" (todos, separados por comas)
function leerRuta(obj, ruta) {
  const partes = String(ruta || "").split(">").map((s) => s.trim()).filter(Boolean);
  if (!partes.length) return undefined;
  let actuales = [obj], varios = false;
  for (const p of partes) {
    const sig = [];
    for (const a of actuales) {
      if (a == null || typeof a !== "object") continue;
      if (p === "*") { if (Array.isArray(a)) { varios = true; sig.push(...a); } }
      else sig.push(a[p]);
    }
    actuales = sig;
  }
  return varios ? actuales.filter((v) => v != null && v !== "") : actuales[0];
}

// lista = "concat-list-items": junta un dato (campo) de cada elemento de la lista con un separador
function aTexto(v, formato, { campo, sep } = {}) {
  if (v == null) return "";
  let s;
  if (formato === "lista" && Array.isArray(v)) {
    const k = campo || "name";
    s = v.map((x) => (x && typeof x === "object" ? x[k] ?? (k === "name" ? x.title : undefined) : x)).filter((x) => x != null && x !== "" && typeof x !== "object").join(sep || ", ");
  } else if (Array.isArray(v)) s = v.map((x) => (x && typeof x === "object" ? x.name || x.title || "" : String(x))).filter(Boolean).join(", ");
  else if (typeof v === "object") s = "";
  else s = String(v);
  return s.trim();
}

// Sin prefijo: el del pais del pedido (si no hay pais, España)
function telefonoDe(raw, p) {
  const s = String(raw || "").trim();
  let d = soloDigitos(s);
  if (d.length < 6) return "";
  if (s.startsWith("+")) return d;
  if (d.startsWith("00")) return d.slice(2);
  const pais = String(p?.shipping_address?.country_code || p?.billing_address?.country_code || "").toUpperCase();
  const pre = PREFIJOS[pais] || "34";
  if (d.startsWith(pre) && d.length >= pre.length + 9) return d; // ya trae el prefijo sin "+"
  return pre + d.replace(/^0+/, "");
}

function telefonoFlujo(p, cfg) {
  const m = cfg.telefono || {};
  for (const ruta of [m.ruta, ...TELEFONOS_PEDIDO]) {
    if (!ruta) continue;
    const t = telefonoDe(aTexto(leerRuta(p, ruta)), p);
    if (t) return t;
  }
  return "";
}

function cumpleRegla(p, r) {
  const v = leerRuta(p, r.ruta);
  let lista = Array.isArray(v) ? v : [v];
  if (typeof v === "string" && /(^|>)tags$/.test(String(r.ruta))) lista = v.split(",");
  const a = lista.map((x) => normalizar(x == null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x)));
  const b = normalizar(r.valor);
  const num = (x) => Number(String(x).replace(",", "."));
  switch (r.op) {
    case "igual": return a.some((x) => x === b);
    case "distinto": return !a.some((x) => x === b);
    case "contiene": return a.some((x) => x.includes(b));
    case "no_contiene": return !a.some((x) => x.includes(b));
    case "empieza": return a.some((x) => x.startsWith(b));
    case "vacio": return a.every((x) => !x);
    case "no_vacio": return a.some((x) => x);
    case "mayor": return a.some((x) => x !== "" && num(x) > num(b));
    case "menor": return a.some((x) => x !== "" && num(x) < num(b));
    default: return true;
  }
}
function cumpleReglas(p, reglas) {
  const lista = (reglas?.lista || []).filter((r) => r.ruta);
  if (!lista.length) return true;
  return reglas.modo === "todas" ? lista.every((r) => cumpleRegla(p, r)) : lista.some((r) => cumpleRegla(p, r));
}

function valoresFlujo(p, cfg) {
  const valores = {};
  for (const [v, m] of Object.entries(cfg.vars || {})) valores[v] = m.ruta ? aTexto(leerRuta(p, m.ruta), m.formato, m) : String(m.fijo || "").trim();
  return valores;
}

function limpiarConfig(c) {
  c = c && typeof c === "object" ? c : {};
  const mapa = (m) => ({ ruta: String(m?.ruta || "").slice(0, 300), formato: FORMATEADORES.includes(m?.formato) ? m.formato : "", fijo: String(m?.fijo || "").slice(0, 1000),
    campo: String(m?.campo || "").replace(/[^\w]/g, "").slice(0, 60), sep: String(m?.sep ?? "").replace(/[\r\n\t]/g, " ").slice(0, 5) });
  const vars = {};
  for (const [k, m] of Object.entries(c.vars || {}).slice(0, 30)) vars[String(k).slice(0, 60)] = mapa(m);
  const botones = {};
  for (const [k, v] of Object.entries(c.botones || {}).slice(0, 10)) {
    if (!/^\d+$/.test(k)) continue;
    const o = v && typeof v === "object" ? v : { respuesta: v }; // antes solo se guardaba el id de la respuesta
    const etiqueta = String(o.etiqueta || "").replace(/[,\s]+/g, " ").trim().slice(0, 40); // Shopify no admite comas en una etiqueta
    const accion = o.accion === "cancelar" || (o.accion === "etiqueta" && etiqueta) ? o.accion : "";
    const b = { respuesta: Number(o.respuesta) || 0, accion, etiqueta: accion === "etiqueta" ? etiqueta : "" };
    if (b.respuesta || b.accion) botones[k] = b;
  }
  return {
    telefono: mapa(c.telefono), vars, botones,
    espera: Math.max(0, Math.min(10080, Math.round(Number(c.espera) || 0))),
    reglas: { modo: c.reglas?.modo === "todas" ? "todas" : "alguna",
      lista: (Array.isArray(c.reglas?.lista) ? c.reglas.lista : []).slice(0, 20).map((r) => ({ ruta: String(r.ruta || "").slice(0, 300), op: OPERADORES.includes(r.op) ? r.op : "igual", valor: String(r.valor ?? "").slice(0, 300) })) },
  };
}

async function enviarDesdeFlujo(f, p, tel, envioId) {
  const cfg = limpiarConfig(JSON.parse(f.config || "{}"));
  const con = await db.get(`SELECT * FROM wa_conexiones WHERE id = ? AND user_id = ?`, [f.conexion_id, f.user_id]);
  if (!con) throw new Error("El número de WhatsApp del flujo ya no está conectado");
  if (!f.template) throw new Error("El flujo no tiene template");
  if (envioId) await permitirChatNuevo(con, tel); // los envios de prueba no cuentan
  const cid = await contactoDe(con, tel, null); // el nombre llega del perfil de WhatsApp cuando el cliente escribe
  const payloads = {};
  for (const [i, b] of Object.entries(cfg.botones)) {
    if (envioId) payloads[i] = `wbf_${envioId}_${i}`;
    else if (b.respuesta) payloads[i] = "wbr_" + b.respuesta; // envio de prueba: sin pedido real, solo la respuesta
  }
  return enviarTemplate(con, { id: cid, wa_id: tel }, f.template, f.idioma, valoresFlujo(p, cfg), { por: "⚡ " + f.nombre, payloads, relleno: "-" });
}

async function procesarEnvio(id) {
  const fila = await db.get(`UPDATE wa_flujo_envios SET estado = 'enviando' WHERE id = ? AND estado = 'pendiente' RETURNING *`, [id]);
  if (!fila) return;
  try {
    const f = await db.get(`SELECT * FROM wa_flujos WHERE id = ?`, [fila.flujo_id]);
    if (!f) throw new Error("El flujo se eliminó");
    if (!f.activo) throw new Error("El flujo se desactivó antes de enviar");
    const r = await enviarDesdeFlujo(f, JSON.parse(fila.payload || "{}"), fila.telefono, fila.id);
    await db.run(`UPDATE wa_flujo_envios SET estado = 'enviado', wamid = ?, payload = NULL, enviado_at = ? WHERE id = ?`, [r.wamid || null, ahora(), id]);
  } catch (e) {
    await db.run(`UPDATE wa_flujo_envios SET estado = 'fallido', motivo = ?, payload = NULL WHERE id = ?`, [String(e.message || e).slice(0, 500), id]);
  }
}

async function registrarEvento(f, p, tienda) {
  const cfg = limpiarConfig(JSON.parse(f.config || "{}"));
  const clave = String(p.id ?? p.order_id ?? p.admin_graphql_api_id ?? crypto.randomBytes(8).toString("hex")).slice(0, 100);
  const pedido = String(p.name || p.order_number || p.id || "").slice(0, 60);
  // Shopify reintenta y "actualizacion de pedido" llega muchas veces: un solo envio por pedido
  const prev = await db.get(`SELECT id, estado FROM wa_flujo_envios WHERE flujo_id = ? AND clave = ?`, [f.id, clave]);
  if (prev && prev.estado !== "omitido") return null;
  let estado = "pendiente", motivo = null;
  const tel = telefonoFlujo(p, cfg);
  if (!f.activo) { estado = "omitido"; motivo = "El flujo está desactivado"; }
  else if (!f.template) { estado = "omitido"; motivo = "El flujo no tiene template"; }
  else if (!cumpleReglas(p, cfg.reglas)) { estado = "omitido"; motivo = "No cumple las condiciones"; }
  else if (!tel) { estado = "fallido"; motivo = "El pedido no trae teléfono"; }
  const at = ahora();
  const enviarAt = new Date(Date.now() + cfg.espera * 60000).toISOString();
  const payload = estado === "pendiente" ? JSON.stringify(p) : null;
  let id;
  if (prev) {
    await db.run(`UPDATE wa_flujo_envios SET estado = ?, motivo = ?, telefono = ?, pedido = ?, payload = ?, enviar_at = ?, created_at = ?, shop_domain = ? WHERE id = ?`, [estado, motivo, tel, pedido, payload, enviarAt, at, tienda, prev.id]);
    id = prev.id;
  } else {
    const r = await db.get(
      `INSERT INTO wa_flujo_envios (flujo_id, user_id, clave, pedido, telefono, payload, enviar_at, estado, motivo, created_at, shop_domain)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (flujo_id, clave) DO NOTHING RETURNING id`,
      [f.id, f.user_id, clave, pedido, tel, payload, enviarAt, estado, motivo, at, tienda]);
    if (!r) return null;
    id = r.id;
  }
  if (estado === "pendiente" && cfg.espera === 0) await procesarEnvio(id);
  return id;
}

// Lo llama Shopify (sin Authorization): el token del enlace identifica el flujo
async function flujoRecibir(req, res) {
  try {
    await ensureTablas();
    const tok = String(req.params.token || "").replace(/[^a-f0-9]/gi, "");
    const f = tok && await db.get(`SELECT * FROM wa_flujos WHERE token = ?`, [tok]);
    if (!f) return res.sendStatus(404);
    res.sendStatus(200); // responder rapido; Shopify reintenta si tardamos
    const p = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    await db.run(`UPDATE wa_flujos SET muestra = ?, muestra_at = ? WHERE id = ?`, [JSON.stringify(p).slice(0, 500000), ahora(), f.id]);
    const tienda = String(req.get("x-shopify-shop-domain") || "").toLowerCase().replace(/[^a-z0-9.-]/g, "") || null;
    await registrarEvento(f, p, tienda);
  } catch (e) {
    console.error("[whatbot] flujo:", e.message);
    if (!res.headersSent) res.sendStatus(500);
  }
}

// Envios con espera: se revisan cada 30 s
let colaIniciada = false;
function iniciarCola() {
  if (colaIniciada) return;
  colaIniciada = true;
  let ocupado = false;
  const t = setInterval(async () => {
    if (ocupado) return;
    ocupado = true;
    try {
      await ensureTablas();
      const filas = await db.all(`SELECT id FROM wa_flujo_envios WHERE estado = 'pendiente' AND enviar_at <= ? ORDER BY enviar_at LIMIT 50`, [ahora()]);
      for (const f of filas) await procesarEnvio(f.id);
    } catch (e) { console.error("[whatbot] cola:", e.message); }
    ocupado = false;
  }, 30000);
  if (t.unref) t.unref();
}

async function flujoDe(userId, id) {
  const f = await db.get(`SELECT * FROM wa_flujos WHERE id = ? AND user_id = ?`, [id, userId]);
  if (!f) { const e = new Error("Flujo no encontrado"); e.status = 404; throw e; }
  return f;
}
const urlFlujo = (token) => `${URL_PUBLICA}/api/whatsapp/flujo/${token}`;
const flujoPublico = (f) => ({ id: f.id, nombre: f.nombre, activo: !!f.activo, conexion_id: f.conexion_id, template: f.template, idioma: f.idioma,
  url: urlFlujo(f.token), config: limpiarConfig(JSON.parse(f.config || "{}")), muestra_at: f.muestra_at || null });

router.get("/flujos", async (req, res) => {
  try {
    await ensureTablas();
    const flujos = await db.all(`SELECT * FROM wa_flujos WHERE user_id = ? ORDER BY id`, [req.user.id]);
    const filas = await db.all(
      `SELECT e.flujo_id, e.estado, m.estado AS mestado, COUNT(*) AS n FROM wa_flujo_envios e
       LEFT JOIN wa_mensajes m ON m.wamid = e.wamid WHERE e.user_id = ? GROUP BY e.flujo_id, e.estado, m.estado`, [req.user.id]);
    const stats = {};
    for (const r of filas) {
      const s = stats[r.flujo_id] = stats[r.flujo_id] || { recibidos: 0, enviados: 0, entregados: 0, leidos: 0, fallidos: 0, omitidos: 0, pendientes: 0 };
      const n = Number(r.n);
      s.recibidos += n;
      if (r.estado === "enviado") {
        s.enviados += n;
        if (r.mestado === "delivered" || r.mestado === "read") s.entregados += n;
        if (r.mestado === "read") s.leidos += n;
        if (r.mestado === "failed") s.fallidos += n;
      } else if (r.estado === "fallido") s.fallidos += n;
      else if (r.estado === "omitido") s.omitidos += n;
      else s.pendientes += n;
    }
    res.json(flujos.map((f) => ({ ...flujoPublico(f), stats: stats[f.id] || { recibidos: 0, enviados: 0, entregados: 0, leidos: 0, fallidos: 0, omitidos: 0, pendientes: 0 } })));
  } catch (e) { console.error("[whatbot] flujos:", e.message); res.status(500).json({ error: "Error cargando los flujos" }); }
});

router.get("/flujos/:id", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    res.json({ ...flujoPublico(f), muestra: f.muestra ? JSON.parse(f.muestra) : null });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post("/flujos", async (req, res) => {
  try {
    await ensureTablas();
    const d = req.body || {};
    const con = await conexionDe(req.user.id, d.conexion_id);
    const nombre = String(d.nombre || "").trim().slice(0, 120) || "Nuevo flujo";
    const token = crypto.randomBytes(20).toString("hex");
    const r = await db.get(
      `INSERT INTO wa_flujos (user_id, conexion_id, nombre, token, activo, config, created_at, updated_at) VALUES (?, ?, ?, ?, false, ?, ?, ?) RETURNING *`,
      [req.user.id, con.id, nombre, token, JSON.stringify(limpiarConfig({})), ahora(), ahora()]);
    res.json({ ...flujoPublico(r), muestra: null });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put("/flujos/:id", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const d = req.body || {};
    const nombre = String(d.nombre || "").trim().slice(0, 120);
    if (!nombre) return res.status(400).json({ error: "Ponle un nombre al flujo" });
    const con = await conexionDe(req.user.id, d.conexion_id || f.conexion_id);
    const activo = !!d.activo;
    if (activo && !d.template) return res.status(400).json({ error: "Elige el template que se enviará" });
    await db.run(`UPDATE wa_flujos SET nombre = ?, conexion_id = ?, template = ?, idioma = ?, activo = ?, config = ?, updated_at = ? WHERE id = ?`,
      [nombre, con.id, d.template ? String(d.template).slice(0, 512) : null, d.template ? String(d.idioma || "es").slice(0, 15) : null, activo, JSON.stringify(limpiarConfig(d.config)), ahora(), f.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post("/flujos/:id/activo", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const activo = !!(req.body && req.body.activo);
    if (activo && !f.template) return res.status(400).json({ error: "Primero elige el template del flujo" });
    await db.run(`UPDATE wa_flujos SET activo = ? WHERE id = ?`, [activo, f.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post("/flujos/:id/duplicar", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    await db.run(
      `INSERT INTO wa_flujos (user_id, conexion_id, nombre, token, activo, template, idioma, config, muestra, muestra_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, false, ?, ?, ?, ?, ?, ?, ?)`,
      [f.user_id, f.conexion_id, (f.nombre + " (copia)").slice(0, 120), crypto.randomBytes(20).toString("hex"), f.template, f.idioma, f.config, f.muestra, f.muestra_at, ahora(), ahora()]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete("/flujos/:id", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    await db.run(`DELETE FROM wa_flujo_envios WHERE flujo_id = ?`, [f.id]);
    await db.run(`DELETE FROM wa_flujos WHERE id = ?`, [f.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// El editor pregunta cada pocos segundos si ya llego el pedido de prueba
router.get("/flujos/:id/captura", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const desde = String(req.query.desde || "");
    if (!f.muestra_at || (desde && f.muestra_at <= desde)) return res.json({ muestra_at: f.muestra_at || null });
    res.json({ muestra_at: f.muestra_at, muestra: JSON.parse(f.muestra || "null") });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Pegar un JSON a mano (o usar el pedido de ejemplo)
router.post("/flujos/:id/muestra", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const m = req.body && req.body.muestra;
    if (!m || typeof m !== "object" || Array.isArray(m)) return res.status(400).json({ error: "El JSON debe ser un objeto { … }" });
    const at = ahora();
    await db.run(`UPDATE wa_flujos SET muestra = ?, muestra_at = ? WHERE id = ?`, [JSON.stringify(m).slice(0, 500000), at, f.id]);
    res.json({ ok: true, muestra_at: at });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Lo que saldria con el pedido de muestra y la configuracion que hay en pantalla
router.post("/flujos/:id/vista", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const p = f.muestra ? JSON.parse(f.muestra) : null;
    if (!p) return res.json({ hay: false });
    const cfg = limpiarConfig(req.body && req.body.config);
    res.json({ hay: true, valores: valoresFlujo(p, cfg), telefono: telefonoFlujo(p, cfg),
      cumple: cumpleReglas(p, cfg.reglas), reglas: cfg.reglas.lista.map((r) => (r.ruta ? cumpleRegla(p, r) : null)) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Enviar ya el template con el pedido de muestra a un telefono (sin mirar condiciones)
router.post("/flujos/:id/prueba", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    if (!f.template) return res.status(400).json({ error: "Guarda el flujo con un template primero" });
    if (!f.muestra) return res.status(400).json({ error: "Aún no hay un pedido de muestra: captura uno o usa el de ejemplo" });
    const tel = telefonoDe(req.body && req.body.telefono, null);
    if (!tel) return res.status(400).json({ error: "Escribe el teléfono con prefijo del país (+34…)" });
    await enviarDesdeFlujo(f, JSON.parse(f.muestra), tel);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

router.get("/flujos/:id/registro", async (req, res) => {
  try {
    await ensureTablas();
    const f = await flujoDe(req.user.id, req.params.id);
    const filas = await db.all(
      `SELECT e.id, e.pedido, e.telefono, e.estado, e.motivo, e.enviar_at, e.created_at, e.acciones, m.estado AS mestado, m.error AS merror
       FROM wa_flujo_envios e LEFT JOIN wa_mensajes m ON m.wamid = e.wamid WHERE e.flujo_id = ? ORDER BY e.id DESC LIMIT 200`, [f.id]);
    res.json(filas);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function mediaPublica(req, res) {
  try {
    await ensureTablas();
    const t = String(req.params.token || "").replace(/[^a-f0-9]/gi, "");
    const m = await db.get(`SELECT nombre, mime, datos FROM wa_media WHERE token = ?`, [t]);
    if (!m) return res.sendStatus(404);
    res.set("Content-Type", m.mime || "application/octet-stream");
    res.set("Content-Disposition", `inline; filename="${encodeURIComponent(m.nombre || "archivo")}"`);
    res.set("Cache-Control", "public, max-age=86400");
    res.send(Buffer.from(m.datos, "base64"));
  } catch (e) { res.sendStatus(500); }
}

module.exports = { flujoRecibir, iniciarCola, leerRuta, aTexto, telefonoDe, cumpleReglas, componentesDesde, mediaPublica, buscarRespuesta, router, webhookVerificar, webhookRecibir, ensureTablas, procesarCambio, VERIFY_TOKEN };
