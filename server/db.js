const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // SSL solo con la URL externa (host con dominio, p.ej. dpg-xxx.oregon-postgres.render.com).
  // La "Internal Database URL" de Render (host sin dominio, dpg-xxx-a) va por la
  // red privada: sin SSL y sin contar como ancho de banda facturable.
  ssl: process.env.NODE_ENV === "production" && /@[^/:]+\.[^/:]+/.test(process.env.DATABASE_URL || "")
    ? { rejectUnauthorized: false } : false,
  // Por defecto pg solo abre 10 conexiones a la vez. La página de Leads
  // dispara muchas consultas de golpe cada 20s (más con las tarjetas nuevas
  // de hoy) y las llenaba todas, dejando a CUALQUIER otra parte de la app
  // (ej. Métricas) esperando en fila por una conexión libre aunque sus
  // propias consultas no tuvieran nada que ver ni fueran lentas.
  max: 20,
});

// Consultas de una petición GET que el navegador abandona (cambió de sección
// a mitad de carga): se cancelan en Postgres en vez de seguir ocupando la base
// de datos y dejar en cola a la sección nueva. index.js abre el contexto por
// petición; sin contexto (crons, webhooks, POST...) va directo al pool.
const { AsyncLocalStorage } = require("async_hooks");
const reqStore = new AsyncLocalStorage();

