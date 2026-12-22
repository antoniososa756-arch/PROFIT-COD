// =====================================================================
// WHATBOT — Comentarios: Facebook, Instagram y Messenger en una bandeja
//
// El cliente conecta sus páginas de Facebook (y la cuenta de Instagram
// vinculada) con "Conectar Facebook e Instagram". Meta avisa por el mismo
// webhook de WhatsApp (/api/whatsapp/webhook, objetos "page" e "instagram")
// de cada comentario y mensaje nuevo.
//
// Cada comentario principal de una publicación es un HILO (con sus
// respuestas dentro); cada persona que escribe por Messenger o por Instagram
// Direct es otro hilo. Los hilos están "abiertos" hasta que se marcan como
// resueltos; si el cliente vuelve a escribir en el mismo hilo, se reabre.
// =====================================================================
const express = require("express");
const jwt = require("jsonwebtoken");
const db = require("./db");
const { cifrar, descifrar } = require("./incidencias-mrw");

const VERSION = process.env.META_API_VERSION || "v24.0";
const API = `https://graph.facebook.com/${VERSION}`;
// La misma dirección de vuelta que "Conectar con Facebook" de Meta Ads (ya dada de alta en la app)
const REDIRECT = process.env.META_REDIRECT_URI || "https://profitcod.com/api/meta-oauth/callback";
const PERMISOS = [
  "pages_show_list", "pages_read_engagement", "pages_read_user_content", "pages_manage_engagement",
  "pages_manage_metadata", "pages_messaging", "ads_read", "business_management",
  "instagram_basic", "instagram_manage_comments", "instagram_manage_messages",
];
const CANALES = ["facebook", "instagram", "messenger", "instagram_dm"];
const ahora = () => new Date().toISOString();

