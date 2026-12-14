const express = require("express");
const auth = require("../middlewares/auth");
const db = require("../db");
const { getEffectiveCycleStart } = require("../utils/billingCycle");
const router = express.Router();

// price_per_order queda a 0 en todos los planes: el cobro real es solo la cuota
// mensual fija del Price ID de Stripe (ver stripe/create-session) — nunca se ha
// facturado un coste variable por pedido, así que tampoco debe mostrarse como si se cobrara.
const PLANS = {
  starter:  { name: "Starter",  base_price: 14.99, price_per_order: 0, order_limit: 120  },
  growth:   { name: "Growth",   base_price: 39,  price_per_order: 0, order_limit: 420  },
  pro:      { name: "Pro",      base_price: 89,  price_per_order: 0, order_limit: 1000 },
  business: { name: "Business", base_price: 149, price_per_order: 0, order_limit: 3000 },
};

// Obtener configuración de pagos desde DB (con fallback a env vars)
async function getPaymentConfig() {
  try {
    const row = await db.get("SELECT * FROM payment_config WHERE id = 1");
    return {
      stripeSecretKey:      row?.stripe_secret_key      || process.env.STRIPE_SECRET_KEY     || "",
      stripeWebhookSecret:  row?.stripe_webhook_secret  || process.env.STRIPE_WEBHOOK_SECRET || "",
      stripePublicKey:      row?.stripe_public_key      || process.env.STRIPE_PUBLIC_KEY     || "",
      stripePriceStarter:   row?.stripe_price_starter   || "",
      stripePriceGrowth:    row?.stripe_price_growth    || "",
      stripePricePro:       row?.stripe_price_pro       || "",
      stripePriceBusiness:  row?.stripe_price_business  || "",
      paypalClientId:       row?.paypal_client_id       || process.env.PAYPAL_CLIENT_ID      || "",
      paypalSecret:         row?.paypal_secret          || process.env.PAYPAL_SECRET         || "",
      paypalEnv:            row?.paypal_env             || process.env.PAYPAL_ENV            || "live",
    };
  } catch {
    return {
      stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
      stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
      stripePublicKey: process.env.STRIPE_PUBLIC_KEY || "",
      stripePriceStarter: "", stripePriceGrowth: "", stripePricePro: "", stripePriceBusiness: "",
      paypalClientId: process.env.PAYPAL_CLIENT_ID || "",
      paypalSecret: process.env.PAYPAL_SECRET || "",
      paypalEnv: process.env.PAYPAL_ENV || "live",
    };
  }
}

function getPriceId(cfg, plan) {
  return {
    starter:  cfg.stripePriceStarter,
    growth:   cfg.stripePriceGrowth,
    pro:      cfg.stripePricePro,
    business: cfg.stripePriceBusiness,
  }[plan] || "";
}

// Fecha hasta la que hay acceso según la suscripción de Stripe: fin del ciclo
// pagado + 3 días de margen (por si la renovación tarda en confirmarse).
function expiryFromStripeSub(sub) {
  const periodEnd = sub?.items?.data?.[0]?.current_period_end || sub?.current_period_end || null;
  return periodEnd ? new Date((periodEnd + 3 * 24 * 60 * 60) * 1000).toISOString() : null;
}

// Si la app cree que el plan caducó (o no está activo) pero el cliente tiene una
// suscripción de Stripe al día, se toma Stripe como la verdad: plan, estado y
// fecha. Cubre webhooks que no llegaron (renovación, subida de plan...) -- sin
// esto un cliente que ya pagó se queda en "Plan requerido".
async function syncPlanFromStripe(userId, user) {
  if (!user?.stripe_subscription_id) return false;
  const expired = !user.plan_expires_at || new Date(user.plan_expires_at) < new Date();
  if (user.plan_status === "active" && user.plan !== "free" && !expired) return false;
  const cfg = await getPaymentConfig();
  if (!cfg.stripeSecretKey) return false;
  try {
    const stripe = require("stripe")(cfg.stripeSecretKey);
    const sub = await stripe.subscriptions.retrieve(user.stripe_subscription_id);
    if (!sub || !["active", "trialing"].includes(sub.status)) return false;
    const expiresAt = expiryFromStripeSub(sub);
    if (!expiresAt || new Date(expiresAt) < new Date()) return false;
    const priceId = sub.items?.data?.[0]?.price?.id;
    const priceToPlan = {
      [cfg.stripePriceStarter]:  "starter",
      [cfg.stripePriceGrowth]:   "growth",
      [cfg.stripePricePro]:      "pro",
      [cfg.stripePriceBusiness]: "business",
    };
    // Con una bajada programada Stripe ya tiene el precio menor: se queda el plan actual
    let plan = (priceId && priceToPlan[priceId]) || user.plan;
    if (user.pending_plan && plan === user.pending_plan && PLANS[user.plan]) plan = user.plan;
    if (!PLANS[plan]) return false;
    await db.run(
      "UPDATE users SET plan = $1, plan_status = 'active', plan_expires_at = $2 WHERE id = $3",
      [plan, expiresAt, userId]
    );
    user.plan = plan;
    user.plan_status = "active";
    user.plan_expires_at = expiresAt;
    console.log(`[STRIPE] Plan resincronizado desde Stripe: user ${userId} → ${plan} hasta ${expiresAt}`);
    return true;
  } catch (e) {
    console.error("[STRIPE] syncPlanFromStripe:", e.message);
    return false;
  }
}

