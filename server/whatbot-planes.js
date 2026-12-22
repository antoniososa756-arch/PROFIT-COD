// =====================================================================
// WHATBOT — Planes de facturación (independientes de los de ProfitCOD)
// La cuenta del usuario es la misma; lo que va aparte es el pago: tener
// ProfitCOD no incluye WhatBot ni al revés. Cada uno se contrata por su lado.
// Dos planes mensuales con su Price ID de Stripe (claves propias de WhatBot,
// pueden ser de la misma cuenta de Stripe que ProfitCOD o de otra). Las
// suscripciones llevan metadata app=whatbot para que la facturación de
// ProfitCOD las ignore.
// Límite: chats nuevos al mes (clientes distintos con los que se abre
// conversación), no mensajes.
// =====================================================================
const express = require("express");
const db = require("./db");
const { cifrar, descifrar } = require("./incidencias-mrw");

const URL_PUBLICA = process.env.PUBLIC_URL || "https://profitcod.com";
const WEBHOOK_RUTA = "/api/whatsapp/stripe";

const PLANES = {
  basico: {
    nombre: "Básico", precio: 9.99, chats: 200,
    caracteristicas: ["Hasta 200 chats nuevos al mes", "Mensajes ilimitados en cada chat", "Automatizaciones y Webhook de Shopify", "Respuestas automáticas y templates"],
  },
  ilimitado: {
    nombre: "Ilimitado", precio: 19.99, chats: null,
    caracteristicas: ["Chats nuevos ilimitados", "Mensajes ilimitados", "Automatizaciones y Webhook de Shopify", "Respuestas automáticas y templates"],
  },
};

