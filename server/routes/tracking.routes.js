const express = require("express");
const auth = require("../middlewares/auth");
const multer = require("multer");
const XLSX = require("xlsx");
const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });
const { cttLogin, cttGetValidSession, cttFetchShipment, mapCTTStatus, syncCTTForUser } = require("../ctt-sync");

function mapMRWStatus(texto) {
  const t = (texto || "").toLowerCase();
  if (t.includes("entregado")) return "entregado";
  if (t.includes("devuelto")) return "devuelto";
  if (t.includes("destruir") || t.includes("destruido")) return "destruido";
  if (t.includes("pendiente de recoger en franquicia")) return "franquicia";
  if (t.includes("pendiente de recoger")) return "pendiente";
  return "en_transito";
}

// Extrae el mensaje de error/rechazo que MRW devuelve en <MensajeSeguimiento>
// cuando el envío consultado no pertenece a la cuenta/franquicia autenticada.
function extractMrwFault(xml) {
  const m = xml.match(/<\w*:?MensajeSeguimiento[^>]*>([^<]+)<\/\w*:?MensajeSeguimiento>/);
  return m && m[1].trim() ? m[1].trim() : null;
}

// Comprueba el login/pass contra MRW antes de guardarlos. Solo bloquea el guardado
// cuando MRW rechaza explícitamente el usuario/contraseña — cualquier otra respuesta
// (incluido "no pertenecen a esta franquicia", que es un problema de otro tipo, o un
// fallo de red/timeout) deja guardar igualmente para no bloquear al usuario.
async function validateMrwCredentials(login, pass, sampleTracking) {
  // "0" como filtro no dispara la misma comprobación de credenciales que MRW hace con
  // un número de seguimiento real — hay que usar algo con pinta de tracking de verdad
  // (real si lo tenemos, o uno con formato plausible) para que el rechazo de login sea fiable.
  const testValue = sampleTracking || "00000F000000";
  const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">
  <soapenv:Header/>
  <soapenv:Body>
    <tem:GetEnvios>
      <tem:login>${login}</tem:login>
      <tem:pass>${pass}</tem:pass>
      <tem:codigoIdioma>3082</tem:codigoIdioma>
      <tem:tipoFiltro>0</tem:tipoFiltro>
      <tem:valorFiltroDesde>${testValue}</tem:valorFiltroDesde>
      <tem:valorFiltroHasta>${testValue}</tem:valorFiltroHasta>
      <tem:fechaDesde></tem:fechaDesde>
      <tem:fechaHasta></tem:fechaHasta>
      <tem:tipoInformacion>1</tem:tipoInformacion>
    </tem:GetEnvios>
  </soapenv:Body>
</soapenv:Envelope>`;
  try {
    const response = await fetch("https://trackingservice.mrw.es/TrackingService.svc/TrackingServices", {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8", "SOAPAction": "http://tempuri.org/ITrackingService/GetEnvios" },
      body: soapBody,
      signal: AbortSignal.timeout(8000),
    });
    const xml = await response.text();

    // Si la respuesta no es el XML/SOAP esperado (p.ej. una página de error del
    // proxy/firewall de MRW), no podemos concluir nada — no lo demos por válido a ciegas.
    if (!response.ok || !/<\w*:?Envelope/i.test(xml)) {
      return { valid: true, warning: "No se pudo verificar con MRW en este momento (respuesta inesperada). Se guardó igualmente — revisa que la sincronización funcione." };
    }

    const fault = extractMrwFault(xml);
    if (fault && /usuario.*(password|contraseñ)|password.*usuario|no son correctos/i.test(fault)) {
      return { valid: false, reason: fault };
    }
    // "Los usuarios encontrados no perteneces a SAGEC": el usuario existe en MRW
    // pero no es de SAGEC (suelen ser los de la web de MRW o de otro servicio),
    // así que nunca podrá consultar envíos -- no se puede dar por conectado.
    if (fault && /SAGEC/i.test(fault)) {
      return { valid: false, reason: `${fault} Estas no son credenciales SAGEC: pide a tu franquicia MRW el usuario y contraseña del WebService de seguimiento (SAGEC).` };
    }
    return { valid: true };
  } catch (e) {
    return { valid: true, warning: "No se pudo verificar con MRW en este momento (puede estar caído). Se guardó igualmente." };
  }
}

// El histórico de MRW viene en orden ascendente (más antiguo primero).
// Prioriza estados finales (entregado/devuelto/destruido) si aparecen en algún punto;
// si no, usa el último elemento (más reciente).
function resolveStatusFromHistory(allEstados) {
  const FINAL = ["entregado", "devuelto", "destruido"];
  for (const txt of allEstados) {
    const s = mapMRWStatus(txt);
    if (FINAL.includes(s)) return s;
  }
  return mapMRWStatus(allEstados[allEstados.length - 1]);
}

// Extrae los EstadoDescripcion de cada evento dentro de <SeguimientoAbonado> —
// el mismo tag "Seguimiento" envuelve también toda la respuesta SOAP, así que
// buscar <EstadoDescripcion> en todo el XML (sin acotar el ámbito primero)
// puede capturar nodos fuera del historial real y desordenar cuál es "el más
// reciente". Esta es la misma lógica que ya usa /mrw-history para pintar el
// panel "Seguimiento MRW" — antes mrw-sync-one/mrw-sync usaban la versión sin
// acotar, así que el estado guardado podía no coincidir con lo que se ve ahí.
function extractEstadosFromXml(xml) {
  const scope = xml.match(/<\w*:?SeguimientoAbonado[^>]*>([\s\S]*?)<\/\w*:?SeguimientoAbonado>/);
  if (!scope) return [];
  const eventBlocks = [...scope[1].matchAll(/<\w*:?Seguimiento>([\s\S]*?)<\/\w*:?Seguimiento>/g)].map(m => m[1]);
  return eventBlocks
    .map(block => block.match(/<\w*:?EstadoDescripcion[^>]*>([^<]+)<\/\w*:?EstadoDescripcion>/))
    .filter(Boolean)
    .map(m => m[1].trim())
    .filter(Boolean);
}

// ── Crear tabla credenciales MRW ──────────────────────────────
router.use(async (req, res, next) => {
  try {
    await req.db.run(`
      CREATE TABLE IF NOT EXISTS mrw_credentials (
        id SERIAL PRIMARY KEY,
        user_id INTEGER UNIQUE NOT NULL,
        login TEXT NOT NULL,
        pass TEXT NOT NULL,
        franquicia TEXT,
        abonado TEXT,
        created_at TEXT DEFAULT now()::text
      )
    `);
  } catch(e) {}
  try {
    // Credenciales CTT Express (WebService) -- a diferencia de MRW (solo
    // login+pass), CTT pide 5 datos: código de centro cliente, ID + secreto
    // de cliente (estilo OAuth2) y usuario+contraseña del WebService.
    await req.db.run(`
      CREATE TABLE IF NOT EXISTS ctt_credentials (
        id SERIAL PRIMARY KEY,
        user_id INTEGER UNIQUE NOT NULL,
        codigo_centro_cliente TEXT NOT NULL,
        id_cliente TEXT NOT NULL,
        secreto_cliente TEXT NOT NULL,
        usuario_ws TEXT NOT NULL,
        contrasena_ws TEXT NOT NULL,
        created_at TEXT DEFAULT now()::text
      )
    `);
  } catch(e) {}
  try {
    // Login real del "Área de Clientes" (Amazon Cognito) -- distinto de las 5
    // credenciales del WebService de arriba. Es lo que de verdad usa la
    // sincronización automática (ver server/ctt-sync.js), descubierto
    // inspeccionando la web de CTT en vivo porque la documentación oficial de
    // su API nunca llegó. Se guardan también los tokens de la última sesión
    // para no tener que reautenticar en cada ciclo del cron.
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS area_usuario TEXT`);
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS area_contrasena TEXT`);
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS access_token TEXT`);
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS id_token TEXT`);
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS refresh_token TEXT`);
    await req.db.run(`ALTER TABLE ctt_credentials ADD COLUMN IF NOT EXISTS token_expires_at TEXT`);
  } catch(e) {}
  try {
    await req.db.run(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_mrw_check TEXT`);
  } catch(e) {}
  try {
    await req.db.run(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS mrw_rejected BOOLEAN DEFAULT false`);
  } catch(e) {}
  try {
    await req.db.run(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS mrw_history_json TEXT`);
  } catch(e) {}
  next();
});

// ── Envío manual (ver envio-manual.js): etiqueta que marca los pedidos como
// entregados y cobrados ──
router.get("/envio-manual", auth, async (req, res) => {
  try {
    const em = require("../envio-manual");
    await em.asegurarTabla(req.db);
    const cfg = await req.db.get("SELECT etiqueta, last_run FROM envio_manual_config WHERE user_id = $1", [req.user.id]);
    let pedidos = 0;
    if (cfg) {
      const r = await req.db.get(
        `SELECT COUNT(*)::int AS n FROM orders o WHERE o.carrier = 'manual'
           AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))`,
        [req.user.id]);
      pedidos = r?.n || 0;
    }
    res.json({ activo: !!cfg, etiqueta: cfg?.etiqueta || "", last_run: cfg?.last_run || null, pedidos });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/envio-manual", auth, async (req, res) => {
  const etiqueta = String(req.body?.etiqueta || "").trim();
  if (!etiqueta) return res.status(400).json({ error: "Escribe la etiqueta" });
  if (etiqueta.includes(",")) return res.status(400).json({ error: "Solo una etiqueta (sin comas)" });
  if (etiqueta.length > 60) return res.status(400).json({ error: "Etiqueta demasiado larga" });
  try {
    const em = require("../envio-manual");
    await em.asegurarTabla(req.db);
    await req.db.run(
      `INSERT INTO envio_manual_config (user_id, etiqueta) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET etiqueta = EXCLUDED.etiqueta`,
      [req.user.id, etiqueta]);
    const r = await em.aplicarParaUsuario(req.db, req.user.id, etiqueta);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Desactivar: los pedidos ya marcados se quedan como están.
router.delete("/envio-manual", auth, async (req, res) => {
  try {
    await require("../envio-manual").asegurarTabla(req.db);
    await req.db.run("DELETE FROM envio_manual_config WHERE user_id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Agencias de envío conectadas (registro en utils/carrier.js) ──
// Lo usan Reembolsos, Métricas, Rentabilidad y el widget del menú para
// mostrar solo las agencias que la cuenta tiene conectadas.
router.get("/agencias", auth, async (req, res) => {
  try {
    const { agenciasConectadas } = require("../utils/carrier");
    res.json({ agencias: await agenciasConectadas(req.db, req.user.id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET credenciales MRW del usuario ─────────────────────────
router.get("/mrw-credentials", auth, async (req, res) => {
  try {
    const row = await req.db.get(
      "SELECT login, franquicia, abonado FROM mrw_credentials WHERE user_id = $1",
      [req.user.id]
    );
    res.json({ integrated: !!row, login: row?.login || "", franquicia: row?.franquicia || "", abonado: row?.abonado || "" });
  } catch(e) {
    res.json({ integrated: false });
  }
});

// ── POST guardar credenciales MRW ────────────────────────────
router.post("/mrw-credentials", auth, async (req, res) => {
  const { login, pass, franquicia, abonado } = req.body || {};
  if (!login || !pass) return res.status(400).json({ error: "Login y contraseña requeridos" });

  const sample = await req.db.get(
    `SELECT tracking_number FROM orders o
     WHERE (o.shop_id IN (SELECT id FROM shops WHERE user_id = $1) OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
       AND tracking_number IS NOT NULL AND tracking_number != ''
     LIMIT 1`,
    [req.user.id]
  ).catch(() => null);

  const check = await validateMrwCredentials(login, pass, sample?.tracking_number);
  if (!check.valid) {
    return res.status(400).json({ error: `MRW rechazó estas credenciales: ${check.reason}` });
  }

  try {
    await req.db.run(`
      INSERT INTO mrw_credentials (user_id, login, pass, franquicia, abonado)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (user_id) DO UPDATE SET login = EXCLUDED.login, pass = EXCLUDED.pass,
        franquicia = EXCLUDED.franquicia, abonado = EXCLUDED.abonado
    `, [req.user.id, login, pass, franquicia || "", abonado || ""]);
    res.json({ ok: true, warning: check.warning || null });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE eliminar integración MRW ──────────────────────────
router.delete("/mrw-credentials", auth, async (req, res) => {
  try {
    await req.db.run("DELETE FROM mrw_credentials WHERE user_id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET credenciales CTT Express del usuario ─────────────────
router.get("/ctt-credentials", auth, async (req, res) => {
  try {
    const row = await req.db.get(
      "SELECT codigo_centro_cliente, id_cliente, usuario_ws, area_usuario FROM ctt_credentials WHERE user_id = $1",
      [req.user.id]
    );
    res.json({
      integrated: !!row,
      codigo_centro_cliente: row?.codigo_centro_cliente || "",
      id_cliente: row?.id_cliente || "",
      usuario_ws: row?.usuario_ws || "",
      area_usuario: row?.area_usuario || "",
      area_conectada: !!row?.area_usuario,
    });
  } catch(e) {
    res.json({ integrated: false });
  }
});

// ── POST guardar credenciales CTT Express ─────────────────────
// Los 5 datos del WebService se guardan sin validar en vivo (CTT nunca mandó
// la documentación de ese endpoint). El usuario/contraseña del Área de
// Clientes SÍ se valida de verdad: se intenta un login real contra Cognito
// (ver ctt-sync.js) antes de guardar, igual que ya hace MRW con sus
// credenciales -- así no se guarda una contraseña equivocada en silencio.
router.post("/ctt-credentials", auth, async (req, res) => {
  const body = req.body || {};
  // Permite guardar solo el Área de Clientes sin tener que reenviar los 5
  // datos del WebService: si un campo no viene en esta llamada, se rellena
  // con lo que ya hubiera guardado antes (igual que el GET nunca devuelve
  // los secretos al navegador, así el frontend no necesita reenviarlos).
  const existing = await req.db.get("SELECT * FROM ctt_credentials WHERE user_id = $1", [req.user.id]).catch(() => null);
  const codigo_centro_cliente = body.codigo_centro_cliente || existing?.codigo_centro_cliente;
  const id_cliente            = body.id_cliente            || existing?.id_cliente;
  const secreto_cliente       = body.secreto_cliente       || existing?.secreto_cliente;
  const usuario_ws            = body.usuario_ws            || existing?.usuario_ws;
  const contrasena_ws         = body.contrasena_ws         || existing?.contrasena_ws;
  if (!codigo_centro_cliente || !id_cliente || !secreto_cliente || !usuario_ws || !contrasena_ws) {
    return res.status(400).json({ error: "Los 5 campos del WebService son obligatorios" });
  }

  let area_usuario    = body.area_usuario    || existing?.area_usuario    || null;
  let area_contrasena = body.area_contrasena || existing?.area_contrasena || null;
  let sessionFields = {
    access_token: existing?.access_token || null,
    id_token: existing?.id_token || null,
    refresh_token: existing?.refresh_token || null,
    token_expires_at: existing?.token_expires_at || null,
  };
  // Solo relogin si mandaron Área de Clientes NUEVO en esta llamada --
  // si no cambió nada, se deja la sesión que ya hubiera guardada.
  if (body.area_usuario && body.area_contrasena) {
    try {
      const session = await cttLogin(body.area_usuario, body.area_contrasena);
      sessionFields = {
        access_token: session.accessToken,
        id_token: session.idToken,
        refresh_token: session.refreshToken,
        token_expires_at: session.expiresAt,
      };
    } catch (e) {
      return res.status(400).json({ error: `CTT rechazó el usuario/contraseña del Área de Clientes: ${e.message || "credenciales inválidas"}` });
    }
  }
  try {
    await req.db.run(`
      INSERT INTO ctt_credentials (user_id, codigo_centro_cliente, id_cliente, secreto_cliente, usuario_ws, contrasena_ws, area_usuario, area_contrasena, access_token, id_token, refresh_token, token_expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (user_id) DO UPDATE SET
        codigo_centro_cliente = EXCLUDED.codigo_centro_cliente,
        id_cliente            = EXCLUDED.id_cliente,
        secreto_cliente       = EXCLUDED.secreto_cliente,
        usuario_ws            = EXCLUDED.usuario_ws,
        contrasena_ws         = EXCLUDED.contrasena_ws,
        area_usuario          = EXCLUDED.area_usuario,
        area_contrasena       = EXCLUDED.area_contrasena,
        access_token          = EXCLUDED.access_token,
        id_token              = EXCLUDED.id_token,
        refresh_token         = EXCLUDED.refresh_token,
        token_expires_at      = EXCLUDED.token_expires_at
    `, [req.user.id, codigo_centro_cliente, id_cliente, secreto_cliente, usuario_ws, contrasena_ws,
        area_usuario, area_contrasena,
        sessionFields.access_token, sessionFields.id_token, sessionFields.refresh_token, sessionFields.token_expires_at]);
    res.json({
      ok: true,
      warning: area_usuario
        ? "Guardado. Inicio de sesión con CTT confirmado -- usa \"Probar con un envío\" para verificar la consulta de seguimiento."
        : "Guardado. Falta el usuario/contraseña del Área de Clientes para activar la sincronización automática.",
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST probar la consulta de un envío real con las credenciales guardadas ──
router.post("/ctt-test", auth, async (req, res) => {
  const { tracking_number } = req.body || {};
  if (!tracking_number) return res.status(400).json({ error: "Falta el número de seguimiento a probar" });
  try {
    const creds = await req.db.get("SELECT * FROM ctt_credentials WHERE user_id = $1", [req.user.id]);
    if (!creds?.area_usuario) return res.status(400).json({ error: "No hay usuario del Área de Clientes guardado" });
    const { accessToken, idToken } = await cttGetValidSession(req.db, creds);
    const shipment = await cttFetchShipment(accessToken, idToken, tracking_number);
    if (!shipment) return res.json({ found: false });
    res.json({
      found: true,
      estado_ctt: shipment.tracking_info?.text || shipment.last_event_code,
      estado_profitcod: mapCTTStatus(shipment),
      ultimo_evento: shipment.events?.[shipment.events.length - 1]?.description || null,
      referencia: shipment.client_reference || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST sincronizar ahora todos los pedidos con CTT (lo mismo que el cron) ──
router.post("/ctt-sync", auth, async (req, res) => {
  try {
    const creds = await req.db.get("SELECT * FROM ctt_credentials WHERE user_id = $1", [req.user.id]);
    if (!creds?.area_usuario) return res.status(400).json({ error: "No hay usuario del Área de Clientes guardado" });
    res.json({ ok: true, ...(await syncCTTForUser(req.db, creds)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET historial de movimientos CTT de un pedido (ficha del pedido) ──
// Misma forma de respuesta que /mrw-history ({ history: [{estado, fecha,
// hora, personaEntrega}], stale, mrwError }) para pintarlo con la misma
// tabla. El último histórico bueno se guarda en mrw_history_json (la columna
// es genérica pese al nombre) por si CTT deja de tener el envío.
// Los nombres de campo de los eventos de CTT no están documentados: se
// prueban varios y, la primera vez, se escriben sus claves en el log.
const cttFecha = e => e.event_datetime || e.event_date_time || e.datetime || e.date_time || e.event_date || e.date || e.created_at || null;
const cttTexto = e => e.description || e.event_description || e.status_name || e.event_name || e.name || e.text || null;
// GET /api/tracking/cex-history/:orderId — movimientos de Correos Express
// (web pública de seguimiento de CEX, ver cex-sync.js). Sin credenciales.
router.get("/cex-history/:orderId", auth, async (req, res) => {
  try {
    const order = await req.db.get(
      `SELECT o.id, o.tracking_number FROM orders o
        WHERE o.id = $1
          AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $2)
            OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $2 AND status <> 'deleted'))`,
      [req.params.orderId, req.user.id]
    );
    if (!order?.tracking_number) return res.status(404).json({ error: "Pedido no encontrado o sin tracking" });
    const { consultarEnvioCEX } = require("../cex-sync");
    const { filas } = await consultarEnvioCEX(String(order.tracking_number).trim());
    // La pantalla espera del más antiguo al más reciente
    const history = [...filas].reverse().map(f => {
      const [fecha, hora] = String(f.fecha).split(/\s+/);
      return { fecha: fecha || "", hora: hora || "", estado: f.poblacion ? `${f.texto} (${f.poblacion})` : f.texto, personaEntrega: null };
    });
    res.json({ history });
  } catch (e) {
    console.error("CEX history:", e.message);
    res.status(500).json({ error: "No se pudo consultar Correos Express" });
  }
});

router.get("/ctt-history/:orderId", auth, async (req, res) => {
  try {
    const creds = await req.db.get("SELECT * FROM ctt_credentials WHERE user_id = $1", [req.user.id]);
    if (!creds?.area_usuario) return res.status(400).json({ error: "CTT no integrado" });

    const order = await req.db.get(
      `SELECT o.id, o.tracking_number, o.mrw_history_json
       FROM orders o
       WHERE o.id = $1
         AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $2)
           OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $2 AND status <> 'deleted'))`,
      [req.params.orderId, req.user.id]
    );
    if (!order?.tracking_number) return res.status(404).json({ error: "Pedido no encontrado o sin tracking" });

    let cachedHistory = [];
    try { cachedHistory = order.mrw_history_json ? JSON.parse(order.mrw_history_json) : []; } catch (e) { cachedHistory = []; }

    const { accessToken, idToken } = await cttGetValidSession(req.db, creds);
    const shipment = await cttFetchShipment(accessToken, idToken, order.tracking_number);
    const events = Array.isArray(shipment?.events) ? shipment.events : [];
    if (events.length && !global.__cttEventKeysLogged) {
      global.__cttEventKeysLogged = true;
      console.log("[CTT] claves de evento:", JSON.stringify(Object.keys(events[0])), JSON.stringify(events[0]).slice(0, 400));
    }

    const history = events.map(e => {
      const estado = cttTexto(e);
      if (!estado) return null;
      const d = cttFecha(e) ? new Date(cttFecha(e)) : null;
      const ok = d && !isNaN(d);
      const opts = { timeZone: "Europe/Madrid" };
      return {
        estado: String(estado).trim(),
        fecha: ok ? d.toLocaleDateString("es-ES", { ...opts, day: "2-digit", month: "2-digit", year: "numeric" }) : "",
        hora: ok ? d.toLocaleTimeString("es-ES", { ...opts, hour: "2-digit", minute: "2-digit" }) : "",
        personaEntrega: e.receiver_name || e.signer_name || null,
        _t: ok ? d.getTime() : 0,
      };
    }).filter(Boolean).sort((a, b) => a._t - b._t).map(({ _t, ...h }) => h);

    if (!history.length) {
      const msg = shipment ? "CTT aún no tiene movimientos para este envío." : "CTT no encuentra este envío.";
      if (cachedHistory.length) return res.json({ history: cachedHistory, stale: true, mrwError: msg });
      return res.json({ history: [], mrwError: msg });
    }

    await req.db.run("UPDATE orders SET mrw_history_json = $1 WHERE id = $2", [JSON.stringify(history), order.id]).catch(() => {});
    res.json({ history });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE eliminar integración CTT Express ───────────────────
router.delete("/ctt-credentials", auth, async (req, res) => {
  try {
    await req.db.run("DELETE FROM ctt_credentials WHERE user_id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST sincronizar estados vía API MRW SOAP ─────────────────
// Estado global de sync MRW por usuario
if (!global.__mrwSyncStatus) global.__mrwSyncStatus = {};

router.get("/mrw-sync-status", auth, async (req, res) => {
  const status = global.__mrwSyncStatus[req.user.id] || { running: false, total: 0, done: 0 };
  res.json(status);
});

// ── POST sync un solo pedido por tracking_number ─────────────────────────────
router.post("/mrw-sync-one", auth, async (req, res) => {
  const { orderId } = req.body || {};
  if (!orderId) return res.status(400).json({ error: "orderId requerido" });
  try {
    const creds = await req.db.get(
      "SELECT login, pass FROM mrw_credentials WHERE user_id = $1",
      [req.user.id]
    );
    if (!creds) return res.status(400).json({ error: "MRW no integrado" });

    const order = await req.db.get(
      `SELECT o.id, o.tracking_number, o.fulfillment_status, o.carrier
       FROM orders o
       WHERE o.id = $1
         AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $2)
           OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $2 AND status <> 'deleted'))`,
      [orderId, req.user.id]
    );
    if (!order?.tracking_number) return res.status(404).json({ error: "Pedido no encontrado o sin tracking" });
    if (order.carrier === "ctt") return res.status(400).json({ error: "Este pedido es de CTT Express -- se sincroniza automáticamente con CTT, no con MRW" });

    const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">
  <soapenv:Header/>
  <soapenv:Body>
    <tem:GetEnvios>
      <tem:login>${creds.login}</tem:login>
      <tem:pass>${creds.pass}</tem:pass>
      <tem:codigoIdioma>3082</tem:codigoIdioma>
      <tem:tipoFiltro>0</tem:tipoFiltro>
      <tem:valorFiltroDesde>${order.tracking_number}</tem:valorFiltroDesde>
      <tem:valorFiltroHasta>${order.tracking_number}</tem:valorFiltroHasta>
      <tem:fechaDesde></tem:fechaDesde>
      <tem:fechaHasta></tem:fechaHasta>
      <tem:tipoInformacion>1</tem:tipoInformacion>
    </tem:GetEnvios>
  </soapenv:Body>
</soapenv:Envelope>`;

    const response = await fetch("https://trackingservice.mrw.es/TrackingService.svc/TrackingServices", {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8", "SOAPAction": "http://tempuri.org/ITrackingService/GetEnvios" },
      body: soapBody,
      signal: AbortSignal.timeout(10000)
    });
    const xml = await response.text();
    console.log(`[MRW-ONE] XML para ${order.tracking_number}:`, xml.slice(0, 1200));
    await req.db.run("UPDATE orders SET last_mrw_check = now()::text WHERE id = $1", [order.id]);

    // tipoInformacion=1 devuelve histórico completo, acotado a los eventos reales
    const allEstados = extractEstadosFromXml(xml);

    // Fallback: si HoraEntrega tiene valor real → fue entregado
    const horaEntregaMatch = xml.match(/<\w*:?HoraEntrega[^>]*>([^<]+)<\/\w*:?HoraEntrega>/);
    if (!allEstados.length && horaEntregaMatch) {
      const nuevoStatus = "entregado";
      if (nuevoStatus !== order.fulfillment_status) {
        await req.db.run("UPDATE orders SET fulfillment_status = $1, updated_at = now()::text WHERE id = $2", [nuevoStatus, order.id]);
      }
      await req.db.run("UPDATE orders SET mrw_rejected = false WHERE id = $1", [order.id]).catch(() => {});
      return res.json({ ok: true, updated: nuevoStatus !== order.fulfillment_status, status: nuevoStatus });
    }

    if (!allEstados.length) {
      const mrwFault = extractMrwFault(xml);
      if (mrwFault) {
        await req.db.run("UPDATE orders SET mrw_rejected = true WHERE id = $1", [order.id]).catch(() => {});
        return res.json({ ok: true, updated: false, status: order.fulfillment_status, mrwError: mrwFault });
      }
      const allTags = [...xml.matchAll(/<([A-Za-z:]+)[^>]*>([^<]{1,80})</g)].map(m => `${m[1]}: ${m[2]}`).slice(0, 10);
      return res.json({ ok: true, updated: false, status: order.fulfillment_status, debug: allTags });
    }

    const nuevoStatus = resolveStatusFromHistory(allEstados);
    console.log(`[MRW-ONE] ${order.tracking_number} → ${allEstados.join(" | ")} → ${nuevoStatus}`);
    if (nuevoStatus !== order.fulfillment_status) {
      const horaReal = require("../utils/mrw-hora").horaCambioMRW(xml, nuevoStatus, resolveStatusFromHistory);
      await req.db.run("UPDATE orders SET fulfillment_status = $1, updated_at = now()::text, estado_cambiado_at = COALESCE($3, estado_cambiado_at) WHERE id = $2", [nuevoStatus, order.id, horaReal]);
    }
    await req.db.run("UPDATE orders SET mrw_rejected = false WHERE id = $1", [order.id]).catch(() => {});
    // Se incluye el histórico bruto extraído para diagnóstico visible desde el
    // botón de sincronizar del pedido, sin depender de mirar logs del servidor.
    res.json({ ok: true, updated: nuevoStatus !== order.fulfillment_status, status: nuevoStatus, estados: allEstados });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET historial completo de seguimiento MRW de un pedido ───────────────