// Plan mínimo según pedidos: el más pequeño cuyo límite cubre la cifra mayor
// entre el mes pasado (contado en Shopify, ver utils/pedidos-mes-pasado.js) y
// el mes en curso. Un cliente sin plan de pago activo no puede contratar uno
// menor (se aprovecharía de los días gratis y luego pagaría un plan que no le
// cubre). Devuelve { minimo, pedidos, mesPasado }.
// Base: sin plan de pago activo (prueba acabada, vetado, nunca pagó) cuenta el
// MES PASADO -- este mes puede tener pocos pedidos solo porque no ha estado
// usando la app. Con plan de pago activo (bloqueado por pasarse este mes)
// cuenta el MES ACTUAL.
async function planMinimoUsuario(userId) {
  const u = await db.get("SELECT plan_status FROM users WHERE id = $1", [userId]).catch(() => null);
  const base = u?.plan_status === "active" ? "mes_actual" : "mes_pasado";
  let mesPasado = null, mesActual = 0;
  if (base === "mes_pasado") {
    try { mesPasado = await require("../utils/pedidos-mes-pasado").pedidosMesPasado(db, userId); } catch (e) {}
  }
  try {
    const r = await db.get(`
      SELECT /*todas-las-tiendas*/ COUNT(*) AS cnt FROM orders o
      WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
        AND (o.created_at::timestamptz AT TIME ZONE 'Europe/Madrid') >= date_trunc('month', now() AT TIME ZONE 'Europe/Madrid')`, [userId]);
    mesActual = parseInt(r?.cnt || 0);
  } catch (e) {}
  const pedidos = Math.max(mesPasado?.total || 0, mesActual);
  const minimo = ["starter", "growth", "pro", "business"].find(p => pedidos <= PLANS[p].order_limit) || "business";
  return { minimo, pedidos, mesPasado, mesActual, base };
}

// Error si un cliente sin plan de pago activo intenta contratar un plan menor
// que el que le corresponde por sus pedidos. null = puede.
async function errorPlanMenor(userId, plan) {
  const u = await db.get("SELECT role, plan_status FROM users WHERE id = $1", [userId]);
  if (!u || u.role !== "cliente" || u.plan_status === "active") return null;
  const { minimo, pedidos } = await planMinimoUsuario(userId);
  if (PLANS[plan].order_limit >= PLANS[minimo].order_limit) return null;
  return `Con ${pedidos.toLocaleString("es-ES")} pedidos al mes te corresponde como mínimo el plan ${PLANS[minimo].name} (hasta ${PLANS[minimo].order_limit.toLocaleString("es-ES")} pedidos/mes).`;
}

// Contar pedidos desde que arrancó el ciclo de facturación actual (no desde el día 1 del mes,
// así los pedidos del período de prueba no cuentan contra el límite del plan de pago).
// Starter SOLO es un tope de por vida (sus primeros 120 pedidos) MIENTRAS está en
// trial sin pagar — se cuenta desde trial_started_at, no desde siempre: si no, un
// cliente con historial ya sincronizado desde Shopify antes de unirse a la app
// agotaría el mes gratis el mismo día que se registra. Un Starter YA PAGADO se
// comporta como cualquier otro plan: límite mensual que se reinicia cada ciclo.
async function getMonthlyOrders(userId, billingCycleStart, plan, trialStartedAt, status) {
  const cycleStart = (plan === "starter" && status === "trial")
    ? (trialStartedAt ? new Date(trialStartedAt) : null)
    : getEffectiveCycleStart(billingCycleStart);
  const countRow = await db.get(`
    SELECT /*todas-las-tiendas*/ COUNT(*) as cnt FROM orders o
    WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
      ${cycleStart ? "AND o.created_at >= $2" : ""}
  `, cycleStart ? [userId, cycleStart.toISOString()] : [userId]);
  return parseInt(countRow?.cnt || 0);
}

