require("dotenv").config({
  path: require("path").join(__dirname, ".env"),
});

const express = require("express");
const path = require("path");
const fs = require("fs");
const cors = require("cors");

// Medidor temporal de ancho de banda (antes que nada abra conexiones)
require("./bandwidth-meter");

// DB
const db = require("./db");

// Routes
const authRoutes = require("./routes/auth.routes");
const shopifyRoutes = require("./routes/shopify.routes");
const shopifyWebhooks = require("./routes/shopify.webhooks");
const adminRoutes = require("./routes/admin.routes");
const userRoutes = require("./routes/users");
const metricsRoutes = require("./routes/metrics.routes");
const ordersRoutes = require("./routes/orders.routes");
const nominaRoutes = require("./routes/nomina.routes");

const app = express();
const PORT = Number(process.env.PORT || 3001);

// ── Contador temporal de tráfico por ruta ───────────────────────────────────
// Para saber qué endpoint pesa más en la factura de Render sin necesitar el
// plan de pago que trae el desglose por Path en "Network Metrics" -- esto se
// ve gratis en la pestaña "Logs". Cuenta TODO (incluye webhooks y el
// tracker), guarda en memoria (se resetea cada 5 min, así el log siempre
// refleja la ventana reciente) y no toca la respuesta de nadie.
// Quitar este bloque (y la línea reqCounts[...]++ de abajo) una vez
// diagnosticado -- es solo para investigar, no debe quedar para siempre.
const reqCounts = {};
app.use((req, res, next) => {
  const key = `${req.method} ${req.path}`;
  reqCounts[key] = (reqCounts[key] || 0) + 1;
  next();
});
// Diagnóstico de lentitud (temporal): toda petición a /api que tarde más de
// 1 s sale en los Logs de Render como [Lento]. Timing-Allow-Origin deja que
// el navegador mida espera vs. descarga aunque la API vaya en otro dominio.
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  res.setHeader("Timing-Allow-Origin", "*");
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms > 1000) console.log(`[Lento] ${Math.round(ms)} ms  ${req.method} ${req.originalUrl.slice(0, 160)}  (${res.getHeader("content-length") || "?"} bytes)`);
  });
  next();
});
// GET a /api cuyo cliente se va antes de recibir la respuesta (el navegador
// la cancela al cambiar de sección): se cancelan sus consultas en Postgres
// (ver q() en db.js). Solo GET: nunca se corta una escritura a medias.
app.use((req, res, next) => {
  if (req.method !== "GET" || !req.path.startsWith("/api/")) return next();
  const st = { pids: new Set(), cancels: new Map(), cancelled: false };
  res.on("close", () => {
    if (!res.writableFinished) db.cancelarConsultasPeticion(st);
  });
  db.reqStore.run(st, next);
});
setInterval(() => {
  const entries = Object.entries(reqCounts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((acc, [, n]) => acc + n, 0);
  console.log(`[ReqStats] Últimos 5 min: ${total} peticiones totales`);
  entries.slice(0, 20).forEach(([key, n]) => console.log(`[ReqStats]   ${n.toString().padStart(5)}  ${key}`));
  for (const k in reqCounts) delete reqCounts[k];
}, 5 * 60 * 1000);

// ⚠️ IMPORTANTE: webhooks usan RAW body (SIEMPRE ANTES DE json)
app.use("/api/shopify/webhooks", shopifyWebhooks);
// Stripe webhook necesita raw body también
app.use("/api/billing/stripe/webhook", express.raw({ type: "application/json" }));

// Comprimir respuestas (JSON de pedidos, app.js...): Render cobra el ancho de
// banda de salida por GB y el JSON se reduce 5-10x. El canal SSE (/api/events)
// queda fuera: comprimido se quedaría en el buffer y los avisos no llegarían.
app.use(require("compression")({
  filter: (req, res) => !req.path.startsWith("/api/events") && require("compression").filter(req, res),
}));

// Middlewares normales
app.use(cors());
// 12mb para admitir facturas/comprobantes subidos como base64 en Contabilidad
// (un PDF de ~8MB en bruto pesa ~33% más ya codificado).
// El webhook de WhatsApp necesita el cuerpo original para comprobar la firma de Meta
app.use(express.json({ limit: "12mb", verify: (req, res, buf) => { if (req.originalUrl.startsWith("/api/whatsapp/webhook") || req.originalUrl.startsWith("/api/whatsapp/stripe")) req.rawBody = buf; } }));

// Inyección global de DB
app.use((req, res, next) => {
  req.db = db;
  next();
});

const auth      = require("./middlewares/auth");
const planCheck = require("./middlewares/planCheck");

// Rutas que NO requieren plan activo (auth, billing, admin, health)
app.use("/api/auth",    authRoutes);
app.use("/api/billing", require("./routes/billing.routes").router);
// Facturas de la mensualidad: sin planCheck (un cliente bloqueado también
// debe poder ver y descargar las facturas de lo que ya pagó)
app.use("/api/facturas-plan", require("./facturas-plan").router);
app.use("/api/chat",   require("./routes/chat.routes"));
app.use("/api/direcciones", require("./routes/direcciones.routes"));
// Gestión Ecom: como el resto de secciones, exige plan activo (planCheck)
app.use("/api/gestion-ecom", auth, planCheck, require("./routes/gestion-ecom.routes"));
app.use("/api/admin",   adminRoutes);
app.use("/api/users",   userRoutes);
app.use("/api/health",  require("./routes/health.routes"));

// Shopify: connect y callback son redirects sin Auth header, se registran sin planCheck
app.use("/api/shopify", shopifyRoutes);



// Rutas de datos — requieren plan activo (clientes)
app.use("/api/metrics",      auth, planCheck, metricsRoutes);
app.use("/api/orders",       auth, planCheck, ordersRoutes);
app.use("/api/tracking",     auth, planCheck, require("./routes/tracking.routes"));
// Vuelta de "Conectar con Facebook" (Gastos Ads > Meta automático): la llama
// Facebook sin cabecera Authorization; el usuario va firmado en state
// (la misma vuelta sirve a WhatBot > Comentarios: state con p = "wb-social")
app.get("/api/meta-oauth/callback", (req, res) => {
  let p = null;
  try { p = (require("jsonwebtoken").decode(String(req.query.state || "")) || {}).p; } catch {}
  if (p === "wb-social") return require("./whatbot-social").oauthCallback(req, res);
  require("./meta-ads").oauthCallback(req, res);
});
app.get("/api/meta-oauth/start", (req, res) => require("./meta-ads").oauthStart(req, res));
app.use("/api/ads",          auth, planCheck, require("./routes/ads.routes"));
// WhatBot: webhook de WhatsApp (lo llama Meta, sin Authorization; va firmado) y API del panel
app.get("/api/whatsapp/webhook", (req, res) => require("./whatbot").webhookVerificar(req, res));
app.post("/api/whatsapp/webhook", (req, res) => require("./whatbot").webhookRecibir(req, res));
app.get("/api/whatsapp/media/:token", (req, res) => require("./whatbot").mediaPublica(req, res));
// Webhook de Shopify de cada flujo de WhatBot (lo llama Shopify; el token del enlace identifica el flujo)
app.post("/api/whatsapp/flujo/:token", (req, res) => require("./whatbot").flujoRecibir(req, res));
// Pagos de WhatBot (aparte de los de ProfitCOD): aviso de Stripe y planes
app.post("/api/whatsapp/stripe", (req, res) => require("./whatbot-planes").webhook(req, res));
app.use("/api/whatbot-planes", auth, require("./whatbot-planes").router);
app.use("/api/whatbot",      auth, require("./whatbot").router);
app.use("/api/gastos-fijos", auth, planCheck, require("./routes/gastos-fijos.routes"));
app.use("/api/impuestos",    auth, planCheck, require("./routes/impuestos.routes"));
app.use("/api/gastos-varios",auth, planCheck, require("./routes/gastos-varios.routes"));
app.use("/api/nomina",       auth, planCheck, nominaRoutes);
app.use("/api/exprod",       auth, planCheck, require("./routes/exprod.routes"));
// Los sub-routers de perfiles guardados (emisores/clientes) van antes del router
// general de /api/pfactura para que "/emisores" y "/clientes" no caigan en su ruta /:id
app.use("/api/pfactura/emisores", auth, planCheck, require("./routes/pfactura-emisores.routes"));
app.use("/api/pfactura/clientes", auth, planCheck, require("./routes/pfactura-clientes.routes"));
app.use("/api/pfactura",     auth, planCheck, require("./routes/pfactura.routes"));
app.use("/api/reclamos-mrw", auth, planCheck, require("./routes/reclamos.routes"));
app.use("/api/imap",         auth, planCheck, require("./routes/imap.routes"));
// Contabilidad es exclusiva del admin (y su apoyo delegado) — no lleva planCheck
// porque no depende del plan de ningún cliente, la propia ruta filtra el acceso.
app.use("/api/contabilidad", auth, require("./routes/contabilidad.routes"));
// Gmail: /auth y /callback son redirects del navegador, no llevan Auth header
// El resto sí requiere auth — lo gestionamos con un middleware condicional
const gmailRoutes = require("./routes/gmail.routes");
app.use("/api/gmail", (req, res, next) => {
  req.db = db;
  if (req.path === "/auth" || req.path === "/callback") return next();
  return auth(req, res, () => planCheck(req, res, next));
}, gmailRoutes, require("./routes/gmail.pdf.routes"));

// FRONT
// index.html referencia /js/app.js y /css/styles.css sin versión, y el navegador
// puede quedarse con una copia vieja en caché después de cada deploy (justo lo
// que pasó: un fix ya subido no se reflejaba hasta hacer un hard refresh). Se
// le agrega "?v=<arranque del servidor>" a esos dos archivos y se le pide al
// navegador no cachear el propio HTML, para que cada deploy nuevo (que arranca
// un proceso nuevo) sirva automáticamente la versión nueva de los assets.
const BUILD_VERSION = String(Date.now());
const INDEX_HTML_TEMPLATE = fs.readFileSync(path.resolve(__dirname, "../public/index.html"), "utf8")
  .replace('src="/js/app.js"', `src="/js/app.js?v=${BUILD_VERSION}"`)
  .replace('href="/css/styles.css"', `href="/css/styles.css?v=${BUILD_VERSION}"`)
  .replace('src="/js/whatbot.js"', `src="/js/whatbot.js?v=${BUILD_VERSION}"`);

function sendIndexHtml(req, res) {
  res.set("Cache-Control", "no-cache");
  res.type("html").send(INDEX_HTML_TEMPLATE);
}

app.use(express.static(path.resolve(__dirname, "../public"), { index: false }));
app.get("/", sendIndexHtml);
app.get("/privacidad", (req, res) => {
  res.sendFile(path.resolve(__dirname, "../public/privacidad.html"));
});
app.get("/shopify-token", (req, res) => {
  res.sendFile(path.resolve(__dirname, "../public/shopify-token.html"));
});

// COD Tracker — script público + eventos sin auth
app.use("/api/cod-tracker", require("./routes/cod-tracker.routes"));

// SSE — sin auth middleware (verifica JWT internamente)
app.use("/api/events", require("./routes/events.routes"));

// Push notifications
app.use("/api/push", require("./routes/push.routes").router);

// SPA fallback: cualquier ruta GET que no sea de la API ni un archivo estático
// (p.ej. /pedidos, /pedido/12345) sirve el mismo index.html — el router del
// frontend decide qué mostrar según la URL. Debe ir después de la API y de
// express.static, y antes del 404 final.
app.get(/^\/(?!api\/).*/, sendIndexHtml);

// 404
app.use((req, res) => {
  res.status(404).json({ error: "Ruta no encontrada" });
});

// START
app.listen(PORT, () => {
  console.log(`OK http://localhost:${PORT}`);
  const { startCrons } = require("./cron");
  startCrons();
  require("./whatbot").iniciarCola(); // envios con espera de los flujos de WhatBot
});
