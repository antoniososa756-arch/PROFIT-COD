// server/cex-reembolsos.js — Liquidaciones de reembolsos de Correos Express.
//
// CEX las manda desde no-reply@correosexpress.com (antes se creía que desde
// reembolsos@; se acepta cualquier @correosexpress) con un ZIP adjunto
// (ej. "25092026_B14620001.zip") que contiene un Excel antiguo (.xls,
// "DocLiqui" de Crystal Reports). Cada fila de envío trae:
//   FECHA | Número Envío (16 dígitos) | Referencia (#CM2168) | DESTINO | Consig. | Reembolso
// y la cabecera trae "Fecha Documento" (= fecha de pago) y "Total a pagar".
// Los ZIP se abren con la propia librería xlsx (CFB lee ZIP), sin dependencias.
const XLSX = require("xlsx");

const CEX_REMITENTE = "reembolsos@correosexpress.com";

// Hojas de cálculo dentro de un adjunto (ZIP con .xls/.xlsx, o el Excel suelto)
function hojasDeAdjunto(nombre, contenido) {
  const n = String(nombre || "").toLowerCase();
  const buf = Buffer.isBuffer(contenido) ? contenido : Buffer.from(contenido);
  const esZip = n.endsWith(".zip") || (buf[0] === 0x50 && buf[1] === 0x4b && !/\.xlsx$/.test(n));
  if (esZip) {
    const z = XLSX.CFB.read(buf, { type: "buffer" });
    return z.FileIndex
      .filter(e => /\.(xls|xlsx|csv)$/i.test(e.name) && e.content && e.content.length)
      .map(e => ({ nombre: e.name, wb: XLSX.read(Buffer.from(e.content), { type: "buffer" }) }));
  }
  if (/\.(xls|xlsx|csv)$/.test(n)) return [{ nombre, wb: XLSX.read(buf, { type: "buffer" }) }];
  return [];
}

// "25/09/2026" -> "2026-09-25"
function fechaISO(t) {
  const m = String(t || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

// Lee una liquidación: { documento, fechaPago, total, envios: [{ envio, referencia, importe }] }
function leerLiquidacion(wb) {
  const out = { documento: null, fechaPago: null, total: null, envios: [] };
  for (const hoja of wb.SheetNames) {
    const filas = XLSX.utils.sheet_to_json(wb.Sheets[hoja], { header: 1, raw: false, defval: "" });
    for (const fila of filas) {
      const celdas = fila.map(c => String(c ?? "").trim());
      const txt = celdas.join(" | ");
      if (/fecha\s+documento/i.test(txt)) out.fechaPago = out.fechaPago || fechaISO(celdas.find(c => /\d{1,2}\/\d{1,2}\/\d{4}/.test(c)));
      if (/mero\s+documento/i.test(txt)) out.documento = out.documento || (celdas.find((c, i) => i > 0 && /\d/.test(c)) || "").replace(/[.,\s]/g, "");
      if (/total\s+a\s+pagar/i.test(txt)) out.total = out.total || Number((celdas.find(c => /^\d+([.,]\d+)?$/.test(c)) || "").replace(",", "."));
      const envio = celdas.find(c => /^\d{16}$/.test(c));
      if (!envio) continue;
      const referencia = celdas.find(c => /^#\S+/.test(c)) || null;
      const importes = celdas.filter(c => /^\d+[.,]\d{2}$/.test(c));
      out.envios.push({ envio, referencia, importe: importes.length ? Number(importes[importes.length - 1].replace(",", ".")) : null });
    }
  }
  return out;
}

// Marca como cobrados los pedidos de una liquidación: por número de envío y,
// si no aparece así, por la referencia (= nombre del pedido, ej. #CM2168).
async function marcarCobradosCEX(db, userId, liq, fechaRespaldo) {
  const fecha = liq.fechaPago || fechaRespaldo;
  let marcados = 0;
  const sinPedido = [];
  for (const e of liq.envios) {
    const order = await db.get(
      `SELECT o.id, btrim(o.tracking_number) AS trk FROM orders o
        WHERE (btrim(o.tracking_number) = $1 OR ($3::text IS NOT NULL AND upper(btrim(o.order_number)) = upper($3)))
          AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $2)
            OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $2 AND status <> 'deleted'))
        ORDER BY (btrim(o.tracking_number) = $1) DESC
        LIMIT 1`,
      [e.envio, userId, e.referencia]
    );
    if (!order) { sinPedido.push(e.envio); continue; }
    await db.run(
      `INSERT INTO reembolsos_estado (user_id, order_id, tracking_number, estado, fecha_pago)
       VALUES ($1, $2, $3, 'cobrado', $4)
       ON CONFLICT (user_id, order_id) DO UPDATE SET estado = 'cobrado', fecha_pago = COALESCE(reembolsos_estado.fecha_pago, EXCLUDED.fecha_pago)`,
      [userId, String(order.id), order.trk || e.envio, fecha]
    );
    marcados++;
  }
  return { marcados, sinPedido };
}

module.exports = { CEX_REMITENTE, hojasDeAdjunto, leerLiquidacion, marcarCobradosCEX };
