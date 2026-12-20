// Facturas de la mensualidad de ProfitCOD (lo que cobra el admin a sus clientes).
//
// - Emisor: datos de facturación de la cuenta admin (Ajustes).
// - Cliente: datos de facturación de la cuenta cliente (Ajustes).
// - Una factura por pago real: cada cobro de Stripe (alta, renovación, cambio
//   de plan) y cada pago de PayPal. El importe es el realmente pagado.
// - Numeración PC-AAAA-0001, reinicia cada año (por el año de la fecha de pago).
// - Emisor y cliente se guardan como foto fija al crearla; "Actualizar factura"
//   la regenera con los datos actuales manteniendo número y fecha.
// - El historial de Stripe se recupera solo (al arrancar y cada 6 h); los pagos
//   nuevos entran además al momento por el webhook de Stripe y por PayPal.
const express = require("express");
const auth = require("./middlewares/auth");
const db = require("./db");
const { renderPFacturaPDF } = require("./utils/pfacturaPdf");

const PLANES = {
  starter:  { name: "Starter",  order_limit: 120  },
  growth:   { name: "Growth",   order_limit: 420  },
  pro:      { name: "Pro",      order_limit: 1000 },
  business: { name: "Business", order_limit: 3000 },
};
const PRECIOS_PLAN = { starter: 14.99, growth: 39, pro: 89, business: 149 };

let tablaLista = null;
function ensureTabla() {
  if (!tablaLista) {
    tablaLista = db.run(`
      CREATE TABLE IF NOT EXISTS facturas_plan (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        numero TEXT NOT NULL UNIQUE,
        anio INTEGER NOT NULL,
        secuencia INTEGER NOT NULL,
        fecha TEXT NOT NULL,
        plan TEXT,
        concepto TEXT NOT NULL,
        importe NUMERIC(10,2) NOT NULL,
        moneda TEXT NOT NULL DEFAULT 'EUR',
        origen TEXT NOT NULL,
        ref_externa TEXT NOT NULL UNIQUE,
        emisor JSONB,
        cliente JSONB,
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      )`)
      .then(() => db.run(`CREATE INDEX IF NOT EXISTS idx_facturas_plan_user ON facturas_plan(user_id)`))
      // Rectificativas (reembolsos): serie propia PCR-AAAA-0001, importe negativo
      // y enlace a la factura que rectifican.
      .then(() => db.run(`ALTER TABLE facturas_plan ADD COLUMN IF NOT EXISTS serie TEXT NOT NULL DEFAULT 'PC'`))
      .then(() => db.run(`ALTER TABLE facturas_plan ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'factura'`))
      .then(() => db.run(`ALTER TABLE facturas_plan ADD COLUMN IF NOT EXISTS factura_origen_id INTEGER`))
      .then(() => db.run(`ALTER TABLE facturas_plan DROP CONSTRAINT IF EXISTS facturas_plan_anio_secuencia_key`))
      .then(() => db.run(`CREATE UNIQUE INDEX IF NOT EXISTS ux_facturas_plan_serie ON facturas_plan(serie, anio, secuencia)`))
      .catch(e => { tablaLista = null; throw e; });
  }
  return tablaLista;
}

function concepto(plan) {
  const p = PLANES[plan];
  return p ? `Mensualidad ProfitCOD - ${p.name} (${p.order_limit.toLocaleString("es-ES")} pedidos/mes)` : "Mensualidad ProfitCOD";
}

// Datos de facturación de una cuenta como líneas para la factura.
function datosDe(u) {
  if (!u) return { nombre: "", identificacion: "", direccion1: "", ciudad: "", pais: "", email: "" };
  return {
    nombre: u.billing_name || u.display_name || u.email || "",
    identificacion: u.billing_nif || "",
    direccion1: u.billing_address || "",
    ciudad: [u.billing_city, u.billing_zip].filter(Boolean).join(" "),
    pais: u.billing_country || "",
    email: u.email || "",
  };
}
const COLS_FACT = "id, email, display_name, billing_name, billing_nif, billing_address, billing_city, billing_zip, billing_country";