let tablasListas = false;
async function ensureTablas() {
  if (tablasListas) return;
  await db.run(`CREATE TABLE IF NOT EXISTS wa_social_paginas (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    page_id TEXT NOT NULL UNIQUE,
    nombre TEXT,
    foto TEXT,
    token_cifrado TEXT NOT NULL,
    ig_id TEXT,
    ig_usuario TEXT,
    ig_foto TEXT,
    last_error TEXT,
    created_at TEXT
  )`);
  await db.run(`ALTER TABLE wa_social_paginas ADD COLUMN IF NOT EXISTS sincronizado_at TEXT`);
  // Acceso de la persona que conectó (para ver sus anuncios con ads_read; caduca a los ~60 días)
  await db.run(`CREATE TABLE IF NOT EXISTS wa_social_usuarios (
    user_id INTEGER PRIMARY KEY,
    token_cifrado TEXT NOT NULL,
    expira TEXT,
    updated_at TEXT
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_social_hilos (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    pagina_id INTEGER NOT NULL,
    canal TEXT NOT NULL,
    clave TEXT NOT NULL,
    autor_id TEXT,
    autor_nombre TEXT,
    autor_foto TEXT,
    titulo TEXT,
    post_id TEXT,
    post_texto TEXT,
    post_imagen TEXT,
    post_url TEXT,
    ultimo_texto TEXT,
    ultimo_at TEXT,
    ultimo_cliente_at TEXT,
    estado TEXT NOT NULL DEFAULT 'abierto',
    no_leidos INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    UNIQUE (pagina_id, canal, clave)
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS wa_social_hilos_user ON wa_social_hilos (user_id, estado, ultimo_at)`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_social_mensajes (
    id SERIAL PRIMARY KEY,
    hilo_id INTEGER NOT NULL,
    externo_id TEXT NOT NULL,
    de TEXT NOT NULL,
    autor_nombre TEXT,
    texto TEXT,
    adjunto TEXT,
    oculto BOOLEAN NOT NULL DEFAULT false,
    eliminado BOOLEAN NOT NULL DEFAULT false,
    por TEXT,
    at TEXT,
    UNIQUE (hilo_id, externo_id)
  )`);
  tablasListas = true;
}

// ---------------- Graph API ----------------
async function graph(metodo, ruta, token, datos) {
  const url = new URL(`${API}/${ruta}`);
  const opts = { method: metodo, signal: AbortSignal.timeout(30000), headers: {} };
  if (token) opts.headers.Authorization = `Bearer ${token}`;
  if (datos && metodo === "GET") Object.entries(datos).forEach(([k, v]) => url.searchParams.set(k, v));
  else if (datos) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(datos); }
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
const tokenDe = (p) => descifrar(p.token_cifrado);

// ---------------- Conectar páginas (OAuth en ventana emergente) ----------------
function urlConectar(userId) {
  const state = jwt.sign({ uid: userId, p: "wb-social" }, process.env.JWT_SECRET, { expiresIn: "30m" });
  const u = new URL(`https://www.facebook.com/${VERSION}/dialog/oauth`);
  u.searchParams.set("client_id", process.env.META_APP_ID || "");
  u.searchParams.set("redirect_uri", REDIRECT);
  u.searchParams.set("state", state);
  if (process.env.META_SOCIAL_CONFIG_ID) {
    // Inicio de sesión para empresas: los permisos van en la configuración
    u.searchParams.set("config_id", process.env.META_SOCIAL_CONFIG_ID);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("override_default_response_type", "true");
  } else u.searchParams.set("scope", PERMISOS.join(","));
  return u.toString();
}

function paginaCierre(ok, texto) {
  const datos = JSON.stringify({ tipo: "wb-social", ok, texto });
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>WhatBot</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:90vh;text-align:center;padding:20px;">
<div><div style="font-size:40px;">${ok ? "✅" : "⚠️"}</div><p>${String(texto).replace(/</g, "&lt;")}</p><p style="color:#888;font-size:13px;">Puedes cerrar esta ventana.</p></div>
<script>try{window.opener&&window.opener.postMessage(${datos.replace(/</g, "\\u003c")},location.origin);}catch(e){}if(window.opener)setTimeout(function(){window.close();},${ok ? 1500 : 8000});</script>
</body></html>`;
}

// Guarda las páginas que el usuario eligió en Facebook y las suscribe al webhook
// Permisos que el cliente desmarcó en la ventana de Facebook (sin ellos algo no funcionará)
const NOMBRE_PERMISO = {
  pages_read_engagement: "leer comentarios", pages_read_user_content: "leer comentarios", pages_manage_engagement: "responder, ocultar y eliminar comentarios",
  pages_manage_metadata: "recibir avisos de la página", pages_messaging: "Messenger", ads_read: "comentarios de anuncios", pages_show_list: "ver tus páginas",
  instagram_basic: "Instagram", instagram_manage_comments: "comentarios de Instagram", instagram_manage_messages: "Instagram Direct",
};
async function permisosQueFaltan(tokenUsuario) {
  const r = await graph("GET", "me/permissions", tokenUsuario).catch(() => null);
  if (!r || !Array.isArray(r.data)) return [];
  const dados = new Set(r.data.filter((p) => p.status === "granted").map((p) => p.permission));
  return [...new Set(Object.keys(NOMBRE_PERMISO).filter((p) => !dados.has(p)).map((p) => NOMBRE_PERMISO[p]))];
}

async function guardarPaginas(userId, tokenUsuario) {
  await ensureTablas();
  const faltan = await permisosQueFaltan(tokenUsuario);
  const avisoPermisos = faltan.length ? `Faltan permisos (${faltan.join(", ")}): pulsa Conectar otra vez y acéptalos todos.` : null;
  const r = await graph("GET", "me/accounts", tokenUsuario, {
    fields: "id,name,access_token,picture{url},instagram_business_account{id,username,profile_picture_url}", limit: "100" });
  const paginas = r.data || [];
  if (!paginas.length) throw new Error("No has elegido ninguna página de Facebook. Vuelve a conectar y marca tus páginas.");
  const hechas = [], ajenas = [];
  for (const p of paginas) {
    const existe = await db.get(`SELECT id, user_id FROM wa_social_paginas WHERE page_id = ?`, [p.id]);
    if (existe && existe.user_id !== userId) { ajenas.push(p.name); continue; }
    const ig = p.instagram_business_account || {};
    let error = null;
    try {
      // "feed": comentarios de Facebook (y requisito para los avisos de Instagram); "messages": Messenger e Instagram Direct
      await graph("POST", `${p.id}/subscribed_apps`, p.access_token, { subscribed_fields: "feed,messages,message_echoes" });
    } catch (e) { error = "No se pudo activar el aviso de comentarios: " + e.message; }
    if (avisoPermisos) error = error ? avisoPermisos + " " + error : avisoPermisos;
    const vals = [p.name, p.picture?.data?.url || null, cifrar(p.access_token), ig.id || null, ig.username || null, ig.profile_picture_url || null, error];
    if (existe) {
      await db.run(`UPDATE wa_social_paginas SET nombre = ?, foto = ?, token_cifrado = ?, ig_id = ?, ig_usuario = ?, ig_foto = ?, last_error = ? WHERE id = ?`, [...vals, existe.id]);
    } else {
      await db.run(`INSERT INTO wa_social_paginas (nombre, foto, token_cifrado, ig_id, ig_usuario, ig_foto, last_error, user_id, page_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...vals, userId, p.id, ahora()]);
    }
    hechas.push(p.name + (ig.username ? ` + @${ig.username}` : ""));
  }
  return { hechas, ajenas, avisoPermisos };
}

