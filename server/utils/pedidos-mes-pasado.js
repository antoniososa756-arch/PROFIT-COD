// Pedidos del MES PASADO (mes natural, hora de España) de las tiendas de una
// cuenta, contados directamente en Shopify (orders/count.json). Sirve para que
// el plan que se le ofrece al cliente vaya según los pedidos reales que tuvo,
// aunque ProfitCOD no los tenga todos guardados (cuenta vetada o desactivada,
// tienda que no sincronizó, etc.) y aunque él no pueda ver esos pedidos.
// Si Shopify no responde para una tienda, se usa lo que haya en la base de
// datos para esa tienda. Se guarda 1 h en memoria por cuenta.

const CACHE_MS = 60 * 60 * 1000;
const cache = new Map(); // userId -> { t, data }
const enCurso = new Map(); // userId -> Promise (no contar dos veces a la vez)

async function limitesMesPasado(db) {
  const r = await db.get(`
    SELECT ((date_trunc('month', now() AT TIME ZONE 'Europe/Madrid') - interval '1 month') AT TIME ZONE 'Europe/Madrid') AS desde,
           (date_trunc('month', now() AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'Europe/Madrid') AS hasta`);
  return { desde: new Date(r.desde).toISOString(), hasta: new Date(r.hasta).toISOString() };
}

async function contarEnShopify(shop, desde, hasta) {
  const url = `https://${shop.shop_domain}/admin/api/2024-10/orders/count.json?status=any&created_at_min=${encodeURIComponent(desde)}&created_at_max=${encodeURIComponent(hasta)}`;
  const r = await fetch(url, { headers: { "X-Shopify-Access-Token": shop.access_token }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Shopify ${r.status}`);
  const j = await r.json();
  if (typeof j.count !== "number") throw new Error("Respuesta sin count");
  return j.count;
}

function pedidosMesPasado(db, userId, { forzar = false } = {}) {
  const c = cache.get(userId);
  if (!forzar && c && Date.now() - c.t < CACHE_MS) return Promise.resolve(c.data);
  if (enCurso.has(userId)) return enCurso.get(userId);
  const p = calcular(db, userId).finally(() => enCurso.delete(userId));
  enCurso.set(userId, p);
  return p;
}

async function calcular(db, userId) {
  const { desde, hasta } = await limitesMesPasado(db);
  // Todas sus tiendas no borradas (también las desactivadas), una vez por dominio
  const shops = await db.all(
    `SELECT /*todas-las-tiendas*/ DISTINCT ON (shop_domain) id, shop_domain, access_token FROM shops
      WHERE user_id = $1 AND status <> 'deleted' ORDER BY shop_domain, (status = 'active') DESC, id DESC`, [userId]);
  const tiendas = [];
  for (const shop of shops) {
    let n = null, fuente = "shopify";
    try { n = await contarEnShopify(shop, desde, hasta); } catch (e) { n = null; }
    // Lo guardado en ProfitCOD de esa tienda: si Shopify falla, o si por lo
    // que sea tenemos más (nunca contar de menos)
    const row = await db.get(
      `SELECT COUNT(*)::int AS n FROM orders o
        WHERE COALESCE(o.shop_domain, (SELECT shop_domain FROM shops WHERE id = o.shop_id)) = $1
          AND o.created_at::timestamptz >= $2 AND o.created_at::timestamptz < $3`,
      [shop.shop_domain, desde, hasta]).catch(() => null);
    const enBD = row?.n || 0;
    if (n == null || enBD > n) { fuente = n == null ? "profitcod" : "profitcod (más que Shopify)"; n = Math.max(n || 0, enBD); }
    tiendas.push({ tienda: shop.shop_domain, pedidos: n, fuente });
  }
  const data = { desde, hasta, total: tiendas.reduce((s, t) => s + t.pedidos, 0), tiendas };
  cache.set(userId, { t: Date.now(), data });
  return data;
}

module.exports = { pedidosMesPasado };
