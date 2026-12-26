// server/cex-sync.js — Sincronización con Correos Express (CEX).
//
// Sin credenciales: se lee la página pública de seguimiento de CEX
// (s.correosexpress.com/SeguimientoSinCP/search-es?tracking-number=N), la
// misma que abre su web al buscar un envío. Trae todos los movimientos con
// fecha, población y estado, incluido DEVUELTO.
// Si esa página falla, respaldo: API pública de Correos (la que usa
// correosexpress.es), que tiene los mismos movimientos salvo la devolución.
//
// Pedidos de CEX = orders.carrier 'cex': seguimiento de 16 dígitos o Shopify
// con "Correos Express" (trigger en db.js). Se sincronizan todas las cuentas
// que tengan pedidos de CEX, sin activar nada.
//
// Estados -> ProfitCOD:
//   INFORMADO, GRABADO                 -> pendiente (aún no entregado a CEX)
//   ADMITIDO, EN RUTA…, REDIRIGIDO,
//   EN DESTINO, EN REPARTO, NUEVO
//   REPARTO, ESTACIONADO (fallido)     -> en_transito (con el motivo en el texto)
//   EN ALMACÉN / oficina / Citypaq     -> franquicia (llamar al cliente)
//   ENTREGADO                          -> entregado
//   DEVUELTO / DEVOLUCIÓN              -> devuelto

const ENTIDADES = { aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú",
  ntilde: "ñ", Ntilde: "Ñ", uuml: "ü", Uuml: "Ü", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", ordm: "º", ordf: "ª", hellip: "…", ldquo: "“", rdquo: "”" };
function decodificar(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-zA-Z]+);/g, (m, e) => ENTIDADES[e] ?? m)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Movimientos de la página de CEX, del más reciente al más antiguo:
// [{ fecha: "19/10/2026 14:45", poblacion, codigo: "DEVUELTO", texto }]
function parsearPaginaCEX(html) {
  const filas = [];
  const re = /<td data-th="Fechas\/hora">([\s\S]*?)<\/td>\s*<td data-th="Poblaci[^"]*">([\s\S]*?)<\/td>\s*<td data-th="Estado">([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const fecha = decodificar(m[1]).replace(/^[A-Za-zÁÉÍÓÚáéíóú]+\s+/, ""); // quita "Lun "
    const texto = decodificar(m[3]);
    const codigo = (texto.split(".")[0] || "").trim().toUpperCase();
    filas.push({ fecha, poblacion: decodificar(m[2]), codigo, texto });
  }
  return filas;
}