// GET /api/meta-oauth/callback con state p = "wb-social" (lo reparte index.js)
async function oauthCallback(req, res) {
  res.type("html");
  try {
    if (req.query.error) return res.send(paginaCierre(false, "Has cancelado la conexión con Facebook."));
    let st;
    try { st = jwt.verify(String(req.query.state || ""), process.env.JWT_SECRET); } catch { st = null; }
    if (!st || st.p !== "wb-social" || !st.uid) return res.send(paginaCierre(false, "Enlace caducado. Vuelve a pulsar «Conectar Facebook e Instagram»."));
    const corto = await graph("GET", "oauth/access_token", null, {
      client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET, redirect_uri: REDIRECT, code: String(req.query.code || "") });
    // Con un token de usuario de larga duración, los tokens de las páginas no caducan
    let token = corto.access_token, expira = corto.expires_in ? new Date(Date.now() + corto.expires_in * 1000).toISOString() : null;
    try {
      const largo = await graph("GET", "oauth/access_token", null, {
        grant_type: "fb_exchange_token", client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET, fb_exchange_token: token });
      token = largo.access_token || token;
      if (largo.expires_in) expira = new Date(Date.now() + largo.expires_in * 1000).toISOString();
    } catch {}
    await ensureTablas();
    await db.run(`INSERT INTO wa_social_usuarios (user_id, token_cifrado, expira, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET token_cifrado = EXCLUDED.token_cifrado, expira = EXCLUDED.expira, updated_at = EXCLUDED.updated_at`,
      [st.uid, cifrar(token), expira, ahora()]);
    anunciosCache.delete(st.uid);
    const { hechas, ajenas, avisoPermisos } = await guardarPaginas(st.uid, token);
    sincronizarSiToca(st.uid, 0).catch(() => {});
    let texto = hechas.length ? `Conectado: ${hechas.join(", ")}.` : "";
    if (avisoPermisos) texto += " ⚠️ " + avisoPermisos;
    if (ajenas.length) texto += ` Ya están conectadas en otra cuenta de ProfitCOD: ${ajenas.join(", ")}.`;
    return res.send(paginaCierre(hechas.length > 0, texto.trim()));
  } catch (e) {
    console.error("[whatbot-social] OAuth:", e.message);
    return res.send(paginaCierre(false, e.message || "No se pudo conectar con Facebook."));
  }
}

// ---------------- Webhook (comentarios y mensajes nuevos) ----------------
async function hiloDe(pag, canal, clave, datos) {
  let h = await db.get(`SELECT * FROM wa_social_hilos WHERE pagina_id = ? AND canal = ? AND clave = ?`, [pag.id, canal, clave]);
  if (h || !datos) return h;
  const extra = typeof datos === "function" ? await datos().catch(() => ({})) : datos;
  h = await db.get(
    `INSERT INTO wa_social_hilos (user_id, pagina_id, canal, clave, autor_id, autor_nombre, autor_foto, titulo, post_id, post_texto, post_imagen, post_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (pagina_id, canal, clave) DO UPDATE SET clave = EXCLUDED.clave RETURNING *`,
    [pag.user_id, pag.id, canal, clave, extra.autor_id || null, extra.autor_nombre || null, extra.autor_foto || null, extra.titulo || null,
      extra.post_id || null, extra.post_texto || null, extra.post_imagen || null, extra.post_url || null, ahora()]);
  return h;
}

// Guarda un mensaje del hilo. Si es del cliente: el hilo se (re)abre y suma un no leído.
async function guardarMensaje(h, { externo_id, de, autor_nombre, texto, adjunto, at, por }) {
  const nuevo = await db.get(
    `INSERT INTO wa_social_mensajes (hilo_id, externo_id, de, autor_nombre, texto, adjunto, por, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (hilo_id, externo_id) DO UPDATE SET por = COALESCE(EXCLUDED.por, wa_social_mensajes.por)
     RETURNING (xmax = 0) AS insertado`,
    [h.id, String(externo_id), de, autor_nombre || null, texto || "", adjunto || null, por || null, at || ahora()]);
  if (!nuevo || !nuevo.insertado) return false;
  const resumen = String(texto || (adjunto ? "📎 Adjunto" : "")).slice(0, 200);
  // Un mensaje más antiguo que el último (p. ej. traído después) no cambia el resumen ni reabre
  const cuando = at || ahora();
  const hilo = await db.get(`SELECT ultimo_at FROM wa_social_hilos WHERE id = ?`, [h.id]);
  if (hilo && hilo.ultimo_at && cuando < hilo.ultimo_at) return true;
  if (de === "cliente") {
    await db.run(`UPDATE wa_social_hilos SET ultimo_texto = ?, ultimo_at = ?, ultimo_cliente_at = ?, estado = 'abierto', no_leidos = no_leidos + 1 WHERE id = ?`,
      [resumen, cuando, cuando, h.id]);
  } else {
    await db.run(`UPDATE wa_social_hilos SET ultimo_texto = ?, ultimo_at = ? WHERE id = ?`, [resumen, cuando, h.id]);
  }
  return true;
}

const fechaUnix = (s) => (s ? new Date(Number(s) * (Number(s) < 1e12 ? 1000 : 1)).toISOString() : ahora());