let tablasListas = false;
async function ensureTablas() {
  if (tablasListas) return;
  await db.run(`CREATE TABLE IF NOT EXISTS wa_pago_config (
    id INTEGER PRIMARY KEY,
    stripe_public_key TEXT DEFAULT '',
    stripe_secret_key TEXT DEFAULT '',
    stripe_webhook_secret TEXT DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await db.run(`ALTER TABLE wa_pago_config ADD COLUMN IF NOT EXISTS stripe_price_basico TEXT DEFAULT ''`);
  await db.run(`ALTER TABLE wa_pago_config ADD COLUMN IF NOT EXISTS stripe_price_ilimitado TEXT DEFAULT ''`);
  await db.run(`INSERT INTO wa_pago_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await db.run(`CREATE TABLE IF NOT EXISTS wa_suscripciones (
    user_id INTEGER PRIMARY KEY,
    plan TEXT,
    estado TEXT DEFAULT 'inactive',
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    periodo_inicio TIMESTAMPTZ,
    periodo_fin TIMESTAMPTZ,
    cancela_al_final BOOLEAN DEFAULT false,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  // Primera versión (planes creados a mano): ya no se usa
  await db.run(`DROP TABLE IF EXISTS wa_planes`);
  await db.run(`ALTER TABLE wa_suscripciones DROP COLUMN IF EXISTS plan_id`);
  await db.run(`ALTER TABLE wa_suscripciones ADD COLUMN IF NOT EXISTS plan TEXT`);
  await db.run(`ALTER TABLE wa_suscripciones ADD COLUMN IF NOT EXISTS periodo_inicio TIMESTAMPTZ`);
  // Bajada programada: sigue con el plan pagado hasta que acabe el mes (pendiente_hasta)
  await db.run(`ALTER TABLE wa_suscripciones ADD COLUMN IF NOT EXISTS plan_pendiente TEXT`);
  await db.run(`ALTER TABLE wa_suscripciones ADD COLUMN IF NOT EXISTS pendiente_hasta TIMESTAMPTZ`);
  // Cortesía: el administrador da WhatBot gratis y sin límite a una cuenta (p. ej. la de revisión de Meta)
  await db.run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_cortesia BOOLEAN DEFAULT false`);
  tablasListas = true;
}

// ---------------- Configuración de Stripe ----------------
const leerClave = (v) => { if (!v) return ""; try { return descifrar(v) || ""; } catch { return ""; } };
async function config() {
  await ensureTablas();
  const r = await db.get("SELECT * FROM wa_pago_config WHERE id = 1");
  return {
    publica: r?.stripe_public_key || "",
    secreta: leerClave(r?.stripe_secret_key),
    webhook: leerClave(r?.stripe_webhook_secret),
    precios: { basico: r?.stripe_price_basico || "", ilimitado: r?.stripe_price_ilimitado || "" },
  };
}
async function stripeCliente() {
  const c = await config();
  if (!c.secreta) { const e = new Error("Los pagos de WhatBot aún no están configurados."); e.status = 503; throw e; }
  return { stripe: require("stripe")(c.secreta), c };
}
const enmascarar = (v) => (v ? v.slice(0, 7) + "••••••••••••" + v.slice(-4) : "");

// ---------------- Suscripción del usuario ----------------
const ACTIVOS = ["active", "trialing"];
async function suscripcionDe(userId) {
  await ensureTablas();
  return db.get("SELECT * FROM wa_suscripciones WHERE user_id = $1", [userId]);
}

// Plan de WhatBot de una suscripción de Stripe (por su precio; si no, por la metadata)
async function planDeSub(sub) {
  const { precios } = await config();
  const priceId = sub.items?.data?.[0]?.price?.id;
  const porPrecio = Object.keys(PLANES).find((k) => precios[k] && precios[k] === priceId);
  if (porPrecio) return porPrecio;
  return PLANES[sub.metadata?.wa_plan] ? sub.metadata.wa_plan : null;
}
const fecha = (t) => (t ? new Date(t * 1000).toISOString() : null);
const periodo = (sub) => {
  const it = sub?.items?.data?.[0] || {};
  return { inicio: fecha(it.current_period_start || sub?.current_period_start), fin: fecha(it.current_period_end || sub?.current_period_end) };
};

// Guarda en ProfitCOD el estado de una suscripción de Stripe de WhatBot
async function guardarSub(userId, sub) {
  let plan = await planDeSub(sub);
  const cliente = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  const p = periodo(sub);
  // Bajada programada: en Stripe ya está el precio menor, pero el mes en curso
  // está pagado con el plan anterior; se aplica al renovar
  const ant = await db.get("SELECT plan, plan_pendiente, pendiente_hasta FROM wa_suscripciones WHERE user_id = $1", [userId]);
  if (ant?.plan_pendiente) {
    const mismoMes = ant.pendiente_hasta && p.fin && new Date(p.fin) <= new Date(new Date(ant.pendiente_hasta).getTime() + 3600e3);
    if (plan === ant.plan_pendiente && mismoMes && sub.status !== "canceled") plan = ant.plan;
    else await db.run("UPDATE wa_suscripciones SET plan_pendiente = NULL, pendiente_hasta = NULL WHERE user_id = $1", [userId]);
  }
  await db.run(
    `INSERT INTO wa_suscripciones (user_id, plan, estado, stripe_customer_id, stripe_subscription_id, periodo_inicio, periodo_fin, cancela_al_final, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (user_id) DO UPDATE SET plan = COALESCE(EXCLUDED.plan, wa_suscripciones.plan), estado = EXCLUDED.estado,
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, wa_suscripciones.stripe_customer_id),
       stripe_subscription_id = EXCLUDED.stripe_subscription_id, periodo_inicio = EXCLUDED.periodo_inicio,
       periodo_fin = EXCLUDED.periodo_fin, cancela_al_final = EXCLUDED.cancela_al_final, updated_at = now()`,
    [userId, plan, sub.status, cliente || null, sub.id, p.inicio, p.fin, !!(sub.cancel_at_period_end || sub.cancel_at)]
  );
}

// Si ProfitCOD no tiene el estado al día (aviso de Stripe perdido), se pregunta a Stripe
async function sincronizar(userId, s) {
  if (!s?.stripe_subscription_id) return s;
  const vencida = !s.periodo_fin || new Date(s.periodo_fin) < new Date();
  if (ACTIVOS.includes(s.estado) && !vencida) return s;
  try {
    const { stripe } = await stripeCliente();
    const sub = await stripe.subscriptions.retrieve(s.stripe_subscription_id);
    await guardarSub(userId, sub);
    return suscripcionDe(userId);
  } catch { return s; }
}
// Igual que ProfitCOD: acceso hasta el fin del mes pagado + 3 días de margen
// (por si la renovación del día 1 tarda en confirmarse)
const MARGEN = 3 * 24 * 3600e3;
const vigente = (s) => !!(s && ACTIVOS.includes(s.estado) && s.periodo_fin && new Date(s.periodo_fin).getTime() + MARGEN > Date.now());

// ¿Tiene el usuario WhatBot pagado? (para limitar el acceso cuando se abra a clientes)
async function tienePlan(userId) {
  return vigente(await sincronizar(userId, await suscripcionDe(userId)));
}

// ¿Puede entrar en WhatBot? El admin y sus cuentas de apoyo siempre, sin pagar.
// Clientes: solo con plan de WhatBot al día (no hay días gratis); sus cuentas de
// apoyo usan el plan de la cuenta que las creó (req.user.id ya es el del creador)
// y se bloquean si este deja de pagar.
const ABIERTO_A_CLIENTES = false;
// Cuenta con WhatBot gratis (cortesía); para una cuenta de apoyo, req.user.id ya es el de su creador
async function esCortesia(userId) {
  await ensureTablas();
  const u = await db.get("SELECT wa_cortesia FROM users WHERE id = $1", [userId]).catch(() => null);
  return !!u?.wa_cortesia;
}
async function acceso(user) {
  if (user?.role === "admin" || user?.parent_role === "admin") return { ok: true, abierto: true };
  if (user?.id && await esCortesia(user.id)) return { ok: true, abierto: true, cortesia: true };
  if (!ABIERTO_A_CLIENTES) return { ok: false, abierto: false, motivo: "WhatBot aún no está disponible" };
  if (await tienePlan(user.id).catch(() => false)) return { ok: true, abierto: true };
  return { ok: false, abierto: true, sin_plan: true, motivo: user?.role === "apoyo"
    ? "La cuenta principal no tiene un plan de WhatBot activo. Pídele que lo renueve."
    : "Elige un plan de WhatBot para empezar a usarlo." };
}

// Chats nuevos del periodo: desde que empezó el mes pagado (o el día 1 si no paga)
async function usoChats(userId) {
  const s = await sincronizar(userId, await suscripcionDe(userId));
  const plan = vigente(s) && PLANES[s.plan] ? s.plan : null;
  let desde = plan && s.periodo_inicio ? new Date(s.periodo_inicio) : null;
  if (!desde) { const d = new Date(); desde = new Date(d.getFullYear(), d.getMonth(), 1); }
  const r = await db.get("SELECT COUNT(*) AS n FROM wa_contactos WHERE user_id = $1 AND created_at >= $2", [userId, desde.toISOString()]).catch(() => null);
  return { plan, limite: plan ? PLANES[plan].chats : null, usados: Number(r?.n || 0), desde: desde.toISOString(), hasta: plan ? s.periodo_fin : null };
}

// Antes de abrir un chat nuevo (flujos, nuevo chat): error si ya llegó al límite
// de su plan. Los chats que ya existen no cuentan. El administrador no tiene límite.
async function comprobarChatNuevo(userId) {
  await ensureTablas();
  const u = await db.get("SELECT role, wa_cortesia FROM users WHERE id = $1", [userId]).catch(() => null);
  if (u?.role === "admin" || u?.wa_cortesia) return;
  const uso = await usoChats(userId);
  if (uso.limite != null && uso.usados >= uso.limite) {
    const e = new Error(`Has llegado a los ${uso.limite} chats nuevos de tu plan ${PLANES[uso.plan].nombre} este mes. Pásate al plan Ilimitado para seguir abriendo chats nuevos.`);
    e.status = 402;
    throw e;
  }
}

const fallo = (res, e) => res.status(e.status || 500).json({ error: e.raw?.message || e.message || "Error" });
const aPlan = (k) => ({ id: k, nombre: PLANES[k].nombre, precio: PLANES[k].precio, chats: PLANES[k].chats, caracteristicas: PLANES[k].caracteristicas });

// ---------------- Rutas (con auth) ----------------
const router = express.Router();
const soloAdmin = (req, res, next) => (req.user?.role === "admin" ? next() : res.status(403).json({ error: "Solo el administrador" }));
// Las cuentas de apoyo nunca ven los planes (usan el de su creador)
const sinApoyo = (req, res, next) => (req.user?.role === "apoyo" ? res.status(403).json({ error: "Las cuentas de apoyo usan el plan de la cuenta principal." }) : next());
// Contratar: solo clientes (el administrador no paga WhatBot)
const soloCliente = (req, res, next) => (req.user?.role === "cliente" ? next()
  : res.status(403).json({ error: req.user?.role === "admin" ? "Las cuentas de administrador no pagan WhatBot." : "Las cuentas de apoyo usan el plan de la cuenta principal." }));

// Si puede entrar en WhatBot (lo mira la app al abrir WhatBot)
router.get("/acceso", async (req, res) => {
  try { res.json(await acceso(req.user)); } catch (e) { fallo(res, e); }
});

// Planes + plan del usuario + chats nuevos usados este mes
router.get("/estado", sinApoyo, async (req, res) => {
  try {
    const c = await config();
    const s = await sincronizar(req.user.id, await suscripcionDe(req.user.id));
    const uso = await usoChats(req.user.id);
    res.json({
      pagos_listos: !!(c.secreta && c.precios.basico && c.precios.ilimitado),
      planes: Object.keys(PLANES).map(aPlan),
      suscripcion: s && s.stripe_subscription_id ? {
        plan: PLANES[s.plan] ? aPlan(s.plan) : null, activa: ACTIVOS.includes(s.estado), estado: s.estado,
        periodo_fin: s.periodo_fin, cancela_al_final: !!s.cancela_al_final, puede_gestionar: !!s.stripe_customer_id,
        plan_pendiente: PLANES[s.plan_pendiente] ? aPlan(s.plan_pendiente) : null,
      } : null,
      uso,
      cortesia: await esCortesia(req.user.id),
    });
  } catch (e) { fallo(res, e); }
});

// Contratar o cambiar de plan
router.post("/suscribir", soloCliente, async (req, res) => {
  try {
    const plan = req.body?.plan;
    if (!PLANES[plan]) return res.status(400).json({ error: "Plan no válido" });
    const { stripe, c } = await stripeCliente();
    const priceId = c.precios[plan];
    if (!priceId) return res.status(503).json({ error: `Falta el Price ID del plan ${PLANES[plan].nombre} en la configuración de Stripe de WhatBot.` });
    const user = await db.get("SELECT id, email, stripe_customer_id FROM users WHERE id = $1", [req.user.id]);
    const s = await suscripcionDe(req.user.id);
    const meta = { app: "whatbot", userId: String(req.user.id), wa_plan: plan };

    // Ya tiene una suscripción en curso: se cambia el precio de esa misma
    if (s?.stripe_subscription_id) {
      const sub = await stripe.subscriptions.retrieve(s.stripe_subscription_id).catch(() => null);
      if (sub && ["active", "trialing", "past_due"].includes(sub.status)) {
        let item = sub.items?.data?.[0];
        // Tenía programada la bajada a Básico y vuelve a elegir su plan actual: se anula sin cobrar nada
        if (s.plan_pendiente && plan === s.plan && item) {
          const upd = await stripe.subscriptions.update(sub.id, { items: [{ id: item.id, price: priceId }], proration_behavior: "none", cancel_at_period_end: false, metadata: meta });
          await db.run("UPDATE wa_suscripciones SET plan_pendiente = NULL, pendiente_hasta = NULL WHERE user_id = $1", [req.user.id]);
          await guardarSub(req.user.id, upd);
          return res.json({ ok: true, msg: `Cambio anulado: sigues en el plan ${PLANES[plan].nombre}.` });
        }
        if (s.plan_pendiente === plan) {
          return res.json({ ok: true, msg: `Ya tienes programado el cambio a ${PLANES[plan].nombre} el ${new Date(s.pendiente_hasta).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" })}.` });
        }
        if (item?.price?.id === priceId) {
          if (sub.cancel_at_period_end) {
            const upd = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
            await guardarSub(req.user.id, upd);
            return res.json({ ok: true, msg: "Has reactivado tu plan: ya no se cancelará." });
          }
          return res.json({ ok: true, msg: "Ya tienes este plan." });
        }
        // Subir: se cobra ya la diferencia de los días que quedan. Bajar: sin
        // cobro ni devolución; el precio nuevo se paga desde la próxima renovación.
        const sube = plan === "ilimitado";
        const upd = await stripe.subscriptions.update(sub.id, {
          items: [{ id: item.id, price: priceId }],
          proration_behavior: sube ? "always_invoice" : "none",
          ...(sube ? { payment_behavior: "pending_if_incomplete" } : {}),
          cancel_at_period_end: false,
          metadata: meta,
          expand: ["latest_invoice"],
        });
        if (upd.pending_update) {
          const url = upd.latest_invoice?.hosted_invoice_url;
          if (url) return res.json({ url });
          return res.status(402).json({ error: "No se pudo cobrar la diferencia. Revisa tu método de pago e inténtalo de nuevo." });
        }
        if (!sube) {
          await db.run("UPDATE wa_suscripciones SET plan_pendiente = $1, pendiente_hasta = $2 WHERE user_id = $3", [plan, periodo(upd).fin, req.user.id]);
        }
        await guardarSub(req.user.id, upd);
        return res.json({ ok: true, msg: sube
          ? `Ya tienes el plan ${PLANES[plan].nombre}. Se ha cobrado la diferencia de los días que quedan.`
          : `Hecho: sigues con ${PLANES[s.plan]?.nombre || "tu plan"} hasta el ${new Date(periodo(upd).fin).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" })}, y desde ese día pasas a ${PLANES[plan].nombre} (${String(PLANES[plan].precio).replace(".", ",")} €/mes).` });
      }
    }

    // Cliente de Stripe: el de WhatBot, o el de ProfitCOD si las dos usan la misma cuenta de Stripe
    let cliente = null;
    for (const id of [s?.stripe_customer_id, user?.stripe_customer_id]) {
      if (!id || cliente) continue;
      const ok = await stripe.customers.retrieve(id).catch(() => null);
      if (ok && !ok.deleted) cliente = ok.id;
    }
    if (!cliente) cliente = (await stripe.customers.create({ email: user.email, metadata: { userId: String(req.user.id) } })).id;
    await db.run(
      `INSERT INTO wa_suscripciones (user_id, stripe_customer_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET stripe_customer_id = EXCLUDED.stripe_customer_id, updated_at = now()`,
      [req.user.id, cliente]
    );
    const sesion = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: cliente,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${URL_PUBLICA}/whatbot/plan?wbpago=ok`,
      cancel_url: `${URL_PUBLICA}/whatbot/plan?wbpago=cancelado`,
      metadata: meta,
      subscription_data: {
        // Igual que ProfitCOD: ahora se cobra la parte proporcional hasta fin de
        // mes y cada día 1 se renueva con el precio completo
        billing_cycle_anchor: Math.floor(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).getTime() / 1000),
        proration_behavior: "create_prorations",
        metadata: meta,
      },
    });
    res.json({ url: sesion.url });
  } catch (e) { fallo(res, e); }
});

// Portal de Stripe: tarjeta, facturas y cancelar
router.post("/portal", soloCliente, async (req, res) => {
  try {
    const s = await suscripcionDe(req.user.id);
    if (!s?.stripe_customer_id) return res.status(400).json({ error: "Aún no tienes ningún plan de WhatBot." });
    const { stripe } = await stripeCliente();
    const p = await stripe.billingPortal.sessions.create({ customer: s.stripe_customer_id, return_url: `${URL_PUBLICA}/whatbot/plan` });
    res.json({ url: p.url });
  } catch (e) { fallo(res, e); }
});

// ---- Administrador ----
router.get("/admin/config", soloAdmin, async (req, res) => {
  try {
    const c = await config();
    res.json({
      stripe_public_key: c.publica, stripe_secret_key: enmascarar(c.secreta), stripe_webhook_secret: enmascarar(c.webhook),
      stripe_price_basico: c.precios.basico, stripe_price_ilimitado: c.precios.ilimitado,
      webhook_url: URL_PUBLICA + WEBHOOK_RUTA,
      modo: c.secreta ? (/^(sk|rk)_live/.test(c.secreta) ? "live" : "test") : null,
    });
  } catch (e) { fallo(res, e); }
});

router.put("/admin/config", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const act = await db.get("SELECT * FROM wa_pago_config WHERE id = 1");
    const b = req.body || {};
    const nueva = (v) => (typeof v === "string" && v.trim() && !v.includes("••") ? v.trim() : null);
    const texto = (v, ant) => (typeof v === "string" ? v.trim() : ant || "");
    const pub = texto(b.stripe_public_key, act.stripe_public_key);
    const pBas = texto(b.stripe_price_basico, act.stripe_price_basico), pIli = texto(b.stripe_price_ilimitado, act.stripe_price_ilimitado);
    const sec = nueva(b.stripe_secret_key), wh = nueva(b.stripe_webhook_secret);
    if (pub && !/^pk_(live|test)_/.test(pub)) return res.status(400).json({ error: "La clave publicable empieza por pk_live_ o pk_test_." });
    if (sec && !/^(sk|rk)_(live|test)_/.test(sec)) return res.status(400).json({ error: "La clave secreta empieza por sk_live_ o sk_test_ (o rk_ si es restringida)." });
    if (wh && !/^whsec_/.test(wh)) return res.status(400).json({ error: "El secreto del webhook empieza por whsec_." });
    for (const [n, v] of [["Básico", pBas], ["Ilimitado", pIli]]) {
      if (v && !/^price_/.test(v)) return res.status(400).json({ error: `El Price ID del plan ${n} empieza por price_ (no es el ID del producto, prod_…).` });
    }
    if (pBas && pBas === pIli) return res.status(400).json({ error: "Los dos planes no pueden tener el mismo Price ID." });
    // Comprobar con Stripe: la clave y que cada precio existe y es mensual
    const clave = sec || leerClave(act.stripe_secret_key);
    if (clave) {
      const stripe = require("stripe")(clave);
      try { await stripe.balance.retrieve(); }
      catch (e) { return res.status(400).json({ error: "Stripe no acepta esa clave secreta: " + (e.raw?.message || e.message) }); }
      for (const [n, v] of [["Básico", pBas], ["Ilimitado", pIli]]) {
        if (!v) continue;
        const p = await stripe.prices.retrieve(v).catch(() => null);
        if (!p) return res.status(400).json({ error: `Stripe no encuentra el Price ID del plan ${n} en esta cuenta (¿modo real y de prueba mezclados?).` });
        if (p.recurring?.interval !== "month") return res.status(400).json({ error: `El precio del plan ${n} tiene que ser recurrente mensual en Stripe.` });
      }
    }
    await db.run(
      `UPDATE wa_pago_config SET stripe_public_key = $1, stripe_secret_key = $2, stripe_webhook_secret = $3,
         stripe_price_basico = $4, stripe_price_ilimitado = $5, updated_at = now() WHERE id = 1`,
      [pub, sec ? cifrar(sec) : act.stripe_secret_key, wh ? cifrar(wh) : act.stripe_webhook_secret, pBas, pIli]
    );
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

// Gestión de clientes de WhatBot: todas las cuentas con su plan de WhatBot y sus
// chats nuevos del mes. Las de apoyo no tienen plan propio (usan el de su creador).
router.get("/admin/cuentas", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    await require("./whatbot").ensureTablas();
    const filas = await db.all(`SELECT u.id, u.email, u.role, u.active, u.parent_user_id, pu.email AS creador, u.wa_cortesia,
        s.plan, s.estado, s.periodo_fin, s.cancela_al_final, s.plan_pendiente,
        (SELECT COUNT(*) FROM wa_contactos c WHERE c.user_id = u.id
           AND c.created_at >= to_char(COALESCE(CASE WHEN s.estado IN ('active','trialing') THEN s.periodo_inicio END, date_trunc('month', now())) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')) AS chats
      FROM users u LEFT JOIN users pu ON pu.id = u.parent_user_id
      LEFT JOIN wa_suscripciones s ON s.user_id = u.id AND s.stripe_subscription_id IS NOT NULL
      ORDER BY u.id DESC`);
    res.json(filas.map((f) => ({
      id: f.id, email: f.email, role: f.role, active: f.active, creador: f.creador || null,
      plan: PLANES[f.plan] ? f.plan : null, estado: f.estado || null, activa: vigente(f),
      periodo_fin: f.periodo_fin, cancela_al_final: !!f.cancela_al_final, plan_pendiente: PLANES[f.plan_pendiente] ? f.plan_pendiente : null,
      chats: Number(f.chats || 0), limite: vigente(f) && PLANES[f.plan] ? PLANES[f.plan].chats : null, cortesia: !!f.wa_cortesia,
    })));
  } catch (e) { fallo(res, e); }
});

// Dar o quitar WhatBot gratis (solo a cuentas de cliente; su equipo de apoyo lo usa igual)
router.put("/admin/cuentas/:id/cortesia", soloAdmin, async (req, res) => {
  try {
    await ensureTablas();
    const u = await db.get("SELECT id, role FROM users WHERE id = $1", [req.params.id]);
    if (!u) return res.status(404).json({ error: "Cuenta no encontrada" });
    if (u.role !== "cliente") return res.status(400).json({ error: "Solo se da a cuentas de cliente (su equipo de apoyo lo usa igual)" });
    await db.run("UPDATE users SET wa_cortesia = $1 WHERE id = $2", [!!req.body?.cortesia, u.id]);
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

// ---------------- Webhook de Stripe (sin auth; firmado) ----------------
async function webhook(req, res) {
  let evento;
  try {
    const c = await config();
    if (!c.secreta || !c.webhook) return res.status(503).send("Pagos de WhatBot sin configurar");
    const stripe = require("stripe")(c.secreta);
    evento = stripe.webhooks.constructEvent(req.rawBody || "", req.headers["stripe-signature"], c.webhook);
    const o = evento.data.object;
    if (evento.type === "checkout.session.completed") {
      const uid = parseInt(o.metadata?.userId, 10);
      if (o.mode === "subscription" && o.metadata?.app === "whatbot" && o.subscription && uid) {
        const sub = await stripe.subscriptions.retrieve(typeof o.subscription === "string" ? o.subscription : o.subscription.id);
        await guardarSub(uid, sub);
        console.log(`[WHATBOT PAGOS] Plan contratado: user ${uid}`);
      }
    } else if (/^customer\.subscription\./.test(evento.type)) {
      // Solo las de WhatBot (si la cuenta de Stripe es la misma, llegan también las de ProfitCOD)
      const conocida = await db.get("SELECT user_id FROM wa_suscripciones WHERE stripe_subscription_id = $1", [o.id]);
      const uid = conocida?.user_id || (o.metadata?.app === "whatbot" ? parseInt(o.metadata.userId, 10) : null);
      if (uid) {
        await guardarSub(uid, o);
        if (evento.type === "customer.subscription.deleted") console.log(`[WHATBOT PAGOS] Plan cancelado: user ${uid}`);
      }
    } else if (evento.type === "invoice.payment_succeeded" || evento.type === "invoice.payment_failed") {
      // Renovación del mes (o cobro fallido): estado y fechas al día
      const subId = o.subscription || o.parent?.subscription_details?.subscription;
      const conocida = subId ? await db.get("SELECT user_id FROM wa_suscripciones WHERE stripe_subscription_id = $1", [subId]) : null;
      if (conocida) await guardarSub(conocida.user_id, await stripe.subscriptions.retrieve(subId));
    }
    res.json({ received: true });
  } catch (e) {
    if (!evento) return res.status(400).send("Firma no válida: " + e.message);
    console.error("[WHATBOT PAGOS] Webhook:", e.message);
    res.status(500).send("Error");
  }
}

// ¿Es de WhatBot esta factura de Stripe? (la facturación de ProfitCOD las salta)
function esFacturaWhatbot(inv) {
  const m = inv?.parent?.subscription_details?.metadata || inv?.subscription_details?.metadata || inv?.metadata || {};
  if (m.app === "whatbot") return true;
  return (inv?.lines?.data || []).some((l) => l.metadata?.app === "whatbot");
}

module.exports = { router, webhook, acceso, tienePlan, usoChats, comprobarChatNuevo, esFacturaWhatbot, ensureTablas, PLANES };
