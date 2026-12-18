// server/cron.js — Sincronización automática en background (sin depender del navegador)
const db = require("./db");

// ── Función: sincronizar pedidos de Shopify ──────────────────────────────────
// Inicio de la última vuelta completa por tienda (en memoria; tras reiniciar
// el servidor se vuelve a mirar 72h). Antes CADA minuto se reescribían todos
// los pedidos de las últimas 72h de todas las tiendas (raw_json entero
// incluido) aunque no hubieran cambiado: la base de datos iba saturada y hasta
// las consultas más pequeñas de la app tardaban segundos.
const shopifyLastSync = {};

async function syncAllShopifyOrders() {
  // Si una vuelta tarda más de 1 min no se monta otra encima
  if (global.__cronShopifyRunning) { console.log("[CRON] Shopify ya en curso, saltando"); return; }
  global.__cronShopifyRunning = true;
  console.log("⏰ [CRON] Iniciando sync Shopify...");
  try {
    const shops = await db.all(`SELECT id, shop_domain, access_token, user_id, shop_name, notification_color FROM shops WHERE status = 'active'`);
    let total = 0;
    for (const shop of shops) {
      try {
        const vueltaInicio = new Date().toISOString();
        // Solo lo cambiado desde la última vuelta buena (10 min de margen); la primera, 72h
        const since = shopifyLastSync[shop.id]
          ? new Date(new Date(shopifyLastSync[shop.id]).getTime() - 10 * 60 * 1000).toISOString()
          : new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
        let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=any&limit=250&updated_at_min=${since}`;
        let completa = true;
        while (url) {
          const r = await fetch(url, { headers: { "X-Shopify-Access-Token": shop.access_token } });
          if (!r.ok) {
            completa = false;
            const txt = await r.text().catch(() => "");
            console.warn(`[CRON] Shopify rechaza pedidos de ${shop.shop_domain}: HTTP ${r.status} ${txt.slice(0, 200)}`);
            break;
          }
          const { orders } = await r.json();
          for (const o of orders) {
            const customerName = o.customer
              ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim()
              : "Desconocido";
            const fStatus = mapStatus(o);
            const fila = await db.get(
              `INSERT INTO orders (shop_id, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, cancelled_at, raw_json)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                              ON CONFLICT(order_id) DO UPDATE SET
                 -- Una vez que el pedido tiene número de seguimiento, el estado logístico
                 -- pasa a ser propiedad exclusiva de la sincronización MRW (cron syncAllMRW /
                 -- botones de sync) — este sync de Shopify (cada 1 min) NO debe volver a
                 -- tocarlo, o pisa un estado real de MRW (ej. "pendiente" = pendiente de
                 -- recoger) con el genérico "enviado" que da Shopify por tener el pedido
                 -- marcado como fulfilled, aunque MRW aún no lo haya recogido.
                 -- ANTES la condición decía "AND orders.fulfillment_status != 'pendiente'",
                 -- lo que dejaba SIN protección justo el estado "pendiente" — por eso no se
                 -- quedaba fijo: MRW lo ponía en "pendiente" y el siguiente sync de Shopify
                 -- (1 min después) lo devolvía a "enviado".
                 fulfillment_status = CASE
                   WHEN orders.fulfillment_status IN ('entregado','devuelto','destruido','cancelado')
                   THEN orders.fulfillment_status
                   WHEN EXCLUDED.fulfillment_status = 'cancelado'
                   THEN EXCLUDED.fulfillment_status
                   WHEN orders.tracking_number IS NOT NULL AND orders.tracking_number != ''
                   THEN orders.fulfillment_status
                   ELSE EXCLUDED.fulfillment_status
                 END,
                 financial_status   = EXCLUDED.financial_status,
                 tracking_number    = COALESCE(EXCLUDED.tracking_number, orders.tracking_number),
                 total_price        = EXCLUDED.total_price,
                 cancelled_at       = EXCLUDED.cancelled_at,
                 raw_json           = EXCLUDED.raw_json
               -- Pedido idéntico al guardado: no se reescribe la fila
               WHERE orders.raw_json IS DISTINCT FROM EXCLUDED.raw_json
               RETURNING (xmax = 0) AS inserted`,
              [shop.id, String(o.id), o.name || String(o.order_number), customerName,
               fStatus, o.financial_status || null,
               o.fulfillments?.[0]?.tracking_number || null,
               o.total_price, o.currency, o.created_at, o.cancelled_at || null, JSON.stringify(o)]
            );
            // Pedido nuevo que llega antes que el webhook orders/create: avisa
            // este sync (el webhook luego lo verá como ya guardado y no repetirá).
            // Solo pedidos de la última hora, para no avisar de pedidos viejos.
            if (fila?.inserted && !o.cancelled_at && Date.now() - new Date(o.created_at).getTime() < 60 * 60 * 1000) {
              require("./notificar-pedido").notificarPedidoNuevo(shop, o)
                .then(n => console.log(`[CRON] Pedido nuevo ${o.name} (${shop.shop_domain}) avisado por el sync, #${n} del día`))
                .catch(() => {});
            }
            total++;
          }
          const link = r.headers.get("Link") || "";
          const next = link.match(/<([^>]+)>;\s*rel="next"/);
          url = next ? next[1] : null;
        }
        if (completa) shopifyLastSync[shop.id] = vueltaInicio;
      } catch(e) { console.error(`[CRON] Error shop ${shop.shop_domain}:`, e.message); }
    }
    console.log(`✅ [CRON] Shopify sync: ${total} pedidos procesados`);
  } catch(e) { console.error("[CRON] Error sync Shopify:", e.message); }
  finally { global.__cronShopifyRunning = false; }
}