async function datosEmisor() {
  // La cuenta admin con datos de facturación (si hay varias, la primera que los tenga)
  const u = await db.get(
    `SELECT ${COLS_FACT} FROM users WHERE role = 'admin'
      ORDER BY (COALESCE(billing_name, '') <> '') DESC, id ASC LIMIT 1`);
  return datosDe(u);
}
async function datosCliente(userId) {
  return datosDe(await db.get(`SELECT ${COLS_FACT} FROM users WHERE id = $1`, [userId]));
}

// Crea la factura de un pago (si ya existe para esa referencia, no hace nada).
async function crearFactura({ userId, fecha, plan, importe, moneda, origen, ref, rectifica }) {
  await ensureTabla();
  // rectifica = factura original (fila) cuando es un reembolso: importe negativo
  const serie = rectifica ? "PCR" : "PC";
  if (!userId || !ref || !(Number(importe) > 0)) return null;
  if (rectifica) importe = -Math.abs(Number(importe));
  const ya = await db.get("SELECT id FROM facturas_plan WHERE ref_externa = $1", [ref]);
  if (ya) return ya.id;
  const f = new Date(fecha || Date.now());
  const fechaTxt = f.toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" }); // AAAA-MM-DD
  const anio = Number(fechaTxt.slice(0, 4));
  const [emisor, cliente] = await Promise.all([datosEmisor(), datosCliente(userId)]);
  // Número siguiente del año; si dos pagos chocan, el UNIQUE lo impide y se reintenta
  for (let intento = 0; intento < 5; intento++) {
    const r = await db.get("SELECT COALESCE(MAX(secuencia), 0) + 1 AS s FROM facturas_plan WHERE serie = $1 AND anio = $2", [serie, anio]);
    const sec = Number(r.s);
    const numero = `${serie}-${anio}-${String(sec).padStart(4, "0")}`;
    const texto = rectifica
      ? `Rectificación de la factura ${rectifica.numero}: reembolso de ${rectifica.concepto}`
      : concepto(plan);
    try {
      const row = await db.get(
        `INSERT INTO facturas_plan (user_id, numero, serie, anio, secuencia, fecha, plan, concepto, importe, moneda, origen, ref_externa, emisor, cliente, tipo, factura_origen_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (ref_externa) DO NOTHING RETURNING id`,
        [userId, numero, serie, anio, sec, fechaTxt, plan || null, texto, Number(importe).toFixed(2),
         String(moneda || "EUR").toUpperCase(), origen, ref, JSON.stringify(emisor), JSON.stringify(cliente),
         rectifica ? "rectificativa" : "factura", rectifica ? rectifica.id : null]
      );
      if (row) console.log(`[FACTURAS] ${numero} creada: user ${userId}, ${plan || "?"}, ${importe} ${moneda || "EUR"} (${origen})`);
      return row?.id || null;
    } catch (e) {
      if (String(e.code) !== "23505") throw e; // otro error que no sea número repetido
    }
  }
  return null;
}

// ── Stripe ────────────────────────────────────────────────────────────
async function configStripe() {
  const row = await db.get("SELECT stripe_secret_key, stripe_price_starter, stripe_price_growth, stripe_price_pro, stripe_price_business FROM payment_config WHERE id = 1").catch(() => null);
  const key = row?.stripe_secret_key || process.env.STRIPE_SECRET_KEY || "";
  const precios = {};
  if (row?.stripe_price_starter)  precios[row.stripe_price_starter]  = "starter";
  if (row?.stripe_price_growth)   precios[row.stripe_price_growth]   = "growth";
  if (row?.stripe_price_pro)      precios[row.stripe_price_pro]      = "pro";
  if (row?.stripe_price_business) precios[row.stripe_price_business] = "business";
  return { key, precios };
}