router.get("/mrw-history/:orderId", auth, async (req, res) => {
  try {
    const creds = await req.db.get(
      "SELECT login, pass FROM mrw_credentials WHERE user_id = $1",
      [req.user.id]
    );
    if (!creds) return res.status(400).json({ error: "MRW no integrado" });

    const order = await req.db.get(
      `SELECT o.id, o.tracking_number, o.mrw_history_json
       FROM orders o
       WHERE o.id = $1
         AND (o.shop_id IN (SELECT id FROM shops WHERE user_id = $2)
           OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $2 AND status <> 'deleted'))`,
      [req.params.orderId, req.user.id]
    );
    if (!order?.tracking_number) return res.status(404).json({ error: "Pedido no encontrado o sin tracking" });

    // Si ya teníamos un histórico guardado de una consulta anterior, es lo que
    // devolvemos si MRW ahora no da nada (ver más abajo) — así no desaparece
    // la información cuando MRW purga el envío de su sistema tras un tiempo.
    let cachedHistory = [];
    try { cachedHistory = order.mrw_history_json ? JSON.parse(order.mrw_history_json) : []; } catch (e) { cachedHistory = []; }

    const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">
  <soapenv:Header/>
  <soapenv:Body>
    <tem:GetEnvios>
      <tem:login>${creds.login}</tem:login>
      <tem:pass>${creds.pass}</tem:pass>
      <tem:codigoIdioma>3082</tem:codigoIdioma>
      <tem:tipoFiltro>0</tem:tipoFiltro>
      <tem:valorFiltroDesde>${order.tracking_number}</tem:valorFiltroDesde>
      <tem:valorFiltroHasta>${order.tracking_number}</tem:valorFiltroHasta>
      <tem:fechaDesde></tem:fechaDesde>
      <tem:fechaHasta></tem:fechaHasta>
      <tem:tipoInformacion>1</tem:tipoInformacion>
    </tem:GetEnvios>
  </soapenv:Body>
</soapenv:Envelope>`;

    const response = await fetch("https://trackingservice.mrw.es/TrackingService.svc/TrackingServices", {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8", "SOAPAction": "http://tempuri.org/ITrackingService/GetEnvios" },
      body: soapBody,
      signal: AbortSignal.timeout(10000),
    });
    const xml = await response.text();

    // Los eventos individuales viven dentro de <SeguimientoAbonado>; fuera de ahí
    // el mismo tag "Seguimiento" también envuelve toda la respuesta, así que hay
    // que acotar el ámbito primero para no capturar ese nodo exterior.
    const scope = xml.match(/<\w*:?SeguimientoAbonado[^>]*>([\s\S]*?)<\/\w*:?SeguimientoAbonado>/);
    if (!scope) {
      const mrwFault = extractMrwFault(xml);
      if (cachedHistory.length) return res.json({ history: cachedHistory, stale: true, mrwError: mrwFault || null });
      return res.json({ history: [], mrwError: mrwFault || null });
    }

    const eventBlocks = [...scope[1].matchAll(/<\w*:?Seguimiento>([\s\S]*?)<\/\w*:?Seguimiento>/g)].map(m => m[1]);
    const history = eventBlocks.map(block => {
      const descripcion = block.match(/<\w*:?EstadoDescripcion[^>]*>([^<]+)<\/\w*:?EstadoDescripcion>/);
      const publicado = block.match(/<\w*:?Publicado[^>]*>([^<]+)<\/\w*:?Publicado>/);
      const personaEntrega = block.match(/<\w*:?PersonaEntrega[^>]*>([^<]+)<\/\w*:?PersonaEntrega>/);
      if (!descripcion || !publicado) return null;

      const fh = publicado[1].match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
      return {
        estado: descripcion[1].trim(),
        fecha: fh ? `${fh[3]}/${fh[2]}/${fh[1]}` : "",
        hora: fh ? `${fh[4]}:${fh[5]}` : "",
        personaEntrega: personaEntrega ? personaEntrega[1].trim() : null,
      };
    }).filter(Boolean);

    if (!history.length) {
      const mrwFault = extractMrwFault(xml);
      if (cachedHistory.length) return res.json({ history: cachedHistory, stale: true, mrwError: mrwFault || null });
      return res.json({ history: [], mrwError: mrwFault || null });
    }

    // Guardamos el histórico bueno más reciente para poder servirlo si en el
    // futuro MRW deja de tenerlo (ver arriba), y el texto crudo del último
    // evento (ej. "Envío en reparto") que usa /api/metrics/en-reparto.
    await req.db.run(
      "UPDATE orders SET mrw_history_json = $1, mrw_estado_texto = $2, envio_desde = COALESCE($4, envio_desde) WHERE id = $3",
      [JSON.stringify(history), history[history.length - 1].estado, order.id, require("../franquicia").inicioEnvio(history)]
    ).catch(() => {});

    res.json({ history });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/mrw-sync", auth, async (req, res) => {
  try {
    const creds = await req.db.get(
      "SELECT login, pass FROM mrw_credentials WHERE user_id = $1",
      [req.user.id]
    );
    if (!creds) return res.status(400).json({ error: "MRW no integrado" });

    const orders = await req.db.all(`
      SELECT o.id, o.order_number, o.tracking_number, o.fulfillment_status
      FROM orders o
      LEFT JOIN shops s ON s.id = o.shop_id
      WHERE (s.user_id = $1 OR (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $1 AND status <> 'deleted'))
        AND o.tracking_number IS NOT NULL
        AND o.tracking_number != ''
        AND o.fulfillment_status NOT IN ('entregado','devuelto','destruido','cancelado')
        -- Solo pedidos de MRW o aún sin agencia (los de CTT van por /ctt-sync).
        AND (o.carrier IS NULL OR o.carrier = 'mrw')
        -- Límite común a todas las agencias (ver tracking-config.js)
        AND o.created_at >= $2
    ORDER BY o.last_mrw_check ASC NULLS FIRST
    LIMIT 170
    `, [req.user.id, require("../tracking-config").trackingDesde()]);

    if (!orders.length) return res.json({ ok: true, updated: 0, total: 0 });

    let updated = 0;
    const errors = [];
    let mrwFault = null; // primer mensaje de rechazo de MRW visto en esta pasada (si lo hay)

    global.__mrwSyncStatus[req.user.id] = { running: true, total: orders.length, done: 0 };

    // IMPORTANTE: cada pedido de esta tanda debe intentarse y actualizar su last_mrw_check
    // siempre (éxito, fallo o rechazo de MRW). Si no, ORDER BY last_mrw_check ASC NULLS FIRST
    // vuelve a seleccionar los mismos pedidos fallidos una y otra vez, dejando al resto
    // sin comprobar nunca — por eso el try/catch/finally de abajo actualiza siempre.
    for (const order of orders) {
      let rejected = null; // null = no tocar el flag; true/false = actualizarlo en el finally
      try {
        await new Promise(r => setTimeout(r, 140));
        const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">
  <soapenv:Header/>
  <soapenv:Body>
    <tem:GetEnvios>
      <tem:login>${creds.login}</tem:login>
      <tem:pass>${creds.pass}</tem:pass>
      <tem:codigoIdioma>3082</tem:codigoIdioma>
      <tem:tipoFiltro>0</tem:tipoFiltro>
      <tem:valorFiltroDesde>${order.tracking_number}</tem:valorFiltroDesde>
      <tem:valorFiltroHasta>${order.tracking_number}</tem:valorFiltroHasta>
      <tem:fechaDesde></tem:fechaDesde>
      <tem:fechaHasta></tem:fechaHasta>
      <tem:tipoInformacion>1</tem:tipoInformacion>
    </tem:GetEnvios>
  </soapenv:Body>
</soapenv:Envelope>`;

        const response = await fetch("https://trackingservice.mrw.es/TrackingService.svc/TrackingServices", {
          method: "POST",
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            "SOAPAction": "http://tempuri.org/ITrackingService/GetEnvios"
          },
          body: soapBody
        });

        const xml = await response.text();

        // tipoInformacion=1 → histórico completo, acotado a los eventos reales
        const allEstados = extractEstadosFromXml(xml);

        // Fallback: HoraEntrega con valor real → entregado
        const horaEntregaMatch = xml.match(/<\w*:?HoraEntrega[^>]*>([^<]+)<\/\w*:?HoraEntrega>/);
        let estadoTexto;
        if (!allEstados.length && horaEntregaMatch) {
          estadoTexto = "entregado";
          rejected = false;
        } else if (!allEstados.length) {
          if (!mrwFault) mrwFault = extractMrwFault(xml);
          errors.push({ orderId: order.id, orderNumber: order.order_number, tracking: order.tracking_number });
          rejected = true;
          continue;
        } else {
          estadoTexto = null;
          rejected = false;
        }

        const nuevoStatus = estadoTexto === "entregado"
          ? "entregado"
          : resolveStatusFromHistory(allEstados);
        console.log(`MRW: tracking ${order.tracking_number} → ${nuevoStatus}`);

        // Solo contar como actualización real si hay cambio significativo.
        // "en_transito" es el estado por defecto del mapeo — no sobreescribir
        // estados equivalentes (enviado, en_preparacion) con en_transito.
        const estadosEnProgreso = ['enviado', 'en_preparacion', 'en_transito'];
        const esCambioRedundante = nuevoStatus === 'en_transito' && estadosEnProgreso.includes(order.fulfillment_status);

        await req.db.run("UPDATE orders SET carrier = COALESCE(carrier, 'mrw') WHERE id = $1", [order.id]).catch(() => {});
        if (nuevoStatus !== order.fulfillment_status && !esCambioRedundante) {
          const horaReal = require("../utils/mrw-hora").horaCambioMRW(xml, nuevoStatus, resolveStatusFromHistory);
          await req.db.run(
            "UPDATE orders SET fulfillment_status = $1, updated_at = now()::text, estado_cambiado_at = COALESCE($3, estado_cambiado_at) WHERE id = $2",
            [nuevoStatus, order.id, horaReal]
          );
          updated++;
        }
      } catch(e) {
        console.error(`MRW fetch ERROR para ${order.tracking_number}:`, e.message);
        errors.push({ orderId: order.id, orderNumber: order.order_number, tracking: order.tracking_number });
        rejected = true;
      } finally {
        global.__mrwSyncStatus[req.user.id].done++;
        if (rejected === null) {
          await req.db.run("UPDATE orders SET last_mrw_check = now()::text WHERE id = $1", [order.id]).catch(() => {});
        } else {
          await req.db.run("UPDATE orders SET last_mrw_check = now()::text, mrw_rejected = $2 WHERE id = $1", [order.id, rejected]).catch(() => {});
        }
      }
    }

    global.__mrwSyncStatus[req.user.id] = { running: false, total: orders.length, done: orders.length };
    res.json({
      ok: true,
      updated,
      total: orders.length,
      errors,
      mrwError: mrwFault ? `MRW rechazó ${errors.length} consulta${errors.length === 1 ? "" : "s"}: ${mrwFault}. Revisa las credenciales en Integraciones → Agencia de envío.` : null,
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Ruta legacy ───────────────────────────────────────────────
router.post("/credentials", auth, async (req, res) => {
  res.json({ ok: true });
});

// ── POST sync desde Excel MRW ─────────────────────────────────
router.post("/sync-excel", auth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No se recibió archivo" });

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });

    let updated = 0;
    for (const row of rows) {
      const tracking = String(row["Número Envío"] || "").trim();
      const estadoRaw = String(row["Estado_1"] || "").trim().toLowerCase();
      if (!tracking || !estadoRaw) continue;

      let status = "en_transito";
      if (estadoRaw.includes("entregado")) status = "entregado";
      else if (estadoRaw.includes("devuelto")) status = "devuelto";
      else if (estadoRaw.includes("destruir") || estadoRaw.includes("destruido")) status = "destruido";
      else if (estadoRaw.includes("recoger en franquicia") || estadoRaw.includes("franquicia destino") || estadoRaw.includes("concertada en franquicia") || estadoRaw.includes("entrega en franquicia") || estadoRaw.includes("pendiente de recoger en franquicia")) status = "franquicia";
      else if (estadoRaw.includes("pendiente de recoger")) status = "pendiente";

      const result = await req.db.run(
        `UPDATE orders SET fulfillment_status = $1 WHERE tracking_number = $2 AND (SELECT shop_domain FROM shops WHERE id = shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = $3 AND status <> 'deleted')`,
        [status, tracking, req.user.id]
      );
      if (result.rowCount > 0) updated++;
    }

    res.json({ ok: true, updated, total: rows.length });
  } catch (err) {
    console.error("Excel sync error:", err);
    res.status(500).json({ error: "Error procesando Excel" });
  }
});