// Cuentas de apoyo limitadas a algunas tiendas (users.allowed_shops, ver
// middlewares/auth.js): durante su petición, toda consulta que saque "las
// tiendas de la cuenta" (FROM shops WHERE user_id = $N, o s.user_id = $N) solo
// ve las permitidas. Así Pedidos, Gestión Ecom, Métricas, Rentabilidad... se
// filtran a la vez sin tocar cada ruta. Una consulta que deba ver siempre todas
// (límite del plan, facturación) lleva el comentario /*todas-las-tiendas*/.
const tiendasStore = new AsyncLocalStorage();
function filtrarTiendas(text) {
  const ctx = tiendasStore.getStore();
  if (!ctx || !ctx.dominios || typeof text !== "string" || !text.includes("shops") || text.includes("/*todas-las-tiendas*/")) return text;
  const lista = ctx.dominios.filter(d => /^[a-z0-9.-]+$/i.test(d)).map(d => `'${d.toLowerCase()}'`).join(",") || "''";
  return text
    .replace(/(FROM shops WHERE (?:(?:id|shop_domain|LOWER\(shop_domain\)) = \$\d+ AND )?user_id = \$\d+)/g, `$1 AND lower(shop_domain) IN (${lista})`)
    .replace(/\(s\.user_id = (\$\d+) OR/g, `((s.user_id = $1 AND lower(s.shop_domain) IN (${lista})) OR`);
}

async function q(text, params) {
  text = filtrarTiendas(text);
  const st = reqStore.getStore();
  if (!st) return pool.query(text, params);
  if (st.cancelled) throw new Error("Petición abandonada por el cliente");
  const client = await pool.connect();
  const pid = client.processID;
  st.pids.add(pid);
  try {
    return await client.query(text, params);
  } finally {
    st.pids.delete(pid);
    // No devolver la conexión al pool hasta que la cancelación haya llegado,
    // para que no le caiga a la consulta de otra petición.
    const c = st.cancels.get(pid);
    if (c) await c.catch(() => {});
    client.release();
  }
}

function cancelarConsultasPeticion(st) {
  st.cancelled = true;
  for (const pid of st.pids) {
    st.cancels.set(pid, pool.query("SELECT pg_cancel_backend($1)", [pid]));
  }
}

// Helper para compatibilidad con el código existente (que usa db.run, db.get, db.all)
const db = {
  query: (text, params) => q(text, params),

  run: (text, params = []) => {
    // Convertir ? a $1, $2... (SQLite → PostgreSQL)
    let i = 0;
    const pgText = text.replace(/\?/g, () => `$${++i}`);
    return q(pgText, params).then(res => ({
      lastID: res.rows[0]?.id,
      changes: res.rowCount,
    }));
  },

  get: (text, params = []) => {
    let i = 0;
    const pgText = text.replace(/\?/g, () => `$${++i}`);
    return q(pgText, params).then(res => res.rows[0] || null);
  },

  all: (text, params = []) => {
    let i = 0;
    const pgText = text.replace(/\?/g, () => `$${++i}`);
    return q(pgText, params).then(res => res.rows);
  },

  reqStore,
  tiendasStore,
  filtrarTiendas,
  cancelarConsultasPeticion,

  serialize: (fn) => fn(),
};

// Inicializar tablas
async function initDB() {
  // Si un arranque anterior dejó corriendo el relleno masivo de orders (un
  // único UPDATE de toda la tabla), sus bloqueos dejaban los ALTER TABLE de
  // abajo en cola y TODA consulta a orders esperando detrás: el login se
  // quedaba en "Entrando...". Se cancela; el relleno ahora va por tandas.
  try {
    const r = await pool.query(`
      SELECT pg_cancel_backend(pid) FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND state <> 'idle'
        AND (query LIKE 'UPDATE orders SET customer_email =%' OR query LIKE 'UPDATE orders SET note = profit_note%'
             OR (wait_event_type = 'Lock' AND (query ~* '^\\s*(ALTER TABLE|CREATE INDEX|DROP TRIGGER|CREATE TRIGGER)')))`);
    if (r.rowCount) console.log(`[DB] Rellenos antiguos cancelados: ${r.rowCount}`);
  } catch (e) { console.warn("Cancelar rellenos:", e.message); }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'cliente',
      created_at TEXT NOT NULL,
      mrw_user TEXT,
      mrw_password TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS shops (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      access_token TEXT NOT NULL,
      app_secret TEXT,
      shop_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_sync TEXT,
      created_at TEXT NOT NULL DEFAULT now()::text,
      UNIQUE(user_id, shop_domain),
      FOREIGN KEY(user_id) REFERENCES users(id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      shop_id INTEGER,
      order_id TEXT UNIQUE,
      order_number TEXT,
      created_at TEXT,
      customer_name TEXT,
      total_price REAL,
      currency TEXT,
      fulfillment_status TEXT,
      financial_status TEXT,
      tracking_number TEXT,
      carrier TEXT,
      raw_json TEXT,
      updated_at TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gastos_fijos (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      nombre TEXT NOT NULL,
      precio_unit REAL DEFAULT NULL,
      fijo INTEGER DEFAULT 0,
      orden INTEGER DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gastos_fijos_valores (
      id SERIAL PRIMARY KEY,
      gasto_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      mes TEXT NOT NULL,
      valor REAL DEFAULT 0,
      UNIQUE(gasto_id, user_id, mes)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gastos_fijos_precios (
      id SERIAL PRIMARY KEY,
      gasto_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      mes TEXT NOT NULL,
      precio_unit REAL DEFAULT 0,
      UNIQUE(gasto_id, user_id, mes)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS impuestos (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      nombre TEXT NOT NULL,
      porcentaje REAL DEFAULT 0,
      fijo INTEGER DEFAULT 0,
      orden INTEGER DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gastos_varios (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      mes TEXT NOT NULL,
      shopify REAL DEFAULT 0,
      UNIQUE(user_id, shop_domain, mes)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ads (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      date TEXT NOT NULL,
      meta REAL DEFAULT 0,
      tiktok REAL DEFAULT 0,
      UNIQUE(user_id, shop_domain, date)
    )
  `);

  // Añadir columnas nuevas si no existen (migraciones seguras)
try { await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS financial_status TEXT`); } catch(e) {}
  try { await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS raw_json TEXT`); } catch(e) {}
  try { await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shop_domain TEXT`); } catch(e) {}
  try { await pool.query(`ALTER TABLE shops ADD COLUMN IF NOT EXISTS notification_color TEXT DEFAULT '#3b82f6'`); } catch(e) {}

  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      subscription TEXT NOT NULL,
      created_at TEXT DEFAULT now()::text
    )
  `);

await pool.query(`
    CREATE TABLE IF NOT EXISTS productos_stock (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      product_id TEXT NOT NULL,
      stock INTEGER DEFAULT 0,
      stock_minimo INTEGER DEFAULT 5,
      costo_compra NUMERIC(10,2) DEFAULT 0,
      UNIQUE(user_id, shop_domain, product_id)
    )
  `);
  await pool.query(`ALTER TABLE productos_stock ADD COLUMN IF NOT EXISTS costo_compra NUMERIC(10,2) DEFAULT 0`);

await pool.query(`
    CREATE TABLE IF NOT EXISTS gastos_fijos_precios_globales (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE,
      precio_mrw NUMERIC(10,2) DEFAULT 0,
      precio_logistica NUMERIC(10,2) DEFAULT 0
    )
  `);
  // Precio por envío del resto de agencias, JSON { ctt: 3.9, ... } (MRW sigue
  // en precio_mrw por compatibilidad).
  await pool.query(`ALTER TABLE gastos_fijos_precios_globales ADD COLUMN IF NOT EXISTS precios_agencia TEXT`).catch(() => {});
  // Comisión COD por agencia (JSON { id: { fijo, pct } }), ver precios-globales
  await pool.query(`ALTER TABLE gastos_fijos_precios_globales ADD COLUMN IF NOT EXISTS comisiones_agencia TEXT`).catch(() => {});

await pool.query(`
    CREATE TABLE IF NOT EXISTS informes_ingresos_manuales (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      mes TEXT NOT NULL,
      columna INTEGER NOT NULL,
      nombre TEXT DEFAULT '',
      valor NUMERIC(10,2) DEFAULT 0,
      UNIQUE(user_id, shop_domain, mes, columna)
    )
  `);

await pool.query(`
    CREATE TABLE IF NOT EXISTS productos_variantes_config (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      unidades_por_venta INTEGER DEFAULT 1,
      UNIQUE(user_id, shop_domain, variant_id)
    )
  `);

await pool.query(`
    CREATE TABLE IF NOT EXISTS entradas_mercancia (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      cantidad INTEGER NOT NULL,
      stock_anterior INTEGER NOT NULL,
      stock_nuevo INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT now()::text
    )
  `);
await pool.query(`ALTER TABLE productos_stock ADD COLUMN IF NOT EXISTS costo_compra NUMERIC(10,2) DEFAULT 0`);

await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_movements (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      product_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_number TEXT,
      movement_type TEXT NOT NULL,
      units INTEGER NOT NULL,
      movement_date DATE NOT NULL,
      UNIQUE(user_id, order_id, product_id, movement_type)
    )
  `);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_stock_movements_user_product ON stock_movements(user_id, product_id)`);

await pool.query(`
    CREATE TABLE IF NOT EXISTS product_groups (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      UNIQUE(user_id, name)
    )
  `);
await pool.query(`
    CREATE TABLE IF NOT EXISTS product_group_members (
      group_id INTEGER NOT NULL REFERENCES product_groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      product_id TEXT NOT NULL,
      shop_domain TEXT NOT NULL,
      PRIMARY KEY(group_id, product_id)
    )
  `);
await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pgm_user_product ON product_group_members(user_id, product_id)`);

await pool.query(`
    CREATE TABLE IF NOT EXISTS reembolsos_estado (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      order_id TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente',
      UNIQUE(user_id, order_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS reclamos_mrw (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      order_id TEXT NOT NULL,
      observacion TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT now()::text,
      UNIQUE(user_id, order_id)
    )
  `);

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`);
  // Orden elegido a mano de las tarjetas de tienda en la sección Leads (array
  // JSON de shop_domain) -- para que se vea igual en cualquier dispositivo.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS leads_order TEXT`);
  // Interruptor para apagar la captura de Leads (script de tracking +
  // guardado de eventos) sin tocar código -- por defecto encendido.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS leads_tracking_enabled BOOLEAN NOT NULL DEFAULT true`);
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_mrw_check TEXT`);
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS mrw_rejected BOOLEAN DEFAULT false`);
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS mrw_history_json TEXT`);
// Fecha (yyyy-mm-dd) del primer evento del seguimiento = salida del paquete (ver franquicia.js)
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS envio_desde TEXT`);
// Texto crudo del último evento de seguimiento MRW (ej. "Envío en reparto"),
// aparte del fulfillment_status interno que agrupa varios textos distintos
// bajo "en_transito" — lo actualiza el cron de MRW en cada ciclo (ver
// syncAllMRW en server/cron.js) y lo usa /api/metrics/en-reparto.
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS mrw_estado_texto TEXT`);
// Agencia de envío del pedido ('ctt' | 'mrw' | NULL = aún sin saber). La
// rellena la primera agencia que encuentra el envío (ver syncCTTForUser en
// ctt-sync.js y syncAllMRW en cron.js); a partir de ahí la otra agencia deja
// de consultarlo, para no hacer doble seguimiento del mismo pedido.
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS carrier TEXT`);
// Si Shopify ya dice la agencia (fulfillments[].tracking_company) -- o, como
// pasa en la práctica, solo trae el enlace público de seguimiento
// (tracking_url), cuyo dominio delata la agencia (cttexpress / mrw) -- se
// guarda en carrier al grabar el pedido -- un trigger cubre los varios sitios que
// insertan pedidos (cron, webhooks, sync manual). Así las métricas y los
// syncs filtran por la columna en vez de buscar texto dentro de raw_json,
// que es enorme y dejaba colgada la carga de Métricas.
try {
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_carrier_from_shopify() RETURNS trigger AS $fn$
  DECLARE tc TEXT; trk TEXT;
  BEGIN
    -- Formatos inequívocos mandan sobre lo que diga Shopify: hay tiendas
    -- cuyo fulfillment pone "Correos Express" (app de envíos mal configurada)
    -- con un seguimiento MRW (5 dígitos + letra + 6 dígitos, ej. 04700F805055),
    -- y CEX intentaba seguirlo sin éxito. CEX/CTT nunca llevan letras.
    trk := btrim(COALESCE(NEW.tracking_number, ''));
    IF trk ~ '^[0-9]{5}[A-Za-z][0-9]{6}$' AND (NEW.carrier IS NULL OR NEW.carrier IN ('cex','ctt')) THEN
      NEW.carrier := 'mrw';
    ELSIF trk ~ '^[0-9]{16}$' AND (NEW.carrier IS NULL OR NEW.carrier = 'mrw') THEN
      NEW.carrier := 'cex';
    END IF;
    IF NEW.carrier IS NULL AND NEW.raw_json IS NOT NULL THEN
      tc := lower(COALESCE(substring(NEW.raw_json from '"tracking_company":"([^"]*)"'), '') || ' ' ||
                  COALESCE(substring(NEW.raw_json from '"tracking_url":"([^"]*)"'), ''));
      IF tc LIKE '%correos express%' OR tc LIKE '%correosexpress%' OR tc LIKE '%correos-express%' THEN NEW.carrier := 'cex';
      ELSIF tc LIKE '%ctt%' THEN NEW.carrier := 'ctt';
      ELSIF tc LIKE '%mrw%' THEN NEW.carrier := 'mrw';
      END IF;
    END IF;
    -- Si Shopify no lo dice, por el formato del seguimiento: CTT usa ~22
    -- dígitos solo numéricos (ej. 0050040050049700882...), MRW ~12
    -- caracteres con letras y números (ej. 04700F763045).
    -- Correos Express: 16 dígitos solo numéricos (ej. 3230003465612207)
    IF NEW.carrier IS NULL AND NEW.tracking_number IS NOT NULL THEN
      IF btrim(NEW.tracking_number) ~ '^[0-9]{16}$' THEN NEW.carrier := 'cex';
      ELSIF btrim(NEW.tracking_number) ~ '^[0-9]{18,26}$' THEN NEW.carrier := 'ctt';
      ELSIF btrim(NEW.tracking_number) ~ '^[0-9A-Za-z]{8,15}$' THEN NEW.carrier := 'mrw';
      END IF;
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_carrier ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_carrier BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_carrier_from_shopify()`);
// Pedidos que ya existían sin agencia (sobre todo los cerrados, que ningún
// sync vuelve a tocar): asignarla una vez por el formato del seguimiento.
// Columna corta, barato; tras la primera vez casi no quedan filas NULL.
// Correos Express (16 dígitos): también los que MRW se quedó por error (MRW
// nunca usa 16 dígitos solo numéricos) -- así MRW deja de consultarlos.
await pool.query(`UPDATE orders SET carrier = 'cex', mrw_rejected = false WHERE (carrier IS NULL OR carrier = 'mrw') AND btrim(tracking_number) ~ '^[0-9]{16}$'`);
// Seguimiento con formato MRW que se quedó otra agencia por lo que decía Shopify.
await pool.query(`UPDATE orders SET carrier = 'mrw', mrw_rejected = false WHERE carrier IN ('cex','ctt') AND btrim(tracking_number) ~ '^[0-9]{5}[A-Za-z][0-9]{6}$'`);
await pool.query(`UPDATE orders SET carrier = 'ctt' WHERE carrier IS NULL AND btrim(tracking_number) ~ '^[0-9]{18,26}$'`);
await pool.query(`UPDATE orders SET carrier = 'mrw' WHERE carrier IS NULL AND btrim(tracking_number) ~ '^[0-9A-Za-z]{8,15}$'`);
} catch (e) { console.warn("Trigger carrier:", e.message); }
// raw_compact: lo poco de raw_json que usan Rentabilidad / balances (estado
// de pago + productos), calculado UNA vez al grabar el pedido. Leer el
// raw_json entero de Shopify de miles de pedidos en cada carga tardaba >20 s.
// 'null' = raw_json que no es JSON válido (no se reintenta).
try {
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS raw_compact TEXT`);
await pool.query(`
  CREATE OR REPLACE FUNCTION profit_raw_compact(t TEXT) RETURNS TEXT AS $fn$
  DECLARE j JSON;
  BEGIN
    IF t IS NULL OR t = '' THEN RETURN NULL; END IF;
    j := t::json;
    RETURN json_build_object(
      'financial_status', j->>'financial_status',
      'line_items', COALESCE((
        SELECT json_agg(json_build_object(
          'product_id', li->'product_id', 'variant_id', li->'variant_id', 'quantity', li->'quantity',
          'title', li->'title', 'variant_title', li->'variant_title', 'price', li->'price',
          'sku', li->'sku', 'name', li->'name'))
        FROM json_array_elements(CASE WHEN json_typeof(j->'line_items') = 'array' THEN j->'line_items' ELSE '[]'::json END) li
      ), '[]'::json)
    )::text;
  EXCEPTION WHEN others THEN RETURN 'null';
  END $fn$ LANGUAGE plpgsql IMMUTABLE
`);
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_raw_compact() RETURNS trigger AS $fn$
  BEGIN
    IF TG_OP = 'INSERT' OR NEW.raw_json IS DISTINCT FROM OLD.raw_json OR NEW.raw_compact IS NULL THEN
      NEW.raw_compact := profit_raw_compact(NEW.raw_json);
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_raw_compact ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_raw_compact BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_raw_compact()`);

// Momento real en que cambió el estado del envío (lo detectó el servidor:
// cron de MRW/CTT, webhooks, sync manual...). Las notificaciones de la app
// usan esta hora y no la de cuando el navegador lo ve -- con la app cerrada
// una entrega de las 18:47 salía como de las 00:41 al volver a abrirla.
// Va en un trigger para cubrir cualquier ruta (y agencias futuras).
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS estado_cambiado_at TEXT`);
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_estado_cambiado() RETURNS trigger AS $fn$
  BEGIN
    -- Si quien actualiza ya trae la hora real del cambio (p. ej. MRW, ver
    -- utils/mrw-hora.js) se respeta; si no, la de ahora.
    IF NEW.fulfillment_status IS DISTINCT FROM OLD.fulfillment_status
       AND NEW.estado_cambiado_at IS NOT DISTINCT FROM OLD.estado_cambiado_at THEN
      NEW.estado_cambiado_at := now()::text;
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_estado_cambiado ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_estado_cambiado BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_estado_cambiado()`);

// Nota del pedido de Shopify (icono en la lista de Pedidos). Columna aparte
// para no leer raw_json en la lista; '' = sin nota (ya revisado).
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS note TEXT`);
await pool.query(`
  CREATE OR REPLACE FUNCTION profit_note(t TEXT) RETURNS TEXT AS $fn$
  BEGIN
    IF t IS NULL OR t = '' THEN RETURN ''; END IF;
    RETURN COALESCE(btrim(t::json->>'note'), '');
  EXCEPTION WHEN others THEN RETURN '';
  END $fn$ LANGUAGE plpgsql IMMUTABLE
`);
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_note() RETURNS trigger AS $fn$
  BEGIN
    IF TG_OP = 'INSERT' OR NEW.raw_json IS DISTINCT FROM OLD.raw_json OR NEW.note IS NULL THEN
      NEW.note := profit_note(NEW.raw_json);
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_note ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_note BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_note()`);
// Pedidos ya existentes: una sola vez (luego no quedan NULL). En segundo
// plano para no retrasar el arranque.
// (lo hace el relleno por tandas de más abajo: note IS NULL -> trigger).

// Email y teléfono del cliente en columnas (para contar "cuántos pedidos tiene
// este cliente" como Shopify sin leer raw_json). Teléfono = últimos 9 dígitos,
// así +34 685 95 05 52 y 685950552 cuentan como el mismo. '' = sin dato.
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_email TEXT`);
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone TEXT`);
// Provincia y país de envío (filtro por provincia en Pedidos). En España la
// provincia sale del código postal (2 primeros dígitos): nombre único aunque
// la tienda escriba "Alacant"/"Alicante" o el pedido venga sin provincia.
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_province TEXT`);
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_country TEXT`);
// Etiquetas del pedido (Shopify/ProfitCOD), tal cual se escribieron, para el
// filtro por etiqueta de Pedidos (se compara sin mayúsculas).
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS tags_list TEXT[]`);
await pool.query(`
  CREATE OR REPLACE FUNCTION profit_prov_es(zip TEXT) RETURNS TEXT AS $fn$
    SELECT CASE WHEN btrim(COALESCE(zip,'')) ~ '^[0-9]{5}$'
                 AND left(btrim(zip), 2)::int BETWEEN 1 AND 52
      THEN (ARRAY['Álava','Albacete','Alicante','Almería','Ávila','Badajoz','Baleares','Barcelona','Burgos','Cáceres',
                  'Cádiz','Castellón','Ciudad Real','Córdoba','A Coruña','Cuenca','Girona','Granada','Guadalajara','Gipuzkoa',
                  'Huelva','Huesca','Jaén','León','Lleida','La Rioja','Lugo','Madrid','Málaga','Murcia',
                  'Navarra','Ourense','Asturias','Palencia','Las Palmas','Pontevedra','Salamanca','Santa Cruz de Tenerife','Cantabria','Segovia',
                  'Sevilla','Soria','Tarragona','Teruel','Toledo','Valencia','Valladolid','Bizkaia','Zamora','Zaragoza',
                  'Ceuta','Melilla'])[left(btrim(zip), 2)::int]
      ELSE NULL END
  $fn$ LANGUAGE sql IMMUTABLE
`);
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_customer_keys() RETURNS trigger AS $fn$
  DECLARE j JSON; tel TEXT; dir JSON; pais TEXT;
  BEGIN
    IF TG_OP = 'INSERT' OR NEW.raw_json IS DISTINCT FROM OLD.raw_json OR NEW.customer_email IS NULL OR NEW.ship_country IS NULL OR NEW.tags_list IS NULL THEN
      BEGIN
        NEW.tags_list := COALESCE((SELECT array_agg(DISTINCT btrim(x)) FROM unnest(string_to_array(NULLIF(NEW.raw_json, '')::json->>'tags', ',')) x WHERE btrim(x) <> ''), ARRAY[]::TEXT[]);
      EXCEPTION WHEN others THEN
        NEW.tags_list := ARRAY[]::TEXT[];
      END;
      BEGIN
        j := NULLIF(NEW.raw_json, '')::json;
        NEW.customer_email := lower(btrim(COALESCE(NULLIF(j->>'email',''), NULLIF(j->>'contact_email',''), j->'customer'->>'email', '')));
        tel := regexp_replace(COALESCE(NULLIF(j->'shipping_address'->>'phone',''), NULLIF(j->>'phone',''), NULLIF(j->'customer'->>'phone',''), NULLIF(j->'billing_address'->>'phone',''), ''), '[^0-9]', '', 'g');
        NEW.customer_phone := CASE WHEN length(tel) >= 9 THEN right(tel, 9) ELSE '' END;
        dir := CASE WHEN json_typeof(j->'shipping_address') = 'object' THEN j->'shipping_address'
                    WHEN json_typeof(j->'billing_address') = 'object' THEN j->'billing_address' END;
        pais := upper(btrim(COALESCE(dir->>'country_code', '')));
        NEW.ship_country := pais;
        NEW.ship_province := CASE WHEN pais = 'ES' THEN COALESCE(profit_prov_es(dir->>'zip'), NULLIF(btrim(COALESCE(dir->>'province','')), ''), '')
                                  ELSE btrim(COALESCE(dir->>'province', '')) END;
      EXCEPTION WHEN others THEN
        NEW.customer_email := COALESCE(NEW.customer_email, ''); NEW.customer_phone := COALESCE(NEW.customer_phone, '');
        NEW.ship_country := ''; NEW.ship_province := '';
      END;
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_customer_keys ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_customer_keys BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_customer_keys()`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_customer_email ON orders (customer_email) WHERE customer_email <> ''`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_customer_phone ON orders (customer_phone) WHERE customer_phone <> ''`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_ship_province ON orders (ship_country, ship_province)`);
// Texto de búsqueda del pedido (buscador de arriba y de Pedidos): número,
// seguimiento, nombre, email, direcciones de envío/facturación y teléfonos
// solo en dígitos (con y sin 34) -- en minúsculas y sin acentos, para que
// "lopez", "685 95 05" o "@hotmail" encuentren el pedido. La misma
// normalización se aplica a lo que se busca (orders.routes.js).
await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS search_text TEXT`);
await pool.query(`
  CREATE OR REPLACE FUNCTION profit_norm(t TEXT) RETURNS TEXT AS $fn$
    SELECT translate(lower(COALESCE(t, '')), 'áéíóúàèìòùäëïöüâêîôûñç', 'aeiouaeiouaeiouaeiounc')
  $fn$ LANGUAGE sql IMMUTABLE