// Plan de una factura de Stripe: por el precio de la línea cobrada (la de
// importe positivo: en un cambio de plan hay una línea de abono negativa).
function planDeFactura(inv, precios) {
  const lineas = (inv.lines?.data || []).slice().sort((a, b) => (b.amount || 0) - (a.amount || 0));
  for (const l of lineas) {
    const priceId = l.price?.id || l.pricing?.price_details?.price || l.plan?.id || null;
    if (priceId && precios[priceId]) return precios[priceId];
    const meta = l.metadata?.plan || l.price?.metadata?.plan;
    if (meta && PLANES[meta]) return meta;
  }
  const meta = inv.subscription_details?.metadata?.plan || inv.parent?.subscription_details?.metadata?.plan || inv.metadata?.plan;
  if (meta && PLANES[meta]) return meta;
  // Por importe de la línea principal
  const imp = (lineas[0]?.amount || 0) / 100;
  for (const [p, precio] of Object.entries(PRECIOS_PLAN)) if (Math.abs(precio - imp) < 0.01) return p;
  // Por nombre del plan en la descripción
  const txt = lineas.map(l => l.description || "").join(" ").toLowerCase();
  for (const p of Object.keys(PLANES)) if (txt.includes(p)) return p;
  return null;
}

async function usuarioDeFactura(inv) {
  if (inv.customer) {
    const u = await db.get("SELECT id FROM users WHERE stripe_customer_id = $1", [inv.customer]);
    if (u) return u.id;
  }
  const meta = inv.subscription_details?.metadata?.userId || inv.parent?.subscription_details?.metadata?.userId || inv.metadata?.userId;
  if (meta) {
    const u = await db.get("SELECT id FROM users WHERE id = $1", [parseInt(meta, 10)]);
    if (u) return u.id;
  }
  const subId = inv.subscription || inv.parent?.subscription_details?.subscription;
  if (subId) {
    const u = await db.get("SELECT id FROM users WHERE stripe_subscription_id = $1", [subId]);
    if (u) return u.id;
  }
  if (inv.customer_email) {
    const u = await db.get("SELECT id FROM users WHERE lower(email) = lower($1) AND role = 'cliente'", [inv.customer_email]);
    if (u) return u.id;
  }
  return null;
}

// Factura de ProfitCOD para una factura pagada de Stripe.
async function facturaDesdeStripe(inv, precios) {
  if (!inv || inv.status !== "paid" || !(inv.amount_paid > 0)) return null;
  // Los pagos de WhatBot van aparte (pueden usar la misma cuenta de Stripe)
  if (require("./whatbot-planes").esFacturaWhatbot(inv)) return null;
  const userId = await usuarioDeFactura(inv);
  if (!userId) return null;
  if (!precios) precios = (await configStripe()).precios;
  let plan = planDeFactura(inv, precios);
  if (!plan) plan = (await db.get("SELECT plan FROM users WHERE id = $1", [userId]))?.plan || null;
  const pagadaEn = inv.status_transitions?.paid_at || inv.created;
  return crearFactura({
    userId, fecha: new Date(pagadaEn * 1000), plan: PLANES[plan] ? plan : null,
    importe: inv.amount_paid / 100, moneda: inv.currency, origen: "stripe", ref: `stripe:${inv.id}`,
  });
}

// Rectificativa de un reembolso de Stripe. facturaDePago: payment_intent/charge
// -> id de la factura de Stripe que cobró (si no se pasa, se busca en Stripe).
async function rectificarReembolso(rf, facturaDePago, stripe) {
  const ref = `stripe-refund:${rf.id}`;
  const ya = await db.get("SELECT id FROM facturas_plan WHERE ref_externa = $1", [ref]);
  if (ya) return null;
  const pi = typeof rf.payment_intent === "string" ? rf.payment_intent : rf.payment_intent?.id;
  const ch = typeof rf.charge === "string" ? rf.charge : rf.charge?.id;
  let invId = (facturaDePago && (facturaDePago[pi] || facturaDePago[ch])) || null;
  if (!invId && stripe && pi) {
    try {
      const pagos = await stripe.invoicePayments.list({ payment: { type: "payment_intent", payment_intent: pi }, limit: 1 });
      invId = pagos.data?.[0]?.invoice || null;
      if (invId && typeof invId !== "string") invId = invId.id;
    } catch {}
  }
  if (!invId) return null; // reembolso de un cobro que no es una mensualidad
  const original = await db.get("SELECT * FROM facturas_plan WHERE ref_externa = $1", [`stripe:${invId}`]);
  if (!original) return null;
  return crearFactura({
    userId: original.user_id, fecha: new Date(rf.created * 1000), plan: original.plan,
    importe: rf.amount / 100, moneda: rf.currency || original.moneda, origen: "stripe", ref, rectifica: original,
  });
}

