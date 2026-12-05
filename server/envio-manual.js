// Envío manual: el vendedor reparte los paquetes por su cuenta (sin agencia ni
// seguimiento) y cobra él mismo el contra reembolso.
//
// Se configura con UNA etiqueta (las de Shopify / ProfitCOD, ver
// orders.tags_list en db.js). Cada pedido de la cuenta que la lleve queda:
//   - orders.carrier = 'manual'  (agencia "Envío manual" en utils/carrier.js;
//     ningún sync de MRW/CTT/CEX lo vuelve a tocar)
//   - fulfillment_status = 'entregado'
//   - reembolsos_estado = 'cobrado' (nunca sale como pendiente de pago)
// Comisión COD por defecto 0 (utils/comision-cod.js y comisionAgencia en app.js).
// Los cancelados, devueltos y destruidos no se tocan.

async function asegurarTabla(db) {
  await db.run(`CREATE TABLE IF NOT EXISTS envio_manual_config (
    user_id INTEGER PRIMARY KEY,
    etiqueta TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now(),
    last_run TIMESTAMPTZ
  )`);
}

const CUENTA = `(o.shop_id IN (SELECT id FROM shops WHERE user_id = $1)
  OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))`;

// Marca los pedidos de la cuenta con la etiqueta. Devuelve cuántos cambió.
async function aplicarParaUsuario(db, userId, etiqueta) {
  const tag = String(etiqueta || "").trim();
  if (!tag) return { entregados: 0, cobrados: 0 };
  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());

  const ent = await db.all(
    `UPDATE orders o SET carrier = 'manual', fulfillment_status = 'entregado', mrw_rejected = false,
            mrw_estado_texto = 'ENTREGADO (envío manual)', updated_at = now()::text
      WHERE ${CUENTA}
        AND EXISTS (SELECT 1 FROM unnest(o.tags_list) t WHERE lower(btrim(t)) = lower($2))
        AND o.cancelled_at IS NULL
        AND COALESCE(o.fulfillment_status, '') NOT IN ('devuelto', 'destruido', 'cancelado')
        AND (o.carrier IS DISTINCT FROM 'manual' OR o.fulfillment_status IS DISTINCT FROM 'entregado')
      RETURNING o.id`,
    [userId, tag]
  );

  const cob = await db.all(
    `INSERT INTO reembolsos_estado (user_id, order_id, tracking_number, estado, fecha_pago)
     SELECT $1, o.id::text, o.tracking_number, 'cobrado', $3
       FROM orders o
      WHERE ${CUENTA}
        AND o.carrier = 'manual' AND o.fulfillment_status = 'entregado'
        AND EXISTS (SELECT 1 FROM unnest(o.tags_list) t WHERE lower(btrim(t)) = lower($2))
        AND NOT EXISTS (SELECT 1 FROM reembolsos_estado re WHERE re.user_id = $1 AND re.order_id = o.id::text AND re.estado = 'cobrado')
     ON CONFLICT (user_id, order_id) DO UPDATE SET estado = 'cobrado', fecha_pago = COALESCE(reembolsos_estado.fecha_pago, EXCLUDED.fecha_pago)
     RETURNING order_id`,
    [userId, tag, hoy]
  );

  await db.run(`UPDATE envio_manual_config SET last_run = now() WHERE user_id = $1`, [userId]).catch(() => {});
  if (ent.length || cob.length) {
    try { require("./sse").emitToUser(userId, { type: "envios_actualizados" }); } catch (e) {}
  }
  return { entregados: ent.length, cobrados: cob.length };
}

async function aplicarTodos(db) {
  await asegurarTabla(db);
  const cfgs = await db.all(`SELECT user_id, etiqueta FROM envio_manual_config`).catch(() => []);
  let total = 0;
  for (const c of cfgs) {
    try {
      const r = await aplicarParaUsuario(db, c.user_id, c.etiqueta);
      total += r.entregados;
    } catch (e) {
      console.warn(`[ENVIO MANUAL] user ${c.user_id}:`, e.message);
    }
  }
  if (total) console.log(`[ENVIO MANUAL] Pedidos marcados como entregados y cobrados: ${total}`);
  return total;
}

module.exports = { asegurarTabla, aplicarParaUsuario, aplicarTodos };