// GET /api/billing/plan-minimo — lo mismo que plan_minimo de /plan pero
// esperando a Shopify todo lo necesario (/plan corta a los 6 s)
router.get("/plan-minimo", auth, async (req, res) => {
  if (req.user.role !== "cliente") return res.json({ plan_minimo: null });
  try {
    const m = await planMinimoUsuario(req.user.id);
    const u = await db.get("SELECT plan_status FROM users WHERE id = $1", [req.user.id]);
    res.json({
      plan_minimo: m.minimo, plan_minimo_base: m.base,
      orders_mes_pasado: m.mesPasado ? m.mesPasado.total : null,
      mes_pasado_desde: m.mesPasado?.desde || null,
      orders_mes_actual: m.mesActual,
      plan_minimo_obligatorio: u?.plan_status !== "active",
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/billing/plan — plan actual + uso mensual + bloqueo
router.get("/plan", auth, async (req, res) => {
  try {
    const user = await db.get(
      "SELECT plan, plan_status, plan_expires_at, trial_started_at, billing_cycle_start, subscription_cancel_at, plan_overage_locked, plan_overage_grace_until, pending_plan, pending_plan_at, stripe_subscription_id FROM users WHERE id = $1",
      [req.user.id]
    );
    if (req.user.role === "cliente") await syncPlanFromStripe(req.user.id, user);
    // Bajada programada cuya fecha ya pasó (por si el webhook de renovación no
    // llegó): aplicarla aquí.
    if (user?.pending_plan && PLANS[user.pending_plan] && user.pending_plan_at && new Date(user.pending_plan_at) <= new Date()) {
      await db.run(
        "UPDATE users SET plan = $1, pending_plan = NULL, pending_plan_at = NULL, billing_cycle_start = $2 WHERE id = $3",
        [user.pending_plan, user.pending_plan_at, req.user.id]
      );
      user.plan = user.pending_plan;
      user.billing_cycle_start = user.pending_plan_at;
      user.pending_plan = null;
      user.pending_plan_at = null;
    }
    const planKey = user?.plan || "free";
    const planInfo = PLANS[planKey] || null;

    let monthlyOrders = 0;
    // Pedidos del MES EN CURSO (desde el día 1, hora de España): es lo que
    // sirve para elegir plan, aparte del contador del límite.
    let ordersMesActual = 0;
    try {
      const r = await db.get(`
        SELECT /*todas-las-tiendas*/ COUNT(*) AS cnt FROM orders o
        WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
          AND (o.created_at::timestamptz AT TIME ZONE 'Europe/Madrid') >= date_trunc('month', now() AT TIME ZONE 'Europe/Madrid')`,
        [req.user.id]);
      ordersMesActual = parseInt(r?.cnt || 0);
    } catch (e) {}
    const ordersDesde = (planKey === "starter" && user?.plan_status === "trial")
      ? (user?.trial_started_at || null)
      : getEffectiveCycleStart(user?.billing_cycle_start).toISOString();
    // Pedidos del mes pasado (Shopify) y plan mínimo que le corresponde
    let minimoInfo = null;
    // Como mucho 6 s: si Shopify tarda, la cuenta sigue en segundo plano y la
    // siguiente carga ya la tiene (caché de 1 h)
    if (req.user.role === "cliente") {
      const pm = planMinimoUsuario(req.user.id).catch(() => null);
      minimoInfo = await Promise.race([pm, new Promise(r => setTimeout(() => r(null), 6000))]);
    }
    if (planInfo && req.user.role !== "admin") {
      monthlyOrders = await getMonthlyOrders(req.user.id, user?.billing_cycle_start, planKey, user?.trial_started_at, user?.plan_status);
    }

    // ¿Está en trial? plan_expires_at es la fecha real de fin (se fija a +30 días al
    // arrancar el trial en /start-trial, y es lo que se extiende al regalar días desde
    // Gestión de clientes) — no recalcular aparte desde trial_started_at o esos regalos
    // dejan de reflejarse en la cuenta atrás mostrada al cliente.
    // IMPORTANTE: exigir plan_status === 'trial' además de trial_started_at.
    // Si no, un cliente que YA paga (status 'active', trial_started_at aún guardado
    // de cuando probó la app) quedaría marcado como "en trial" para siempre, porque
    // su plan_expires_at real (el de su suscripción de Stripe, que se renueva cada
    // mes) siempre está en el futuro — y eso le apagaría el aviso de límite de
    // pedidos superado sin que en realidad esté en período de prueba.
    const trialStarted = user?.trial_started_at || null;
    // Días regalados desde el admin (ver planCheck.js): cuentan como prueba
    // activa y sin límite de pedidos hasta plan_expires_at.
    const regalados    = !!user && require("../middlewares/planCheck").diasRegalados(user);
    const trialEndsAt  = ((trialStarted || regalados) && user?.plan_status === "trial") ? user?.plan_expires_at || null : null;
    const trialActive  = (trialStarted || regalados) && trialEndsAt && new Date() < new Date(trialEndsAt);

    // ¿Bloqueado por exceder pedidos? Durante el trial no hay límite de pedidos... salvo en
    // Starter, cuyo tope de 120 pedidos es de por vida MIENTRAS está en trial sin pagar
    // (igual que en planCheck). Un Starter ya pagado usa el límite mensual normal.
    const isLifetimeLimit = planKey === "starter" && user?.plan_status === "trial" && !regalados;
    const orderLimit = planInfo?.order_limit ?? null;
    const overLimitNow = orderLimit !== null && monthlyOrders > orderLimit && (isLifetimeLimit || !trialActive);
    // plan_overage_locked persiste el bloqueo aunque el ciclo actual ya haya
    // reseteado el conteo (ver planCheck.js) — si no, renovar el mismo plan cada
    // mes desbloquearía gratis a quien lo supera una y otra vez.
    if (overLimitNow && !user?.plan_overage_locked) {
      db.run("UPDATE users SET plan_overage_locked = true WHERE id = $1", [req.user.id]).catch(() => {});
    }
    // Gracia manual de 15 días concedida por un admin: anula el bloqueo por exceso
    // mientras dure, sin importar cuántos pedidos tenga. Al vencer, si sigue
    // excedido, vuelve a bloquearse solo (plan_overage_locked no se toca).
    const overageGraceUntil = user?.plan_overage_grace_until || null;
    const inOverageGrace = !!(overageGraceUntil && new Date(overageGraceUntil) > new Date());
    const isBlocked = !inOverageGrace && !regalados && (!!user?.plan_overage_locked || overLimitNow);

    // Días para el reinicio del ciclo de facturación (un mes después de la última activación/renovación)
    const now = new Date();
    let daysLeft;
    if (user?.billing_cycle_start) {
      const nextReset = getEffectiveCycleStart(user.billing_cycle_start);
      nextReset.setMonth(nextReset.getMonth() + 1);
      daysLeft = Math.max(0, Math.ceil((nextReset - now) / (1000 * 60 * 60 * 24)));
    } else {
      const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      daysLeft = lastDay - now.getDate();
    }

    // Coste variable estimado del mes
    const variableCost = planInfo ? +(monthlyOrders * planInfo.price_per_order).toFixed(2) : 0;

    res.json({
      plan:             planKey,
      status:           user?.plan_status    || "inactive",
      expires_at:       user?.plan_expires_at || null,
      trial_active:     !!trialActive,
      trial_ends_at:    trialEndsAt,
      had_trial:        !!trialStarted,
      monthly_orders:   monthlyOrders,
      // Desde cuándo se cuentan esos pedidos (null = todos los pedidos de la
      // cuenta, sin fecha de inicio de prueba): se muestra en el aviso.
      orders_desde:     ordersDesde,
      orders_mes_actual: ordersMesActual,
      orders_mes_pasado: minimoInfo?.mesPasado ? minimoInfo.mesPasado.total : null,
      mes_pasado_desde:  minimoInfo?.mesPasado?.desde || null,
      plan_minimo:       minimoInfo?.minimo || null,
      plan_minimo_base:  minimoInfo?.base || null,
      // Solo obliga a quien no tiene plan de pago activo (ver errorPlanMenor)
      plan_minimo_obligatorio: !!minimoInfo && user?.plan_status !== "active",
      order_limit:      orderLimit,
      is_blocked:       isBlocked,
      is_lifetime_limit: isLifetimeLimit,
      overage_grace_active: inOverageGrace,
      overage_grace_until:  inOverageGrace ? overageGraceUntil : null,
      days_left_month:  daysLeft,
      base_price:       planInfo?.base_price       ?? null,
      price_per_order:  planInfo?.price_per_order  ?? null,
      variable_cost:    variableCost,
      estimated_total:       planInfo ? +(planInfo.base_price + variableCost).toFixed(2) : null,
      subscription_cancel_at: user?.subscription_cancel_at || null,
      pending_plan:     user?.pending_plan || null,
      pending_plan_at:  user?.pending_plan_at || null,
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/billing/start-trial — activa 7 días gratis, o hasta 120 pedidos
// (lo que llegue primero -- el tope de pedidos ya lo aplica planCheck.js de
// forma independiente a esta fecha). Solo si nunca ha tenido trial.
router.post("/start-trial", auth, async (req, res) => {
  const plan = "starter";
  try {
    const user = await db.get(
      "SELECT plan_status, trial_started_at FROM users WHERE id = $1", [req.user.id]
    );
    if (user?.trial_started_at) return res.status(400).json({ error: "Ya usaste tu período de prueba gratuito" });
    if (user?.plan_status === "active") return res.status(400).json({ error: "Ya tienes un plan activo" });

    const now = new Date();
    const trialEndsAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const cycleStart  = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

    await db.run(
      `UPDATE users SET plan = $1, plan_status = 'trial', plan_expires_at = $2,
       trial_started_at = $3, billing_cycle_start = $4 WHERE id = $5`,
      [plan, trialEndsAt, now.toISOString(), cycleStart, req.user.id]
    );
    res.json({ ok: true, plan, trial_ends_at: trialEndsAt });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/billing/invoice-preview — desglose estimado del mes actual
router.get("/invoice-preview", auth, async (req, res) => {
  try {
    const user = await db.get(
      "SELECT plan, plan_status, billing_cycle_start, trial_started_at FROM users WHERE id = $1", [req.user.id]
    );
    const planKey  = user?.plan || "free";
    const planInfo = PLANS[planKey];
    if (!planInfo || user?.plan_status === "inactive") return res.json({ available: false });

    const ordersUsed = await getMonthlyOrders(req.user.id, user?.billing_cycle_start, planKey, user?.trial_started_at);
    const variableCost = +(ordersUsed * planInfo.price_per_order).toFixed(2);
    const total = +(planInfo.base_price + variableCost).toFixed(2);
    const now = new Date();
    const cycleStartDate = getEffectiveCycleStart(user?.billing_cycle_start);
    const cycleEndDate = new Date(cycleStartDate);
    cycleEndDate.setMonth(cycleEndDate.getMonth() + 1);
    const cycleEnd = cycleEndDate.toISOString().slice(0, 10);

    res.json({
      available:       true,
      plan:            planKey,
      base_price:      planInfo.base_price,
      orders_used:     ordersUsed,
      price_per_order: planInfo.price_per_order,
      variable_cost:   variableCost,
      total,
      cycle_start:     cycleStartDate.toISOString().slice(0, 10),
      cycle_end:       cycleEnd,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/billing/stripe/create-session — crea suscripción mensual
router.post("/stripe/create-session", auth, async (req, res) => {
  const { plan } = req.body;
  if (!PLANS[plan]) return res.status(400).json({ error: "Plan inválido" });
  try {
    const errMin = await errorPlanMenor(req.user.id, plan);
    if (errMin) return res.status(400).json({ error: errMin });
  } catch (e) {}

  const cfg = await getPaymentConfig();
  if (!cfg.stripeSecretKey) return res.status(503).json({ error: "Stripe no configurado" });
  const priceId = getPriceId(cfg, plan);
  if (!priceId) return res.status(503).json({ error: `Price ID para ${plan} no configurado. Añádelo en Configuración de pagos.` });

  try {
    const stripe = require("stripe")(cfg.stripeSecretKey);
    const user = await db.get("SELECT email, stripe_customer_id, stripe_subscription_id FROM users WHERE id = $1", [req.user.id]);

    // Crear o reutilizar cliente Stripe
    let customerId = user?.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: { userId: String(req.user.id) },
      });
      customerId = customer.id;
      await db.run("UPDATE users SET stripe_customer_id = $1 WHERE id = $2", [customerId, req.user.id]);
    }

    // Si ya tiene suscripción activa, se cambia el precio de ESA suscripción
    // (no se crea otra; antes se le mandaba al Portal de Stripe, que no le
    // dejaba cambiar de plan):
    //  - SUBIR de plan: inmediato, cobrando ahora la diferencia proporcional de
    //    los días que quedan del ciclo.
    //  - BAJAR de plan: PROGRAMADO para la renovación. El plan superior ya está
    //    pagado, así que lo mantiene hasta fin de ciclo, sin devolver nada; en
    //    la renovación pasa al plan menor y paga ese precio. (Antes se aplicaba
    //    al momento con saldo a favor: subir y volver a bajar le salía gratis.)
    //    Además, al aplicarse con el ciclo nuevo (contador de pedidos a 0), ya
    //    no puede quedar bloqueado por exceso al bajar.
    if (user?.stripe_subscription_id) {
      const sub = await stripe.subscriptions.retrieve(user.stripe_subscription_id).catch(() => null);
      if (sub && ["active", "trialing", "past_due"].includes(sub.status)) {
        let item = sub.items?.data?.[0];
        const currentRow = await db.get("SELECT plan, pending_plan, pending_plan_at FROM users WHERE id = $1", [req.user.id]);
        const currentPlan = currentRow?.plan;
        const pendingPlan = currentRow?.pending_plan || null;
        const fmtFecha = (iso) => iso ? new Date(iso).toLocaleDateString("es-ES") : "la próxima renovación";
        // Fin del ciclo pagado (API nueva de Stripe: en el item; antigua: en la suscripción)
        const periodEnd = item?.current_period_end || sub.current_period_end || null;
        const periodEndIso = periodEnd ? new Date(periodEnd * 1000).toISOString() : null;

        // Ya tiene programada la bajada a este mismo plan
        if (pendingPlan && pendingPlan === plan) {
          return res.json({ info: `Ya tienes programado el cambio a ${PLANS[plan].name} el ${fmtFecha(currentRow.pending_plan_at)}. Hasta entonces sigues en ${PLANS[currentPlan]?.name || currentPlan}.` });
        }

        // Con una bajada programada, Stripe ya tiene el precio del plan menor.
        // Si elige otra cosa, primero se deshace (precio del plan actual, sin
        // prorrateo) para que cualquier subida se calcule desde lo que pagó.
        if (pendingPlan && item) {
          if (!req.body.confirm && plan === currentPlan) {
            return res.json({
              needs_confirm: true,
              message: `Tienes programado pasar a ${PLANS[pendingPlan]?.name || pendingPlan} el ${fmtFecha(currentRow.pending_plan_at)}. ¿Quieres anular ese cambio y seguir en ${PLANS[currentPlan]?.name || currentPlan}? No se cobra nada.`,
            });
          }
          if (req.body.confirm) {
            const priceActual = getPriceId(cfg, currentPlan);
            if (priceActual) {
              const restored = await stripe.subscriptions.update(sub.id, {
                items: [{ id: item.id, price: priceActual }],
                proration_behavior: "none",
              });
              item = restored.items?.data?.[0] || item;
            }
            await db.run("UPDATE users SET pending_plan = NULL, pending_plan_at = NULL WHERE id = $1", [req.user.id]);
            if (plan === currentPlan) {
              console.log(`[STRIPE] Bajada programada anulada: user ${req.user.id} sigue en ${currentPlan}`);
              return res.json({ ok: true, changed: true, plan, msg: "Cambio programado anulado" });
            }
          }
        }

        // Mismo plan (o suscripción rara sin item): gestionar desde el portal
        if (!item || item.price?.id === priceId) {
          const portal = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: `${process.env.APP_URL}/?section=plan`,
          });
          return res.json({ url: portal.url });
        }

        const upgrade = (PLANS[plan]?.order_limit ?? 0) > (PLANS[currentPlan]?.order_limit ?? 0);
        const fromName = PLANS[currentPlan]?.name || currentPlan;

        // Primero se pide confirmación en el navegador (la subida cobra).
        if (!req.body.confirm) {
          return res.json({
            needs_confirm: true,
            upgrade,
            message: upgrade
              ? `Vas a cambiar de ${fromName} a ${PLANS[plan].name} (${PLANS[plan].base_price}€/mes). Se cobra ahora solo la diferencia proporcional de los días que quedan de este mes y el cambio es inmediato.`
              : `Vas a cambiar de ${fromName} a ${PLANS[plan].name} (${PLANS[plan].base_price}€/mes).\n\nComo ${fromName} ya está pagado, seguirás en ${fromName} hasta el ${fmtFecha(periodEndIso)}. Desde esa fecha pasarás a ${PLANS[plan].name} y se te cobrará ${PLANS[plan].base_price}€/mes. Ahora no se cobra ni se devuelve nada.`,
          });
        }

        if (!upgrade) {
          // Bajada programada: en Stripe se pone ya el precio nuevo SIN
          // prorrateo (ni cargo ni saldo a favor ahora; la próxima factura sale
          // con el precio menor). En ProfitCOD sigue en el plan actual hasta la
          // renovación -- la aplica el webhook invoice.payment_succeeded (o
          // /plan si el webhook no llega).
          await stripe.subscriptions.update(sub.id, {
            items: [{ id: item.id, price: priceId }],
            proration_behavior: "none",
            cancel_at_period_end: false,
            metadata: { userId: String(req.user.id), plan },
          });
          await db.run(
            "UPDATE users SET pending_plan = $1, pending_plan_at = $2, subscription_cancel_at = NULL WHERE id = $3",
            [plan, periodEndIso, req.user.id]
          );
          console.log(`[STRIPE] Bajada programada: user ${req.user.id} ${currentPlan} → ${plan} el ${periodEndIso}`);
          return res.json({ ok: true, scheduled: true, plan, at: periodEndIso });
        }

        const updated = await stripe.subscriptions.update(sub.id, {
          items: [{ id: item.id, price: priceId }],
          // Factura la diferencia proporcional ya
          proration_behavior: "always_invoice",
          // Si el cobro falla o pide verificación (3D Secure), el cambio queda
          // pendiente y NO se aplica hasta que se pague.
          payment_behavior: "pending_if_incomplete",
          cancel_at_period_end: false,
          metadata: { userId: String(req.user.id), plan },
          expand: ["latest_invoice"],
        });

        if (updated.pending_update) {
          // Falta pagar (tarjeta rechazada o requiere verificación): abrir la
          // factura de Stripe para que la pague; al pagarla se aplica el cambio
          // y el webhook customer.subscription.updated actualiza el plan.
          const invoiceUrl = updated.latest_invoice?.hosted_invoice_url;
          if (invoiceUrl) return res.json({ url: invoiceUrl, pending_payment: true });
          return res.status(402).json({ error: "No se pudo cobrar la diferencia. Revisa tu método de pago e inténtalo de nuevo." });
        }

        // Subida: se levanta el bloqueo por exceso y la fecha de acceso pasa a
        // ser la del ciclo de Stripe (antes no se tocaba y, si estaba vencida o
        // era la del fin de la prueba, el cliente quedaba bloqueado tras pagar)
        const upExpires = expiryFromStripeSub(updated);
        await db.run(
          `UPDATE users SET plan = $1, plan_status = 'active', subscription_cancel_at = NULL, plan_overage_locked = false${upExpires ? ", plan_expires_at = $3" : ""} WHERE id = $2`,
          upExpires ? [plan, req.user.id, upExpires] : [plan, req.user.id]
        );
        console.log(`[STRIPE] Subida de plan: user ${req.user.id} ${currentPlan} → ${plan}`);
        return res.json({ ok: true, changed: true, plan });
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${process.env.APP_URL}/?payment=success&plan=${plan}`,
      cancel_url:  `${process.env.APP_URL}/?payment=cancelled`,
      metadata: { userId: String(req.user.id), plan },
      subscription_data: {
        // Alinear ciclo al 1 de cada mes para que siempre renueve el día 1
        billing_cycle_anchor: Math.floor(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).getTime() / 1000),
        proration_behavior: "create_prorations",
        metadata: { userId: String(req.user.id), plan },
      },
    });
    res.json({ url: session.url });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/billing/stripe/portal — portal de cliente para gestionar suscripción
router.get("/stripe/portal", auth, async (req, res) => {
  const cfg = await getPaymentConfig();
  if (!cfg.stripeSecretKey) return res.status(503).json({ error: "Stripe no configurado" });
  try {
    const stripe = require("stripe")(cfg.stripeSecretKey);
    const user = await db.get("SELECT stripe_customer_id FROM users WHERE id = $1", [req.user.id]);
    if (!user?.stripe_customer_id) return res.status(400).json({ error: "Sin suscripción activa" });
    const portal = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: `${process.env.APP_URL}/?section=plan`,
    });
    res.json({ url: portal.url });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/billing/stripe/webhook
router.post("/stripe/webhook", async (req, res) => {
  const cfg = await getPaymentConfig();
  if (!cfg.stripeSecretKey || !cfg.stripeWebhookSecret) return res.status(503).send("Stripe no configurado");

  const sig = req.headers["stripe-signature"];
  let event;
  try {
    const stripe = require("stripe")(cfg.stripeSecretKey);
    event = stripe.webhooks.constructEvent(req.body, sig, cfg.stripeWebhookSecret);
  } catch(e) {
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }

  try {
    if (event.type === "checkout.session.completed") {
      // Suscripción nueva creada
      const session = event.data.object;
      if (session.mode !== "subscription") return res.json({ received: true });
      const { userId, plan } = session.metadata || {};
      if (userId && PLANS[plan]) {
        const subId = session.subscription;
        const now = new Date();
        // Ciclo de pedidos arranca en el momento exacto de activación, no el día 1 del mes
        // (así los pedidos del período de prueba no cuentan contra el límite del plan de pago)
        const cycleStart = now.toISOString();
        await db.run(
          `UPDATE users SET plan = $1, plan_status = 'active',
           plan_expires_at = $2, billing_cycle_start = $3,
           stripe_subscription_id = $4, plan_overage_locked = false WHERE id = $5`,
          [plan,
           new Date(now.getTime() + 35 * 24 * 60 * 60 * 1000).toISOString(), // +35 días de margen
           cycleStart, subId, parseInt(userId)]
        );
        console.log(`[STRIPE] Suscripción activada: user ${userId} → ${plan}`);
        // Ponerle al día todo lo que no se sincronizó mientras no pagaba
        require("../utils/puesta-al-dia").ponerAlDia(db, parseInt(userId, 10)).catch(e => console.error("[PUESTA AL DIA]", e.message));
      }

    } else if (event.type === "invoice.payment_succeeded") {
      // Renovación mensual pagada
      const invoice = event.data.object;
      // Factura de ProfitCOD de este cobro (alta, renovación o cambio de plan)
      try { await require("../facturas-plan").facturaDesdeStripe(invoice); }
      catch (e) { console.warn("[FACTURAS] Webhook Stripe:", e.message); }
      if (invoice.billing_reason === "subscription_cycle" || invoice.billing_reason === "subscription_create") {
        const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
        const user = await db.get("SELECT id, plan, pending_plan FROM users WHERE stripe_subscription_id = $1", [subId]);
        if (user) {
          const now = new Date();
          const expiresAt = new Date(now.getTime() + 35 * 24 * 60 * 60 * 1000).toISOString();
          const cycleStart = now.toISOString();
          // Bajada programada: se aplica con el ciclo nuevo (que ya se cobró al
          // precio del plan menor). El contador de pedidos empieza de 0.
          const aplicarBajada = invoice.billing_reason === "subscription_cycle" && user.pending_plan && PLANS[user.pending_plan];
          await db.run(
            `UPDATE users SET plan_status = 'active', plan_expires_at = $1, billing_cycle_start = $2${aplicarBajada ? ", plan = $4, pending_plan = NULL, pending_plan_at = NULL" : ""} WHERE id = $3`,
            aplicarBajada ? [expiresAt, cycleStart, user.id, user.pending_plan] : [expiresAt, cycleStart, user.id]
          );
          console.log(`[STRIPE] Renovación pagada: user ${user.id} → ${aplicarBajada ? user.pending_plan + " (bajada programada aplicada)" : user.plan}`);
        }
      }

    } else if (event.type === "invoice.payment_failed") {
      // Pago fallido — suspender plan
      const invoice = event.data.object;
      const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
      if (subId) {
        const user = await db.get("SELECT id FROM users WHERE stripe_subscription_id = $1", [subId]);
        if (user) {
          await db.run(`UPDATE users SET plan_status = 'suspended' WHERE id = $1`, [user.id]);
          console.log(`[STRIPE] Pago fallido: user ${user.id} suspendido`);
        }
      }

    } else if (event.type === "charge.refunded" || event.type === "refund.created" || event.type === "refund.updated") {
      // Reembolso: factura rectificativa (en segundo plano; la sincronización
      // cada 6 h la crea igualmente si este aviso no está activado en Stripe)
      require("../facturas-plan").sincronizarStripe().catch(e => console.warn("[FACTURAS] Reembolso:", e.message));

    } else if (event.type === "customer.subscription.updated") {
      const sub = event.data.object;
      const user = await db.get("SELECT id, plan, pending_plan FROM users WHERE stripe_subscription_id = $1", [sub.id]);
      if (user) {
        if (sub.cancel_at_period_end) {
          // Guardar fecha de cancelación para mostrarla en la app
          const cancelAt = sub.current_period_end
            ? new Date(sub.current_period_end * 1000).toISOString()
            : null;
          await db.run(`UPDATE users SET subscription_cancel_at = $1 WHERE id = $2`, [cancelAt, user.id]);
          console.log(`[STRIPE] Cancelación programada: user ${user.id}, acceso hasta ${cancelAt}`);
        } else {
          // Reactivó la suscripción (deshizo la cancelación)
          await db.run(`UPDATE users SET subscription_cancel_at = NULL WHERE id = $1`, [user.id]);
        }

        // Suscripción al día: la fecha de acceso sigue al ciclo pagado de Stripe
        // (solo se alarga, nunca se acorta).
        if (sub.status === "active" || sub.status === "trialing") {
          const exp = expiryFromStripeSub(sub);
          if (exp) {
            await db.run(
              `UPDATE users SET plan_status = 'active', plan_expires_at = $1 WHERE id = $2 AND (plan_expires_at IS NULL OR plan_expires_at < $1)`,
              [exp, user.id]
            );
          }
        }

        // Cambio de plan hecho desde el Portal de cliente de Stripe (no pasa por
        // checkout.session.completed). Si el precio de la suscripción corresponde
        // a otro plan, lo actualizamos — y si es un plan con más pedidos/mes que el
        // anterior, se levanta el bloqueo por exceso (plan_overage_locked): el
        // cliente ya cumplió la condición de "subir de plan" que pedía el bloqueo.
        const priceId = sub.items?.data?.[0]?.price?.id;
        if (priceId) {
          const cfg = await getPaymentConfig();
          const priceToPlan = {
            [cfg.stripePriceStarter]:  "starter",
            [cfg.stripePriceGrowth]:   "growth",
            [cfg.stripePricePro]:      "pro",
            [cfg.stripePriceBusiness]: "business",
          };
          const newPlan = priceToPlan[priceId];
          if (newPlan && newPlan !== user.plan && newPlan !== user.pending_plan) {
            const upgraded = (PLANS[newPlan]?.order_limit ?? 0) > (PLANS[user.plan]?.order_limit ?? 0);
            await db.run(
              `UPDATE users SET plan = $1${upgraded ? ", plan_overage_locked = false" : ""} WHERE id = $2`,
              [newPlan, user.id]
            );
            console.log(`[STRIPE] Cambio de plan vía portal: user ${user.id} → ${newPlan}${upgraded ? " (bloqueo por exceso levantado)" : ""}`);
          }
        }
      }

    } else if (event.type === "customer.subscription.deleted") {
      // Suscripción cancelada definitivamente (ya expiró el período)
      const sub = event.data.object;
      const user = await db.get("SELECT id FROM users WHERE stripe_subscription_id = $1", [sub.id]);
      if (user) {
        await db.run(
          `UPDATE users SET plan_status = 'inactive', plan = 'free', stripe_subscription_id = NULL, subscription_cancel_at = NULL WHERE id = $1`,
          [user.id]
        );
        console.log(`[STRIPE] Suscripción cancelada: user ${user.id}`);
      }
    }
  } catch(e) { console.error("[STRIPE WEBHOOK] Error:", e.message); }

  res.json({ received: true });
});

// GET /api/billing/paypal/client-id
router.get("/paypal/client-id", auth, async (req, res) => {
  const cfg = await getPaymentConfig();
  res.json({ client_id: cfg.paypalClientId || "" });
});

// ── PayPal helpers ────────────────────────────────────────────
async function getPayPalToken() {
  const cfg = await getPaymentConfig();
  const clientId = cfg.paypalClientId;
  const secret   = cfg.paypalSecret;
  if (!clientId || !secret) throw new Error("PayPal no configurado");

  const base = cfg.paypalEnv === "sandbox"
    ? "https://api-m.sandbox.paypal.com"
    : "https://api-m.paypal.com";

  const creds = Buffer.from(`${clientId}:${secret}`).toString("base64");
  const res = await fetch(`${base}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${creds}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("No se pudo obtener token PayPal");
  return { token: data.access_token, base };
}

// POST /api/billing/paypal/create-order
router.post("/paypal/create-order", auth, async (req, res) => {
  const { plan } = req.body;
  if (!PLANS[plan]) return res.status(400).json({ error: "Plan inválido" });
  try {
    const errMin = await errorPlanMenor(req.user.id, plan);
    if (errMin) return res.status(400).json({ error: errMin });
  } catch (e) {}
  try {
    const { token, base } = await getPayPalToken();
    const r = await fetch(`${base}/v2/checkout/orders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          amount: { currency_code: "EUR", value: PLANS[plan].base_price.toFixed(2) },
          description: `ProfitCod ${PLANS[plan].name} — 1 mes`,
        }],
      }),
    });
    const data = await r.json();
    if (!data.id) return res.status(500).json({ error: "Error creando orden PayPal", detail: data });
    res.json({ orderID: data.id });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/billing/paypal/capture
router.post("/paypal/capture", auth, async (req, res) => {
  const { orderID, plan } = req.body;
  if (!PLANS[plan]) return res.status(400).json({ error: "Plan inválido" });
  try {
    const { token, base } = await getPayPalToken();
    const r = await fetch(`${base}/v2/checkout/orders/${orderID}/capture`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    const data = await r.json();
    if (data.status === "COMPLETED") {
      const now = new Date();
      const expiresAt  = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const cycleStart = now.toISOString();
      await db.run(
        // plan_overage_locked = false: igual que con tarjeta (checkout de Stripe);
        // si no, quien venía bloqueado por exceso seguía bloqueado tras pagar
        `UPDATE users SET plan = $1, plan_status = 'active', plan_expires_at = $2,
         billing_cycle_start = $3, plan_overage_locked = false WHERE id = $4`,
        [plan, expiresAt, cycleStart, req.user.id]
      );
      // Factura de ProfitCOD de este pago
      try {
        const cap = data.purchase_units?.[0]?.payments?.captures?.[0];
        await require("../facturas-plan").crearFactura({
          userId: req.user.id, fecha: cap?.create_time || now, plan,
          importe: Number(cap?.amount?.value || PLANS[plan].base_price),
          moneda: cap?.amount?.currency_code || "EUR", origen: "paypal", ref: `paypal:${cap?.id || orderID}`,
        });
      } catch (e) { console.warn("[FACTURAS] PayPal:", e.message); }
      // Ponerle al día todo lo que no se sincronizó mientras no pagaba
      require("../utils/puesta-al-dia").ponerAlDia(db, req.user.id).catch(e => console.error("[PUESTA AL DIA]", e.message));
      res.json({ ok: true, plan, expires_at: expiresAt });
    } else {
      res.status(400).json({ error: "Pago no completado", status: data.status });
    }
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = { router, PLANS };