// Comentario de Facebook (campo "feed")
async function comentarioFacebook(pag, v) {
  if (v.item !== "comment" || !v.comment_id) return;
  const deLaPagina = v.from && String(v.from.id) === String(pag.page_id);
  // Respuesta: su hilo es el comentario principal (Facebook solo tiene 2 niveles)
  const raiz = v.parent_id && v.parent_id !== v.post_id ? v.parent_id : v.comment_id;
  if (v.verb === "remove") {
    await db.run(`UPDATE wa_social_mensajes SET eliminado = true WHERE externo_id = ? AND hilo_id IN (SELECT id FROM wa_social_hilos WHERE pagina_id = ?)`, [v.comment_id, pag.id]);
    return;
  }
  if (v.verb === "hide" || v.verb === "unhide") {
    await db.run(`UPDATE wa_social_mensajes SET oculto = ? WHERE externo_id = ? AND hilo_id IN (SELECT id FROM wa_social_hilos WHERE pagina_id = ?)`, [v.verb === "hide", v.comment_id, pag.id]);
    return;
  }
  if (v.verb === "edited") {
    await db.run(`UPDATE wa_social_mensajes SET texto = ? WHERE externo_id = ? AND hilo_id IN (SELECT id FROM wa_social_hilos WHERE pagina_id = ?)`, [v.message || "", v.comment_id, pag.id]);
    return;
  }
  if (v.verb !== "add") return;
  // Un comentario principal de la propia página no abre un hilo
  const h = await hiloDe(pag, "facebook", raiz, deLaPagina ? null : async () => {
    const post = await graph("GET", v.post_id, tokenDe(pag), { fields: "message,full_picture,permalink_url" }).catch(() => ({}));
    return { autor_id: v.from?.id, autor_nombre: v.from?.name, titulo: raiz === v.comment_id ? v.message : null,
      post_id: v.post_id, post_texto: post.message, post_imagen: post.full_picture, post_url: post.permalink_url };
  });
  if (!h) return;
  await guardarMensaje(h, { externo_id: v.comment_id, de: deLaPagina ? "pagina" : "cliente", autor_nombre: v.from?.name,
    texto: v.message, adjunto: v.photo || v.video || null, at: fechaUnix(v.created_time) });
}

// Comentario de Instagram (campo "comments")
async function comentarioInstagram(pag, v) {
  if (!v.id) return;
  const deLaCuenta = v.from && String(v.from.id) === String(pag.ig_id);
  const raiz = v.parent_id || v.id;
  const h = await hiloDe(pag, "instagram", raiz, deLaCuenta ? null : async () => {
    const m = v.media?.id ? await graph("GET", v.media.id, tokenDe(pag), { fields: "caption,media_url,thumbnail_url,permalink,media_type" }).catch(() => ({})) : {};
    return { autor_id: v.from?.id, autor_nombre: v.from?.username, titulo: raiz === v.id ? v.text : null,
      post_id: v.media?.id, post_texto: m.caption, post_imagen: m.media_type === "VIDEO" ? m.thumbnail_url : m.media_url, post_url: m.permalink };
  });
  if (!h) return;
  await guardarMensaje(h, { externo_id: v.id, de: deLaCuenta ? "pagina" : "cliente", autor_nombre: v.from?.username, texto: v.text });
}

// Mensaje de Messenger o de Instagram Direct
async function mensajeDirecto(pag, canal, ev) {
  const m = ev.message;
  if (!m || !m.mid) return;
  const propio = !!m.is_echo;
  const cliente = String(propio ? ev.recipient?.id : ev.sender?.id || "");
  if (!cliente) return;
  if (m.is_deleted) {
    await db.run(`UPDATE wa_social_mensajes SET eliminado = true WHERE externo_id = ? AND hilo_id IN (SELECT id FROM wa_social_hilos WHERE pagina_id = ?)`, [m.mid, pag.id]);
    return;
  }
  const h = await hiloDe(pag, canal, cliente, async () => {
    const campos = canal === "instagram_dm" ? "name,username,profile_pic" : "name,profile_pic";
    const p = await graph("GET", cliente, tokenDe(pag), { fields: campos }).catch(() => ({}));
    return { autor_id: cliente, autor_nombre: p.name || (p.username ? "@" + p.username : null), autor_foto: p.profile_pic };
  });
  const adj = (m.attachments || []).map((a) => a.payload?.url).filter(Boolean)[0] || null;
  await guardarMensaje(h, { externo_id: m.mid, de: propio ? "pagina" : "cliente", autor_nombre: propio ? pag.nombre : h.autor_nombre,
    texto: m.text || "", adjunto: adj, at: fechaUnix(ev.timestamp) });
}

async function procesarWebhook(body) {
  await ensureTablas();
  const ig = body.object === "instagram";
  for (const entry of body.entry || []) {
    const pag = await db.get(`SELECT * FROM wa_social_paginas WHERE ${ig ? "ig_id" : "page_id"} = ?`, [String(entry.id)]);
    if (!pag) continue;
    try {
      for (const ch of entry.changes || []) {
        if (!ig && ch.field === "feed") await comentarioFacebook(pag, ch.value || {});
        if (ig && ch.field === "comments") await comentarioInstagram(pag, ch.value || {});
      }
      for (const ev of entry.messaging || []) await mensajeDirecto(pag, ig ? "instagram_dm" : "messenger", ev);
    } catch (e) { console.error("[whatbot-social] webhook:", e.message); }
  }
}

// ---------------- Traer lo reciente (sin esperar al webhook) ----------------
// Busca en Meta los comentarios y mensajes de los últimos días. Sirve al conectar
// una página, como respaldo si se pierde algún aviso y mientras la app de Meta no
// esté publicada (entonces Meta no manda webhooks reales).
const DIAS_SYNC = 7;
const fechaMeta = (s) => (s ? new Date(String(s).replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).toISOString() : ahora());
const sincronizando = new Map();