function mapStatus(o) {
  if (o.cancelled_at) return "cancelado";
  const f = o.fulfillment_status;
  if (!f || f === "unfulfilled") return "pendiente";
  if (f === "fulfilled") return "enviado";
  if (f === "partial") return "en_preparacion";
  return f;
}

// ── Función: sincronizar MRW para todos los usuarios ────────────────────────
function mapMRWStatus(texto) {
  const t = (texto || "").toLowerCase();
  if (t.includes("entregado")) return "entregado";
  if (t.includes("devuelto")) return "devuelto";
  if (t.includes("destruir") || t.includes("destruido")) return "destruido";
  if (t.includes("pendiente de recoger en franquicia")) return "franquicia";
  if (t.includes("pendiente de recoger")) return "pendiente";
  return "en_transito";
}

function resolveStatusFromHistory(allEstados) {
  const FINAL = ["entregado", "devuelto", "destruido"];
  for (const txt of allEstados) {
    const s = mapMRWStatus(txt);
    if (FINAL.includes(s)) return s;
  }
  return mapMRWStatus(allEstados[allEstados.length - 1]);
}

// Extrae los EstadoDescripcion de cada evento dentro de <SeguimientoAbonado> —
// el mismo tag "Seguimiento" también envuelve toda la respuesta SOAP, así que
// buscar <EstadoDescripcion> en todo el XML sin acotar el ámbito primero puede
// capturar nodos fuera del historial real. Misma lógica que usa /mrw-history
// en tracking.routes.js para el panel "Seguimiento MRW" del detalle.
function extractEstadosFromXml(xml) {
  const scope = xml.match(/<\w*:?SeguimientoAbonado[^>]*>([\s\S]*?)<\/\w*:?SeguimientoAbonado>/);
  if (!scope) return [];
  const eventBlocks = [...scope[1].matchAll(/<\w*:?Seguimiento>([\s\S]*?)<\/\w*:?Seguimiento>/g)].map(m => m[1]);
  return eventBlocks
    .map(block => block.match(/<\w*:?EstadoDescripcion[^>]*>([^<]+)<\/\w*:?EstadoDescripcion>/))
    .filter(Boolean)
    .map(m => m[1].trim())
    .filter(Boolean);
}

