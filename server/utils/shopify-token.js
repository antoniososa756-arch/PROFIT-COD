// Tokens de Shopify para apps del Dev Dashboard (creadas desde el 1-dic-2026).
//
// Shopify ya no acepta tokens permanentes (shpat_ "non-expiring") en apps
// nuevas: el Admin API responde 403 "Non-expiring access tokens are no longer
// accepted". Para una app propia en una tienda de la misma organización se usa
// el "client credentials grant": con Client ID + Client secret se pide un token
// que dura 24 h y se vuelve a pedir igual cuando va a caducar (no hay refresh
// token). Ver https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
//
// Las tiendas conectadas así guardan shops.client_id y shops.app_secret (=
// Client secret, que también firma los webhooks) y shops.token_expires_at.
// refrescarTokensTiendas() las renueva antes de que caduquen, así el resto del
// código sigue leyendo shops.access_token como siempre.

async function pedirTokenClientCredentials(shop, clientId, clientSecret) {
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j = {};
  try { j = JSON.parse(text); } catch (e) {}
  if (!r.ok || !j.access_token) {
    const err = j.error || j.errors || text.slice(0, 200);
    if (String(err).includes("shop_not_permitted"))
      throw new Error("Shopify no permite esta app en esta tienda: la app debe estar creada en el Dev Dashboard de la MISMA organización que la tienda.");
    if (r.status === 400 || r.status === 401)
      throw new Error("Client ID o Client secret incorrectos (o la app no está instalada en la tienda).");
    throw new Error(`Shopify respondió ${r.status}: ${typeof err === "string" ? err : JSON.stringify(err)}`);
  }
  const segundos = parseInt(j.expires_in, 10) || 86399;
  return { accessToken: j.access_token, expiresAt: new Date(Date.now() + segundos * 1000).toISOString(), scope: j.scope || "" };
}

async function asegurarColumnas(db) {
  await db.run(`ALTER TABLE shops ADD COLUMN IF NOT EXISTS client_id TEXT`).catch(() => {});
  await db.run(`ALTER TABLE shops ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ`).catch(() => {});
}

// Renueva los tokens que caducan en menos de 3 h (tiendas con client_id).
async function refrescarTokensTiendas(db) {
  await asegurarColumnas(db);
  const tiendas = await db.all(
    `SELECT id, shop_domain, client_id, app_secret FROM shops
      WHERE client_id IS NOT NULL AND client_id <> '' AND status <> 'deleted'
        AND (token_expires_at IS NULL OR token_expires_at < now() + interval '3 hours')`
  ).catch(() => []);
  let ok = 0;
  for (const t of tiendas) {
    try {
      const tk = await pedirTokenClientCredentials(t.shop_domain, t.client_id, t.app_secret);
      await db.run(`UPDATE shops SET access_token = $1, token_expires_at = $2 WHERE id = $3`, [tk.accessToken, tk.expiresAt, t.id]);
      ok++;
    } catch (e) {
      console.warn(`[SHOPIFY] No se pudo renovar el token de ${t.shop_domain}:`, e.message);
    }
  }
  if (ok) console.log(`[SHOPIFY] Tokens renovados: ${ok}`);
  return ok;
}

module.exports = { pedirTokenClientCredentials, refrescarTokensTiendas, asegurarColumnas };
