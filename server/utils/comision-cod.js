// Comisión de cobro contra reembolso por agencia (Gastos fijos > Comisión COD),
// misma regla que comisionAgencia/comisionCODPorAgencia en public/js/app.js:
// € fijos por pedido + % del importe; agencia sin configurar = 0,67 €/pedido.
const COMISION_COD_DEFECTO = 0.67;

async function comisionesUsuario(db, userId) {
  try {
    const row = await db.get("SELECT comisiones_agencia FROM gastos_fijos_precios_globales WHERE user_id = $1", [userId]);
    return row?.comisiones_agencia ? JSON.parse(row.comisiones_agencia) : {};
  } catch (e) { return {}; }
}

function reglaAgencia(cfg, id) {
  const c = (cfg || {})[id];
  // Envío manual: el vendedor cobra él mismo, sin comisión salvo que la configure
  if (!c) return id === "manual" ? { fijo: 0, pct: 0 } : { fijo: COMISION_COD_DEFECTO, pct: 0 };
  return { fijo: parseFloat(c.fijo) || 0, pct: parseFloat(c.pct) || 0 };
}

// Pedidos sin agencia: los entregados sin agencia son históricos de MRW (ver
// carrierCond en utils/carrier.js).
function comisionPedido(cfg, carrier, importe) {
  const r = reglaAgencia(cfg, carrier || "mrw");
  return r.fijo + (parseFloat(importe) || 0) * r.pct / 100;
}

module.exports = { COMISION_COD_DEFECTO, comisionesUsuario, reglaAgencia, comisionPedido };