`);
await pool.query(`
  CREATE OR REPLACE FUNCTION orders_set_search_text() RETURNS trigger AS $fn$
  DECLARE j JSON; partes TEXT[] := ARRAY[]::TEXT[]; dir JSON; tel TEXT;
  BEGIN
    IF TG_OP = 'INSERT' OR NEW.search_text IS NULL
       OR NEW.raw_json IS DISTINCT FROM OLD.raw_json
       OR NEW.tracking_number IS DISTINCT FROM OLD.tracking_number
       OR NEW.customer_name IS DISTINCT FROM OLD.customer_name THEN
      partes := ARRAY[NEW.order_number, NEW.tracking_number, NEW.customer_name];
      BEGIN
        j := NULLIF(NEW.raw_json, '')::json;
        IF j IS NOT NULL THEN
          partes := partes || ARRAY[j->>'email', j->>'contact_email', j->'customer'->>'email',
                                    j->'customer'->>'first_name', j->'customer'->>'last_name'];
          FOREACH dir IN ARRAY ARRAY[j->'shipping_address', j->'billing_address'] LOOP
            IF dir IS NOT NULL AND json_typeof(dir) = 'object' THEN
              partes := partes || ARRAY[dir->>'name', dir->>'company', dir->>'address1', dir->>'address2',
                                        dir->>'city', dir->>'province', dir->>'zip', dir->>'country'];
            END IF;
          END LOOP;
          FOREACH tel IN ARRAY ARRAY[j->>'phone', j->'customer'->>'phone',
                                     j->'shipping_address'->>'phone', j->'billing_address'->>'phone'] LOOP
            tel := regexp_replace(COALESCE(tel, ''), '[^0-9]', '', 'g');
            IF tel <> '' THEN
              partes := partes || tel;
              IF length(tel) > 9 THEN partes := partes || right(tel, 9); END IF;
            END IF;
          END LOOP;
        END IF;
      EXCEPTION WHEN others THEN NULL;
      END;
      NEW.search_text := profit_norm(array_to_string(partes, ' | '));
    END IF;
    RETURN NEW;
  END $fn$ LANGUAGE plpgsql