let sincronizando = null;
async function sincronizarStripe() {
  if (sincronizando) return sincronizando;
  sincronizando = (async () => {
    await ensureTabla();
    const { key, precios } = await configStripe();
    if (!key) return { ok: false, error: "Stripe no configurado" };
    const stripe = require("stripe")(key);
    // Todas las pagadas, de la más antigua a la más nueva (numeración en orden)
    const todas = [];
    let conPagos = true;
    try {
      for await (const inv of stripe.invoices.list({ status: "paid", limit: 100, expand: ["data.payments"] })) todas.push(inv);
    } catch (e) {
      // Versiones de la API sin "payments" en la factura: sin expandir
      conPagos = false; todas.length = 0;
      for await (const inv of stripe.invoices.list({ status: "paid", limit: 100 })) todas.push(inv);
    }
    todas.sort((a, b) => (a.status_transitions?.paid_at || a.created) - (b.status_transitions?.paid_at || b.created));
    let creadas = 0, sinCliente = 0;
    for (const inv of todas) {
      if (!(inv.amount_paid > 0)) continue;
      const ya = await db.get("SELECT id FROM facturas_plan WHERE ref_externa = $1", [`stripe:${inv.id}`]);
      if (ya) continue;
      const id = await facturaDesdeStripe(inv, precios);
      if (id) creadas++; else sinCliente++;
    }
    if (creadas) console.log(`[FACTURAS] Stripe: ${creadas} facturas nuevas (${todas.length} pagos revisados)`);

    // Reembolsos -> factura rectificativa (importe negativo) de la factura del cobro
    const facturaDePago = {}; // payment_intent / charge -> id de factura de Stripe
    for (const inv of todas) {
      if (inv.payment_intent) facturaDePago[typeof inv.payment_intent === "string" ? inv.payment_intent : inv.payment_intent.id] = inv.id;
      if (inv.charge) facturaDePago[typeof inv.charge === "string" ? inv.charge : inv.charge.id] = inv.id;
      for (const p of (conPagos ? inv.payments?.data || [] : [])) {
        const pi = p.payment?.payment_intent, ch = p.payment?.charge;
        if (pi) facturaDePago[typeof pi === "string" ? pi : pi.id] = inv.id;
        if (ch) facturaDePago[typeof ch === "string" ? ch : ch.id] = inv.id;
      }
    }
    let rectificativas = 0;
    for await (const rf of stripe.refunds.list({ limit: 100 })) {
      if (rf.status !== "succeeded" || !(rf.amount > 0)) continue;
      if (await rectificarReembolso(rf, facturaDePago)) rectificativas++;
    }
    if (rectificativas) console.log(`[FACTURAS] Stripe: ${rectificativas} facturas rectificativas nuevas`);
    return { ok: true, revisados: todas.length, creadas, rectificativas, sin_cliente: sinCliente };
  })().finally(() => { sincronizando = null; });
  return sincronizando;
}

// ── Rutas ─────────────────────────────────────────────────────────────
const router = express.Router();
const esAdmin = req => req.user.role === "admin";

// GET /api/facturas-plan — admin: todas; cliente: las suyas
router.get("/", auth, async (req, res) => {
  try {
    await ensureTabla();
    const admin = esAdmin(req);
    const rows = await db.all(
      `SELECT f.id, f.numero, f.fecha, f.plan, f.concepto, f.importe, f.moneda, f.origen, f.updated_at, f.tipo,
              f.cliente->>'nombre' AS cliente_nombre, u.email AS cliente_email
         FROM facturas_plan f LEFT JOIN users u ON u.id = f.user_id
        ${admin ? "" : "WHERE f.user_id = $1"}
        ORDER BY f.fecha DESC, f.id DESC`,
      admin ? [] : [req.user.id]
    );
    res.json({ facturas: rows, admin });
  } catch (e) {
    console.error("Facturas plan:", e);
    res.status(500).json({ error: "Error obteniendo facturas" });
  }
});