// Guarda una lista de mensajes de un mismo canal, ya ordenados del más antiguo al más nuevo.
async function guardarLote(pag, canal, items, nuevos) {
  for (const it of items) {
    let creado = false;
    const h = await hiloDe(pag, canal, it.clave, it.dePagina ? null : async () => { creado = true; return it.hilo; });
    if (!h) continue;
    if (creado) nuevos.add(h.id);
    await guardarMensaje(h, { externo_id: it.id, de: it.dePagina ? "pagina" : "cliente", autor_nombre: it.autor, texto: it.texto, adjunto: it.adjunto, at: it.at });
    // Oculto o mostrado desde Facebook / Instagram (o por su filtro automático)
    if (typeof it.oculto === "boolean") await db.run(`UPDATE wa_social_mensajes SET oculto = ? WHERE hilo_id = ? AND externo_id = ?`, [it.oculto, h.id, String(it.id)]);
  }
}

// Publicaciones (page_post_id) de los anuncios activos de todas las cuentas publicitarias del usuario.
// Se guarda 2 minutos para no repetir la consulta en cada página.
const anunciosCache = new Map();
async function anunciosActivos(userId) {
  const c = anunciosCache.get(userId);
  if (c && Date.now() - c.t < 120000) return c.p;
  const p = (async () => {
    const u = await db.get(`SELECT token_cifrado, expira FROM wa_social_usuarios WHERE user_id = ?`, [userId]);
    if (!u) throw new Error("Vuelve a pulsar «Conectar Facebook e Instagram» para leer los comentarios de tus anuncios");
    if (u.expira && u.expira < ahora()) throw new Error("El acceso a tus anuncios ha caducado: vuelve a pulsar «Conectar Facebook e Instagram»");
    const token = descifrar(u.token_cifrado);
    const cuentas = await graph("GET", "me/adaccounts", token, { fields: "id", limit: "100" });
    const ids = new Set();
    for (const cta of cuentas.data || []) {
      let r = await graph("GET", `${cta.id}/ads`, token, { fields: "creative{effective_object_story_id}", limit: "200",
        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]) }).catch(() => ({ data: [] }));
      for (const ad of r.data || []) if (ad.creative?.effective_object_story_id) ids.add(ad.creative.effective_object_story_id);
    }
    return [...ids];
  })();
  anunciosCache.set(userId, { t: Date.now(), p });
  p.catch(() => anunciosCache.delete(userId));
  return p;
}

async function comentariosFacebook(pag, token, desde, nuevos) {
  const campos = `id,message,full_picture,permalink_url,comments.filter(stream).order(reverse_chronological).limit(100){id,message,from,created_time,parent{id},attachment{media},is_hidden}`;
  const posts = [], info = { publicaciones: 0, anuncios: 0, error_anuncios: null, comentarios: 0 };
  const pub = await graph("GET", `${pag.page_id}/published_posts`, token, { fields: campos, limit: "25" });
  posts.push(...(pub.data || []));
  info.publicaciones = (pub.data || []).length;
  // Publicaciones de los anuncios activos (no salen en las publicaciones normales):
  // se sacan de las cuentas publicitarias de quien conectó y se leen con el acceso de la página
  try {
    const ids = (await anunciosActivos(pag.user_id)).filter((id) => id.startsWith(pag.page_id + "_"));
    for (let i = 0; i < ids.length; i += 25) {
      const r = await graph("GET", "", token, { ids: ids.slice(i, i + 25).join(","), fields: campos });
      const lote = Object.values(r || {});
      posts.push(...lote);
      info.anuncios += lote.length;
    }
  } catch (e) { info.error_anuncios = e.message; }
  const vistos = new Set();
  for (const p of posts) {
    if (vistos.has(p.id)) continue;
    vistos.add(p.id);
    const items = (p.comments?.data || [])
      .filter((c) => fechaMeta(c.created_time) >= desde)
      .sort((a, b) => fechaMeta(a.created_time).localeCompare(fechaMeta(b.created_time)))
      .map((c) => {
        const raiz = c.parent?.id || c.id;
        info.comentarios++;
        return { id: c.id, clave: raiz, dePagina: String(c.from?.id) === String(pag.page_id), autor: c.from?.name, texto: c.message, oculto: c.is_hidden,
          adjunto: c.attachment?.media?.image?.src || null, at: fechaMeta(c.created_time),
          hilo: { autor_id: c.from?.id, autor_nombre: c.from?.name, titulo: raiz === c.id ? c.message : null,
            post_id: p.id, post_texto: p.message, post_imagen: p.full_picture, post_url: p.permalink_url } };
      });
    await guardarLote(pag, "facebook", items, nuevos);
  }
  return info;
}