`);
await pool.query(`DROP TRIGGER IF EXISTS trg_orders_search_text ON orders`);
await pool.query(`CREATE TRIGGER trg_orders_search_text BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_set_search_text()`);
try {
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_search_trgm ON orders USING gin (search_text gin_trgm_ops)`);
} catch (e) { console.warn("Índice de búsqueda (pg_trgm):", e.message); }

// Existentes: el trigger los rellena al tocar la fila (customer_email IS NULL).
// search_text igual (NULL -> lo calcula el trigger). Por tandas de 300 con
// pausa: un solo UPDATE de toda la tabla bloqueaba orders minutos (ver el
// inicio de initDB). Empieza 30 s después del arranque.
// Primero los más recientes (los que más se buscan). Si una tanda falla se
// reintenta en 30 s en vez de abandonar.
if (!global.__rellenoBusqueda) {
global.__rellenoBusqueda = { total: 0, error: null };
setTimeout(async function rellenarTanda() {
  try {
    const r = await pool.query(`
      UPDATE orders SET customer_email = customer_email
      WHERE id IN (SELECT id FROM orders WHERE customer_email IS NULL OR search_text IS NULL OR note IS NULL OR ship_country IS NULL OR tags_list IS NULL
                   ORDER BY id DESC LIMIT 250)`);
    global.__rellenoBusqueda.total += r.rowCount;
    global.__rellenoBusqueda.error = null;
    if (r.rowCount) {
      if (global.__rellenoBusqueda.total % 2500 < 250) console.log(`[DB] Relleno búsqueda: ${global.__rellenoBusqueda.total} pedidos`);
      return setTimeout(rellenarTanda, 700);
    }
    if (global.__rellenoBusqueda.total) console.log(`[DB] Datos de cliente/búsqueda rellenados: ${global.__rellenoBusqueda.total}`);
  } catch (e) {
    global.__rellenoBusqueda.error = e.message;
    console.warn("Backfill cliente:", e.message);
    setTimeout(rellenarTanda, 30 * 1000);
  }
}, 20 * 1000);
}
// Pedidos ya existentes: se rellenan en segundo plano, por tandas pequeñas y
// con pausa, para no frenar el arranque ni el resto de la app.
(async function rellenarRawCompact() {
  let total = 0;
  for (;;) {
    try {
      const r = await pool.query(`
        UPDATE orders SET raw_compact = profit_raw_compact(raw_json)
        WHERE id IN (SELECT id FROM orders WHERE raw_compact IS NULL AND raw_json IS NOT NULL AND raw_json <> '' LIMIT 300)`);
      total += r.rowCount;
      if (r.rowCount === 0) break;
    } catch (e) { console.warn("raw_compact relleno:", e.message); break; }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  if (total) console.log(`✅ raw_compact rellenado en ${total} pedidos`);
})();
} catch (e) { console.warn("raw_compact:", e.message); }
await pool.query(`ALTER TABLE reembolsos_estado ADD COLUMN IF NOT EXISTS tracking_number TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_name TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_nif TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_address TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_city TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_zip TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_country TEXT`);
// Bloqueo por intentos de login fallidos: 3 intentos -> 24h bloqueado (ver
// POST /api/auth/login). TIMESTAMPTZ y no TEXT porque aquí sí es un instante
// concreto en el tiempo, no una fecha de calendario — node-postgres lo
// reconstruye correctamente sin el desfase de zona horaria que sí afecta a
// columnas DATE.
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`);
await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_config (
      id SERIAL PRIMARY KEY,
      stripe_secret_key TEXT DEFAULT '',
      stripe_webhook_secret TEXT DEFAULT '',
      stripe_public_key TEXT DEFAULT '',
      paypal_client_id TEXT DEFAULT '',
      paypal_secret TEXT DEFAULT '',
      paypal_env TEXT DEFAULT 'live',
      updated_at TEXT DEFAULT now()::text
    )
  `);
  // Asegurarse de que existe exactamente 1 fila de configuración
  await pool.query(`INSERT INTO payment_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);

// Columnas Stripe en payment_config y users
await pool.query(`ALTER TABLE payment_config ADD COLUMN IF NOT EXISTS stripe_price_starter  TEXT DEFAULT ''`);
await pool.query(`ALTER TABLE payment_config ADD COLUMN IF NOT EXISTS stripe_price_growth   TEXT DEFAULT ''`);
await pool.query(`ALTER TABLE payment_config ADD COLUMN IF NOT EXISTS stripe_price_pro      TEXT DEFAULT ''`);
await pool.query(`ALTER TABLE payment_config ADD COLUMN IF NOT EXISTS stripe_price_business TEXT DEFAULT ''`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id      TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id  TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_cancel_at  TEXT`);