async function facturaPermitida(req) {
  await ensureTabla();
  const f = await db.get("SELECT * FROM facturas_plan WHERE id = $1", [req.params.id]);
  if (!f) return null;
  if (!esAdmin(req) && f.user_id !== req.user.id) return null;
  return f;
}

// GET /api/facturas-plan/:id/pdf — mismo diseño que PFactura
router.get("/:id/pdf", auth, async (req, res) => {
  try {
    const f = await facturaPermitida(req);
    if (!f) return res.status(404).json({ error: "Factura no encontrada" });
    const e = f.emisor || {}, c = f.cliente || {};
    const importe = Number(f.importe);
    const fechaEs = String(f.fecha).split("-").reverse().join("/");
    const rect = f.tipo === "rectificativa";
    const orig = rect && f.factura_origen_id ? await db.get("SELECT numero, fecha FROM facturas_plan WHERE id = $1", [f.factura_origen_id]) : null;
    const medio = f.origen === "paypal" ? "PayPal" : "tarjeta (Stripe)";
    const notas = rect
      ? `Factura rectificativa por reembolso. Rectifica la factura ${orig?.numero || ""}${orig ? ` del ${String(orig.fecha).split("-").reverse().join("/")}` : ""}. Reembolsado el ${fechaEs} a la ${medio === "PayPal" ? "cuenta PayPal" : "tarjeta"}.`
      : `Pagado el ${fechaEs} con ${medio}.`;
    renderPFacturaPDF(res, {
      issuer: {
        name: e.nombre || "",
        taxIdLine: e.identificacion ? `Tax ID: ${e.identificacion}` : "",
        addressLines: [e.direccion1, e.ciudad, e.pais].filter(Boolean),
        email: e.email || "",
      },
      invoice: {
        titulo: rect ? "FACTURA RECTIFICATIVA" : "FACTURA",
        numero: f.numero, fecha: f.fecha, vencimiento: f.fecha, terminos: rect ? "Reembolsada" : "Pagada",
        moneda: f.moneda,
        cliente_nombre: c.nombre || "", cliente_identificacion: c.identificacion || "",
        cliente_direccion1: c.direccion1 || "", cliente_ciudad: c.ciudad || "", cliente_pais: c.pais || "",
        cliente_email: c.email || "",
        notas,
        pagado: importe, subtotal: importe, total: importe, saldo: 0,
      },
      items: [{ descripcion: f.concepto, cantidad: 1, precio: importe }],
    });
  } catch (e) {
    console.error("PDF factura plan:", e);
    if (!res.headersSent) res.status(500).json({ error: "Error generando el PDF" });
  }
});

// POST /api/facturas-plan/:id/actualizar — regenera con los datos de facturación
// actuales del cliente y del emisor; mismo número y misma fecha.
router.post("/:id/actualizar", auth, async (req, res) => {
  try {
    const f = await facturaPermitida(req);
    if (!f) return res.status(404).json({ error: "Factura no encontrada" });
    const [emisor, cliente] = await Promise.all([datosEmisor(), datosCliente(f.user_id)]);
    await db.run("UPDATE facturas_plan SET emisor = $1, cliente = $2, updated_at = now() WHERE id = $3",
      [JSON.stringify(emisor), JSON.stringify(cliente), f.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error("Actualizar factura plan:", e);
    res.status(500).json({ error: "Error actualizando la factura" });
  }
});

// POST /api/facturas-plan/sincronizar — admin: recuperar ya el historial de Stripe
router.post("/sincronizar", auth, async (req, res) => {
  if (!esAdmin(req)) return res.status(403).json({ error: "Solo admin" });
  try { res.json(await sincronizarStripe()); }
  catch (e) { console.error("Sync facturas Stripe:", e); res.status(500).json({ error: e.message }); }
});

// Recuperación automática: al arrancar (1 min después) y cada 6 h
if (!global.__facturasPlanTimer) {
  global.__facturasPlanTimer = true;
  const tick = () => sincronizarStripe().catch(e => console.warn("[FACTURAS] Sync Stripe:", e.message));
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 6 * 60 * 60 * 1000);
}

module.exports = { router, crearFactura, facturaDesdeStripe, sincronizarStripe, rectificarReembolso, ensureTabla };