async function comentariosInstagram(pag, token, desde, nuevos) {
  const r = await graph("GET", `${pag.ig_id}/media`, token, { limit: "25",
    fields: "id,caption,media_url,thumbnail_url,permalink,media_type,comments.limit(50){id,text,timestamp,from,username,hidden,replies.limit(50){id,text,timestamp,from,username,hidden}}" });
  let n = 0;
  for (const m of r.data || []) {
    const post = { post_id: m.id, post_texto: m.caption, post_imagen: m.media_type === "VIDEO" ? m.thumbnail_url : m.media_url, post_url: m.permalink };
    const todos = [];
    for (const c of m.comments?.data || []) {
      todos.push({ c, raiz: c.id });
      for (const rp of c.replies?.data || []) todos.push({ c: rp, raiz: c.id, titulo: c.text });
    }
    const items = todos
      .filter(({ c }) => fechaMeta(c.timestamp) >= desde)
      .sort((a, b) => fechaMeta(a.c.timestamp).localeCompare(fechaMeta(b.c.timestamp)))
      .map(({ c, raiz }) => {
        const usuario = c.from?.username || c.username;
        const dePagina = String(c.from?.id) === String(pag.ig_id) || (pag.ig_usuario && usuario === pag.ig_usuario);
        return { id: c.id, clave: raiz, dePagina, autor: usuario, texto: c.text, oculto: c.hidden, at: fechaMeta(c.timestamp),
          hilo: { autor_id: c.from?.id, autor_nombre: usuario, titulo: raiz === c.id ? c.text : null, ...post } };
      });
    await guardarLote(pag, "instagram", items, nuevos);
    n += items.length;
  }
  return { publicaciones: (r.data || []).length, comentarios: n };
}

async function conversaciones(pag, token, desde, nuevos, instagram) {
  const datos = { limit: "25", fields: "updated_time,participants,messages.limit(25){id,message,from,created_time,attachments{image_data{url},file_url}}" };
  if (instagram) datos.platform = "instagram";
  const r = await graph("GET", `${pag.page_id}/conversations`, token, datos);
  const propios = new Set([String(pag.page_id), String(pag.ig_id || "")]);
  let recientes = 0;
  for (const cv of r.data || []) {
    if (fechaMeta(cv.updated_time) < desde) continue;
    recientes++;
    const cliente = (cv.participants?.data || []).find((p) => !propios.has(String(p.id)));
    if (!cliente) continue;
    const nombre = cliente.name || (cliente.username ? "@" + cliente.username : null);
    const items = (cv.messages?.data || [])
      .filter((m) => fechaMeta(m.created_time) >= desde)
      .reverse()
      .map((m) => {
        const dePagina = propios.has(String(m.from?.id));
        const a = (m.attachments?.data || [])[0];
        return { id: m.id, clave: String(cliente.id), dePagina, autor: dePagina ? (instagram ? pag.ig_usuario || pag.nombre : pag.nombre) : nombre,
          texto: m.message || "", adjunto: a ? a.image_data?.url || a.file_url || null : null, at: fechaMeta(m.created_time),
          hilo: { autor_id: String(cliente.id), autor_nombre: nombre } };
      });
    // Un chat que lo empezó la página: el hilo se crea con el primer mensaje del cliente
    await guardarLote(pag, instagram ? "instagram_dm" : "messenger", items, nuevos);
  }
  return { conversaciones: (r.data || []).length, recientes };
}

async function sincronizarPagina(pag) {
  if (sincronizando.has(pag.id)) return sincronizando.get(pag.id);
  const tarea = (async () => {
    const token = tokenDe(pag);
    const desde = new Date(Date.now() - DIAS_SYNC * 86400000).toISOString();
    const nuevos = new Set(), errores = [], resumen = {};
    const partes = [["comentarios de Facebook", () => comentariosFacebook(pag, token, desde, nuevos)],
      ["Messenger", () => conversaciones(pag, token, desde, nuevos, false)]];
    if (pag.ig_id) partes.push(["comentarios de Instagram", () => comentariosInstagram(pag, token, desde, nuevos)],
      ["Instagram Direct", () => conversaciones(pag, token, desde, nuevos, true)]);
    for (const [nombre, fn] of partes) {
      try { resumen[nombre] = await fn(); } catch (e) { errores.push(`${nombre}: ${e.message}`); resumen[nombre] = { error: e.message }; }
    }
    await db.run(`UPDATE wa_social_paginas SET sincronizado_at = ? WHERE id = ?`, [ahora(), pag.id]);
    if (errores.length) console.error(`[whatbot-social] traer recientes de ${pag.nombre}:`, errores.join(" | "));
    return { pagina: pag.nombre, instagram: pag.ig_usuario || null, nuevos: nuevos.size, errores, resumen };
  })().finally(() => sincronizando.delete(pag.id));
  sincronizando.set(pag.id, tarea);
  return tarea;
}

// Al abrir o refrescar la bandeja: trae lo reciente de las páginas que llevan un rato sin mirarse
async function sincronizarSiToca(userId, minutos = 2) {
  const limite = new Date(Date.now() - minutos * 60000).toISOString();
  const pags = await db.all(`SELECT * FROM wa_social_paginas WHERE user_id = ? AND (sincronizado_at IS NULL OR sincronizado_at < ?)`, [userId, limite]);
  return Promise.all(pags.map((p) => sincronizarPagina(p).catch((e) => ({ nuevos: 0, errores: [e.message] }))));
}

// ---------------- API del panel (/api/whatbot/social, detrás del acceso de WhatBot) ----------------
const router = express.Router();

