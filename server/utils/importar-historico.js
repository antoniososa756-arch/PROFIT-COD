// Importar el histórico de pedidos de las tiendas de una cuenta (botón
// "Sincronizar 6 meses" de Gestión de clientes, solo admin).
//
// Al conectar una tienda solo se traen los pedidos desde el día 1 del mes
// anterior (connect-token en shopify.routes.js). Esto trae los de los últimos
// N meses (desde el día 1 de ese mes). Los pedidos que ya están en ProfitCOD
// NO se tocan (ON CONFLICT DO NOTHING): no se pisan estados de agencia,
// etiquetas ni nada; solo se añaden los que faltan, sin avisos de pedido nuevo.
//
// Shopify solo da pedidos de más de 60 días si la app tiene el permiso
// read_all_orders: se comprueba y se avisa si falta.

function mapSyncStatus(o) {
  if (o.cancelled_at) return "cancelado";
  if (o.financial_status === "refunded") return "devuelto";
  if (o.fulfillment_status === "fulfilled") return "enviado";
  if (o.fulfillment_status === "partial") return "en_preparacion";
  return "pendiente";
}

async function tienePermisoTodos(shop) {
  try {
    const r = await fetch(`https://${shop.shop_domain}/admin/oauth/access_scopes.json`, {
      headers: { "X-Shopify-Access-Token": shop.access_token },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.access_scopes || []).some(s => s.handle === "read_all_orders");
  } catch (e) { return null; }
}

async function importarHistorico(db, userId, meses = 6) {
  const n = new Date();
  const desde = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - meses, 1)).toISOString();
  const shops = await db.all(
    "SELECT id, shop_domain, access_token FROM shops WHERE user_id = $1 AND status = 'active'", [userId]);
  const tiendas = [];
  for (const shop of shops) {
    const t = { tienda: shop.shop_domain, revisados: 0, nuevos: 0, mas_antiguo: null, permiso_todos: null, error: null };
    try {
      t.permiso_todos = await tienePermisoTodos(shop);
      let url = `https://${shop.shop_domain}/admin/api/2024-10/orders.json?status=any&limit=250&created_at_min=${desde}`;
      while (url) {
        const r = await fetch(url, { headers: { "X-Shopify-Access-Token": shop.access_token }, signal: AbortSignal.timeout(60000) });
        if (!r.ok) { t.error = `Shopify respondió ${r.status}`; break; }
        const { orders } = await r.json();
        for (const o of orders || []) {
          const cn = o.customer ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim() : "Desconocido";
          const res = await db.run(
            `INSERT INTO orders (shop_id, shop_domain, order_id, order_number, customer_name, fulfillment_status, financial_status, tracking_number, total_price, currency, created_at, cancelled_at, raw_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT(order_id) DO NOTHING`,
            [shop.id, shop.shop_domain, String(o.id), o.name || String(o.order_number), cn,
             mapSyncStatus(o), o.financial_status || null, o.fulfillments?.[0]?.tracking_number || null,
             o.total_price, o.currency, o.created_at, o.cancelled_at || null, JSON.stringify(o)]
          );
          t.revisados++;
          if (res.changes) t.nuevos++;
          if (!t.mas_antiguo || o.created_at < t.mas_antiguo) t.mas_antiguo = o.created_at;
        }
        const nm = (r.headers.get("Link") || "").match(/<([^>]+)>;\s*rel="next"/);
        url = nm ? nm[1] : null;
      }
    } catch (e) { t.error = e.message; }
    tiendas.push(t);
  }
  return { desde: desde.slice(0, 10), tiendas };
}

module.exports = { importarHistorico };