await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'free'`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_status TEXT DEFAULT 'inactive'`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_started_at TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_cycle_start TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS monthly_orders_cache INTEGER DEFAULT 0`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS monthly_orders_month TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS parent_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
// Se marca cuando el cliente supera el límite de pedidos de su plan. A diferencia
// del bloqueo normal (que se basa en el conteo del ciclo actual y se levanta solo
// al renovar), este flag PERSISTE aunque llegue la renovación — si no, un cliente
// podría superar su límite cada mes y quedar desbloqueado gratis en cuanto empieza
// el ciclo siguiente, sin haber pagado nunca el plan superior que le corresponde.
// Solo se limpia al subir de plan (webhook de Stripe) o manualmente por un admin.
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_overage_locked BOOLEAN NOT NULL DEFAULT false`);
// Ventana de gracia manual: un admin puede dar 15 días de acceso completo
// (sin importar cuántos pedidos tenga) sin necesidad de subir de plan. Es
// temporal a propósito — al vencer, si sigue por encima del límite, vuelve a
// bloquearse solo (plan_overage_locked no se toca al conceder la gracia).
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_overage_grace_until TEXT`);
// Bajada de plan programada: el cliente sigue en su plan (ya pagado) hasta la
// renovación (pending_plan_at) y entonces pasa a pending_plan -- ver
// stripe/create-session y el webhook invoice.payment_succeeded en billing.routes.js.
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_plan TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_plan_at TEXT`);
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT DEFAULT '["metricas","rentabilidad","tiendas","productos","pedidos","reclamos","facturas","informes","exprod","pfactura","ayuda","reembolsos_widget"]'`);
// Cuenta de apoyo: tiendas que puede ver (JSON con dominios; NULL = todas). Ver filtrarTiendas.
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_shops TEXT`);
// Gestión Ecom: etiqueta que usa el almacén para preparar los pedidos (p.ej.
// "fulfio"); los pedidos sin ella salen en "Confirmar pedidos".
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ge_etiqueta TEXT`);
// Anchos de los 3 bloques del pedido abierto desde Incidencias (JSON [a,b,c])
await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ge_columnas TEXT`);
// Etiquetas de Shopify de un pedido (raw_json.tags "a, b") en minúsculas,
// sin espacios. Si raw_json no es JSON válido devuelve lista vacía.
await pool.query(`
  CREATE OR REPLACE FUNCTION profit_tags(t TEXT) RETURNS TEXT[] AS $fn$
  BEGIN
    IF t IS NULL OR t = '' THEN RETURN ARRAY[]::TEXT[]; END IF;
    RETURN COALESCE((SELECT array_agg(lower(btrim(x))) FROM unnest(string_to_array(t::json->>'tags', ',')) x WHERE btrim(x) <> ''), ARRAY[]::TEXT[]);
  EXCEPTION WHEN others THEN RETURN ARRAY[]::TEXT[];
  END $fn$ LANGUAGE plpgsql IMMUTABLE
`);
await pool.query(`
  CREATE TABLE IF NOT EXISTS billing_invoices (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    plan TEXT NOT NULL,
    period TEXT NOT NULL,
    base_price NUMERIC(10,2),
    orders_used INTEGER,
    price_per_order NUMERIC(10,4),
    variable_cost NUMERIC(10,2),
    total NUMERIC(10,2),
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT now()::text,
    UNIQUE(user_id, period)
  )
`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      guest_id TEXT,
      guest_name TEXT,
      guest_email TEXT,
      sender TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT now()::text,
      read_by_admin INTEGER DEFAULT 0,
      read_by_client INTEGER DEFAULT 0
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_chat_user ON chat_messages(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_chat_guest ON chat_messages(guest_id)`);

  // Columna cancelled_at separada para queries rápidas sin parsear raw_json
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TEXT`);

  // Poblar cancelled_at de registros existentes con raw_json ya guardado.
  // Antes era un único UPDATE con raw_json::json->>'cancelled_at' en el WHERE
  // -- si CUALQUIER pedido cancelado tenía un raw_json que no castea limpio a
  // json, todo el UPDATE fallaba de golpe (silencioso, solo un warning) y
  // NINGÚN pedido se corregía, no solo el problemático. Fila por fila para
  // que uno malo no tumbe a los demás.
  try {
    const candidatos = await pool.query(`
      SELECT id, raw_json FROM orders
      WHERE fulfillment_status = 'cancelado' AND raw_json IS NOT NULL AND cancelled_at IS NULL
    `);
    let fixed = 0, skipped = 0;
    for (const row of candidatos.rows) {
      try {
        const parsed = JSON.parse(row.raw_json);
        if (parsed?.cancelled_at) {
          await pool.query(`UPDATE orders SET cancelled_at = $1 WHERE id = $2`, [parsed.cancelled_at, row.id]);
          fixed++;
        } else {
          skipped++;
        }
      } catch (e) { skipped++; }
    }
    if (fixed || skipped) console.log(`Migration cancelled_at: ${fixed} corregidos, ${skipped} sin fecha o con raw_json inválido`);
  } catch(e) { console.warn("Migration cancelled_at:", e.message); }

  // Índices para queries rápidas con 50k+ pedidos
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_shop_created ON orders(shop_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_status       ON orders(fulfillment_status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_cancelled_at ON orders(cancelled_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_shop_domain  ON orders(shop_domain)`);

  // Tracker de formularios Releasit COD (antes "Realist", el nombre real de la
  // app) — sesiones de gente abriendo/llenando/enviando el formulario de pago
  // contra reembolso en tiempo real (ver server/routes/cod-tracker.routes.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checkout_sessions (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'open',
      form_data   JSONB NOT NULL DEFAULT '{}',
      page_url    TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(shop_domain, session_id)
    )
  `);
  // País/provincia desde donde se conecta cada sesión (geolocalización por IP,
  // una sola vez al crearse la sesión — ver server/routes/cod-tracker.routes.js)
  await pool.query(`ALTER TABLE checkout_sessions ADD COLUMN IF NOT EXISTS country TEXT`);
  await pool.query(`ALTER TABLE checkout_sessions ADD COLUMN IF NOT EXISTS region TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cs_user_updated ON checkout_sessions(user_id, updated_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cs_status ON checkout_sessions(status)`);

  // Cronología de cada sesión del tracker COD -- checkout_sessions guarda solo
  // el último estado (para el contador "en vivo"), esta tabla guarda cada
  // evento individual en orden, para poder ver "sesión 1: abrió, rellenó
  // teléfono, abandonó" en vez de solo el estado final.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checkout_session_events (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      shop_domain TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      type        TEXT NOT NULL,
      field       TEXT,
      value       TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cse_session ON checkout_session_events(shop_domain, session_id, created_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cse_user ON checkout_session_events(user_id, created_at DESC)`);
  // Soporta los EXISTS por session_id+type de "Formularios abiertos" /
  // "Iniciaron rellenado" en leads-dashboard -- sin este índice, cada una de
  // esas consultas (corren cada 20s mientras Leads está abierto) escaneaba
  // la tabla entera de eventos en vez de buscar directo, haciendo que toda
  // la página (y de rebote la app) se sintiera lenta.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cse_session_type ON checkout_session_events(session_id, type)`);
  // Migración: sesiones que quedaron con el estado viejo "abandoned" antes de
  // separarlo en "page_abandoned" (página) -- sin esto se muestran como texto
  // plano sin estilo porque ya no existe esa clave en el mapa de estados.
  await pool.query(`UPDATE checkout_sessions SET status = 'page_abandoned' WHERE status = 'abandoned'`);

  // PFactura — facturación sencilla de cada cliente hacia terceros suyos
  // (independiente de billing_invoices, que es lo que ProfitCod cobra a sus clientes)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pfactura_seq INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pfacturas (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      numero TEXT NOT NULL,
      fecha TEXT NOT NULL,
      vencimiento TEXT,
      terminos TEXT,
      cliente_nombre TEXT NOT NULL,
      cliente_direccion TEXT,
      notas TEXT,
      pagado NUMERIC(10,2) NOT NULL DEFAULT 0,
      emisor_nombre TEXT,
      emisor_identificacion TEXT,
      emisor_direccion TEXT,
      emisor_email TEXT,
      cliente_identificacion TEXT,
      cliente_email TEXT,
      cliente_telefono TEXT,
      cliente_direccion1 TEXT,
      cliente_direccion2 TEXT,
      cliente_ciudad TEXT,
      cliente_pais TEXT,
      created_at TEXT DEFAULT now()::text
    )
  `);
  // Facturas creadas antes de añadir estos campos: por compatibilidad se
  // rellenan al vuelo en el momento del PDF si vienen vacíos (ver pfactura.routes.js)
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS emisor_nombre TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS emisor_identificacion TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS emisor_direccion TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS emisor_email TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS emisor_telefono TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS moneda TEXT NOT NULL DEFAULT 'EUR'`);
  // DNI/NIF del cliente: imprescindible para que la factura tenga validez fiscal —
  // se guarda por factura (no solo en el perfil) porque puede variar entre facturas.
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_identificacion TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_email TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_telefono TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_direccion1 TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_direccion2 TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_ciudad TEXT`);
  await pool.query(`ALTER TABLE pfacturas ADD COLUMN IF NOT EXISTS cliente_pais TEXT`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pfactura_items (
      id SERIAL PRIMARY KEY,
      pfactura_id INTEGER NOT NULL REFERENCES pfacturas(id) ON DELETE CASCADE,
      descripcion TEXT NOT NULL,
      cantidad NUMERIC(10,2) NOT NULL DEFAULT 1,
      precio NUMERIC(10,2) NOT NULL DEFAULT 0,
      orden INTEGER DEFAULT 0
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pfacturas_user ON pfacturas(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pfactura_items_factura ON pfactura_items(pfactura_id)`);

  // Perfiles guardados de emisor (para poder facturar como particular, como
  // empresa, o con cualquier otro dato, sin reescribirlo cada vez) y de
  // cliente (para no reescribir los datos de a quién se factura una y otra vez).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pfactura_emisores (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      identificacion TEXT,
      direccion TEXT,
      email TEXT,
      created_at TEXT DEFAULT now()::text
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pfactura_clientes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      direccion TEXT,
      created_at TEXT DEFAULT now()::text
    )
  `);
  // direccion (columna original, de una sola línea) se mantiene por compatibilidad
  // con clientes ya guardados; los nuevos usan los campos separados de abajo.
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS identificacion TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS email TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS telefono TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS direccion1 TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS direccion2 TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS ciudad TEXT`);
  await pool.query(`ALTER TABLE pfactura_clientes ADD COLUMN IF NOT EXISTS pais TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pfactura_emisores_user ON pfactura_emisores(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pfactura_clientes_user ON pfactura_clientes(user_id)`);

  // Contabilidad interna (solo admin y su apoyo delegado): cuentas bancarias
  // propias y movimientos diarios de gasto/ingreso con su factura adjunta.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contabilidad_cuentas (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      saldo_inicial NUMERIC(12,2) NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TEXT DEFAULT now()::text
    )
  `);
  await pool.query(`ALTER TABLE contabilidad_cuentas ADD COLUMN IF NOT EXISTS moneda TEXT NOT NULL DEFAULT 'EUR'`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contabilidad_movimientos (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cuenta_id INTEGER NOT NULL REFERENCES contabilidad_cuentas(id) ON DELETE CASCADE,
      -- TEXT y no DATE a propósito (igual que pfacturas.fecha): así "YYYY-MM-DD"
      -- se guarda y se lee tal cual, sin que node-postgres lo reconvierta a un
      -- Date en UTC y desplace el día al formatearlo en la zona del servidor.
      fecha TEXT NOT NULL,
      tipo TEXT NOT NULL CHECK (tipo IN ('gasto','ingreso')),
      monto NUMERIC(12,2) NOT NULL,
      descripcion TEXT,
      archivo_nombre TEXT,
      archivo_data TEXT,
      created_at TEXT DEFAULT now()::text
    )
  `);
  // Id de la transacción en el extracto bancario original (ej. Narvi): permite
  // reimportar el mismo CSV (o uno que solape fechas con uno ya importado) sin
  // duplicar movimientos — el INSERT masivo usa ON CONFLICT sobre este campo.
  await pool.query(`ALTER TABLE contabilidad_movimientos ADD COLUMN IF NOT EXISTS external_id TEXT`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_contabilidad_movs_external ON contabilidad_movimientos(cuenta_id, external_id) WHERE external_id IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_contabilidad_cuentas_user ON contabilidad_cuentas(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_contabilidad_movs_cuenta_fecha ON contabilidad_movimientos(cuenta_id, fecha)`);

  // Un movimiento puede llevar varios archivos adjuntos (antes era uno solo en
  // archivo_nombre/archivo_data de contabilidad_movimientos), cada uno
  // eliminable por separado sin tocar el resto del movimiento.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contabilidad_movimiento_archivos (
      id SERIAL PRIMARY KEY,
      movimiento_id INTEGER NOT NULL REFERENCES contabilidad_movimientos(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nombre TEXT,
      data TEXT NOT NULL,
      created_at TEXT DEFAULT now()::text
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_contabilidad_archivos_mov ON contabilidad_movimiento_archivos(movimiento_id)`);
  // Migración única del archivo legado (una sola vez: si las columnas ya no
  // existen, este bloque no hace nada en los siguientes arranques).
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'contabilidad_movimientos' AND column_name = 'archivo_data'
      ) THEN
        INSERT INTO contabilidad_movimiento_archivos (movimiento_id, user_id, nombre, data)
        SELECT id, user_id, archivo_nombre, archivo_data
        FROM contabilidad_movimientos WHERE archivo_data IS NOT NULL;

        ALTER TABLE contabilidad_movimientos DROP COLUMN archivo_nombre;
        ALTER TABLE contabilidad_movimientos DROP COLUMN archivo_data;
      END IF;
    END $$;
  `);

  // Remitentes: perfil de facturación de cada trabajador/proveedor al que se
  // le paga, para poder auto-generar sus facturas en PFactura a partir de sus
  // gastos en Contabilidad (ver /api/contabilidad/remitentes). nombre debe
  // coincidir tal cual con contabilidad_movimientos.descripcion para poder
  // cruzarlos, así que es único por usuario (crear/editar es un upsert).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contabilidad_remitentes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      identificacion TEXT,
      direccion TEXT,
      email TEXT,
      telefono TEXT,
      created_at TEXT DEFAULT now()::text,
      UNIQUE(user_id, nombre)
    )
  `);
  // direccion = línea 1. Se separan en columnas propias (igual que
  // cliente_direccion1/2/ciudad/pais en pfacturas) para que la factura
  // generada muestre la dirección del trabajador igual de bien estructurada
  // que la del cliente, en vez de una sola línea larga.
  await pool.query(`ALTER TABLE contabilidad_remitentes ADD COLUMN IF NOT EXISTS direccion2 TEXT`);
  await pool.query(`ALTER TABLE contabilidad_remitentes ADD COLUMN IF NOT EXISTS ciudad TEXT`);
  await pool.query(`ALTER TABLE contabilidad_remitentes ADD COLUMN IF NOT EXISTS pais TEXT`);
  // Qué factura de PFactura se generó (si alguna) a partir de cada gasto —
  // evita generar una factura duplicada del mismo pago si se repite la
  // acción de "generar facturas" para el mismo remitente.
  await pool.query(`ALTER TABLE contabilidad_movimientos ADD COLUMN IF NOT EXISTS pfactura_id INTEGER REFERENCES pfacturas(id) ON DELETE SET NULL`);

  console.log("✅ PostgreSQL tablas inicializadas");
}

// Si la base de datos se está reiniciando ("not yet accepting connections")
// el arranque se quedaba a medias para siempre (sin el relleno de búsqueda
// ni las tablas de más abajo). Todo es idempotente: se reintenta.
(function arrancarDB(intento = 1) {
  initDB().catch(err => {
    console.error(`❌ Error inicializando DB (intento ${intento}):`, err.message || err);
    if (intento < 10) setTimeout(() => arrancarDB(intento + 1), 15 * 1000);
  });
})();

module.exports = db;
