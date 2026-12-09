// server/imap-reembolsos.js — Reembolsos COD cobrados, leídos de cualquier
// buzón por IMAP (Titan/HostGator, Gmail, Outlook, ...).
//
// Complementa a la integración de Gmail por OAuth (gmail.pdf.routes.js), que
// solo sirve para cuentas Google: aquí basta con correo + contraseña, así que
// funciona también con correos de empresa que solo se abren en Titan.
// Cada usuario puede tener un correo por agencia (mail_imap_cuentas.agencia),
// y cada correo solo lee los de su agencia:
//  - CTT: el justificante de pago va en el CUERPO del correo (albaranes de 22
//    dígitos) -- ver ctt-reembolsos.js.
//  - MRW: la liquidación va en un PDF adjunto (Nº envío 04700X999999), igual
//    que lee la integración de Gmail.
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");
const pdfParse = require("pdf-parse");
const { procesarJustificanteCTT, marcarCobradosCTT } = require("./ctt-reembolsos");

const AGENCIAS = ["mrw", "ctt", "cex"];
//  - CEX: la liquidación va en un ZIP adjunto con un Excel (ver cex-reembolsos.js).
const { CEX_REMITENTE, hojasDeAdjunto, leerLiquidacion, marcarCobradosCEX } = require("./cex-reembolsos");

async function ensureImapTable(db) {
  await db.run(`
    CREATE TABLE IF NOT EXISTS mail_imap_cuentas (
      user_id INTEGER NOT NULL,
      agencia TEXT NOT NULL,
      email TEXT NOT NULL,
      password TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 993,
      last_sync TEXT,
      last_result TEXT,
      created_at TEXT DEFAULT now()::text,
      PRIMARY KEY (user_id, agencia)
    )`);
  // Primera versión (un solo correo por usuario, sin agencia): se conectaba
  // desde la tarjeta de "correo de empresa" pensada para CTT -> pasa a CTT.
  try {
    await db.run(`
      INSERT INTO mail_imap_cuentas (user_id, agencia, email, password, host, port, last_sync, last_result)
      SELECT user_id, 'ctt', email, password, host, port, last_sync, last_result FROM mail_imap_config
      ON CONFLICT DO NOTHING`);
    await db.run(`DROP TABLE mail_imap_config`);
  } catch (e) {} // ya migrada (la tabla vieja no existe)
}

// Servidor IMAP según el dominio del correo. Los dominios propios (correo de
// empresa) se asume que están en Titan, que es lo que da HostGator; se puede
// indicar otro servidor a mano desde la pantalla.
function imapHostFor(email) {
  const dom = String(email || "").split("@")[1]?.toLowerCase() || "";
  if (["gmail.com", "googlemail.com"].includes(dom)) return "imap.gmail.com";
  if (["outlook.com", "hotmail.com", "hotmail.es", "live.com", "msn.com"].includes(dom)) return "outlook.office365.com";
  if (["yahoo.com", "yahoo.es"].includes(dom)) return "imap.mail.yahoo.com";
  if (["icloud.com", "me.com"].includes(dom)) return "imap.mail.me.com";
  return "imap.titan.email";
}

function nuevoCliente(cfg) {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port || 993,
    secure: true,
    auth: { user: cfg.email, pass: cfg.password },
    logger: false,
    socketTimeout: 60000,
  });
}

// Prueba de conexión al guardar: así no se guarda una contraseña mala en silencio.
async function probarConexionIMAP(cfg) {
  const client = nuevoCliente(cfg);
  await client.connect();
  await client.logout().catch(() => {});
}

const MRW_ENVIO_RE = /04700[A-Z]\d{6}/g;

// Remitente exacto de los justificantes de pago de CTT. Antes se buscaba
// cualquier "cttexpress.com" y entraban también los correos de los
// comerciales de CTT (respuestas, contactos...), que no traen albaranes.
const CTT_REMITENTE = "notificaciones@contact.cttexpress.com";
const CTT_JUSTIFICANTE_RE = /justificante de pago de reembolso|transferencia de reembolsos/i;

// Carpetas que NO se leen (enviados, papelera, spam, borradores). El resto sí:
// los justificantes no siempre están en la bandeja de entrada (reglas,
// archivados, carpetas propias...).
const CARPETAS_EXCLUIDAS_USE = ["\\Sent", "\\Trash", "\\Junk", "\\Drafts"];
// Solo nombres estándar COMPLETOS: antes bastaba con que el nombre CONTUVIERA
// "enviad", "eliminad"... y una carpeta/etiqueta propia como "CEX enviados"
// o "Pedidos eliminados" se saltaba con sus liquidaciones dentro.
const CARPETAS_EXCLUIDAS_RE = /^(sent|sent items|sent mail|sent messages|enviados|enviado|elementos enviados|correo enviado|trash|papelera|deleted|deleted items|deleted messages|elementos eliminados|eliminados|spam|junk|junk e-mail|junk email|correo no deseado|bulk mail|drafts?|borradores?)$/i;