async function consultarWebCEX(trk) {
  const r = await fetch(`https://s.correosexpress.com/SeguimientoSinCP/search-es?tracking-number=${encodeURIComponent(trk)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "text/html", "Accept-Language": "es-ES,es;q=0.9" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`CEX web ${r.status}`);
  return parsearPaginaCEX(await r.text());
}

// Respaldo: API de Correos -> mismo formato que la web (más reciente primero)
async function consultarApiCorreos(trk) {
  const r = await fetch(`https://api1.correos.es/digital-services/searchengines/api/v1/envios?text=${encodeURIComponent(trk)}&language=ES`, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Correos API ${r.status}`);
  const j = await r.json();
  const ev = (j?.shipment?.[0]?.events || []).filter(e => e.summaryText);
  return ev.reverse().map(e => ({
    fecha: `${e.eventDate} ${String(e.eventTime || "").slice(0, 5)}`, poblacion: "",
    codigo: String(e.summaryText).toUpperCase(), texto: `${String(e.summaryText).toUpperCase()}. ${String(e.extendedText || "").replace(/\s+/g, " ").trim()}`,
  }));
}

async function consultarEnvioCEX(trk) {
  try {
    const filas = await consultarWebCEX(trk);
    if (filas.length) return { filas, fuente: "cex" };
  } catch (e) { /* respaldo */ }
  const filas = await consultarApiCorreos(trk);
  return { filas, fuente: "correos" };
}

// Etiqueta hecha pero el paquete aún no está en manos de CEX
const SIN_RECOGER = /^(INFORMADO|GRABADO)/;

function mapCEXStatus(filas) {
  const ult = filas?.[0];
  if (!ult) return null;
  const c = `${ult.codigo} ${ult.texto}`.toUpperCase();
  if (/DEVUELT|DEVOLUC/.test(c)) return "devuelto";
  if (/^ENTREGADO/.test(ult.codigo)) return "entregado";
  if (/ALMAC[EÉ]N|OFICINA|CITYPAQ|PUNTO DE|DISPONIBLE|RECOGER/.test(ult.codigo)) return "franquicia";
  if (SIN_RECOGER.test(ult.codigo)) return "pendiente";
  return "en_transito";
}

// "19/10/2026 14:45" (hora de España) -> ISO, para envio_desde
function fechaISO(f) {
  const m = String(f || "").match(/(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00+01:00`).toISOString();
}

// Sincroniza los pedidos abiertos de CEX de una cuenta. Tope por vuelta para no
// saturar a CEX: primero los que están en reparto/almacén (cambian hoy), luego
// el que lleve más tiempo sin revisar.
async function syncCEXForUser(db, userId, { limite = 120 } = {}) {
  await db.run(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_cex_check TEXT`).catch(() => {});
  const desde = require("./tracking-config").trackingDesde();
  const pedidos = await db.all(
    `SELECT o.id, btrim(o.tracking_number) AS trk, o.fulfillment_status, o.mrw_estado_texto
       FROM orders o
      WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1)
         OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
        AND o.carrier = 'cex'
        AND COALESCE(btrim(o.tracking_number), '') <> ''
        AND (o.fulfillment_status IS NULL OR o.fulfillment_status NOT IN ('entregado','devuelto','destruido','cancelado'))
        AND o.created_at >= $2
      ORDER BY (o.mrw_estado_texto ILIKE 'EN REPARTO%' OR o.mrw_estado_texto ILIKE 'ESTACIONADO%' OR o.mrw_estado_texto ILIKE 'EN ALMAC%') DESC,
               o.last_cex_check ASC NULLS FIRST
      LIMIT $3`,
    [userId, desde, limite]
  );
  let revisados = 0, actualizados = 0, errores = 0, i = 0;
  async function worker() {
    while (i < pedidos.length) {
      const p = pedidos[i++];
      try {
        const { filas } = await consultarEnvioCEX(p.trk);
        revisados++;
        await db.run(`UPDATE orders SET last_cex_check = now()::text WHERE id = $1`, [p.id]).catch(() => {});
        if (!filas.length) continue;
        const ult = filas[0];
        const texto = `${ult.texto}${ult.poblacion ? ` (${ult.poblacion})` : ""}`.slice(0, 500);
        // Fecha de salida (para los días en franquicia): primer movimiento real
        const salida = [...filas].reverse().find(f => !SIN_RECOGER.test(f.codigo));
        await db.run(
          `UPDATE orders SET mrw_estado_texto = $1, mrw_rejected = false, envio_desde = COALESCE(envio_desde, $3) WHERE id = $2`,
          [texto, p.id, salida ? fechaISO(salida.fecha) : null]
        ).catch(() => {});
        const nuevo = mapCEXStatus(filas);
        if (nuevo && nuevo !== p.fulfillment_status) {
          await db.run(`UPDATE orders SET fulfillment_status = $1, updated_at = now()::text WHERE id = $2`, [nuevo, p.id]);
          actualizados++;
        }
      } catch (e) {
        errores++;
        await db.run(`UPDATE orders SET last_cex_check = now()::text WHERE id = $1`, [p.id]).catch(() => {});
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (actualizados) require("./sse").emitToUser(userId, { type: "envios_actualizados" });
  return { pedidos: pedidos.length, revisados, actualizados, errores };
}

// Todas las cuentas con pedidos abiertos de CEX
async function syncAllCEX(db) {
  if (global.__cronCEXRunning) return;
  global.__cronCEXRunning = true;
  try {
    const desde = require("./tracking-config").trackingDesde();
    // Dueño de cada pedido abierto de CEX (por la tienda del pedido)
    const cuentas = await db.all(
      `SELECT DISTINCT s.user_id FROM orders o JOIN shops s ON s.shop_domain = COALESCE(o.shop_domain, (SELECT shop_domain FROM shops WHERE id = o.shop_id))
        WHERE o.carrier = 'cex' AND s.status <> 'deleted' AND o.created_at >= $1
          AND (o.fulfillment_status IS NULL OR o.fulfillment_status NOT IN ('entregado','devuelto','destruido','cancelado'))`,
      [desde]
    ).catch(() => []);
    for (const c of cuentas) {
      try {
        const r = await syncCEXForUser(db, c.user_id);
        if (r.pedidos) console.log(`✅ [CRON] CEX user ${c.user_id}: ${r.actualizados} actualizados de ${r.revisados} revisados${r.errores ? `, ${r.errores} errores` : ""}`);
      } catch (e) { console.error(`[CRON] CEX error user ${c.user_id}:`, e.message); }
    }
  } finally { global.__cronCEXRunning = false; }
}

module.exports = { parsearPaginaCEX, consultarEnvioCEX, mapCEXStatus, syncCEXForUser, syncAllCEX };