router.get("/conectar-url", (req, res) => {
  if (!process.env.META_APP_ID || !process.env.META_APP_SECRET) return res.status(400).json({ error: "Falta configurar la app de Meta en el servidor" });
  res.json({ url: urlConectar(req.user.id) });
});

router.get("/paginas", async (req, res) => {
  try {
    await ensureTablas();
    res.json(await db.all(`SELECT id, page_id, nombre, foto, ig_id, ig_usuario, ig_foto, last_error, created_at FROM wa_social_paginas WHERE user_id = ? ORDER BY nombre`, [req.user.id]));
  } catch (e) { res.status(500).json({ error: "Error cargando las páginas" }); }
});

router.delete("/paginas/:id", async (req, res) => {
  try {
    await ensureTablas();
    const p = await db.get(`SELECT * FROM wa_social_paginas WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
    if (!p) return res.status(404).json({ error: "Página no encontrada" });
    await graph("DELETE", `${p.page_id}/subscribed_apps`, tokenDe(p)).catch(() => {});
    await db.run(`DELETE FROM wa_social_mensajes WHERE hilo_id IN (SELECT id FROM wa_social_hilos WHERE pagina_id = ?)`, [p.id]);
    await db.run(`DELETE FROM wa_social_hilos WHERE pagina_id = ?`, [p.id]);
    await db.run(`DELETE FROM wa_social_paginas WHERE id = ?`, [p.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Error desconectando la página" }); }
});

router.get("/hilos", async (req, res) => {
  try {
    await ensureTablas();
    sincronizarSiToca(req.user.id).catch(() => {});
    const estado = ["abierto", "resuelto"].includes(req.query.estado) ? req.query.estado : null;
    const canal = CANALES.includes(req.query.canal) ? req.query.canal : null;
    const q = String(req.query.q || "").trim().slice(0, 60);
    const cond = [`h.user_id = ?`], vals = [req.user.id];
    if (canal) { cond.push(`h.canal = ?`); vals.push(canal); }
    if (q) {
      const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      cond.push(`(h.autor_nombre ILIKE ? OR h.titulo ILIKE ? OR h.ultimo_texto ILIKE ?)`); vals.push(like, like, like);
    }
    const base = cond.join(" AND ");
    const hilos = await db.all(
      `SELECT h.id, h.canal, h.autor_nombre, h.autor_foto, h.titulo, h.ultimo_texto, h.ultimo_at, h.estado, h.no_leidos, h.post_imagen,
              p.nombre AS pagina, p.ig_usuario
       FROM wa_social_hilos h JOIN wa_social_paginas p ON p.id = h.pagina_id
       WHERE ${base}${estado ? " AND h.estado = ?" : ""} ORDER BY h.ultimo_at DESC NULLS LAST LIMIT 300`,
      estado ? [...vals, estado] : vals);
    const cuentas = await db.all(`SELECT h.estado, COUNT(*)::int AS n FROM wa_social_hilos h WHERE ${base} GROUP BY h.estado`, vals);
    const n = Object.fromEntries(cuentas.map((c) => [c.estado, c.n]));
    const paginas = await db.get(`SELECT COUNT(*)::int AS n FROM wa_social_paginas WHERE user_id = ?`, [req.user.id]);
    res.json({ hilos, abiertos: n.abierto || 0, resueltos: n.resuelto || 0, paginas: paginas.n });
  } catch (e) { console.error("[whatbot-social] hilos:", e.message); res.status(500).json({ error: "Error cargando los comentarios" }); }
});

router.post("/sincronizar", async (req, res) => {
  try {
    await ensureTablas();
    const r = await sincronizarSiToca(req.user.id, 0);
    res.json({ ok: true, nuevos: r.reduce((n, x) => n + (x.nuevos || 0), 0), errores: r.flatMap((x) => x.errores || []), paginas: r });
  } catch (e) { res.status(500).json({ error: "No se pudo traer lo reciente" }); }
});

async function hiloPropio(req) {
  await ensureTablas();
  const h = await db.get(`SELECT * FROM wa_social_hilos WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id]);
  if (!h) { const e = new Error("Conversación no encontrada"); e.status = 404; throw e; }
  return h;
}

router.get("/hilos/:id", async (req, res) => {
  try {
    const h = await hiloPropio(req);
    const p = await db.get(`SELECT nombre, foto, ig_usuario, ig_foto FROM wa_social_paginas WHERE id = ?`, [h.pagina_id]);
    const mensajes = await db.all(`SELECT id, de, autor_nombre, texto, adjunto, oculto, eliminado, por, at FROM wa_social_mensajes WHERE hilo_id = ? ORDER BY at, id`, [h.id]);
    if (h.no_leidos) await db.run(`UPDATE wa_social_hilos SET no_leidos = 0 WHERE id = ?`, [h.id]);
    const raiz = ["facebook", "instagram"].includes(h.canal) ? await db.get(`SELECT eliminado FROM wa_social_mensajes WHERE hilo_id = ? AND externo_id = ?`, [h.id, h.clave]) : null;
    res.json({ hilo: { ...h, no_leidos: 0, pagina: p?.nombre, pagina_foto: p?.foto, ig_usuario: p?.ig_usuario, ig_foto: p?.ig_foto, raiz_eliminada: !!raiz?.eliminado }, mensajes });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : "Error cargando la conversación" }); }
});