async function carpetasALeer(client) {
  const lista = await client.list();
  const seleccionable = (m) => !(m.flags && (m.flags.has ? m.flags.has("\\Noselect") : false));
  // Gmail: cada ETIQUETA es una carpeta IMAP. Con muchas etiquetas había que
  // recorrerlas todas (lento, se cortaba) y una etiqueta cuyo nombre llevara
  // "enviados", "eliminados"... se saltaba entera. "Todos" (\All) tiene cada
  // correo una sola vez, lleve las etiquetas que lleve (menos spam/papelera):
  // se lee solo esa.
  const todos = lista.find((m) => m.specialUse === "\\All" && seleccionable(m));
  if (todos) return [todos.path];
  return lista
    .filter(seleccionable)
    .filter((m) => !CARPETAS_EXCLUIDAS_USE.includes(m.specialUse))
    // El nombre se mira solo en la carpeta final (no en la ruta entera): una
    // carpeta propia "Clientes/Enviados CEX" no debe tapar a sus hermanas
    .filter((m) => m.specialUse === "\\Inbox" || m.path.toUpperCase() === "INBOX" || !CARPETAS_EXCLUIDAS_RE.test(String(m.name || m.path.split(m.delimiter || "/").pop())))
    .map((m) => m.path);
}

// Lee los correos de la agencia de esta cuenta (cfg.agencia) de los últimos
// `dias` días, en todas las carpetas útiles, y marca como cobrados los
// pedidos que aparezcan.
async function syncIMAPForUser(db, cfg, { dias = 40 } = {}) {
  const client = nuevoCliente(cfg);
  const toMadridDate = (d) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid" }).format(d);
  const r = { correosCTT: 0, correosMRW: 0, albaranes: 0, procesados: 0, errores: [], detalle: [], carpetas: [] };
  const vistos = new Set(); // Message-ID: el mismo correo puede estar en varias carpetas
  await client.connect();
  try {
    const since = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);
    const criterio = cfg.agencia === "ctt"
      ? { since, from: CTT_REMITENTE }
      : cfg.agencia === "cex"
        // Cualquier dirección de Correos Express (no solo reembolsos@): solo
        // cuenta si trae el Excel de liquidación con envíos (ver abajo)
        ? { since, from: "correosexpress.com" }
        : { since, or: [{ from: "mrw.es" }, { from: "grupomrw.com" }] };

    for (const carpeta of await carpetasALeer(client)) {
      let lock;
      try { lock = await client.getMailboxLock(carpeta); } catch (e) { continue; }
      try {
        // Gmail: búsqueda nativa de Gmail (X-GM-RAW). El FROM de IMAP de Gmail
        // va por palabras y "correosexpress" suelto puede no casar con
        // no-reply@correosexpress.com (las liquidaciones llegan de ahí, no de
        // reembolsos@). El diagnóstico "Buscar correos" usa lo mismo.
        const esGmail = /^\[(gmail|google mail)\]/i.test(carpeta);
        const uids = (cfg.agencia === "cex" && esGmail
          ? await client.search({ gmailRaw: `from:correosexpress.com has:attachment after:${since.toISOString().slice(0, 10).replace(/-/g, "/")}` }, { uid: true }).catch(() => null)
          : null)
          || (await client.search(criterio, { uid: true })) || [];
        if (uids.length) r.carpetas.push({ carpeta, correos: uids.length });
        for (const uid of uids) {
          try {
            const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!msg?.source) continue;
            const mail = await simpleParser(msg.source);
            if (mail.messageId) {
              if (vistos.has(mail.messageId)) continue;
              vistos.add(mail.messageId);
            }
            const from = (mail.from?.text || "").toLowerCase();
            const fecha = toMadridDate(mail.date || new Date());

            if (cfg.agencia === "ctt") {
              if (!from.includes(CTT_REMITENTE)) continue;
              const texto = `${mail.subject || ""}
${mail.text || ""}
${(mail.html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")}`;
              if (!CTT_JUSTIFICANTE_RE.test(texto)) continue; // solo justificantes de pago
              r.correosCTT++;
              const d = await procesarJustificanteCTT(db, cfg.user_id, texto, fecha);
              r.albaranes += d.albaranes.length;
              r.procesados += d.encontrados;
              // Detalle por correo para el diagnóstico de la pantalla
              r.detalle.push({ asunto: mail.subject || "", fecha, carpeta, ...d });
            } else if (cfg.agencia === "cex") {
              // Cualquier remitente que termine en correosexpress.com
              // (no-reply@, reembolsos@... o el que usen mañana)
              const dirs = (mail.from?.value || []).map((v) => String(v.address || "").toLowerCase());
              if (!dirs.some((d) => /@([a-z0-9-]+\.)*correosexpress\.com$/.test(d))) continue;
              const hojas = (mail.attachments || []).flatMap((a) => {
                try { return hojasDeAdjunto(a.filename, a.content); } catch (e) { return []; }
              });
              if (!hojas.length) continue;
              r.correosMRW++; // contador genérico de correos leídos (no CTT)
              for (const h of hojas) {
                const liq = leerLiquidacion(h.wb);
                const d = await marcarCobradosCEX(db, cfg.user_id, liq, fecha);
                r.albaranes += liq.envios.length;
                r.procesados += d.marcados;
                r.detalle.push({
                  asunto: mail.subject || "", fecha: liq.fechaPago || fecha, carpeta,
                  albaranes: liq.envios.map((e) => e.envio), refs: liq.envios.map((e) => e.referencia).filter(Boolean),
                  albaranesSinPedido: d.sinPedido, encontrados: d.marcados,
                });
              }
            } else {
              const pdfs = (mail.attachments || []).filter((a) =>
                a.contentType === "application/pdf" || String(a.filename || "").toLowerCase().endsWith(".pdf"));
              if (!pdfs.length) continue;
              r.correosMRW++;
              for (const a of pdfs) {
                const parsed = await pdfParse(a.content);
                const envios = [...new Set(parsed.text.match(MRW_ENVIO_RE) || [])];
                r.albaranes += envios.length;
                r.procesados += await marcarCobradosCTT(db, cfg.user_id, envios, fecha);
              }
            }
          } catch (e) {
            r.errores.push({ carpeta, uid, error: e.message });
          }
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  await db.run(
    `UPDATE mail_imap_cuentas SET last_sync = now()::text, last_result = $1 WHERE user_id = $2 AND agencia = $3`,
    [JSON.stringify({ ...r, errores: r.errores.length, detalle: undefined }), cfg.user_id, cfg.agencia]
  ).catch(() => {});
  return r;
}

// Diagnóstico ("Buscar correos"): qué correos de la agencia hay en el buzón,
// con un filtro amplio (cualquier dirección del dominio, cualquier asunto,
// con o sin adjunto), en TODAS las carpetas, sin marcar nada. Sirve para ver
// por qué la sincronización no encuentra liquidaciones.
const DOMINIO_AGENCIA = { cex: "correosexpress", ctt: "cttexpress", mrw: "mrw" };
function adjuntosDe(estructura) {
  const out = [];
  (function rec(n) {
    if (!n) return;
    const nombre = n.dispositionParameters?.filename || n.parameters?.name || null;
    if (nombre || n.disposition === "attachment") out.push({ nombre: nombre || "(sin nombre)", tipo: n.type, tamano: n.size || null });
    (n.childNodes || []).forEach(rec);
  })(estructura);
  return out;
}
async function diagnosticoIMAP(cfg, { dias = 365 } = {}) {
  const client = nuevoCliente(cfg);
  const dominio = DOMINIO_AGENCIA[cfg.agencia] || cfg.agencia;
  const since = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);
  const out = { correo: cfg.email, servidor: cfg.host, buscado: `remitente que contenga "${dominio}" desde ${since.toISOString().slice(0, 10)}`, carpetas: [], correos: [], total: 0 };
  await client.connect();
  try {
    const lista = await client.list();
    const esGmail = lista.some((m) => m.specialUse === "\\All");
    out.carpetas_que_lee_la_sincronizacion = await carpetasALeer(client);
    const vistos = new Set();
    // Gmail: "Todos" tiene todo lo etiquetado; se miran también Spam y
    // Papelera (por si están ahí). Sin recorrer cada etiqueta (lento).
    const aMirar = esGmail ? lista.filter((m) => ["\\All", "\\Junk", "\\Trash"].includes(m.specialUse)) : lista;
    for (const m of aMirar) {
      const noSel = m.flags && (m.flags.has ? m.flags.has("\\Noselect") : false);
      if (noSel) continue;
      let lock;
      try { lock = await client.getMailboxLock(m.path); } catch (e) { out.carpetas.push({ carpeta: m.path, error: e.message }); continue; }
      try {
        let uids = [];
        try {
          uids = (await client.search(esGmail ? { gmailRaw: `from:${dominio} after:${since.toISOString().slice(0, 10).replace(/-/g, "/")}` } : { since, from: dominio }, { uid: true })) || [];
        } catch (e) {
          uids = (await client.search({ since, from: dominio }, { uid: true }).catch(() => [])) || [];
        }
        out.carpetas.push({ carpeta: m.path, especial: m.specialUse || null, correos: uids.length });
        for (const uid of uids.slice(-60)) {
          try {
            const msg = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
            const id = msg?.envelope?.messageId || `${m.path}#${uid}`;
            if (vistos.has(id)) continue;
            vistos.add(id);
            out.total++;
            if (out.correos.length < 40) out.correos.push({
              carpeta: m.path,
              fecha: msg?.envelope?.date ? new Date(msg.envelope.date).toISOString().slice(0, 16).replace("T", " ") : null,
              de: (msg?.envelope?.from || []).map((f) => f.address).join(", "),
              asunto: msg?.envelope?.subject || "",
              adjuntos: adjuntosDe(msg?.bodyStructure),
            });
          } catch (e) {}
        }
      } finally { lock.release(); }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  out.correos.sort((x, y) => String(y.fecha).localeCompare(String(x.fecha)));
  return out;
}

module.exports = { AGENCIAS, ensureImapTable, imapHostFor, probarConexionIMAP, syncIMAPForUser, diagnosticoIMAP };
