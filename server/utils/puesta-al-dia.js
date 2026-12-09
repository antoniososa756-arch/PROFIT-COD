// Puesta al día de una cuenta al activar un plan de pago (webhook de Stripe /
// captura de PayPal). Las sincronizaciones de fondo (cron.js) no miran el plan
// ni si la cuenta está desactivada -- solo se bloquea VER los datos --, así que
// lo normal es que todo esté ya al día. Esto cubre los huecos: tienda cuyo
// token falló un tiempo, webhooks perdidos, correo de reembolsos que no se
// leyó... Así el cliente ve todo como si hubiera estado pagando.
//
// 1. Pedidos de Shopify desde el día 1 del mes pasado: nuevos se insertan y
//    los existentes se actualizan (sin pisar estados finales ni los de agencia).
// 2. Seguimiento CTT y Correos Express de esa cuenta (MRW lo hace el cron cada
//    5 min por tandas).
// 3. Reembolsos por correo IMAP de cada agencia, mirando 70 días atrás.
// 4. Envío manual (etiqueta).

const en_curso = new Set();

function mapStatus(o) {
  if (o.cancelled_at) return "cancelado";
  if (o.financial_status === "refunded") return "devuelto";
  if (o.fulfillment_status === "fulfilled") return "enviado";
  if (o.fulfillment_status === "partial") return "en_preparacion";
  return "pendiente";
}

async function pedidosShopify(db, userId) {
  const n = new Date();
  const desde = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1) - 2 * 3600 * 1000).toISOString();
  const shops = await db.all("SELECT id, shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'", [userId]);
  let total = 0;
  for (const shop of shops) {
    try {
      let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=any&limit=250&created_at_min=${desde}`;
      while (url) {
        const r = await fetch(url, { headers: { "X-Shopify-Access-Token": shop.access_token }, signal: AbortSignal.timeout(60000) });
        if (!r.ok) { console.warn(`[PUESTA AL DIA] ${shop.shop_domain}: Shopify ${r.status}`); break; }
        const { orders } = await r.json();
        for (const o of orders || []) {
          const cn = o.customer ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim() : "Desconocido";
          await db.run(
            `INSERT INTO orders (shop_id, shop_domain, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, cancelled_at, raw_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT(order_id) DO UPDATE SET
               fulfillment_status = CASE
                 WHEN orders.fulfillment_status IN ('entregado','devuelto','destruido','cancelado') THEN orders.fulfillment_status
                 WHEN EXCLUDED.fulfillment_status = 'cancelado' THEN EXCLUDED.fulfillment_status
                 WHEN orders.tracking_number IS NOT NULL AND orders.tracking_number != '' THEN orders.fulfillment_status
                 ELSE EXCLUDED.fulfillment_status
               END,
               financial_status = EXCLUDED.financial_status,
               tracking_number  = COALESCE(EXCLUDED.tracking_number, orders.tracking_number),
               total_price      = EXCLUDED.total_price,
               cancelled_at     = EXCLUDED.cancelled_at,
               raw_json         = EXCLUDED.raw_json
             WHERE orders.raw_json IS DISTINCT FROM EXCLUDED.raw_json`,
            [shop.id, shop.shop_domain, String(o.id), o.name || String(o.order_number), cn,
             mapStatus(o), o.financial_status || null, o.fulfillments?.[0]?.tracking_number || null,
             o.total_price, o.currency, o.created_at, o.cancelled_at || null, JSON.stringify(o)]
          );
          total++;
        }
        const nm = (r.headers.get("Link") || "").match(/<([^>]+)>;\s*rel="next"/);
        url = nm ? nm[1] : null;
      }
      await db.run("UPDATE shops SET last_sync = now()::text WHERE id = $1", [shop.id]).catch(() => {});
    } catch (e) { console.warn(`[PUESTA AL DIA] ${shop.shop_domain}:`, e.message); }
  }
  return total;
}

async function ponerAlDia(db, userId) {
  if (en_curso.has(userId)) return;
  en_curso.add(userId);
  const log = [];
  try {
    try { log.push(`pedidos Shopify revisados: ${await pedidosShopify(db, userId)}`); } catch (e) { log.push("pedidos: " + e.message); }

    try {
      const creds = await db.get("SELECT * FROM ctt_credentials WHERE user_id = $1 AND area_usuario IS NOT NULL AND area_usuario != ''", [userId]);
      if (creds) { const r = await require("../ctt-sync").syncCTTForUser(db, creds); log.push(`CTT: ${r.actualizados} actualizados`); }
    } catch (e) { log.push("CTT: " + e.message); }

    try { const r = await require("../cex-sync").syncCEXForUser(db, userId, { limite: 400 }); log.push(`CEX: ${JSON.stringify(r)}`); } catch (e) { log.push("CEX: " + e.message); }

    try {
      const { ensureImapTable, syncIMAPForUser } = require("../imap-reembolsos");
      await ensureImapTable(db);
      const cfgs = await db.all("SELECT * FROM mail_imap_cuentas WHERE user_id = $1", [userId]);
      for (const cfg of cfgs) {
        try { const r = await syncIMAPForUser(db, cfg, { dias: 70 }); log.push(`reembolsos ${cfg.agencia}: ${r.procesados} cobrados`); }
        catch (e) { log.push(`reembolsos ${cfg.agencia}: ${e.message}`); }
      }
    } catch (e) { log.push("reembolsos: " + e.message); }

    try {
      const em = require("../envio-manual");
      await em.asegurarTabla(db);
      const cfg = await db.get("SELECT etiqueta FROM envio_manual_config WHERE user_id = $1", [userId]);
      if (cfg) await em.aplicarParaUsuario(db, userId, cfg.etiqueta);
    } catch (e) {}

    try { require("../sse").emitToUser(userId, { type: "envios_actualizados" }); } catch (e) {}
  } finally {
    en_curso.delete(userId);
    console.log(`[PUESTA AL DIA] user ${userId}: ${log.join(" · ")}`);
  }
}

module.exports = { ponerAlDia };