router.post("/hilos/:id/estado", async (req, res) => {
  try {
    const h = await hiloPropio(req);
    const estado = req.body?.estado === "resuelto" ? "resuelto" : "abierto";
    await db.run(`UPDATE wa_social_hilos SET estado = ?, no_leidos = 0 WHERE id = ?`, [estado, h.id]);
    res.json({ ok: true, estado });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : "Error cambiando el estado" }); }
});

// Meta responde así cuando el comentario ya no existe (lo borró el cliente o alguien en Facebook / Instagram)
const noExiste = (e) => !!e.meta && e.meta.code === 100 && (e.meta.error_subcode === 33 || /does not exist|no existe/i.test(e.meta.message || ""));
const marcarEliminado = (hiloId, externoId) => db.run(`UPDATE wa_social_mensajes SET eliminado = true WHERE hilo_id = ? AND externo_id = ?`, [hiloId, String(externoId)]);

router.post("/hilos/:id/responder", async (req, res) => {
  try {
    const h = req.hilo = await hiloPropio(req);
    const texto = String(req.body?.texto || "").trim().slice(0, 2000);
    if (!texto) return res.status(400).json({ error: "Escribe la respuesta" });
    const pag = await db.get(`SELECT * FROM wa_social_paginas WHERE id = ?`, [h.pagina_id]);
    const token = tokenDe(pag);
    let id;
    if (h.canal === "facebook") id = (await graph("POST", `${h.clave}/comments`, token, { message: texto })).id;
    else if (h.canal === "instagram") id = (await graph("POST", `${h.clave}/replies`, token, { message: texto })).id;
    else {
      const r = await graph("POST", `${pag.page_id}/messages`, token, { recipient: { id: h.clave }, messaging_type: "RESPONSE", message: { text: texto } });
      id = r.message_id;
    }
    await guardarMensaje(h, { externo_id: id || "local-" + Date.now(), de: "pagina", autor_nombre: h.canal === "instagram" || h.canal === "instagram_dm" ? (pag.ig_usuario || pag.nombre) : pag.nombre,
      texto, por: req.user.email || null });
    if (req.body?.resolver) await db.run(`UPDATE wa_social_hilos SET estado = 'resuelto', no_leidos = 0 WHERE id = ?`, [h.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error("[whatbot-social] responder:", e.message);
    let msg = e.message;
    if (noExiste(e) && req.hilo && (req.hilo.canal === "facebook" || req.hilo.canal === "instagram")) {
      await marcarEliminado(req.hilo.id, req.hilo.clave).catch(() => {});
      return res.status(410).json({ error: "Este comentario ya no existe en " + (req.hilo.canal === "instagram" ? "Instagram" : "Facebook") + " (lo ha borrado el cliente): no se puede responder.", eliminado: true });
    }
    if (e.meta && (e.meta.code === 10 || e.meta.error_subcode === 2018278)) msg = "Han pasado más de 24 h desde el último mensaje del cliente: Meta ya no deja contestarle por aquí.";
    res.status(e.status || 400).json({ error: msg });
  }
});

async function mensajePropio(req) {
  await ensureTablas();
  const m = await db.get(
    `SELECT m.*, h.canal, h.pagina_id FROM wa_social_mensajes m JOIN wa_social_hilos h ON h.id = m.hilo_id WHERE m.id = ? AND h.user_id = ?`,
    [req.params.id, req.user.id]);
  if (!m) { const e = new Error("Comentario no encontrado"); e.status = 404; throw e; }
  if (m.canal !== "facebook" && m.canal !== "instagram") { const e = new Error("Solo se pueden ocultar o eliminar comentarios"); e.status = 400; throw e; }
  const pag = await db.get(`SELECT * FROM wa_social_paginas WHERE id = ?`, [m.pagina_id]);
  return { m, token: tokenDe(pag) };
}

router.post("/mensajes/:id/ocultar", async (req, res) => {
  try {
    const { m, token } = await mensajePropio(req);
    const ocultar = req.body?.ocultar !== false;
    try { await graph("POST", m.externo_id, token, m.canal === "facebook" ? { is_hidden: ocultar } : { hide: ocultar }); }
    catch (e) {
      if (!noExiste(e)) throw e;
      await db.run(`UPDATE wa_social_mensajes SET eliminado = true WHERE id = ?`, [m.id]);
      return res.status(410).json({ error: "Este comentario ya no existe (lo han borrado): no se puede ocultar.", eliminado: true });
    }
    await db.run(`UPDATE wa_social_mensajes SET oculto = ? WHERE id = ?`, [ocultar, m.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

router.delete("/mensajes/:id", async (req, res) => {
  try {
    const { m, token } = await mensajePropio(req);
    // Si ya no existía (lo borró el cliente), el resultado es el mismo: queda eliminado
    try { await graph("DELETE", m.externo_id, token); } catch (e) { if (!noExiste(e)) throw e; }
    await db.run(`UPDATE wa_social_mensajes SET eliminado = true WHERE id = ?`, [m.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

module.exports = { router, oauthCallback, procesarWebhook, ensureTablas };