async function syncAllMRW() {
  if (global.__cronMRWRunning) { console.log("[CRON] MRW ya en curso, saltando"); return; }
  global.__cronMRWRunning = true;
  console.log("⏰ [CRON] Iniciando sync MRW...");
  const t0MRW = Date.now();
  try {
    const credsList = await db.all(`SELECT * FROM mrw_credentials`);
    if (!credsList.length) { console.log("[CRON] Sin credenciales MRW"); return; }

    // Todas las cuentas a la vez (cada una con sus credenciales de MRW): en
    // fila, 4 cuentas x 170 envíos tardaban ~30 min por vuelta y cada cuenta
    // se revisaba cada media hora en vez de cada 5 min.
    // Límite global de consultas simultáneas a MRW (entre todas las cuentas):
    // con 4 por cuenta y todas las cuentas a la vez (~16) MRW dejaba de
    // responder y salían muchos "operation was aborted due to timeout".
    const MAX_MRW = 6;
    let activos = 0;
    const cola = [];
    const conPermiso = async (fn) => {
      if (activos >= MAX_MRW) await new Promise(r => cola.push(r));
      activos++;
      try { return await fn(); }
      finally { activos--; const sig = cola.shift(); if (sig) sig(); }
    };
    const consultarMRW = async (body) => {
      for (let intento = 1; ; intento++) {
        try {
          return await conPermiso(async () => {
            const r = await fetch("https://trackingservice.mrw.es/TrackingService.svc/TrackingServices", {
              method: "POST",
              headers: { "Content-Type": "text/xml; charset=utf-8", "SOAPAction": "http://tempuri.org/ITrackingService/GetEnvios" },
              body,
              signal: AbortSignal.timeout(20000)
            });
            return await r.text();
          });
        } catch (e) {
          // Un reintento si MRW no contesta a tiempo
          if (intento >= 2 || !/timeout|abort/i.test(e.message)) throw e;
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    };

    await Promise.all(credsList.map(async (creds) => {
      try {
        // OJO: el filtro de tienda tiene que ser el mismo "por shop_id O por dominio"
        // que usan mrw-sync/mrw-sync-one/mrw-history en tracking.routes.js. Antes
        // este cron filtraba solo por shop_id (JOIN estricto) — cualquier pedido cuyo
        // shop_id apuntara a una tienda duplicada/reconectada (mismo dominio, otro id)
        // nunca entraba en esta consulta y se quedaba con el estado de Shopify
        // ("enviado") para siempre, aunque el resto de la app sí lo encontrara.
        const FILTRO = `
           FROM orders o
           WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1)
             OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
             AND o.tracking_number IS NOT NULL
             AND o.tracking_number != ''
             AND o.fulfillment_status NOT IN ('entregado','devuelto','destruido','cancelado')
             -- Solo pedidos de MRW o aún sin agencia conocida (ver orders.carrier
             -- en db.js) -- los de CTT los sincroniza syncCTTForUser.
             AND (o.carrier IS NULL OR o.carrier = 'mrw')
             -- Límite común a todas las agencias (ver tracking-config.js)
             AND o.created_at >= $2`;
        const CAMPOS = "SELECT o.id, o.order_number, o.created_at, o.tracking_number, o.fulfillment_status";
        const desde = require("./tracking-config").trackingDesde();
        // Tanda de 170: hasta 100 huecos para los "en reparto" (los que se
        // entregan o quedan en franquicia hoy -- así el aviso llega en minutos)
        // y el resto, mínimo 70, para la rotación normal de los demás, que
        // nunca se queda parada aunque haya cientos en reparto. Dentro de
        // cada grupo, primero el que lleva más tiempo sin revisarse.
        const enReparto = await db.all(
          `${CAMPOS} ${FILTRO} AND o.mrw_estado_texto ILIKE '%reparto%'
           ORDER BY o.last_mrw_check ASC NULLS FIRST LIMIT 100`,
          [creds.user_id, desde]
        );
        const resto = await db.all(
          `${CAMPOS} ${FILTRO} AND (o.mrw_estado_texto IS NULL OR o.mrw_estado_texto NOT ILIKE '%reparto%')
           ORDER BY o.last_mrw_check ASC NULLS FIRST LIMIT $3`,
          [creds.user_id, desde, 170 - enReparto.length]
        );
        const pedidos = [...enReparto, ...resto];
        if (!pedidos.length) return;

        let updated = 0;
        // 4 consultas a MRW en paralelo por cuenta (cada una con su pausa),
        // sin pasar del límite global MAX_MRW
        let siguiente = 0;
        const revisar = async () => { while (siguiente < pedidos.length) {
          const pedido = pedidos[siguiente++];
          try {
            await new Promise(r => setTimeout(r, 140));
            const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">
  <soapenv:Header/>
  <soapenv:Body>
    <tem:GetEnvios>
      <tem:login>${creds.login}</tem:login>
      <tem:pass>${creds.pass}</tem:pass>
      <tem:codigoIdioma>3082</tem:codigoIdioma>
      <tem:tipoFiltro>0</tem:tipoFiltro>
      <tem:valorFiltroDesde>${pedido.tracking_number}</tem:valorFiltroDesde>
      <tem:valorFiltroHasta>${pedido.tracking_number}</tem:valorFiltroHasta>
      <tem:fechaDesde></tem:fechaDesde>
      <tem:fechaHasta></tem:fechaHasta>
      <tem:tipoInformacion>1</tem:tipoInformacion>
    </tem:GetEnvios>
  </soapenv:Body>
</soapenv:Envelope>`;

            const xml = await consultarMRW(soapBody);
            await db.run("UPDATE orders SET last_mrw_check = now()::text WHERE id = $1", [pedido.id]);

            // tipoInformacion=1: histórico completo, acotado a los eventos reales
            const allEstados = extractEstadosFromXml(xml);
            const horaEntregaMatch = xml.match(/<\w*:?HoraEntrega[^>]*>([^<]+)<\/\w*:?HoraEntrega>/);
            let estadoTexto;
            if (!allEstados.length && horaEntregaMatch) {
              estadoTexto = "entregado";
            } else if (!allEstados.length) {
              continue;
            } else {
              estadoTexto = null;
            }

            const nuevoStatus = estadoTexto === "entregado"
              ? "entregado"
              : resolveStatusFromHistory(allEstados);
            // Texto crudo del último evento (ej. "Envío en reparto") — se guarda
            // aparte de nuevoStatus porque éste agrupa varios textos distintos
            // bajo "en_transito" y se pierde el detalle de en cuál sub-estado
            // real está el envío (lo usa /api/metrics/en-reparto).
            const ultimoTextoRaw = allEstados.length ? allEstados[allEstados.length - 1] : "Entregado";
            console.log(`[MRW CRON] ${pedido.tracking_number} → ${nuevoStatus}`);
            // envio_desde: primer movimiento del seguimiento = salida (Gestión Ecom > Franquicia)
            const envioDesde = require("./franquicia").inicioEnvio(require("./franquicia").historialDesdeXml(xml));
            await db.run(`UPDATE orders SET mrw_estado_texto = $1, carrier = COALESCE(carrier, 'mrw'), envio_desde = COALESCE($3, envio_desde) WHERE id = $2`, [ultimoTextoRaw, pedido.id, envioDesde]).catch(() => {});
            if (nuevoStatus !== pedido.fulfillment_status) {
              // Hora real del cambio según MRW (si no se sabe, el trigger pone la de ahora)
              const horaReal = require("./utils/mrw-hora").horaCambioMRW(xml, nuevoStatus, resolveStatusFromHistory);
              await db.run(`UPDATE orders SET fulfillment_status = $1, updated_at = now()::text, estado_cambiado_at = COALESCE($3, estado_cambiado_at) WHERE id = $2`, [nuevoStatus, pedido.id, horaReal]);
              updated++;
            }
          } catch(e) { console.error(`[CRON] MRW pedido ${pedido.tracking_number}:`, e.message); }
        } };
        await Promise.all([revisar(), revisar(), revisar(), revisar()]);
        console.log(`✅ [CRON] MRW user ${creds.user_id}: ${updated} pedidos actualizados de ${pedidos.length}`);
        // Aviso al momento a las pestañas abiertas (aunque estén en segundo
        // plano) para que generen las notificaciones de entregado/franquicia.
        if (updated) require("./sse").emitToUser(creds.user_id, { type: "envios_actualizados" });
      } catch(e) { console.error(`[CRON] MRW error user ${creds.user_id}:`, e.message); }
    }));
    console.log(`⏱️ [CRON] Vuelta MRW completa en ${Math.round((Date.now() - t0MRW) / 1000)} s (${credsList.length} cuentas)`);
  } catch(e) { console.error("[CRON] Error sync MRW:", e.message); }
  finally { global.__cronMRWRunning = false; }
}

// ── Función: sincronizar CTT Express para todos los usuarios ────────────────
// Una sola consulta paginada por usuario (ver syncCTTForUser en ctt-sync.js),
// no una por pedido como MRW.
async function syncAllCTT() {
  if (global.__cronCTTRunning) { console.log("[CRON] CTT ya en curso, saltando"); return; }
  global.__cronCTTRunning = true;
  try {
    const { syncCTTForUser } = require("./ctt-sync");
    const credsList = await db.all(`SELECT * FROM ctt_credentials WHERE area_usuario IS NOT NULL AND area_usuario != ''`).catch(() => []);
    for (const creds of credsList) {
      try {
        const r = await syncCTTForUser(db, creds);
        console.log(`✅ [CRON] CTT user ${creds.user_id}: ${r.actualizados} actualizados, ${r.encontrados} encontrados en CTT de ${r.pedidos_revisados} pedidos (${r.envios_ctt} envíos CTT)`);
      } catch(e) { console.error(`[CRON] CTT error user ${creds.user_id}:`, e.message); }
    }
  } catch(e) { console.error("[CRON] Error sync CTT:", e.message); }
  finally { global.__cronCTTRunning = false; }
}

// ── Función: reembolsos CTT/MRW por IMAP (Titan, Gmail, Outlook...) ─────────
async function syncAllIMAP() {
  try {
    const { ensureImapTable, syncIMAPForUser } = require("./imap-reembolsos");
    await ensureImapTable(db);
    const configs = await db.all(`SELECT * FROM mail_imap_cuentas`);
    for (const cfg of configs) {
      try {
        const r = await syncIMAPForUser(db, cfg, { dias: 40 });
        console.log(`✅ [CRON] IMAP ${cfg.agencia} user ${cfg.user_id}: ${r.procesados} reembolsos marcados cobrados (${r.correosCTT + r.correosMRW} correos)`);
      } catch(e) { console.error(`[CRON] IMAP ${cfg.agencia} error user ${cfg.user_id}:`, e.message); }
    }
  } catch(e) { console.error("[CRON] Error sync IMAP:", e.message); }
}

// ── Función: sincronizar PDFs de MRW via Gmail para todos los usuarios ───────
async function syncAllGmailPDF() {
  console.log("⏰ [CRON] Iniciando sync Gmail PDF MRW...");
  const fetch = (...a) => import("node-fetch").then(({ default: f }) => f(...a));
  const pdfParse = require("pdf-parse");

  async function refreshToken(userId, refreshTok) {
    const CLIENT_ID     = process.env.GMAIL_CLIENT_ID;
    const CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id:     CLIENT_ID,
        client_secret: CLIENT_SECRET,
        refresh_token: refreshTok,
        grant_type:    "refresh_token",
      }),
    });
    const data = await res.json();
    if (!data.access_token) throw new Error("No se pudo refrescar token Gmail");
    await db.run(
      "UPDATE gmail_config SET access_token = ? WHERE user_id = ?",
      [data.access_token, userId]
    );
    return data.access_token;
  }

  async function gmailFetch(userId, url, options = {}) {
    const row = await db.get(
      "SELECT access_token, refresh_token FROM gmail_config WHERE user_id = ?",
      [userId]
    );
    let token = row.access_token;
    let res = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    });
    if (res.status === 401) {
      token = await refreshToken(userId, row.refresh_token);
      res = await fetch(url, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
      });
    }
    return res;
  }

  function parsearPDFMRW(texto) {
    const registros = [];
    const reGlobal = /04700[A-Z]\d{6}/g;
    let match;
    while ((match = reGlobal.exec(texto)) !== null) {
      registros.push({ nEnvio: match[0] });
    }
    return registros;
  }

  try {
    const usuarios = await db.all(
      "SELECT user_id FROM gmail_config WHERE connected = 1"
    );
    if (!usuarios.length) {
      console.log("[CRON] Sin usuarios con Gmail conectado");
      return;
    }

    for (const { user_id } of usuarios) {
      // CTT: justificantes de pago de reembolso (van en el cuerpo del correo,
      // sin PDF) -- ver server/ctt-reembolsos.js. Antes que MRW porque el
      // bloque de MRW hace "continue" si no hay correos suyos.
      try {
        const { syncCTTReembolsosGmail } = require("./ctt-reembolsos");
        const r = await syncCTTReembolsosGmail(db, user_id, (url) => gmailFetch(user_id, url), "newer_than:40d");
        if (r.emailsLeidos) console.log(`✅ [CRON] Gmail CTT user ${user_id}: ${r.procesados} reembolsos marcados cobrados (${r.emailsLeidos} correos)`);
      } catch(e) { console.error(`[CRON] Gmail CTT error user ${user_id}:`, e.message); }
      // Hora de esta importación automática (la muestra la tarjeta de Reembolsos)
      await db.run("UPDATE gmail_config SET last_sync = now()::text WHERE user_id = $1", [user_id]).catch(() => {});

      try {
        const query = encodeURIComponent(
          '{from:mrw.es from:grupomrw.com} has:attachment filename:pdf newer_than:40d'
        );
        const listRes = await gmailFetch(
          user_id,
          `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=50`
        );
        const listData = await listRes.json();
        const messages = listData.messages || [];
        if (!messages.length) {
          console.log(`[CRON] Gmail user ${user_id}: sin emails nuevos MRW`);
          continue;
        }

        let totalMarcados = 0;
        for (const msg of messages) {
          try {
            const msgRes = await gmailFetch(
              user_id,
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`
            );
            const msgData = await msgRes.json();
            const toMadridDate = d => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid" }).format(d);
            const emailFecha = msgData.internalDate
              ? toMadridDate(new Date(parseInt(msgData.internalDate)))
              : toMadridDate(new Date());
            const partes = msgData.payload?.parts || [];
            const pdfs = partes.filter(p =>
              p.mimeType === "application/pdf" || p.filename?.toLowerCase().endsWith(".pdf")
            );

            for (const parte of pdfs) {
              const attachId = parte.body?.attachmentId;
              if (!attachId) continue;
              const attRes = await gmailFetch(
                user_id,
                `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}/attachments/${attachId}`
              );
              const attData = await attRes.json();
              const pdfBuffer = Buffer.from(attData.data, "base64url");
              const parsed = await pdfParse(pdfBuffer);
              const registros = parsearPDFMRW(parsed.text);

              for (const { nEnvio } of registros) {
                if (!nEnvio) continue;
                // Buscar el pedido por tracking_number dentro de las tiendas del usuario
                // (por shop_id O por dominio — igual que en tracking.routes.js, para no
                // perder pedidos cuya tienda se reconectó con un shop_id distinto)
                const order = await db.get(
                  `SELECT o.id FROM orders o
                   WHERE o.tracking_number = ?
                     AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = ?)
                       OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = ? AND status <> 'deleted'))`,
                  [nEnvio, user_id, user_id]
                );
                if (!order) continue;
                await db.run(
                  `INSERT INTO reembolsos_estado (user_id, order_id, estado, fecha_pago)
                   VALUES (?, ?, 'cobrado', ?)
                   ON CONFLICT (user_id, order_id) DO UPDATE SET estado = 'cobrado', fecha_pago = COALESCE(reembolsos_estado.fecha_pago, EXCLUDED.fecha_pago)`,
                  [user_id, String(order.id), emailFecha]
                );
                totalMarcados++;
              }
            }
          } catch(e) { console.error(`[CRON] Gmail msg ${msg.id} user ${user_id}:`, e.message); }
        }
        console.log(`✅ [CRON] Gmail PDF user ${user_id}: ${totalMarcados} reembolsos marcados cobrados`);
      } catch(e) { console.error(`[CRON] Gmail PDF error user ${user_id}:`, e.message); }
    }
  } catch(e) { console.error("[CRON] Error sync Gmail PDF:", e.message); }
}

// ── Arrancar los crons ───────────────────────────────────────────────────────
function startCrons() {
  // Tokens de Shopify de 24 h (apps del Dev Dashboard, ver utils/shopify-token.js):
  // renovarlos antes de que caduquen, al arrancar y cada 30 min
  const renovarTokens = () => require("./utils/shopify-token").refrescarTokensTiendas(db).catch(e => console.error("[CRON] Tokens Shopify:", e.message));
  setTimeout(renovarTokens, 10 * 1000);
  setInterval(renovarTokens, 30 * 60 * 1000);

  // Sync Shopify cada 1 minuto
  setInterval(syncAllShopifyOrders, 1 * 60 * 1000);
  // Sync CTT cada 5 minutos
  setInterval(syncAllCTT, 5 * 60 * 1000);
  // Sync Correos Express cada 5 minutos (sin credenciales, ver cex-sync.js)
  const syncCEX = () => require("./cex-sync").syncAllCEX(db).catch(e => console.error("[CRON] CEX:", e.message));
  setInterval(syncCEX, 5 * 60 * 1000);
  setTimeout(syncCEX, 2 * 60 * 1000);
  // Envío manual cada 2 minutos: pedidos con la etiqueta configurada ->
  // entregados y cobrados (ver envio-manual.js)
  const envioManual = () => require("./envio-manual").aplicarTodos(db).catch(e => console.error("[CRON] Envío manual:", e.message));
  setInterval(envioManual, 2 * 60 * 1000);
  setTimeout(envioManual, 45 * 1000);

  // También ejecutar una vez al arrancar (después de 30s para que la DB esté lista)
  setTimeout(syncAllShopifyOrders, 30 * 1000);
  // MRW: una vuelta empieza 5 min después de empezar la anterior, o nada
  // más acabar si la vuelta tardó más. Con setInterval, una vuelta de 5 min
  // y pico hacía saltar la siguiente y cada cuenta se revisaba cada 10 min.
  // De 22:00 a 8:00 (hora de España) MRW no reparte: no se revisa nada
  // (hasta las 22 para pillar el mismo día las entregas tardías de franquicias)
  // (solo se mira la hora cada 5 min, sin consultar a MRW) y a las 8:00
  // vuelve a empezar solo.
  (function bucleMRW() {
    const horaMadrid = () => Number(new Date().toLocaleString("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", hour12: false }));
    const CADA = 5 * 60 * 1000;
    let enPausa = null;
    setTimeout(async function vuelta() {
      let espera = CADA;
      try {
        const h = horaMadrid();
        const noche = h >= 22 || h < 8;
        if (noche !== enPausa) {
          console.log(noche
            ? `🌙 [CRON] MRW en pausa nocturna (hora España ${h}h) — vuelve a las 8:00`
            : `☀️ [CRON] MRW activo (hora España ${h}h)`);
          enPausa = noche;
        }
        if (!noche) {
          const t0 = Date.now();
          await syncAllMRW();
          espera = Math.max(15 * 1000, CADA - (Date.now() - t0));
        }
      } catch (e) {
        console.error("[CRON] Error en bucle MRW:", e.message);
      } finally {
        setTimeout(vuelta, espera);
      }
    }, 60 * 1000);
  })();
  setTimeout(syncAllCTT, 90 * 1000);
  // Incidencias MRW por correo (Gestión Ecom): cada 5 min, de 8:00 a 20:00
  // hora de España (el horario lo comprueba sincronizarTodas).
  const { sincronizarTodas: syncIncidenciasMRW } = require("./incidencias-mrw");
  setInterval(() => syncIncidenciasMRW().catch(() => {}), 5 * 60 * 1000);
  setTimeout(() => syncIncidenciasMRW().catch(() => {}), 2 * 60 * 1000);

  // Gasto de Meta Ads (Gastos Ads): cada hora, hoy y ayer (ver meta-ads.js)
  const syncMetaAds = () => require("./meta-ads").sincronizarTodas().catch(e => console.error("[CRON] Meta Ads:", e.message));
  setInterval(syncMetaAds, 60 * 60 * 1000);
  setTimeout(syncMetaAds, 3 * 60 * 1000);
  // Cada 10 h: repaso de los últimos 90 días (Meta a veces corrige gasto antiguo)
  const repasoMetaAds = () => require("./meta-ads").sincronizarTodas(90).catch(e => console.error("[CRON] Meta Ads 90 días:", e.message));
  setInterval(repasoMetaAds, 10 * 60 * 60 * 1000);

  console.log("✅ [CRON] Crons iniciados — Shopify cada 1min, MRW y CTT cada 5min");

  // ── Cierre de mes: comprobar cada hora si toca generar factura y resetear contadores ──
  setInterval(async () => {
    const now = new Date();
    if (now.getDate() !== 1 || now.getHours() !== 2) return; // Solo el día 1 a las 2:00
    try {
      const { PLANS } = require("./routes/billing.routes");
      const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const period = `${prevMonth.getFullYear()}-${String(prevMonth.getMonth() + 1).padStart(2, "0")}`;
      const users = await db.all(
        `SELECT id, plan, plan_status FROM users WHERE plan_status = 'active' AND plan != 'free'`
      );
      // Cargar config de Stripe para cobrar cargos variables
      let stripe = null;
      try {
        const { PLANS: _p } = require("./routes/billing.routes");
        const cfgRow = await db.get("SELECT stripe_secret_key FROM payment_config WHERE id = 1");
        const stripeKey = cfgRow?.stripe_secret_key || process.env.STRIPE_SECRET_KEY || "";
        if (stripeKey) stripe = require("stripe")(stripeKey);
      } catch(e) { console.error("[BILLING] No se pudo cargar Stripe:", e.message); }

      for (const user of users) {
        try {
          const planInfo = PLANS[user.plan];
          if (!planInfo) continue;
          const countRow = await db.get(
            `SELECT COUNT(*) as cnt FROM orders o
             WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
               AND o.created_at LIKE $2`,
            [user.id, period + "%"]
          );
          const ordersUsed = parseInt(countRow?.cnt || 0);
          const variableCost = +(ordersUsed * planInfo.price_per_order).toFixed(2);
          const total = +(planInfo.base_price + variableCost).toFixed(2);

          // Guardar factura en DB
          await db.run(
            `INSERT INTO billing_invoices (user_id, plan, period, base_price, orders_used, price_per_order, variable_cost, total)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (user_id, period) DO NOTHING`,
            [user.id, user.plan, period, planInfo.base_price, ordersUsed, planInfo.price_per_order, variableCost, total]
          );

          // Añadir cargo variable en Stripe si hay pedidos extra y el cliente tiene suscripción
          if (stripe && variableCost > 0) {
            const userRow = await db.get(
              "SELECT stripe_customer_id, stripe_subscription_id FROM users WHERE id = $1", [user.id]
            );
            if (userRow?.stripe_customer_id && userRow?.stripe_subscription_id) {
              await stripe.invoiceItems.create({
                customer:     userRow.stripe_customer_id,
                subscription: userRow.stripe_subscription_id,
                amount:       Math.round(variableCost * 100), // céntimos
                currency:     "eur",
                description:  `Pedidos extra ${period}: ${ordersUsed} pedidos × ${planInfo.price_per_order}€`,
              });
              console.log(`[BILLING] Cargo variable Stripe: user ${user.id} — ${variableCost}€ (${ordersUsed} pedidos)`);
            }
          }

          // Resetear caché del mes anterior
          await db.run(
            `UPDATE users SET monthly_orders_cache = 0, monthly_orders_month = $1,
             billing_cycle_start = $2 WHERE id = $3`,
            [period.slice(0, 7), new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), user.id]
          );
          console.log(`[BILLING] Factura ${period} generada para user ${user.id}: ${total}€`);
        } catch(e) { console.error(`[BILLING] Error user ${user.id}:`, e.message); }
      }
    } catch(e) { console.error("[BILLING] Error cierre de mes:", e.message); }
  }, 60 * 60 * 1000); // cada hora

  // Sync Gmail PDF MRW: a las 8:00 y 20:00 hora España
  setInterval(async () => {
    const now = new Date();
    const horaEspaña = parseInt(new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", hour: "numeric", hour12: false }).format(now));
    if (horaEspaña !== 8 && horaEspaña !== 20) return;
    await syncAllGmailPDF();
    await syncAllIMAP();
  }, 60 * 60 * 1000); // comprueba cada hora

  // Keep-alive: ping cada 10 min para que Render no duerma el servidor
  const APP_URL = process.env.APP_URL || "https://profit-cod.onrender.com";
  setInterval(async () => {
    try {
      await fetch(`${APP_URL}/api/health`);
      console.log("💓 [KEEP-ALIVE] ping ok");
    } catch(e) { console.log("💓 [KEEP-ALIVE] ping error:", e.message); }
  }, 10 * 60 * 1000);
}

module.exports = { startCrons };