// ── POST filtrar Excel MRW por cuenta ─────────────────────────
// Para cuando la cuenta MRW se presta/comparte: se sube el Excel de envíos de
// ESA cuenta MRW (que puede incluir envíos de varios usos/clientes distintos)
// y se devuelve el mismo archivo dejando solo las filas cuyo número de envío
// pertenece a un pedido de ESTA cuenta ProfitCod — así se distingue qué
// envíos de la cuenta MRW son de este cliente y cuáles de otro uso de la cuenta.
router.post("/filter-excel", auth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No se recibió archivo" });

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
    if (!rows.length) return res.status(400).json({ error: "El archivo no tiene filas" });

    const trackingCol = Object.keys(rows[0]).find(k => {
      const kk = k.trim().toLowerCase();
      return kk.includes("número envío") || kk.includes("numero envio") || kk === "nº envío";
    }) || "Número Envío";

    const trackingNumbers = [...new Set(
      rows.map(r => String(r[trackingCol] || "").trim()).filter(Boolean)
    )];
    if (!trackingNumbers.length) {
      return res.status(400).json({ error: `No se encontraron números de envío (columna "${trackingCol}") en el archivo` });
    }

    const matches = await req.db.all(
      `SELECT DISTINCT o.tracking_number FROM orders o
       WHERE o.tracking_number = ANY(?::text[])
         AND (SELECT shop_domain FROM shops WHERE id = o.shop_id) IN (SELECT shop_domain FROM shops WHERE user_id = ? AND status <> 'deleted')`,
      [trackingNumbers, req.user.id]
    );
    const matchedSet = new Set(matches.map(m => m.tracking_number));
    const filteredRows = rows.filter(r => matchedSet.has(String(r[trackingCol] || "").trim()));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(filteredRows);
    XLSX.utils.book_append_sheet(wb, ws, "MRW filtrado");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="mrw-filtrado.xlsx"`);
    res.setHeader("X-Total-Rows", String(rows.length));
    res.setHeader("X-Matched-Rows", String(filteredRows.length));
    res.setHeader("Access-Control-Expose-Headers", "X-Total-Rows, X-Matched-Rows");
    res.send(buffer);
  } catch (err) {
    console.error("MRW filter-excel error:", err);
    res.status(500).json({ error: "Error procesando el archivo" });
  }
});

// ── DEBUG temporal: ver XML de MRW ───────────────────────────
router.get("/mrw-debug-xml", async (req, res) => {
  res.json(global.__mrwDebugXml || { msg: "Aún no hay datos, sincroniza primero" });
});

module.exports = router;