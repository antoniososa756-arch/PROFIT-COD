// =====================================================================
// WHATBOT — Chat (bandeja de WhatsApp)
// Primera version solo de interfaz: usa conversaciones de EJEMPLO
// guardadas en memoria. Cuando se conecte la API de WhatsApp (Cloud API)
// los datos vendran del servidor y el envio sera real.
// =====================================================================
// Iconos de linea para los botones de accion de WhatBot
window.wbIco = (function () {
  const P = {
    ver: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    editar: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z"/>',
    duplicar: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    mover: '<path d="m8 3-4 4 4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
    borrar: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    enlace: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    registro: '<path d="M3 3v18h18"/><path d="M8 17v-5"/><path d="M13 17V8"/><path d="M18 17v-9"/>',
    subir: '<path d="m18 15-6-6-6 6"/>', bajar: '<path d="m6 9 6 6 6-6"/>', quitar: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  };
  return (k) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[k] || ""}</svg>`;
})();

(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const COLORES = ["#0ea5e9", "#8b5cf6", "#f59e0b", "#10b981", "#ef4444", "#ec4899", "#14b8a6", "#6366f1"];
  const colorDe = (s) => COLORES[[...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORES.length];
  const iniciales = (n) => String(n).trim().split(/\s+/).slice(0, 2).map((p) => p[0] || "").join("").toUpperCase();
  const hora = (d) => new Date(d).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  const fecha = (d) => new Date(d).toLocaleString("es-ES", { day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" });

  // ---------------- Estado ----------------
  let chats = [];
  const st = { activo: null, busqueda: "", modo: "responder", filtro: "todos", real: true, cargando: true, sinNumero: false };
  const chatActivo = () => chats.find((c) => c.id === st.activo) || chats[0];
  const ultimo = (c) => c.mensajes.length ? c.mensajes[c.mensajes.length - 1] : { de: c._ultDe || "cliente", texto: c._ultTexto || "", at: c._ultAt || c.desde };
  const notasLocales = {}; // notas internas del modo real (aun no se guardan en el servidor)

  // ---------------- Datos reales (API WhatBot) ----------------
  const API = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot";
  const cab = () => ({ "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) });
  async function api(ruta, opts = {}) {
    const r = await fetch(API + ruta, { ...opts, headers: cab() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const PAISES = { "34": "España", "351": "Portugal", "55": "Brasil", "52": "México", "57": "Colombia", "54": "Argentina", "58": "Venezuela", "1": "EE. UU.", "33": "Francia", "39": "Italia", "49": "Alemania", "44": "Reino Unido" };
  const paisDe = (wa) => { for (const n of [3, 2, 1]) { const p = String(wa).slice(0, n); if (PAISES[p]) return PAISES[p]; } return "—"; };
  const MOTIVOS = {
    131031: "Meta ha bloqueado los envíos de esta cuenta de WhatsApp Business. Revisa el estado de la cuenta y del portfolio en el Administrador de WhatsApp.",
    131042: "Problema de pago: añade o revisa el método de pago de tu cuenta en el Administrador de WhatsApp.",
    131047: "Han pasado más de 24 h desde el último mensaje del cliente: solo puedes escribirle con un template aprobado.",
    131026: "El cliente no puede recibir el mensaje: puede que no tenga WhatsApp, use una versión antigua o no haya aceptado las condiciones de WhatsApp.",
    131049: "Meta no lo entregó para no saturar al cliente (límite de mensajes de marketing por persona).",
    131056: "Demasiados mensajes seguidos al mismo número: espera un poco antes de volver a enviar.",
    131048: "Envíos limitados por spam: demasiados clientes han bloqueado o reportado tu número.",
    131021: "No puedes enviarte mensajes a tu propio número de empresa.",
    131050: "El cliente ha pedido no recibir mensajes de marketing de tu empresa.",
    130472: "Meta no lo entregó porque el número del cliente forma parte de un experimento de WhatsApp.",
    133010: "El número de la empresa no está registrado en la API de WhatsApp.",
    368: "Cuenta bloqueada temporalmente por incumplir las políticas de WhatsApp.",
    130497: "Meta no permite a esta cuenta de WhatsApp Business escribir a números de ese país. Prueba con un número de otro país (por ejemplo, España).",
    131000: "Error desconocido de Meta. Vuelve a intentarlo en unos minutos.",
    132000: "Los datos del template no coinciden con el template aprobado.",
    132001: "El template no existe o no está aprobado en ese idioma.",
    132015: "El template está pausado por baja calidad.",
    132016: "El template está desactivado por baja calidad.",
  };
  function motivoError(err) {
    const cod = parseInt(String(err || ""), 10);
    const txt = MOTIVOS[cod];
    return txt ? txt + (err ? "\n\n(Meta: " + err + ")" : "") : (err ? "Meta: " + err : "Meta no indicó el motivo.");
  }
  // Contador de la ventana de 24 h (desde el ultimo mensaje del cliente)
  const finVentana = (c) => c._ultEntrante ? new Date(c._ultEntrante).getTime() + 24 * 3600 * 1000 : 0;
  function textoContador(fin) {
    const ms = fin - Date.now();
    if (ms <= 0) return null;
    const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sg = t % 60;
    return [h, m, sg].map((n) => String(n).padStart(2, "0"));
  }
  function htmlVentana(c) {
    const p = textoContador(finVentana(c));
    if (!p) return '<b style="color:#dc2626">Cerrada · solo templates</b>';
    return `<b class="wb-verde wb-cuenta" data-fin="${finVentana(c)}">Abierta <span class="wb-reloj">${p.map((n) => "<i>" + n + "</i>").join("")}</span></b>`;
  }
  // Un solo reloj para todo el modulo: refresca los contadores cada segundo
  setInterval(() => {
    document.querySelectorAll(".wb-cuenta[data-fin]").forEach((el) => {
      const p = textoContador(Number(el.dataset.fin));
      if (!p) { el.outerHTML = '<b style="color:#dc2626">Cerrada · solo templates</b>'; return; }
      const is = el.querySelectorAll(".wb-reloj i");
      p.forEach((n, k) => { if (is[k] && is[k].textContent !== n) is[k].textContent = n; });
    });
  }, 1000);
  const ventanaAbierta = (c) => c._ultEntrante && Date.now() - new Date(c._ultEntrante).getTime() < 24 * 3600 * 1000;

  function contactoAChat(x, previo) {
    return {
      id: x.id, nombre: x.nombre || "+" + x.wa_id, tel: "+" + x.wa_id, tienda: x.nombre_negocio || x.numero_negocio || "WhatsApp",
      etiqueta: "", noLeidos: x.no_leidos || 0, desde: x.created_at, ultimaVez: x.ultimo_entrante || x.ultimo_at || x.created_at,
      idioma: "—", pais: paisDe(x.wa_id), zona: "—", email: "", estadoBot: x.bot_pausado ? "pausado" : "activo",
      mensajes: previo?.mensajes || [], _ultTexto: x.ultimo_texto || "", _ultAt: x.ultimo_at || x.created_at,
      _ultDe: x.ultimo_de || "cliente", _ultEntrante: x.ultimo_entrante, _con: x.conexion_id, _cargado: previo?._cargado || false,
    };
  }
  function mensajeAMsg(m) {
    return { de: m.direccion === "in" ? "cliente" : "agente", texto: m.texto || "", at: m.created_at, por: m.por || "Admin", envio: m.estado, error: m.error };
  }
  async function cargarChats() {
    const lista = await api("/chats");
    const antes = Object.fromEntries(chats.map((c) => [c.id, c]));
    chats = lista.map((x) => contactoAChat(x, st.real ? antes[x.id] : null));
    if (!chats.find((c) => c.id === st.activo)) st.activo = chats[0]?.id;
  }
  async function cargarMensajes(c) {
    if (!c) return;
    const ms = await api("/chats/" + c.id + "/mensajes");
    c.mensajes = ms.map(mensajeAMsg).concat(notasLocales[c.id] || []).sort((a, b) => new Date(a.at) - new Date(b.at));
    c._cargado = true;
    c.noLeidos = 0;
  }
  // Repinta solo la lista y los mensajes (no el cuadro de escribir, para no borrar lo que se teclea)
  function refrescarSuave() {
    if (!raiz || !document.body.contains(raiz)) return;
    raiz.querySelector(".wb-items").innerHTML = htmlLista();
    const c = chatActivo();
    const m = raiz.querySelector("#wb-msgs");
    if (c && m) {
      const abajo = m.scrollHeight - m.scrollTop - m.clientHeight < 60;
      m.innerHTML = htmlMensajes(c);
      if (abajo) m.scrollTop = m.scrollHeight;
    }
    const acc = raiz.querySelector(".wb-acc");
    if (c && acc && !acc.matches(":hover")) acc.innerHTML = htmlAcciones(c);
  }
  let sondeo = null;
  function arrancarSondeo() {
    clearInterval(sondeo);
    sondeo = setInterval(async () => {
      if (!raiz || !document.body.contains(raiz)) { clearInterval(sondeo); return; }
      if (document.hidden) return;
      try {
        await cargarChats();
        const c = chatActivo();
        if (c) await cargarMensajes(c);
        refrescarSuave();
      } catch {}
    }, 5000);
  }

  // ---------------- Estilos (una sola vez) ----------------
  function estilos() {
    if (document.getElementById("wb-chat-css")) return;
    const s = document.createElement("style");
    s.id = "wb-chat-css";
    s.textContent = `
      .wb-chat{display:grid;grid-template-columns:330px minmax(0,1fr) 320px;height:calc(100vh - 150px);min-height:520px;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:#fff;color:#1f2937}
      body.dark .wb-chat{background:var(--card);color:var(--text)}
      .wb-col{display:flex;flex-direction:column;min-height:0;min-width:0}
      .wb-lista{border-right:1px solid var(--border);background:#f8fbfe}
      body.dark .wb-lista{background:transparent}
      .wb-lista-top{padding:12px;display:flex;flex-direction:column;gap:10px;border-bottom:1px solid var(--border)}
      .wb-tit{font-size:15px;font-weight:800;display:flex;align-items:center;gap:8px}
      .wb-tit span{font-size:11px;font-weight:700;background:#e0f2fe;color:#0369a1;border-radius:999px;padding:2px 8px}
      .wb-buscar{display:flex;gap:6px}
      .wb-buscar input{flex:1;min-width:0;height:36px;border:1px solid var(--border);border-radius:9px;padding:0 11px;font:inherit;font-size:13px}
      .wb-ibtn{width:36px;height:36px;flex-shrink:0;border-radius:9px;border:1px solid var(--border);background:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#0284c7}
      .wb-ibtn:hover{background:#e0f2fe}
      .wb-ibtn.lleno{background:#0ea5e9;border-color:#0ea5e9;color:#fff}
      .wb-ibtn svg{width:17px;height:17px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
      .wb-filtros{display:flex;gap:6px;flex-wrap:wrap}
      .wb-filtro{border:1px solid var(--border);background:#fff;border-radius:999px;padding:4px 11px;font:inherit;font-size:12px;font-weight:600;color:#4b5563;cursor:pointer}
      .wb-filtro.activo{background:#0ea5e9;border-color:#0ea5e9;color:#fff}
      .wb-items{flex:1;overflow-y:auto}
      .wb-item{display:flex;gap:11px;padding:12px;border-bottom:1px solid var(--border);cursor:pointer;position:relative}
      .wb-item:hover{background:#f0f9ff}
      .wb-item.activo{background:#e0f2fe}
      .wb-item.activo::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:#0ea5e9}
      .wb-av{width:42px;height:42px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#fff;flex-shrink:0;position:relative}
      .wb-av .wa{position:absolute;right:-2px;bottom:-2px;width:16px;height:16px;border-radius:50%;background:#25d366;border:2px solid #fff;display:flex;align-items:center;justify-content:center}
      .wb-av .wa svg{width:8px;height:8px;fill:#fff}
      .wb-item-cuerpo{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
      .wb-fila{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .wb-nombre{font-size:13.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .wb-hora{font-size:11px;color:#6b7280;white-space:nowrap;display:flex;align-items:center;gap:5px}
      .wb-badge{background:#0ea5e9;color:#fff;border-radius:999px;font-size:10px;font-weight:800;min-width:17px;height:17px;display:inline-flex;align-items:center;justify-content:center;padding:0 5px}
      .wb-prev{font-size:12.5px;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .wb-prev.nuevo{color:#0284c7;font-weight:600}
      .wb-meta{font-size:11px;color:#9ca3af;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
      .wb-tag{font-size:10.5px;font-weight:700;border-radius:6px;padding:1px 7px;background:#dcfce7;color:#15803d}
      .wb-tag.incidencia{background:#fee2e2;color:#b91c1c}
      .wb-tienda{font-size:10.5px;font-weight:700;border-radius:6px;padding:1px 7px;background:#f1f5f9;color:#475569}

      .wb-conv{background:#f4f9fd}
      body.dark .wb-conv{background:transparent}
      .wb-cab{display:flex;align-items:center;gap:12px;padding:12px 16px;background:#fff;border-bottom:1px solid var(--border)}
      body.dark .wb-cab{background:var(--card)}
      .wb-cab-nombre{font-size:15px;font-weight:800}
      .wb-cab-tel{font-size:12px;color:#6b7280}
      .wb-cab-acc{margin-left:auto;display:flex;gap:6px}
      .wb-info{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));background:#fff;border-bottom:1px solid var(--border)}
      body.dark .wb-info{background:var(--card)}
      .wb-info div{padding:8px 14px;border-right:1px solid var(--border);min-width:0}
      .wb-info div:last-child{border-right:none}
      .wb-info small{display:block;font-size:10.5px;color:#6b7280}
      .wb-info b{display:block;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .wb-msgs{flex:1;overflow-y:auto;padding:18px 22px;display:flex;flex-direction:column;gap:12px}
      .wb-dia{align-self:center;font-size:11px;font-weight:700;color:#6b7280;background:#fff;border:1px solid var(--border);border-radius:999px;padding:3px 12px}
      .wb-msg{max-width:min(520px,78%);display:flex;flex-direction:column;gap:4px}
      .wb-msg.in{align-self:flex-start}
      .wb-msg.out{align-self:flex-end;align-items:flex-end}
      .wb-burbuja{padding:10px 13px;border-radius:14px;font-size:13.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;box-shadow:0 1px 2px rgba(0,0,0,.06)}
      .wb-msg.in .wb-burbuja{background:#fff;border:1px solid #e5eef5;border-top-left-radius:4px}
      .wb-msg.out .wb-burbuja{background:#e0f2fe;border:1px solid #bae6fd;border-top-right-radius:4px}
      .wb-msg.nota .wb-burbuja{background:#fef9c3;border:1px dashed #facc15}
      body.dark .wb-msg.in .wb-burbuja{background:#1f2937;border-color:#374151}
      body.dark .wb-msg.out .wb-burbuja{background:#0c4a6e;border-color:#075985}
      .wb-cita{border-left:3px solid #0ea5e9;background:rgba(255,255,255,.7);border-radius:6px;padding:5px 9px;margin-bottom:6px;font-size:12px;color:#475569}
      .wb-cita b{display:block;color:#0284c7;font-size:11.5px}
      .wb-botones{display:flex;flex-direction:column;gap:6px;margin-top:8px}
      .wb-botones span{display:block;text-align:center;background:#fff;border:1px solid #bae6fd;border-radius:9px;padding:7px;color:#0284c7;font-weight:700;font-size:12.5px}
      .wb-pie{font-size:10.5px;color:#9ca3af;display:flex;gap:6px;align-items:center}
      .wb-pie .vist{color:#0ea5e9;font-weight:800}
      .wb-err{color:#dc2626;font-weight:700;cursor:help;position:relative;border-bottom:1px dotted #dc2626}
      .wb-err:hover::after,.wb-err:focus::after{content:attr(data-tip);position:absolute;right:0;bottom:calc(100% + 8px);width:300px;white-space:pre-line;background:#1f2937;color:#fff;font-size:12px;font-weight:500;line-height:1.5;padding:10px 12px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.25);z-index:30;text-align:left}
      .wb-err:hover::before,.wb-err:focus::before{content:"";position:absolute;right:14px;bottom:calc(100% + 2px);border:6px solid transparent;border-top-color:#1f2937;z-index:30}
      .wb-reloj{display:inline-flex;gap:3px;margin-left:6px;vertical-align:middle}
      .wb-reloj i{font-style:normal;font-variant-numeric:tabular-nums;font-size:11.5px;font-weight:800;color:#15803d;background:#dcfce7;border:1px solid #86efac;border-radius:6px;padding:1px 5px;min-width:22px;text-align:center}
      .wb-composer{background:#fff;border-top:1px solid var(--border);padding:8px 14px 12px}
      body.dark .wb-composer{background:var(--card)}
      .wb-tabs{display:flex;gap:16px;margin-bottom:8px}
      .wb-tab{border:none;background:none;font:inherit;font-size:13px;font-weight:700;color:#6b7280;padding:4px 2px;cursor:pointer;border-bottom:2px solid transparent}
      .wb-tab.activo{color:#0284c7;border-bottom-color:#0ea5e9}
      .wb-tab.nota.activo{color:#a16207;border-bottom-color:#facc15}
      .wb-escribir{display:flex;align-items:flex-end;gap:8px;border:1px solid var(--border);border-radius:14px;padding:6px 6px 6px 10px}
      .wb-escribir.nota{background:#fefce8;border-color:#fde68a}
      .wb-escribir textarea{flex:1;border:none !important;background:transparent !important;resize:none;font:inherit;font-size:13.5px;min-height:24px;max-height:140px;padding:7px 4px;outline:none;box-shadow:none !important}
      .wb-enviar{width:40px;height:40px;border-radius:50%;border:none;background:#0ea5e9;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0}
      .wb-enviar:hover{background:#0284c7}
      .wb-enviar svg{width:18px;height:18px;fill:currentColor}
      .wb-mini{border:none;background:none;color:#6b7280;cursor:pointer;width:32px;height:36px;display:flex;align-items:center;justify-content:center;border-radius:8px}
      .wb-mini:hover{background:#f0f9ff;color:#0284c7}
      .wb-mini svg{width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}

      .wb-acc{border-left:1px solid var(--border);background:#f8fbfe;overflow-y:auto;padding:12px;gap:12px}
      body.dark .wb-acc{background:transparent}
      .wb-acc-tit{font-size:15px;font-weight:800;padding:2px 2px 0}
      .wb-caja{background:#fff;border:1px solid var(--border);border-radius:12px}
      body.dark .wb-caja{background:var(--card)}
      .wb-caja h4{margin:0;padding:11px 14px;font-size:13px;font-weight:800;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
      .wb-rapidas{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:12px 10px}
      .wb-rapida{display:flex;flex-direction:column;align-items:center;gap:5px;border:none;background:none;cursor:pointer;font:inherit;font-size:11px;color:#4b5563;text-align:center}
      .wb-rapida i{width:44px;height:44px;border-radius:50%;border:1px solid var(--border);display:flex;align-items:center;justify-content:center;font-style:normal;font-size:18px;background:#fff;transition:.15s}
      .wb-rapida:hover i{border-color:#0ea5e9;background:#f0f9ff}
      .wb-rapida.on i{background:#e0f2fe;border-color:#0ea5e9}
      .wb-datos{padding:8px 14px 12px;display:flex;flex-direction:column;gap:8px}
      .wb-dato{display:flex;justify-content:space-between;gap:10px;font-size:12px}
      .wb-dato span{color:#6b7280;white-space:nowrap}
      .wb-dato b{font-weight:600;text-align:right;min-width:0;overflow-wrap:anywhere}
      .wb-verde{color:#16a34a}
      .wb-aviso-demo{font-size:11.5px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;border-radius:10px;padding:8px 10px;line-height:1.45}
      .wb-vacio{flex:1;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:13px;padding:30px;text-align:center}
      @media (max-width:1280px){.wb-chat{grid-template-columns:290px minmax(0,1fr)}.wb-acc{display:none}}
      @media (max-width:820px){.wb-chat{grid-template-columns:1fr}.wb-lista{display:none}.wb-info{grid-template-columns:repeat(2,1fr)}}
    `;
    document.head.appendChild(s);
  }

  const ICO = {
    filtro: '<svg viewBox="0 0 24 24"><polygon points="22 3 2 3 10 12.5 10 19 14 21 14 12.5 22 3"/></svg>',
    refrescar: '<svg viewBox="0 0 24 24"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15"/></svg>',
    buscar: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    tel: '<svg viewBox="0 0 24 24"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>',
    mas: '<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>',
    adjuntar: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    emoji: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
    micro: '<svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
    enviar: '<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>',
    wa: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2z"/></svg>',
  };

  // Negritas tipo WhatsApp (*texto*) sobre texto ya escapado
  const formato = (txt) => esc(txt).replace(/\*([^*\n]+)\*/g, "<b>$1</b>");

  function avatar(c) {
    return `<div class="wb-av" style="background:${colorDe(c.nombre)}">${esc(iniciales(c.nombre))}<span class="wa">${ICO.wa}</span></div>`;
  }

  function htmlLista() {
    const q = st.busqueda.trim().toLowerCase();
    const lista = chats
      .filter((c) => !q || (c.nombre + " " + c.tel + " " + c.mensajes.map((m) => m.texto).join(" ")).toLowerCase().includes(q))
      .filter((c) => st.filtro !== "noleidos" || c.noLeidos > 0)
      .sort((a, b) => new Date(ultimo(b).at) - new Date(ultimo(a).at));
    if (st.cargando) return `<div class="wb-vacio">Cargando chats…</div>`;
    if (st.sinNumero) return `<div class="wb-vacio">No tienes ningún número de WhatsApp conectado.</div>`;
    if (!lista.length) return !chats.length ? `<div class="wb-vacio">Aún no hay conversaciones.<br>Cuando un cliente escriba a tu número de WhatsApp aparecerá aquí.</div>` : `<div class="wb-vacio">No hay chats que coincidan.</div>`;
    return lista.map((c) => {
      const u = ultimo(c);
      const quien = u.de === "cliente" ? "Cliente" : u.de === "bot" ? "Bot" : "Agente";
      return `
        <div class="wb-item ${c.id === st.activo ? "activo" : ""}" data-chat="${c.id}">
          ${avatar(c)}
          <div class="wb-item-cuerpo">
            <div class="wb-fila"><span class="wb-nombre">${esc(c.nombre)}</span><span class="wb-hora">${c.noLeidos ? `<span class="wb-badge">${c.noLeidos}</span>` : ""}${hora(u.at)}</span></div>
            <div class="wb-fila"><span class="wb-prev ${c.noLeidos ? "nuevo" : ""}">${esc(u.texto.split("\n")[0])}</span></div>
            <div class="wb-meta">
              <span class="wb-tienda">${esc(c.tienda)}</span>
              ${c.etiqueta ? `<span class="wb-tag ${c.etiqueta === "incidencia" ? "incidencia" : ""}">${esc(c.etiqueta)}</span>` : ""}
              ${c.estadoBot === "pausado" ? `<span class="wb-tag" style="background:#fef3c7;color:#92400e">bot en pausa</span>` : ""}
              <span style="margin-left:auto">${quien}${u.de !== "cliente" ? ' <span style="color:#0ea5e9">✓✓</span>' : ""}</span>
            </div>
          </div>
        </div>`;
    }).join("");
  }

  function htmlMensajes(c) {
    let html = `<div class="wb-dia">Hoy</div>`;
    for (const m of c.mensajes) {
      const lado = m.de === "cliente" ? "in" : "out";
      const extra = m.tipo === "nota" ? " nota" : "";
      const cita = m.cita ? `<div class="wb-cita"><b>${esc(c.nombre)}</b>${esc(m.cita)}</div>` : "";
      const botones = m.botones?.length ? `<div class="wb-botones">${m.botones.map((b) => `<span>${esc(b)}</span>`).join("")}</div>` : "";
      const TICK = { enviado: '<span style="color:#9ca3af">✓</span>', sent: '<span style="color:#9ca3af">✓</span>', delivered: '<span style="color:#9ca3af">✓✓</span>', read: '<span class="vist">✓✓</span>', failed: '<span class="wb-err" tabindex="0" data-tip="' + esc(motivoError(m.error)) + '">⚠️ No entregado</span>' };
      const pie = lado === "in"
        ? `<span>${hora(m.at)}</span>`
        : `<span>${hora(m.at)} · ${esc(m.tipo === "nota" ? "Nota interna de " + (m.por || "Admin") : m.por || "Admin")}</span>${m.tipo === "nota" ? "" : (m.envio ? (TICK[m.envio] || "") : `<span class="vist">✓✓</span>`)}`;
      html += `<div class="wb-msg ${lado}${extra}"><div class="wb-burbuja">${cita}${formato(m.texto)}${botones}</div><div class="wb-pie">${pie}</div></div>`;
    }
    return html;
  }

  function htmlConversacion(c) {
    if (!c && st.cargando) return `<div class="wb-vacio">Cargando…</div>`;
    if (!c && st.sinNumero) return `<div class="wb-vacio" style="flex-direction:column;gap:12px">🔌 Conecta tu número de WhatsApp para ver aquí tus conversaciones.<button onclick="abrirWhatbot('integraciones')" style="border:none;background:#22c55e;color:#fff;font:inherit;font-weight:700;padding:10px 18px;border-radius:10px;cursor:pointer">Ir a Integraciones</button></div>`;
    if (!c) return !chats.length ? `<div class="wb-vacio">💬 Tu número ya está conectado. Los mensajes que te escriban aparecerán aquí en unos segundos.</div>` : `<div class="wb-vacio">Elige un chat de la lista.</div>`;
    const nota = st.modo === "nota";
    return `
      <div class="wb-cab">
        ${avatar(c)}
        <div style="min-width:0"><div class="wb-cab-nombre">${esc(c.nombre)}</div><div class="wb-cab-tel">${esc(c.tel)} · ${esc(c.tienda)}</div></div>
        <div class="wb-cab-acc">
          <button class="wb-ibtn" title="Buscar en el chat">${ICO.buscar}</button>
          <button class="wb-ibtn" title="Llamar" onclick="window.open('tel:${esc(c.tel.replace(/\s/g, ""))}')">${ICO.tel}</button>
          <button class="wb-ibtn" title="Más opciones">${ICO.mas}</button>
        </div>
      </div>
      <div class="wb-info">
        <div><small>Cliente desde</small><b>${fecha(c.desde)}</b></div>
        <div><small>Última vez</small><b><span class="wb-verde">●</span> ${fecha(c.ultimaVez)}</b></div>
        <div><small>Idioma</small><b>${esc(c.idioma)}</b></div>
        <div><small>País</small><b>${esc(c.pais)}</b></div>
        <div><small>Zona horaria</small><b>${esc(c.zona)}</b></div>
      </div>
      <div class="wb-msgs" id="wb-msgs">${htmlMensajes(c)}</div>
      <div class="wb-composer">
        ${st.real && !nota && !ventanaAbierta(c) ? `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 0 8px;padding:9px 12px;border-radius:10px;background:#fef3c7;color:#92400e;font-size:12.5px;line-height:1.45">
          <span style="flex:1;min-width:200px">⏰ Han pasado más de 24 h desde el último mensaje del cliente: Meta solo deja escribirle con un <b>template aprobado</b>.</span>
          <button id="wb-tpl2" style="height:32px;padding:0 13px;border:none;border-radius:8px;background:#0ea5e9;color:#fff;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer">📄 Enviar template</button></div>` : ""}
        <div class="wb-tabs">
          <button class="wb-tab ${!nota ? "activo" : ""}" data-modo="responder">Responder</button>
          <button class="wb-tab nota ${nota ? "activo" : ""}" data-modo="nota">Nota interna</button>
        </div>
        <div class="wb-escribir ${nota ? "nota" : ""}">
          <button class="wb-mini" title="Adjuntar">${ICO.adjuntar}</button>
          ${nota ? "" : '<button class="wb-mini" id="wb-tpl" title="Enviar un template" style="font-size:15px">📄</button>'}
          <textarea id="wb-texto" rows="1" placeholder="${nota ? "Escribe una nota interna (el cliente no la ve)…" : "Escribe un mensaje… (Enter para enviar, Mayús+Enter salto de línea)"}"></textarea>
          <button class="wb-mini" title="Emoji">${ICO.emoji}</button>
          <button class="wb-mini" title="Nota de voz">${ICO.micro}</button>
          <button class="wb-enviar" id="wb-enviar" title="Enviar">${ICO.enviar}</button>
        </div>
      </div>`;
  }

  function htmlAcciones(c) {
    if (!c) return "";
    const pausado = c.estadoBot === "pausado";
    return `
      <div class="wb-acc-tit">Acciones del chat</div>
      <div class="wb-caja">
        <h4>Acciones rápidas</h4>
        <div class="wb-rapidas">
          <button class="wb-rapida ${pausado ? "on" : ""}" data-accion="bot"><i>${pausado ? "▶️" : "⏸️"}</i>${pausado ? "Reanudar bot" : "Pausar bot"}</button>
          <button class="wb-rapida" data-accion="prog"><i>🗓️</i>Programar</button>
          <button class="wb-rapida" data-accion="nota"><i>📝</i>Notas</button>
          <button class="wb-rapida" data-accion="media"><i>🖼️</i>Multimedia</button>
        </div>
      </div>
      <div class="wb-caja">
        <h4>Pedido en ProfitCOD</h4>
        <div class="wb-datos">
          <div class="wb-dato"><span>Tienda</span><b>${esc(c.tienda)}</b></div>
          <div class="wb-dato"><span>Pedido</span><b>— (se enlazará por teléfono)</b></div>
          <div class="wb-dato"><span>Estado</span><b>—</b></div>
          <div class="wb-dato"><span>Importe</span><b>—</b></div>
        </div>
      </div>
      <div class="wb-caja">
        <h4>Datos del cliente</h4>
        <div class="wb-datos">
          <div class="wb-dato"><span>Teléfono</span><b>${esc(c.tel)}</b></div>
          <div class="wb-dato"><span>Email</span><b>${c.email ? esc(c.email) : "Sin email"}</b></div>
          <div class="wb-dato"><span>Última vez</span><b>${fecha(c.ultimaVez)}</b></div>
          <div class="wb-dato"><span>Bot</span><b>${pausado ? "En pausa" : "Activo"}</b></div>
          <div class="wb-dato" style="align-items:center"><span>Ventana 24 h</span>${htmlVentana(c)}</div>
          <div class="wb-dato"><span>Etiqueta</span><b>${c.etiqueta ? esc(c.etiqueta) : "—"}</b></div>
        </div>
      </div>
      <div class="wb-caja">
        <h4>Automatizaciones</h4>
        <div class="wb-datos"><div style="font-size:12px;color:#6b7280">Aquí verás los flujos activos de este cliente (confirmación, envío, incidencias…).</div></div>
      </div>
`;
  }

  // ---------------- Render y eventos ----------------
  let raiz = null;

  function pintar(soloLista) {
    if (!raiz || !document.body.contains(raiz)) return;
    raiz.querySelector(".wb-items").innerHTML = htmlLista();
    if (soloLista) return;
    const c = chatActivo();
    raiz.querySelector(".wb-conv").innerHTML = htmlConversacion(c);
    raiz.querySelector(".wb-acc").innerHTML = htmlAcciones(c);
    const m = raiz.querySelector("#wb-msgs");
    if (m) m.scrollTop = m.scrollHeight;
  }

  async function enviar() {
    const ta = raiz.querySelector("#wb-texto");
    const txt = (ta?.value || "").trim();
    if (!txt) return;
    const c = chatActivo();
    if (!c) return;
    if (st.real && st.modo !== "nota") {
      // Un solo envio a la vez: la caja se vacia al momento y no se puede repetir con Enter
      if (st.enviando) return;
      st.enviando = true;
      const btn = raiz.querySelector("#wb-enviar");
      if (btn) { btn.disabled = true; btn.style.opacity = ".6"; }
      ta.value = "";
      ta.style.height = "auto";
      const uid = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      try {
        await api("/chats/" + c.id + "/enviar", { method: "POST", body: JSON.stringify({ texto: txt, uid }) });
        await cargarMensajes(c);
        await cargarChats();
        refrescarSuave();
      } catch (e) {
        if (!ta.value) ta.value = txt; // devolver el texto para no perderlo
        if (typeof showToast === "function") showToast("No se pudo enviar", e.message, "#dc2626"); else alert(e.message);
      } finally {
        st.enviando = false;
        const b2 = raiz.querySelector("#wb-enviar");
        if (b2) { b2.disabled = false; b2.style.opacity = ""; }
        raiz.querySelector("#wb-texto")?.focus();
      }
      return;
    }
    if (st.real) (notasLocales[c.id] = notasLocales[c.id] || []).push({ de: "agente", tipo: "nota", texto: txt, at: new Date().toISOString(), por: currentUserNombre() });
    else c.mensajes.push({ de: "agente", tipo: st.modo === "nota" ? "nota" : undefined, texto: txt, at: new Date().toISOString(), por: currentUserNombre() });
    if (st.real) c.mensajes.push(notasLocales[c.id][notasLocales[c.id].length - 1]);
    pintar();
    raiz.querySelector("#wb-texto")?.focus();
  }

  // ---------------- Enviar template dentro de un chat (sirve pasadas las 24 h) ----------------
  async function abrirEnviarTemplate(c) {
    if (!c) return;
    const aviso = (t, m, err) => (typeof showToast === "function" ? showToast(t, m, err ? "#dc2626" : "#22c55e") : alert(m));
    document.getElementById("wb-tpl-modal")?.remove();
    const ov = document.createElement("div");
    ov.id = "wb-tpl-modal";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px";
    document.body.appendChild(ov);
    let lista = null, error = "", elegido = null, valores = {};
    const varsDe = (t) => [...new Set([...(((t.components || []).find((x) => x.type === "BODY") || {}).text || "").matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]))];
    const NOMBRES = { nombre: "Nombre del cliente", pedido: "Número de pedido", total: "Total del pedido", productos: "Productos", direccion: "Dirección", ciudad: "Ciudad", cp: "Código postal", telefono: "Teléfono", seguimiento: "Nº de seguimiento", tienda: "Nombre de la tienda" };
    const cuerpoDe = (t) => (((t.components || []).find((x) => x.type === "BODY") || {}).text || "");
    const pintarM = () => {
      const fila = (t) => `<button data-t="${esc(t.id)}" style="display:block;width:100%;text-align:left;padding:9px 12px;margin-bottom:6px;border:1.5px solid ${elegido === t ? "#0ea5e9" : "#e5e7eb"};background:${elegido === t ? "#f0f9ff" : "#fff"};border-radius:10px;font:inherit;cursor:pointer">
        <b style="font-size:13px">${esc(t.name)}</b> <small style="color:#6b7280">${esc(t.language)}</small>
        <span style="display:block;font-size:12px;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(cuerpoDe(t).slice(0, 110))}</span></button>`;
      const vars = elegido ? varsDe(elegido) : [];
      const previa = elegido ? esc(cuerpoDe(elegido)).replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (m, v) => `<b style="background:#e0f2fe;color:#0369a1;border-radius:4px;padding:0 3px">${esc(valores[v] || "{{" + v + "}}")}</b>`) : "";
      ov.innerHTML = `<div style="background:#fff;color:#1f2937;border-radius:16px;width:100%;max-width:640px;max-height:92vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.3)">
        <div style="padding:16px 20px;border-bottom:1px solid #e5e7eb;display:flex;align-items:center;justify-content:space-between">
          <b style="font-size:16px">📄 Enviar template a ${esc(c.nombre)}</b>
          <button data-cerrar style="border:none;background:none;font-size:22px;cursor:pointer;color:#6b7280;line-height:1">×</button></div>
        <div style="padding:16px 20px;overflow-y:auto;display:flex;flex-direction:column;gap:12px;font-size:13.5px">
          ${lista === null ? '<div style="padding:30px;text-align:center;color:#6b7280">Cargando templates aprobados…</div>' : error ? `<div style="color:#dc2626">${esc(error)}</div>` :
          !lista.length ? '<div style="padding:20px;text-align:center;color:#6b7280">No tienes ningún template respuesta aprobado para este número. Créalos en <b>Automatizaciones → Templates respuestas</b>.</div>' : `
          <div><div style="font-weight:800;margin-bottom:6px">🗂️ Templates respuestas</div>${lista.map(fila).join("")}</div>
          ${elegido ? `<div style="border-top:1px solid #e5e7eb;padding-top:12px;display:flex;flex-direction:column;gap:10px">
            ${vars.length ? `<b>Rellena los datos</b>${vars.map((v) => `<label style="display:flex;flex-direction:column;gap:4px;font-weight:600">${esc(NOMBRES[v] || "Variable {{" + v + "}}")}
              <input data-v="${esc(v)}" value="${esc(valores[v] || "")}" style="height:38px;border:1px solid #d1d5db;border-radius:9px;padding:0 12px;font:inherit;font-weight:500"></label>`).join("")}` : ""}
            <div style="background:#e5ddd5;border-radius:12px;padding:12px"><div id="wb-tpl-previa" style="background:#fff;border-radius:0 10px 10px 10px;padding:9px 11px;white-space:pre-wrap;max-width:420px;font-size:13.5px">${previa}</div></div>
          </div>` : ""}`}
        </div>
        <div style="padding:14px 20px;border-top:1px solid #e5e7eb;display:flex;justify-content:flex-end;gap:10px">
          <button data-cerrar style="height:40px;padding:0 16px;border:1px solid #d1d5db;background:#fff;border-radius:10px;font:inherit;font-weight:700;cursor:pointer">Cancelar</button>
          <button id="wb-tpl-enviar" ${elegido ? "" : "disabled"} style="height:40px;padding:0 18px;border:none;background:#0ea5e9;color:#fff;border-radius:10px;font:inherit;font-weight:800;cursor:pointer;opacity:${elegido ? 1 : .5}">📤 Enviar</button>
        </div></div>`;
    };
    pintarM();
    try {
      const r = await api("/templates");
      lista = (r.templates || []).filter((t) => t.status === "APPROVED" && t.tipo === "respuesta" && (!c._con || t.conexion_id === c._con));
    } catch (e) { error = e.message; lista = []; }
    pintarM();
    ov.addEventListener("input", (e) => {
      const v = e.target.dataset.v;
      if (!v) return;
      valores[v] = e.target.value;
      const p = ov.querySelector("#wb-tpl-previa");
      if (p) p.innerHTML = esc(cuerpoDe(elegido)).replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (m, k) => `<b style="background:#e0f2fe;color:#0369a1;border-radius:4px;padding:0 3px">${esc(valores[k] || "{{" + k + "}}")}</b>`);
    });
    ov.addEventListener("click", async (e) => {
      if (e.target === ov || e.target.closest("[data-cerrar]")) { ov.remove(); return; }
      const t = e.target.closest("[data-t]");
      if (t) {
        elegido = lista.find((x) => String(x.id) === t.dataset.t);
        valores = {};
        if (varsDe(elegido).includes("nombre") && !/^\+?\d[\d\s]*$/.test(c.nombre)) valores.nombre = c.nombre;
        pintarM();
        return;
      }
      const btn = e.target.closest("#wb-tpl-enviar");
      if (!btn || !elegido) return;
      const falta = varsDe(elegido).filter((v) => !String(valores[v] || "").trim());
      if (falta.length) return aviso("Faltan datos", "Rellena: " + falta.map((v) => NOMBRES[v] || v).join(", "), true);
      btn.disabled = true; btn.textContent = "Enviando…";
      try {
        await api("/chats/" + c.id + "/template", { method: "POST", body: JSON.stringify({ nombre: elegido.name, idioma: elegido.language, valores }) });
        ov.remove();
        aviso("Enviado", "Template enviado. Cuando el cliente conteste, podrás escribirle libremente.");
        await cargarMensajes(c); await cargarChats(); refrescarSuave();
      } catch (er) { btn.disabled = false; btn.textContent = "📤 Enviar"; aviso("No se pudo enviar", er.message, true); }
    });
  }

  // ---------------- Nuevo chat (primer mensaje con template) ----------------
  async function abrirNuevoChat() {
    document.getElementById("wb-nuevo-modal")?.remove();
    const ov = document.createElement("div");
    ov.id = "wb-nuevo-modal";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px";
    ov.innerHTML = `
      <div style="background:#fff;color:#1f2937;border-radius:16px;width:100%;max-width:520px;box-shadow:0 20px 60px rgba(0,0,0,.3);overflow:hidden">
        <div style="padding:16px 20px;border-bottom:1px solid #e5e7eb;display:flex;align-items:center;justify-content:space-between">
          <b style="font-size:16px">💬 Nuevo chat</b>
          <button data-cerrar style="border:none;background:none;font-size:22px;cursor:pointer;color:#6b7280;line-height:1">×</button>
        </div>
        <div style="padding:18px 20px;display:flex;flex-direction:column;gap:14px;font-size:13.5px">
          <div style="background:#f0f9ff;border:1px solid #bae6fd;border-radius:10px;padding:10px 12px;color:#0c4a6e;line-height:1.5;font-size:12.5px">
            ℹ️ Meta obliga a que el <b>primer mensaje</b> a alguien que no te ha escrito (o que lleva más de 24 h sin escribirte) sea un <b>template aprobado</b>. Cuando el cliente responda, podrás escribirle libremente durante 24 h.
          </div>
          <label style="display:flex;flex-direction:column;gap:6px;font-weight:700">Número del cliente (con prefijo del país)
            <input id="wbn-tel" placeholder="+34 600 000 000" value="+34 " style="height:40px;border:1px solid #d1d5db;border-radius:9px;padding:0 12px;font:inherit;font-weight:500">
          </label>
          <label style="display:flex;flex-direction:column;gap:6px;font-weight:700">Template
            <select id="wbn-pl" style="height:40px;border:1px solid #d1d5db;border-radius:9px;padding:0 10px;font:inherit;font-weight:500"><option>Cargando templates…</option></select>
          </label>
          <div id="wbn-prev" style="background:#e0f2fe;border:1px solid #bae6fd;border-radius:12px;padding:10px 12px;white-space:pre-wrap;line-height:1.5;min-height:44px;color:#374151"></div>
        </div>
        <div style="padding:14px 20px;border-top:1px solid #e5e7eb;display:flex;justify-content:flex-end;gap:10px">
          <button data-cerrar style="height:40px;padding:0 16px;border:1px solid #d1d5db;background:#fff;border-radius:10px;font:inherit;font-weight:700;cursor:pointer">Cancelar</button>
          <button id="wbn-enviar" disabled style="height:40px;padding:0 18px;border:none;background:#22c55e;color:#fff;border-radius:10px;font:inherit;font-weight:800;cursor:pointer;opacity:.6">Enviar template</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const cerrar = () => ov.remove();
    ov.addEventListener("click", (e) => { if (e.target === ov || e.target.closest("[data-cerrar]")) cerrar(); });
    const sel = ov.querySelector("#wbn-pl"), prev = ov.querySelector("#wbn-prev"), btn = ov.querySelector("#wbn-enviar");
    let lista = [];
    try { lista = await api("/plantillas"); } catch (e) { sel.innerHTML = "<option>No se pudieron cargar</option>"; prev.textContent = e.message; return; }
    const usables = lista.filter((t) => !t.variables);
    if (!usables.length) {
      sel.innerHTML = "<option>No hay templates aprobados sin variables</option>";
      prev.textContent = "Crea y aprueba un template en Meta (o en Automatizaciones, cuando esté listo) para poder iniciar chats.";
      return;
    }
    sel.innerHTML = usables.map((t, i) => `<option value="${i}">${esc(t.nombre)} · ${esc(t.idioma)}${t.categoria ? " · " + esc(t.categoria.toLowerCase()) : ""}</option>`).join("");
    const pintarPrev = () => { const t = usables[Number(sel.value)]; prev.innerHTML = t ? formato(t.texto || "(template sin texto)") : ""; };
    sel.onchange = pintarPrev; pintarPrev();
    btn.disabled = false; btn.style.opacity = "";
    btn.onclick = async () => {
      const t = usables[Number(sel.value)];
      const tel = ov.querySelector("#wbn-tel").value;
      btn.disabled = true; btn.textContent = "Enviando…";
      try {
        const r = await api("/nuevo-chat", { method: "POST", body: JSON.stringify({ conexion_id: t.conexion_id, telefono: tel, plantilla: t.nombre, idioma: t.idioma, texto: t.texto }) });
        cerrar();
        st.sinNumero = false; st.cargando = false;
        await cargarChats();
        st.activo = r.contacto_id;
        await cargarMensajes(chatActivo());
        pintar();
        if (typeof showToast === "function") showToast("Template enviado", "Cuando el cliente responda podrás escribirle libremente.", "#22c55e");
      } catch (e) {
        btn.disabled = false; btn.textContent = "Enviar template";
        if (typeof showToast === "function") showToast("No se pudo enviar", e.message, "#dc2626"); else alert(e.message);
      }
    };
  }

  function currentUserNombre() {
    try { return (typeof currentUser !== "undefined" && (currentUser?.name || currentUser?.email)) || "Admin"; } catch { return "Admin"; }
  }

  // sub: id de un chat para abrirlo directamente (buscador de la barra superior)
  window.wbRenderChat = function (box, sub) {
    estilos();
    box.className = "card";
    box.style.padding = "0";
    box.style.border = "none";
    box.style.background = "transparent";
    box.innerHTML = `
      <div class="wb-chat">
        <div class="wb-col wb-lista">
          <div class="wb-lista-top">
            <div class="wb-tit">Chats <span>WhatsApp</span></div>
            <div class="wb-buscar">
              <input id="wb-buscar" placeholder="Buscar por nombre, teléfono o mensaje…" value="${esc(st.busqueda)}">
              <button class="wb-ibtn lleno" title="Filtrar">${ICO.filtro}</button>
              <button class="wb-ibtn" id="wb-refrescar" title="Actualizar">${ICO.refrescar}</button>
              <button class="wb-ibtn lleno" id="wb-nuevo" title="Nuevo chat" style="background:#22c55e;border-color:#22c55e">${ICO.adjuntar}</button>
            </div>
            <div class="wb-filtros">
              <button class="wb-filtro ${st.filtro === "todos" ? "activo" : ""}" data-filtro="todos">Todos</button>
              <button class="wb-filtro ${st.filtro === "noleidos" ? "activo" : ""}" data-filtro="noleidos">No leídos</button>
            </div>
          </div>
          <div class="wb-items"></div>
        </div>
        <div class="wb-col wb-conv"></div>
        <div class="wb-col wb-acc"></div>
      </div>`;
    raiz = box.querySelector(".wb-chat");

    raiz.addEventListener("click", (e) => {
      const item = e.target.closest("[data-chat]");
      if (item) {
        st.activo = Number(item.dataset.chat);
        chatActivo().noLeidos = 0;
        pintar();
        if (st.real) cargarMensajes(chatActivo()).then(() => pintar()).catch(() => {});
        return;
      }
      const f = e.target.closest("[data-filtro]");
      if (f) {
        st.filtro = f.dataset.filtro;
        raiz.querySelectorAll(".wb-filtro").forEach((b) => b.classList.toggle("activo", b === f));
        pintar(true);
        return;
      }
      const modo = e.target.closest("[data-modo]");
      if (modo) {
        const txt = raiz.querySelector("#wb-texto")?.value || "";
        st.modo = modo.dataset.modo;
        pintar();
        const ta = raiz.querySelector("#wb-texto");
        if (ta) { ta.value = txt; ta.focus(); }
        return;
      }
      if (e.target.closest("#wb-enviar")) { enviar(); return; }
      if (e.target.closest("#wb-nuevo")) { abrirNuevoChat(); return; }
      if (e.target.closest("#wb-tpl,#wb-tpl2")) { abrirEnviarTemplate(chatActivo()); return; }
      if (e.target.closest("#wb-refrescar")) {
        if (st.real) cargarChats().then(() => cargarMensajes(chatActivo())).then(() => pintar()).catch(() => {});
        else pintar();
        return;
      }
      const acc = e.target.closest("[data-accion]");
      if (acc) {
        const c = chatActivo();
        if (acc.dataset.accion === "bot") {
          const pausar = c.estadoBot !== "pausado";
          c.estadoBot = pausar ? "pausado" : "activo"; pintar();
          api("/chats/" + c.id + "/bot", { method: "POST", body: JSON.stringify({ pausado: pausar }) })
            .then(() => { if (typeof showToast === "function") showToast(pausar ? "Bot pausado" : "Bot activo", pausar ? "Este cliente no recibirá respuestas automáticas." : "Las respuestas automáticas vuelven a funcionar con este cliente.", "#0ea5e9"); })
            .catch(() => { c.estadoBot = pausar ? "activo" : "pausado"; pintar(); });
        }
        else if (acc.dataset.accion === "nota") { st.modo = "nota"; pintar(); raiz.querySelector("#wb-texto")?.focus(); }
        else if (typeof showToast === "function") showToast("Próximamente", "Esta acción estará disponible al conectar WhatsApp", "#0ea5e9");
      }
    });

    raiz.addEventListener("input", (e) => {
      if (e.target.id === "wb-buscar") { st.busqueda = e.target.value; pintar(true); }
      if (e.target.id === "wb-texto") {
        e.target.style.height = "auto";
        e.target.style.height = Math.min(e.target.scrollHeight, 140) + "px";
      }
    });

    raiz.addEventListener("keydown", (e) => {
      if (e.target.id === "wb-texto" && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); enviar(); }
    });

    st.cargando = true; st.sinNumero = false; chats = []; st.activo = sub ? Number(sub) : null;
    pintar();
    api("/conexiones").then(async (cons) => {
      st.cargando = false;
      if (!cons.length) { st.sinNumero = true; pintar(); return; }
      await cargarChats();
      if (chatActivo()) await cargarMensajes(chatActivo());
      pintar();
      arrancarSondeo();
    }).catch(() => { st.cargando = false; st.sinNumero = true; pintar(); });
  };
})();

// =====================================================================
// WHATBOT — Integraciones (conectar numero de WhatsApp Business)
// De momento interfaz: la conexion real se hara con el "registro
// insertado" de Meta (Embedded Signup) cuando la app tenga WhatsApp.
// =====================================================================
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const WA = '<svg viewBox="0 0 32 32"><path fill="currentColor" d="M16 3C8.8 3 3 8.7 3 15.8c0 2.5.7 4.9 2 6.9L3 29l6.5-2c2 1.1 4.2 1.6 6.5 1.6 7.2 0 13-5.7 13-12.8S23.2 3 16 3zm0 23.4c-2.1 0-4.1-.6-5.8-1.6l-.4-.2-3.9 1.2 1.2-3.7-.3-.4c-1.2-1.8-1.8-3.8-1.8-5.9C5 9.9 9.9 5.2 16 5.2S27 9.9 27 15.8s-4.9 10.6-11 10.6zm6-7.9c-.3-.2-2-1-2.3-1.1-.3-.1-.5-.2-.8.2-.2.3-.9 1.1-1.1 1.3-.2.2-.4.2-.7.1-.3-.2-1.4-.5-2.7-1.7-1-.9-1.7-2-1.9-2.3-.2-.3 0-.5.1-.7l.5-.6c.2-.2.2-.3.3-.6.1-.2 0-.4 0-.6l-1.1-2.5c-.3-.7-.6-.6-.8-.6h-.7c-.2 0-.6.1-.9.4-.3.3-1.2 1.1-1.2 2.8s1.2 3.2 1.4 3.5c.2.2 2.4 3.7 5.8 5.1.8.4 1.4.6 1.9.7.8.3 1.5.2 2.1.1.6-.1 2-.8 2.2-1.6.3-.8.3-1.4.2-1.6-.1-.1-.3-.2-.6-.4z"/></svg>';

  // Numeros conectados (servidor)
  let numeros = [];
  const API = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot";
  const cab = () => ({ "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) });
  async function api(ruta, opts = {}) {
    const r = await fetch(API + ruta, { ...opts, headers: cab() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const CALIDAD = { GREEN: "Alta", YELLOW: "Media", RED: "Baja", UNKNOWN: "Sin datos" };
  const NOMBRE_ESTADO = { APPROVED: "Aprobado", AVAILABLE_WITHOUT_REVIEW: "Disponible", PENDING_REVIEW: "En revisión", DECLINED: "Rechazado", EXPIRED: "Caducado", NONE: "—" };
  const aFila = (n) => ({ id: n.id, nombre: n.nombre || "WhatsApp Business", numero: n.numero || "—", conectado: n.created_at, estado: n.estado,
    nombreVerif: NOMBRE_ESTADO[n.nombre_estado] || n.nombre_estado || "—", calidad: CALIDAD[n.calidad] || n.calidad || "Sin datos",
    coexistencia: n.coexistencia, error: n.last_error });

  // ---------- Registro insertado de Meta (Embedded Signup) ----------
  let cfg = null;
  function cargarSdk(appId, version) {
    return new Promise((ok, ko) => {
      if (window.FB) { try { window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version }); } catch {} return ok(); }
      window.fbAsyncInit = () => { window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version }); ok(); };
      const s = document.createElement("script");
      s.src = "https://connect.facebook.net/es_ES/sdk.js";
      s.async = true; s.defer = true; s.crossOrigin = "anonymous";
      s.onerror = () => ko(new Error("No se pudo cargar Facebook (¿bloqueador de anuncios?)"));
      document.body.appendChild(s);
    });
  }
  let sesion = null; // datos que manda la ventana de Meta (waba_id, phone_number_id)
  window.addEventListener("message", (ev) => {
    let host = "";
    try { host = new URL(ev.origin).hostname; } catch { return; }
    if (!/(^|\.)facebook\.com$/.test(host)) return;
    let d; try { d = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data; } catch { return; }
    if (!d || d.type !== "WA_EMBEDDED_SIGNUP") return;
    if (/^FINISH/.test(d.event || "")) sesion = { ...(d.data || {}), evento: d.event };
    else if (d.event === "CANCEL") sesion = { cancelado: true, paso: d.data?.current_step, error: d.data?.error_message };
    else if (d.event === "ERROR") sesion = { cancelado: true, error: d.data?.error_message };
  });
  // Aviso de "conectando" en la tabla y en el boton mientras Meta y ProfitCOD terminan
  function cargando(box, texto) {
    const btn = box.querySelector("#wbi-conectar");
    if (btn) { btn.disabled = !!texto; btn.style.opacity = texto ? ".7" : ""; btn.querySelector("span").textContent = texto ? "Conectando…" : "Conectar WhatsApp →"; }
    if (!texto) return;
    const t = box.querySelector("#wbi-tabla");
    if (t) t.innerHTML = `<div class="wbi-vacio" style="display:flex;flex-direction:column;align-items:center;gap:12px"><div style="width:34px;height:34px;border:3px solid #bbf7d0;border-top-color:#22c55e;border-radius:50%;animation:wbiGiro .8s linear infinite"></div><b style="color:#15803d">${texto}</b><span>No cierres esta página. Puede tardar hasta un minuto.</span></div>`;
  }

  async function conectarWhatsApp(box, coexistencia) {
    try {
      cfg = cfg || await api("/config");
      if (!cfg.configurado) throw new Error("Faltan META_APP_ID / META_APP_SECRET en el servidor");
      await cargarSdk(cfg.app_id, cfg.version);
    } catch (e) { return aviso("No se pudo abrir Meta", e.message, true); }
    sesion = null;
    window.FB.login((resp) => {
      const code = resp && resp.authResponse && resp.authResponse.code;
      if (!code) { cargando(box, null); return aviso("Conexión cancelada", "No se completó el registro en la ventana de Meta.", true); }
      cargando(box, "Recibiendo los datos de tu número desde Meta…");
      // La ventana manda los identificadores por postMessage; puede llegar un poco despues del code
      let intentos = 0;
      const esperar = async () => {
        if (!sesion && intentos++ < 20) return setTimeout(esperar, 500);
        if (!sesion || sesion.cancelado) { await refrescar(box); cargando(box, null); return aviso("Conexión incompleta", (sesion && sesion.error) || "Meta no devolvió el número elegido. Vuelve a intentarlo.", true); }
        if (!sesion.phone_number_id) { await refrescar(box); cargando(box, null); return aviso("Falta el número", "Se creó la cuenta de WhatsApp pero no se eligió un número. Vuelve a conectar y añade el número.", true); }
        cargando(box, "Registrando tu número en WhatsApp…");
        try {
          const r = await api("/conectar", { method: "POST", body: JSON.stringify({
            code, waba_id: sesion.waba_id, phone_number_id: sesion.phone_number_id,
            coexistencia: coexistencia || sesion.evento === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING" }) });
          aviso("✅ WhatsApp conectado", r.aviso ? "Conectado, con un aviso: " + r.aviso : "Tu número ya está listo en WhatBot.");
          await refrescar(box);
        } catch (e) { await refrescar(box); aviso("No se pudo conectar", e.message, true); }
        cargando(box, null);
      };
      esperar();
    }, {
      config_id: cfg.config_id,
      response_type: "code",
      override_default_response_type: true,
      extras: { setup: {}, featureType: coexistencia ? "whatsapp_business_app_onboarding" : "", sessionInfoVersion: "3" },
    });
  }
  async function refrescar(box) {
    try { numeros = (await api("/conexiones")).map(aFila); }
    catch (e) { numeros = []; }
    const t = box.querySelector("#wbi-tabla"); if (t) t.innerHTML = htmlNumeros();
    const s = box.querySelector("#wbi-wa .wbi-sec-tit span"); if (s) s.textContent = numeros.length;
  }

  function estilos() {
    if (document.getElementById("wb-int-css")) return;
    const s = document.createElement("style");
    s.id = "wb-int-css";
    s.textContent = `
      .wbi{display:flex;flex-direction:column;gap:22px}
      .wbi[hidden]{display:none}
      .wbi-tabs{display:flex;gap:6px;border-bottom:1px solid var(--border);margin-bottom:20px;flex-wrap:wrap}
      .wbi-tab{border:none;background:none;font:inherit;font-size:14px;font-weight:700;color:#6b7280;padding:10px 14px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;display:flex;align-items:center;gap:7px}
      .wbi-tab svg{width:17px;height:17px}
      .wbi-tab.on{color:#0284c7;border-bottom-color:#0ea5e9}
      .wbi-hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);border:1px solid var(--border);border-radius:18px;overflow:hidden;background:#fff}
      body.dark .wbi-hero{background:var(--card)}
      .wbi-izq{padding:34px 36px;display:flex;flex-direction:column;gap:18px;background:linear-gradient(135deg,#f0fdf4 0%,#f0f9ff 100%)}
      body.dark .wbi-izq{background:transparent}
      .wbi-cab{display:flex;gap:16px;align-items:center}
      .wbi-logo{width:64px;height:64px;border-radius:16px;background:#dcfce7;color:#16a34a;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .wbi-logo svg{width:36px;height:36px}
      .wbi-tit{font-size:24px;font-weight:800;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      .wbi-tit span{font-size:12px;font-weight:700;color:#16a34a;background:#dcfce7;border-radius:999px;padding:3px 10px}
      .wbi-sub{font-size:14.5px;color:#4b5563;line-height:1.6;max-width:560px}
      .wbi-lista{display:flex;flex-direction:column;gap:10px;margin:4px 0 0;padding:0;list-style:none}
      .wbi-lista li{display:flex;gap:10px;align-items:flex-start;font-size:14px;color:#374151}
      .wbi-lista li b{color:#111827}
      .wbi-lista i{font-style:normal;width:22px;height:22px;border-radius:50%;background:#22c55e;color:#fff;font-size:12px;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:1px}
      .wbi-der{padding:34px 36px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;border-left:1px solid var(--border)}
      .wbi-ilus{position:relative;width:150px;height:130px;display:flex;align-items:center;justify-content:center}
      .wbi-ilus::before{content:"";position:absolute;bottom:6px;width:130px;height:26px;border-radius:50%;background:#dcfce7}
      .wbi-ilus .aro{position:relative;width:96px;height:96px;border-radius:50%;background:#dcfce7;display:flex;align-items:center;justify-content:center;animation:wbiLatido 2.4s ease-in-out infinite}
      .wbi-ilus .bola{width:66px;height:66px;border-radius:50%;background:#22c55e;color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 20px rgba(34,197,94,.35)}
      .wbi-ilus .bola svg{width:36px;height:36px}
      @keyframes wbiGiro{to{transform:rotate(360deg)}}
      @keyframes wbiLatido{0%,100%{box-shadow:0 0 0 0 rgba(34,197,94,.25)}50%{box-shadow:0 0 0 14px rgba(34,197,94,0)}}
      .wbi-seguro{font-size:13px;font-weight:700;color:#16a34a;display:flex;align-items:center;gap:6px}
      .wbi-btn{width:100%;max-width:420px;height:52px;border:none;border-radius:12px;background:#22c55e;color:#fff;font:inherit;font-size:16px;font-weight:800;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;box-shadow:0 6px 16px rgba(34,197,94,.3);transition:.15s}
      .wbi-btn:hover{background:#16a34a;transform:translateY(-1px)}
      .wbi-btn svg{width:22px;height:22px}
      .wbi-nota{font-size:12px;color:#6b7280;text-align:center;max-width:380px;line-height:1.5}

      .wbi-sec-tit{font-size:16px;font-weight:800;display:flex;align-items:center;gap:8px}
      .wbi-sec-tit span{font-size:12px;font-weight:700;background:#e0f2fe;color:#0369a1;border-radius:999px;padding:2px 9px}
      .wbi-tabla{border:1px solid var(--border);border-radius:14px;overflow:hidden;background:#fff}
      body.dark .wbi-tabla{background:var(--card)}
      .wbi-fila{display:grid;grid-template-columns:minmax(220px,2fr) minmax(120px,1fr) minmax(150px,1.2fr) minmax(140px,1fr) 250px;align-items:center;gap:16px;padding:16px 20px;border-top:1px solid var(--border)}
      .wbi-fila.cab{border-top:none;background:#f8fbfe;padding:10px 20px;font-size:11.5px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:.4px}
      body.dark .wbi-fila.cab{background:transparent}
      .wbi-neg{display:flex;gap:12px;align-items:center;min-width:0}
      .wbi-neg .ico{width:42px;height:42px;border-radius:50%;background:#22c55e;color:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .wbi-neg .ico svg{width:24px;height:24px}
      .wbi-neg b{display:block;font-size:14px}
      .wbi-neg small{display:block;font-size:12px;color:#6b7280;line-height:1.4}
      .wbi-est{font-size:13px;font-weight:700;display:flex;flex-direction:column;gap:2px}
      .wbi-est .p{display:flex;align-items:center;gap:6px}
      .wbi-est .p::before{content:"";width:8px;height:8px;border-radius:50%;background:#22c55e}
      .wbi-est.off .p::before{background:#ef4444}
      .wbi-est small{font-size:11.5px;font-weight:500;color:#6b7280}
      .wbi-num{font-size:13.5px;font-weight:700}
      .wbi-num small{display:block;font-size:11.5px;font-weight:500;color:#6b7280}
      .wbi-fecha{font-size:13px;font-weight:600}
      .wbi-acc{display:flex;gap:8px;justify-content:flex-end}
      .wbi-a{height:34px;padding:0 13px;border-radius:9px;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;display:flex;align-items:center;gap:6px;background:#fff}
      .wbi-a.ges{border:1px solid #bae6fd;color:#0284c7}
      .wbi-a.ges:hover{background:#f0f9ff}
      .wbi-a.des{border:1px solid #fecaca;color:#dc2626}
      .wbi-a.des:hover{background:#fef2f2}
      .wbi-ej{font-size:10.5px;font-weight:800;background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;border-radius:6px;padding:1px 6px;margin-left:6px;vertical-align:middle}
      .wbi-vacio{padding:34px 20px;text-align:center;color:#6b7280;font-size:13.5px}
      @media (max-width:1100px){.wbi-hero{grid-template-columns:1fr}.wbi-der{border-left:none;border-top:1px solid var(--border)}.wbi-fila{grid-template-columns:1fr 1fr}.wbi-fila.cab{display:none}.wbi-acc{justify-content:flex-start}}
    `;
    document.head.appendChild(s);
  }

  const fechaLarga = (d) => new Date(d).toLocaleString("es-ES", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

  function htmlNumeros() {
    if (!numeros.length) return `<div class="wbi-vacio">Aún no has conectado ningún número. Pulsa <b>Conectar WhatsApp</b> para empezar.</div>`;
    return `
      <div class="wbi-fila cab"><div>Negocio</div><div>Estado</div><div>Número</div><div>Conectado</div><div style="text-align:right">Acciones</div></div>
      ${numeros.map((n) => `
        <div class="wbi-fila">
          <div class="wbi-neg"><div class="ico">${WA}</div><div style="min-width:0"><b>${esc(n.nombre)}</b><small>WhatsApp Business · ${n.coexistencia ? "App + API" : "Cloud API"}</small>${n.error ? `<small style="color:#dc2626">⚠️ ${esc(n.error)}</small>` : ""}</div></div>
          <div class="wbi-est ${n.estado === "activo" ? "" : "off"}"><span class="p">${n.estado === "activo" ? "Activo" : "Desconectado"}</span><small>Nombre: ${esc(n.nombreVerif)}</small></div>
          <div class="wbi-num">${esc(n.numero)}<small>Calidad: ${esc(n.calidad)}</small></div>
          <div class="wbi-fecha">${fechaLarga(n.conectado)}</div>
          <div class="wbi-acc">
            <button class="wbi-a ges" data-gestionar="${n.id}">↻ Actualizar</button>
            <button class="wbi-a des" data-desconectar="${n.id}">✕ Desconectar</button>
          </div>
        </div>`).join("")}`;
  }

  const aviso = (t, m, error) => (typeof showToast === "function" ? showToast(t, m, error ? "#dc2626" : "#0ea5e9") : alert(m));

  // sub = "shopify": abre directamente la pestaña de tiendas (p. ej. al volver de conectar una)
  window.wbRenderIntegraciones = function (box, sub) {
    estilos();
    box.className = "card";
    box.style.padding = "0";
    box.style.border = "none";
    box.style.background = "transparent";
    box.innerHTML = `
      <div class="wbi-tabs">
        <button class="wbi-tab" data-wbitab="whatsapp">${WA} WhatsApp</button>
        <button class="wbi-tab" data-wbitab="shopify"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg> Tiendas Shopify</button>
        <button class="wbi-tab" data-wbitab="meta"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M22 12a10 10 0 1 0-11.6 9.9v-7H7.9V12h2.5V9.8c0-2.5 1.5-3.9 3.8-3.9 1.1 0 2.2.2 2.2.2v2.5h-1.3c-1.2 0-1.6.8-1.6 1.6V12h2.8l-.4 2.9h-2.3v7A10 10 0 0 0 22 12z"/></svg> Facebook e Instagram</button>
      </div>
      <div id="wbi-shopify" hidden></div>
      <div id="wbi-meta" hidden></div>
      <div class="wbi" id="wbi-wa">
        <div class="wbi-hero">
          <div class="wbi-izq">
            <div class="wbi-cab">
              <div class="wbi-logo">${WA}</div>
              <div class="wbi-tit">WhatsApp Business <span>Recomendado</span></div>
            </div>
            <div class="wbi-sub">Conecta tu cuenta de WhatsApp Business para enviar mensajes, automatizar respuestas y atender a tus clientes desde ProfitCOD.</div>
            <ul class="wbi-lista">
              <li><i>✓</i><span><b>Confirmación automática</b> de pedidos contra reembolso, con botones para el cliente.</span></li>
              <li><i>✓</i><span><b>Avisos de envío y reparto</b> según el estado del pedido en MRW, CTT o Correos Express.</span></li>
              <li><i>✓</i><span><b>Bandeja de chat</b> para responder a todos tus clientes en un solo sitio.</span></li>
              <li><i>✓</i><span><b>API oficial de Meta</b>: sin riesgo de bloqueos por usar apps no oficiales.</span></li>
            </ul>
          </div>
          <div class="wbi-der">
            <div class="wbi-ilus"><div class="aro"><div class="bola">${WA}</div></div></div>
            <div class="wbi-seguro">🛡️ Conexión segura con Meta</div>
            <button class="wbi-btn" id="wbi-conectar">${WA}<span>Conectar WhatsApp →</span></button>
            <div class="wbi-nota">Se abrirá una ventana de Facebook para elegir tu portfolio y tu número de WhatsApp Business.</div>
            <button id="wbi-coex" style="border:none;background:none;color:#0284c7;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;text-decoration:underline">¿Ese número ya lo usas en la app WhatsApp Business? Conéctalo aquí</button>
          </div>
        </div>

        <div>
          <div class="wbi-sec-tit" style="margin-bottom:10px">Números conectados <span>${numeros.length}</span></div>
          <div class="wbi-tabla" id="wbi-tabla"><div class="wbi-vacio">Cargando…</div></div>
        </div>
      </div>`;
    refrescar(box);

    // Tiendas Shopify: las mismas de ProfitCOD (Integraciones > Tiendas); se conectan una sola vez para las dos apps
    const pestana = (p) => {
      box.querySelectorAll(".wbi-tab").forEach((t) => t.classList.toggle("on", t.dataset.wbitab === p));
      box.querySelector("#wbi-wa").hidden = p !== "whatsapp";
      const sh = box.querySelector("#wbi-shopify");
      sh.hidden = p !== "shopify";
      if (p === "shopify" && window.pintarTiendasShopify) window.pintarTiendasShopify(sh);
      const me = box.querySelector("#wbi-meta");
      me.hidden = p !== "meta";
      if (p === "meta" && window.wbPintarMetaSocial) window.wbPintarMetaSocial(me);
    };
    box.querySelector(".wbi-tabs").addEventListener("click", (e) => {
      const t = e.target.closest("[data-wbitab]");
      if (t) pestana(t.dataset.wbitab);
    });
    pestana(sub === "shopify" || sub === "meta" ? sub : "whatsapp");

    box.querySelector("#wbi-wa").addEventListener("click", (e) => {
      if (e.target.closest("#wbi-conectar")) { conectarWhatsApp(box, false); return; }
      if (e.target.closest("#wbi-coex")) { conectarWhatsApp(box, true); return; }
      const des = e.target.closest("[data-desconectar]");
      if (des) {
        if (!confirm("¿Desconectar este número de WhatsApp? Se borrarán también sus chats en ProfitCOD.")) return;
        api("/conexiones/" + des.dataset.desconectar, { method: "DELETE" })
          .then(() => { aviso("Desconectado", "El número ya no está conectado a WhatBot."); return refrescar(box); })
          .catch((er) => aviso("No se pudo desconectar", er.message, true));
        return;
      }
      const ges = e.target.closest("[data-gestionar]");
      if (ges) {
        api("/conexiones/" + ges.dataset.gestionar + "/actualizar", { method: "POST" })
          .then(() => refrescar(box)).then(() => aviso("Actualizado", "Datos del número actualizados desde Meta."))
          .catch((er) => aviso("No se pudo actualizar", er.message, true));
      }
    });
  };
})();

// =====================================================================
// WHATBOT — Automatizaciones (4 apartados)
// =====================================================================
(function () {
  const PESTANAS = [
    { id: "respuestas", icono: "💬", titulo: "Respuestas automáticas", desc: "Lo que contesta el bot cuando el cliente pulsa uno de los botones de tus templates (por ejemplo, PEDIDO CORRECTO).",
      boton: "+ Nueva respuesta automática" },
    { id: "templates-auto", icono: "📨", titulo: "Templates automáticos", desc: "Plantillas que se envían solas según la condición que elijas: creación del pedido, número de seguimiento asignado…",
      boton: "+ Crear template", sync: true },
    { id: "templates-resp", icono: "🗂️", titulo: "Templates respuestas", desc: "Plantillas aprobadas por Meta para escribir a un cliente cuando han pasado más de 24 h desde su último mensaje.",
      ayuda: "<b>Regla de las 24 horas de Meta:</b> cuando pasan más de 24 h desde el último mensaje del cliente, WhatsApp solo deja escribirle con <b>templates aprobados</b>. Úsalos para retomar la conversación con tu cliente pasado ese plazo: en el <b>Chat</b>, botón <b>📄 Template</b>. En cuanto te conteste, vuelves a poder escribirle libremente durante otras 24 h.", boton: "+ Crear template", sync: true },
    { id: "webhook", icono: "🔗", titulo: "Webhook de Shopify", desc: "Pega un enlace en Shopify y cada pedido que entre enviará tu template de WhatsApp, con espera y condiciones.",
      boton: "+ Crear flujo" },
  ];

  function estilos() {
    if (document.getElementById("wb-aut-css")) return;
    const s = document.createElement("style");
    s.id = "wb-aut-css";
    s.textContent = `
      .wba{display:flex;flex-direction:column;gap:18px}
      .wba-tabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
      .wba-tab{display:flex;gap:12px;align-items:flex-start;text-align:left;padding:16px;border:1.5px solid var(--border);border-radius:14px;background:#fff;cursor:pointer;font:inherit;color:inherit;transition:.15s}
      body.dark .wba-tab{background:var(--card)}
      .wba-tab:hover{border-color:#7dd3fc;background:#f8fcff}
      .wba-tab.activo{border-color:#0ea5e9;background:#f0f9ff;box-shadow:0 0 0 3px rgba(14,165,233,.12)}
      .wba-tab i{font-style:normal;width:42px;height:42px;border-radius:12px;background:#e0f2fe;display:flex;align-items:center;justify-content:center;font-size:20px;flex-shrink:0}
      .wba-tab.activo i{background:#0ea5e9}
      .wba-tab b{display:block;font-size:14.5px;font-weight:800;margin-bottom:3px}
      .wba-tab.activo b{color:#0369a1}
      .wba-tab small{display:block;font-size:12px;color:#6b7280;line-height:1.45}
      .wba-panel{border:1px solid var(--border);border-radius:14px;background:#fff;min-height:320px;display:flex;flex-direction:column}
      body.dark .wba-panel{background:var(--card)}
      .wba-cab{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--border)}
      .wba-cab h3{margin:0;font-size:17px;font-weight:800}
      .wba-nuevo{height:38px;padding:0 16px;border:none;border-radius:10px;background:#0ea5e9;color:#fff;font:inherit;font-size:13.5px;font-weight:700;cursor:pointer}
      .wba-nuevo:hover{background:#0284c7}
      .wbr-acc{width:34px;height:34px;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;border:1px solid #e5e7eb;background:#fff;color:#334155;border-radius:9px;cursor:pointer;margin-left:5px;padding:0;transition:.15s}
      .wbr-acc.rojo:hover:not(:disabled){color:#dc2626;border-color:#fca5a5;background:#fef2f2}
      .wbr-acc:hover:not(:disabled){background:#f0f9ff;border-color:#7dd3fc;color:#0284c7}
      .wbr-acc:disabled{opacity:.35;cursor:default}
      .wba-vacio{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:40px 20px;text-align:center;color:#6b7280;font-size:14px}
      .wba-vacio div{font-size:44px;line-height:1}
      @media (max-width:1100px){.wba-tabs{grid-template-columns:repeat(2,minmax(0,1fr))}}
    `;
    document.head.appendChild(s);
  }

  // ---------- Respuestas automaticas (lista + editor) ----------
  const escA = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const APIA = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot";
  async function apiA(ruta, opts = {}) {
    const r = await fetch(APIA + ruta, { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const avisoA = (t, m, err) => (typeof showToast === "function" ? showToast(t, m, err ? "#dc2626" : "#22c55e") : alert(m));
  const TIPO = { texto: { ico: "💬", nom: "Texto" }, imagen: { ico: "🖼️", nom: "Imagen", accept: "image/jpeg,image/png" }, audio: { ico: "🎵", nom: "Audio", accept: "audio/mpeg,audio/mp4,audio/aac,audio/ogg,audio/amr" }, documento: { ico: "📄", nom: "Documento", accept: ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt" } };
  const fechaCorta = (d) => d ? new Date(d).toLocaleDateString("es-ES", { day: "2-digit", month: "short", year: "numeric" }) : "—";

  async function pintarRespuestas(cont) {
    cont.innerHTML = '<div class="wba-vacio">Cargando…</div>';
    let lista = [];
    try { lista = await apiA("/respuestas"); } catch (e) { cont.innerHTML = `<div class="wba-vacio">${escA(e.message)}</div>`; return; }
    const q = (cont.dataset.q || "").toLowerCase();
    const vis = lista.filter((r) => !q || (r.titulo + " " + (r.palabras || "")).toLowerCase().includes(q));
    cont.innerHTML = `
      <div style="padding:14px 20px 0"><input id="wbr-buscar" placeholder="Buscar respuesta…" value="${escA(cont.dataset.q || "")}" style="width:100%;max-width:340px;height:38px;border:1px solid var(--border);border-radius:9px;padding:0 12px;font:inherit;font-size:13px"></div>
      ${!lista.length ? '<div class="wba-vacio"><div>💬</div><b style="color:inherit">Aún no tienes respuestas automáticas.</b><span>Crea la primera con el botón de arriba.</span></div>' :
      `<div style="padding:14px 20px 20px;overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13.5px">
        <thead><tr style="text-align:left;color:#6b7280;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px">
          <th style="padding:10px 8px;border-bottom:1px solid var(--border)">#</th><th style="padding:10px 8px;border-bottom:1px solid var(--border)">ID</th>
          <th style="padding:10px 8px;border-bottom:1px solid var(--border)">Título</th><th style="padding:10px 8px;border-bottom:1px solid var(--border)">Mensajes</th>
          <th style="padding:10px 8px;border-bottom:1px solid var(--border)">Actualizada</th><th style="padding:10px 8px;border-bottom:1px solid var(--border);text-align:right">Acciones</th></tr></thead>
        <tbody>${vis.map((r, i) => `<tr>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border);font-weight:700">${i + 1}</td>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border);color:#6b7280">wbr_${r.id}</td>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border);font-weight:700">${escA(r.titulo)}${r.palabras ? `<div style="font-size:11.5px;font-weight:500;color:#6b7280">Palabras: ${escA(r.palabras)}</div>` : ""}</td>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border)">${r.bloques.map((b) => TIPO[b.tipo]?.ico || "").join(" ")}</td>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border);color:#4b5563">${fechaCorta(r.updated_at)}</td>
          <td style="padding:12px 8px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap">
            <button class="wbr-acc" data-editar="${r.id}" title="Editar">${wbIco("editar")}</button>
            <button class="wbr-acc" data-duplicar="${r.id}" title="Duplicar">${wbIco("duplicar")}</button>
            <button class="wbr-acc rojo" data-borrar="${r.id}" title="Eliminar">${wbIco("borrar")}</button>
          </td></tr>`).join("")}</tbody></table></div>`}`;
    cont._lista = lista;
  }

  function editorRespuesta(resp, alGuardar) {
    document.getElementById("wbr-modal")?.remove();
    const datos = { titulo: resp?.titulo || "", palabras: resp?.palabras || "", bloques: (resp?.bloques || [{ tipo: "texto", texto: "" }]).map((b) => ({ ...b })) };
    const ov = document.createElement("div");
    ov.id = "wbr-modal";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px";
    document.body.appendChild(ov);
    const pintarModal = () => {
      ov.innerHTML = `
      <div style="background:#fff;color:#1f2937;border-radius:16px;width:100%;max-width:640px;max-height:92vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.3)">
        <div style="padding:16px 20px;border-bottom:1px solid #e5e7eb;display:flex;align-items:center;justify-content:space-between">
          <b style="font-size:16px">💬 ${resp ? "Editar" : "Nueva"} respuesta automática</b>
          <button data-cerrar style="border:none;background:none;font-size:22px;cursor:pointer;color:#6b7280;line-height:1">×</button>
        </div>
        <div style="padding:18px 20px;overflow-y:auto;display:flex;flex-direction:column;gap:14px;font-size:13.5px">
          <label style="display:flex;flex-direction:column;gap:6px;font-weight:700">Título
            <input id="wbr-titulo" maxlength="200" value="${escA(datos.titulo)}" placeholder="Ej.: ACEPTAR PEDIDO" style="height:40px;border:1px solid #d1d5db;border-radius:9px;padding:0 12px;font:inherit;font-weight:500">
            <small style="font-weight:500;color:#6b7280">Si el título es igual al texto de un botón de tus templates, esta respuesta saltará al pulsarlo.</small>
          </label>
          <details ${datos.palabras ? "open" : ""} style="border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px">
            <summary style="cursor:pointer;font-weight:700">Opcional: responder también si el cliente escribe…</summary>
            <input id="wbr-palabras" value="${escA(datos.palabras)}" placeholder="hola, buenas, info" style="margin-top:10px;width:100%;height:38px;border:1px solid #d1d5db;border-radius:9px;padding:0 12px;font:inherit">
            <small style="display:block;margin-top:6px;color:#6b7280">Separadas por comas. Salta solo si el mensaje del cliente es exactamente una de ellas (sin importar mayúsculas ni tildes).</small>
          </details>
          <div style="font-weight:800;margin-top:4px">Mensajes de respuesta <span style="font-weight:500;color:#6b7280">(se envían en este orden)</span></div>
          ${datos.bloques.map((b, i) => `
            <div style="border:1px solid #bae6fd;background:#f8fcff;border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px">
              <div style="display:flex;align-items:center;gap:8px">
                <b>${TIPO[b.tipo].ico} ${i + 1}. ${TIPO[b.tipo].nom}</b>
                <span style="margin-left:auto;display:flex;gap:4px">
                  <button class="wbr-acc" data-subir="${i}" ${i === 0 ? "disabled" : ""} title="Subir">${wbIco("subir")}</button>
                  <button class="wbr-acc" data-bajar="${i}" ${i === datos.bloques.length - 1 ? "disabled" : ""} title="Bajar">${wbIco("bajar")}</button>
                  <button class="wbr-acc rojo" data-quitar="${i}" title="Quitar">${wbIco("quitar")}</button>
                </span>
              </div>
              ${b.tipo !== "texto" ? `
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                  <label style="display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border-radius:9px;background:#0ea5e9;color:#fff;font-weight:700;cursor:pointer">
                    📎 ${b.media ? "Cambiar archivo" : "Subir archivo"}<input type="file" data-archivo="${i}" accept="${TIPO[b.tipo].accept}" style="display:none">
                  </label>
                  <span style="font-size:12.5px;color:${b.media ? "#15803d" : "#6b7280"}">${b.subiendo ? "Subiendo…" : b.media ? "✓ " + escA(b.nombre || "Archivo subido") : "Ningún archivo (máx. 8 MB)"}</span>
                </div>` : ""}
              ${b.tipo === "audio" ? "" : `<textarea data-texto="${i}" rows="${b.tipo === "texto" ? 4 : 2}" placeholder="${b.tipo === "texto" ? "Escribe el mensaje… (*negrita* como en WhatsApp)" : "Texto debajo del archivo (opcional)"}" style="width:100%;border:1px solid #d1d5db;border-radius:9px;padding:9px 11px;font:inherit;resize:vertical">${escA(b.texto || "")}</textarea>`}
            </div>`).join("")}
          ${datos.bloques.length < 10 ? `<div style="display:flex;gap:8px;flex-wrap:wrap">${Object.entries(TIPO).map(([k, v]) => `<button data-anadir="${k}" style="height:36px;padding:0 13px;border:1px dashed #7dd3fc;background:#fff;border-radius:9px;font:inherit;font-size:13px;font-weight:700;color:#0284c7;cursor:pointer">+ ${v.ico} ${v.nom}</button>`).join("")}</div>` : ""}
        </div>
        <div style="padding:14px 20px;border-top:1px solid #e5e7eb;display:flex;justify-content:flex-end;gap:10px">
          <button data-cerrar style="height:40px;padding:0 16px;border:1px solid #d1d5db;background:#fff;border-radius:10px;font:inherit;font-weight:700;cursor:pointer">Cancelar</button>
          <button id="wbr-guardar" style="height:40px;padding:0 18px;border:none;background:#0ea5e9;color:#fff;border-radius:10px;font:inherit;font-weight:800;cursor:pointer">💾 Guardar</button>
        </div>
      </div>`;
    };
    const leer = () => {
      datos.titulo = ov.querySelector("#wbr-titulo")?.value ?? datos.titulo;
      datos.palabras = ov.querySelector("#wbr-palabras")?.value ?? datos.palabras;
      ov.querySelectorAll("[data-texto]").forEach((t) => { datos.bloques[Number(t.dataset.texto)].texto = t.value; });
    };
    pintarModal();
    ov.addEventListener("click", async (e) => {
      if (e.target === ov || e.target.closest("[data-cerrar]")) { ov.remove(); return; }
      const el = e.target.closest("[data-anadir],[data-subir],[data-bajar],[data-quitar],#wbr-guardar");
      if (!el) return;
      leer();
      const B = datos.bloques;
      if (el.dataset.anadir) B.push({ tipo: el.dataset.anadir, texto: "" });
      else if (el.dataset.subir) { const i = Number(el.dataset.subir); [B[i - 1], B[i]] = [B[i], B[i - 1]]; }
      else if (el.dataset.bajar) { const i = Number(el.dataset.bajar); [B[i + 1], B[i]] = [B[i], B[i + 1]]; }
      else if (el.dataset.quitar) B.splice(Number(el.dataset.quitar), 1);
      else if (el.id === "wbr-guardar") {
        if (B.some((b) => b.subiendo)) return avisoA("Espera", "Aún se está subiendo un archivo.", true);
        el.disabled = true; el.textContent = "Guardando…";
        try {
          const cuerpo = JSON.stringify({ titulo: datos.titulo, palabras: datos.palabras, bloques: B });
          if (resp) await apiA("/respuestas/" + resp.id, { method: "PUT", body: cuerpo });
          else await apiA("/respuestas", { method: "POST", body: cuerpo });
          ov.remove();
          avisoA("Guardada", "La respuesta automática ya está activa.");
          alGuardar();
        } catch (er) { el.disabled = false; el.textContent = "💾 Guardar"; avisoA("No se pudo guardar", er.message, true); }
        return;
      }
      pintarModal();
    });
    ov.addEventListener("change", (e) => {
      const inp = e.target.closest("[data-archivo]");
      if (!inp || !inp.files[0]) return;
      leer();
      const i = Number(inp.dataset.archivo), file = inp.files[0];
      if (file.size > 8 * 1024 * 1024) return avisoA("Archivo muy grande", "Máximo 8 MB por archivo.", true);
      const b = datos.bloques[i];
      b.subiendo = true; pintarModal();
      const fr = new FileReader();
      fr.onload = async () => {
        try {
          const r = await apiA("/media", { method: "POST", body: JSON.stringify({ nombre: file.name, mime: file.type, base64: fr.result }) });
          b.media = r.token; b.nombre = file.name;
        } catch (er) { avisoA("No se pudo subir", er.message, true); }
        b.subiendo = false; leer(); pintarModal();
      };
      fr.readAsDataURL(file);
    });
  }

  window.wbRenderAutomatizaciones = function (box) {
    estilos();
    box.className = "card";
    box.style.padding = "0";
    box.style.border = "none";
    box.style.background = "transparent";
    let actual = localStorage.getItem("wbAutTab");
    if (!PESTANAS.some((p) => p.id === actual)) actual = PESTANAS[0].id;

    const pintar = () => {
      const p = PESTANAS.find((x) => x.id === actual);
      box.innerHTML = `
        <div class="wba">
          <div class="wba-tabs">
            ${PESTANAS.map((x) => `<button class="wba-tab ${x.id === actual ? "activo" : ""}" data-tab="${x.id}"><i>${x.icono}</i><span><b>${x.titulo}</b><small>${x.desc}</small></span></button>`).join("")}
          </div>
          <div class="wba-panel">
            <div class="wba-cab"><h3>${p.icono} ${p.titulo}</h3><span style="display:flex;gap:10px">${p.sync ? '<button class="wba-nuevo" id="wba-sync" style="background:#fff;color:#1f2937;border:1px solid #d1d5db">↻ Sincronizar con Meta</button>' : ""}<button class="wba-nuevo" id="wba-nuevo">${p.boton}</button></span></div>
            ${p.id === "respuestas" ? '<div id="wbr-cont"></div>' : p.id === "templates-auto" ? '<div id="wbt-cont" data-tipo="automatico"></div>' : p.id === "templates-resp" ? `${p.ayuda ? `<div style="margin:16px 20px 0;padding:12px 14px;border-radius:10px;background:#f0f9ff;border:1px solid #bae6fd;color:#0c4a6e;font-size:13px;line-height:1.55">ℹ️ ${p.ayuda}</div>` : ""}<div id="wbt-cont" data-tipo="respuesta"></div>` : '<div id="wbf-cont"></div>'}
          </div>
        </div>`;
      const cont = box.querySelector("#wbr-cont");
      if (cont) pintarRespuestas(cont);
      const tc = box.querySelector("#wbt-cont");
      const fc = box.querySelector("#wbf-cont");
      plantillas = tc && window.wbTemplatesEn ? window.wbTemplatesEn(tc, tc.dataset.tipo) : fc && window.wbFlujosEn ? window.wbFlujosEn(fc) : null;
    };
    let plantillas = null;
    pintar();

    box.onclick = (e) => {
      const t = e.target.closest("[data-tab]");
      if (t) { actual = t.dataset.tab; localStorage.setItem("wbAutTab", actual); pintar(); return; }
      const cont = box.querySelector("#wbr-cont");
      if (plantillas && e.target.closest("#wba-sync")) return plantillas.sincronizar();
      if (e.target.closest("#wba-nuevo")) {
        if (plantillas) return plantillas.nuevo();
        if (cont) return editorRespuesta(null, () => pintarRespuestas(cont));
        return;
      }
      if (!cont) return;
      const ed = e.target.closest("[data-editar]"), du = e.target.closest("[data-duplicar]"), bo = e.target.closest("[data-borrar]");
      if (ed) editorRespuesta((cont._lista || []).find((r) => r.id === Number(ed.dataset.editar)), () => pintarRespuestas(cont));
      else if (du) apiA("/respuestas/" + du.dataset.duplicar + "/duplicar", { method: "POST" }).then(() => pintarRespuestas(cont)).catch((er) => avisoA("Error", er.message, true));
      else if (bo && confirm("¿Eliminar esta respuesta automática?")) apiA("/respuestas/" + bo.dataset.borrar, { method: "DELETE" }).then(() => pintarRespuestas(cont)).catch((er) => avisoA("Error", er.message, true));
    };
    box.oninput = (e) => {
      if (e.target.id !== "wbr-buscar") return;
      const cont = box.querySelector("#wbr-cont");
      cont.dataset.q = e.target.value;
      clearTimeout(box._t);
      box._t = setTimeout(() => { pintarRespuestas(cont).then(() => { const i = cont.querySelector("#wbr-buscar"); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); }, 300);
    };
  };
})();

// =====================================================================
// WHATBOT — Templates (sincronizados con Meta)
// =====================================================================
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const BASE = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot";
  async function api(ruta, opts = {}) {
    const r = await fetch(BASE + ruta, { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const aviso = (t, m, err) => (typeof showToast === "function" ? showToast(t, m, err ? "#dc2626" : "#22c55e") : alert(m));

  const ESTADOS = { APPROVED: ["Aprobado", "#16a34a", "#dcfce7"], PENDING: ["En revisión", "#b45309", "#fef3c7"], REJECTED: ["Rechazado", "#dc2626", "#fee2e2"],
    PAUSED: ["Pausado", "#7c3aed", "#ede9fe"], DISABLED: ["Desactivado", "#6b7280", "#f3f4f6"], IN_APPEAL: ["En apelación", "#b45309", "#fef3c7"],
    PENDING_DELETION: ["Eliminándose", "#6b7280", "#f3f4f6"], LIMIT_EXCEEDED: ["Límite superado", "#dc2626", "#fee2e2"] };
  const CATEGORIAS = { MARKETING: "Marketing", UTILITY: "Utilidad", AUTHENTICATION: "Autenticación" };
  const CABECERAS = { NONE: ["🚫", "Ninguna"], TEXT: ["T", "Texto"], IMAGE: ["🖼️", "Imagen"], VIDEO: ["🎬", "Vídeo"], DOCUMENT: ["📄", "Documento"] };
  const ACEPTA = { IMAGE: "image/jpeg,image/png", VIDEO: "video/mp4", DOCUMENT: "application/pdf" };
  const IDIOMAS = { es: "Español", es_ES: "Español (España)", es_MX: "Español (México)", es_AR: "Español (Argentina)", en_US: "Inglés (EE. UU.)", en_GB: "Inglés (Reino Unido)",
    pt_BR: "Portugués (Brasil)", pt_PT: "Portugués (Portugal)", fr: "Francés", it: "Italiano", de: "Alemán" };
  const VARIABLES = [["nombre", "Nombre del cliente"], ["pedido", "Número de pedido"], ["total", "Total del pedido"], ["productos", "Productos"],
    ["direccion", "Dirección"], ["ciudad", "Ciudad"], ["cp", "Código postal"], ["telefono", "Teléfono"], ["seguimiento", "Nº de seguimiento"], ["tienda", "Nombre de la tienda"]];
  // Como en BotSailor: se escribe #name# y a Meta se le manda {{name}}
  const aLlaves = (t) => String(t || "").replace(/#([a-zA-Z][a-zA-Z0-9_]*)#/g, (m, v) => "{{" + v.toLowerCase() + "}}");
  const aNumerales = (t) => String(t || "").replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, "#$1#");

  function estilos() {
    if (document.getElementById("wbt-css")) return;
    const s = document.createElement("style");
    s.id = "wbt-css";
    s.textContent = `
      .wbt-b{height:38px;padding:0 15px;border-radius:10px;font:inherit;font-size:13.5px;font-weight:700;cursor:pointer;border:1px solid #d1d5db;background:#fff;color:#1f2937}
      .wbt-b:hover{border-color:#7dd3fc;background:#f0f9ff}
      .wbt-b.azul{border:none;background:#0ea5e9;color:#fff}.wbt-b.azul:hover{background:#0284c7}
      .wbt table{width:100%;border-collapse:collapse;font-size:13.5px}
      .wbt th{padding:10px 8px;border-bottom:1px solid var(--border);text-align:left;color:#6b7280;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px;white-space:nowrap}
      .wbt td{padding:12px 8px;border-bottom:1px solid var(--border);vertical-align:middle}
      .wbt tr:hover td{background:#f8fcff}
      .wbt-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap}
      .wbt-pill::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
      .wbt-acc{width:34px;height:34px;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;border:1px solid #e5e7eb;background:#fff;color:#334155;border-radius:9px;cursor:pointer;margin-left:5px;padding:0;transition:.15s}
      .wbt-acc:hover{background:#f0f9ff;border-color:#7dd3fc;color:#0284c7}
      .wbt-acc.rojo:hover{color:#dc2626;border-color:#fca5a5;background:#fef2f2}
      .wbt-vacio{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:60px 20px;text-align:center;color:#6b7280;font-size:14px}
      .wbt-m{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px}
      .wbt-mc{background:#fff;color:#1f2937;border-radius:16px;width:100%;max-width:1080px;max-height:94vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.3)}
      .wbt-mh{padding:16px 22px;border-bottom:1px solid #e5e7eb;display:flex;align-items:center;justify-content:space-between}
      .wbt-mb{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:20px;padding:18px 22px;overflow-y:auto}
      .wbt-sec{border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;font-size:13.5px}
      .wbt-sec>b{font-size:14.5px}.wbt-sec small{color:#6b7280}
      .wbt-sec label{display:flex;flex-direction:column;gap:5px;font-weight:600}
      .wbt-in{height:40px;border:1px solid #d1d5db;border-radius:9px;padding:0 12px;font:inherit;width:100%;background:#fff;box-sizing:border-box}
      .wbt-in:disabled{background:#f3f4f6;color:#6b7280}
      textarea.wbt-in{height:auto;padding:10px 12px;resize:vertical;min-height:130px}
      .wbt-op{display:flex;gap:8px;flex-wrap:wrap}
      .wbt-op button{flex:1;min-width:86px;height:58px;border:1.5px solid #e5e7eb;border-radius:10px;background:#fff;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;color:#374151}
      .wbt-op button.on{border-color:#0ea5e9;background:#f0f9ff;color:#0369a1}
      .wbt-op.bajo button{height:40px;flex-direction:row}
      .wbt-tool{display:flex;gap:6px;flex-wrap:wrap;position:relative}
      .wbt-tool button{height:32px;padding:0 11px;border:1px solid #d1d5db;background:#fff;border-radius:8px;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer}
      .wbt-vars{position:absolute;top:36px;left:0;z-index:5;background:#fff;border:1px solid #e5e7eb;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.15);padding:6px;min-width:260px}
      .wbt-tool .wbt-vars button{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;border:none;background:none;height:32px;padding:0 10px;border-radius:7px;font-weight:600}
      .wbt-tool .wbt-vars button:hover{background:#f0f9ff}.wbt-vars code{color:#0284c7;font-size:12px}
      .wbt-bot{display:grid;grid-template-columns:auto minmax(0,1fr) minmax(0,1fr) auto;gap:8px;align-items:center;background:#f8fcff;border:1px solid #bae6fd;border-radius:10px;padding:8px}
      .wbt-prev{position:sticky;top:0;align-self:start}
      .wbt-wa{background:#e5ddd5;border-radius:14px;padding:16px 14px;min-height:260px}
      .wbt-bur{background:#fff;border-radius:0 10px 10px 10px;box-shadow:0 1px 1px rgba(0,0,0,.12);max-width:290px;overflow:hidden;font-size:13.5px;color:#111}
      .wbt-bur .med{height:150px;background:#cfd8dc;display:flex;align-items:center;justify-content:center;font-size:38px;overflow:hidden}
      .wbt-bur .med img{width:100%;height:100%;object-fit:cover}
      .wbt-bur .tx{padding:8px 10px 4px;white-space:pre-wrap;word-wrap:break-word;line-height:1.4}
      .wbt-bur .hd{font-weight:800;padding:8px 10px 0}
      .wbt-bur .ft{padding:0 10px 6px;color:#8696a0;font-size:12px}
      .wbt-bur .hr{text-align:right;color:#8696a0;font-size:11px;padding:0 10px 6px}
      .wbt-bur .bt{border-top:1px solid #e9edef;text-align:center;color:#0096de;font-weight:600;padding:9px;font-size:13.5px}
      .wbt-var{display:inline-block;background:#fff7ed;color:#c2410c;border:1px solid #fdba74;border-radius:5px;padding:0 5px;font-size:11.5px;font-weight:700;line-height:1.5}
      @media (max-width:900px){.wbt-mb{grid-template-columns:1fr}}
    `;
    document.head.appendChild(s);
  }

  // WhatsApp: *negrita* _cursiva_ ~tachado~; las variables se ven como etiqueta [name] (como BotSailor)
  function formato(t) {
    return esc(aLlaves(t))
      .replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (m, v) => `<span class="wbt-var" title="Variable #${esc(v)}#">[${esc(v)}]</span>`)
      .replace(/\*([^*\n]+)\*/g, "<b>$1</b>").replace(/(^|[\s>])_([^_\n]+)_/g, "$1<i>$2</i>").replace(/~([^~\n]+)~/g, "<s>$1</s>");
  }
  function burbuja(d) {
    const h = d.cabecera || {};
    let cab = "";
    if (h.formato === "TEXT" && h.texto) cab = `<div class="hd">${esc(h.texto)}</div>`;
    else if (h.formato && h.formato !== "NONE" && h.formato !== "TEXT") {
      const img = h.formato === "IMAGE" && (h.local || h.previa);
      cab = `<div class="med">${img ? `<img src="${esc(img)}" alt="">` : CABECERAS[h.formato][0]}</div>`;
    }
    const botones = (d.botones || []).map((b) => `<div class="bt">${b.tipo === "url" ? "↗ " : b.tipo === "telefono" ? "📞 " : "↩ "}${esc(b.texto || "Botón")}</div>`).join("");
    return `<div class="wbt-wa"><div class="wbt-bur">${cab}<div class="tx">${d.cuerpo ? formato(d.cuerpo) : '<span style="color:#9ca3af">Tu mensaje aparecerá aquí…</span>'}</div>
      ${d.pie ? `<div class="ft">${esc(d.pie)}</div>` : ""}<div class="hr">12:00</div>${botones}</div></div>`;
  }

  // Template de Meta -> datos del editor
  function aEditor(t) {
    const c = t.components || [];
    const H = c.find((x) => x.type === "HEADER"), B = c.find((x) => x.type === "BODY"), F = c.find((x) => x.type === "FOOTER"), BT = c.find((x) => x.type === "BUTTONS");
    const otros = (BT?.buttons || []).filter((b) => !["QUICK_REPLY", "URL", "PHONE_NUMBER"].includes(b.type)).length;
    return {
      id: t.id, conexion_id: t.conexion_id, nombre: t.name, idioma: t.language, categoria: t.category === "UTILITY" ? "UTILITY" : "MARKETING", estado: t.status, otros,
      motivo: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : "",
      cabecera: { formato: H ? H.format : "NONE", texto: H && H.format === "TEXT" ? H.text : "", previa: H?.example?.header_handle?.[0] || "" },
      cuerpo: B ? B.text : "", pie: F ? F.text : "",
      botones: (BT?.buttons || []).map((b) => b.type === "QUICK_REPLY" ? { tipo: "respuesta", texto: b.text } : b.type === "URL" ? { tipo: "url", texto: b.text, url: b.url }
        : b.type === "PHONE_NUMBER" ? { tipo: "telefono", texto: b.text, telefono: b.phone_number } : null).filter(Boolean),
    };
  }

  function editor(base, modo, conexiones, alGuardar, existentes = [], tipoNuevo = "automatico") {
    document.getElementById("wbt-modal")?.remove();
    const editando = modo === "editar", soloVer = modo === "ver";
    const d = base ? JSON.parse(JSON.stringify(base)) : { conexion_id: conexiones[0]?.id, nombre: "", idioma: "es", categoria: "MARKETING", cabecera: { formato: "NONE", texto: "" }, cuerpo: "", pie: "", botones: [] };
    if (modo === "duplicar") { d.nombre = (d.nombre + "_copia").slice(0, 500); delete d.id; }
    d.cuerpo = aNumerales(d.cuerpo);
    let respuestas = [], menuVars = false;
    const ov = document.createElement("div");
    ov.id = "wbt-modal"; ov.className = "wbt-m";
    document.body.appendChild(ov);
    api("/respuestas").then((r) => { respuestas = r; const dl = ov.querySelector("#wbt-resp"); if (dl) dl.innerHTML = respuestas.map((x) => `<option value="${esc(x.titulo)}">`).join(""); }).catch(() => {});
    const dis = soloVer ? "disabled" : "";
    const bloqueado = editando || soloVer ? "disabled" : "";
    const pintarBase = () => {
      const h = d.cabecera;
      ov.innerHTML = `<div class="wbt-mc">
        <div class="wbt-mh"><b style="font-size:16px">📄 ${soloVer ? "Ver" : editando ? "Editar" : "Nuevo"} template</b><button data-cerrar style="border:none;background:none;font-size:24px;cursor:pointer;color:#6b7280;line-height:1">×</button></div>
        <div class="wbt-mb">
          <div style="display:flex;flex-direction:column;gap:14px">
            ${soloVer && d.estado === "REJECTED" ? `<div style="padding:12px 14px;border-radius:10px;background:#fee2e2;color:#991b1b;font-size:13px"><b>Meta lo rechazó.</b> ${d.motivo ? "Motivo: " + esc(d.motivo) : ""}</div>` : ""}
            ${editando ? `<div style="padding:12px 14px;border-radius:10px;background:#fef3c7;color:#92400e;font-size:13px;line-height:1.5">Al guardar, Meta lo vuelve a revisar. El nombre y el idioma no se pueden cambiar, y un template aprobado solo se puede editar <b>1 vez al día</b> (máx. 10 al mes).${d.otros ? " Este template tiene botones de un tipo que aquí no se puede editar: se quitarán." : ""}</div>` : ""}
            <div class="wbt-sec"><b>Información básica</b>
              ${conexiones.length > 1 ? `<label>Número de WhatsApp<select id="wbt-con" class="wbt-in" ${bloqueado}>${conexiones.map((c) => `<option value="${c.id}" ${c.id === d.conexion_id ? "selected" : ""}>${esc(c.numero)} · ${esc(c.nombre || "")}</option>`).join("")}</select></label>` : ""}
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <label>Nombre del template<input id="wbt-nombre" class="wbt-in" maxlength="500" value="${esc(d.nombre)}" placeholder="confirmacion_pedido" ${bloqueado}></label>
                <label>Idioma<select id="wbt-idioma" class="wbt-in" ${bloqueado}>${Object.entries({ ...IDIOMAS, ...(IDIOMAS[d.idioma] ? {} : { [d.idioma]: d.idioma }) }).map(([k, v]) => `<option value="${esc(k)}" ${k === d.idioma ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
              </div>
              ${bloqueado ? "" : "<small>Solo minúsculas, números y guion bajo (los espacios se convierten en _).</small>"}<small data-err="nombre"></small>
            </div>
            <div class="wbt-sec"><b>Categoría</b>
              <div class="wbt-op bajo">${[["MARKETING", "📣 Marketing"], ["UTILITY", "🧾 Utilidad"]].map(([k, v]) => `<button data-cat="${k}" class="${d.categoria === k ? "on" : ""}" ${dis}>${v}</button>`).join("")}</div>
              <small>Utilidad: avisos sobre un pedido (confirmación, envío…), más baratos. Marketing: promociones. Meta puede cambiar la categoría si no encaja.</small>
            </div>
            <div class="wbt-sec"><b>Cabecera <small>(opcional)</small></b>
              <div class="wbt-op">${Object.entries(CABECERAS).map(([k, v]) => `<button data-cab="${k}" class="${h.formato === k ? "on" : ""}" ${dis}><span style="font-size:17px">${v[0]}</span>${v[1]}</button>`).join("")}</div>
              ${h.formato === "TEXT" ? `<input id="wbt-cabtxt" class="wbt-in" maxlength="60" value="${esc(h.texto)}" placeholder="Texto de la cabecera (máx. 60)" ${dis}>` : ""}
              ${["IMAGE", "VIDEO", "DOCUMENT"].includes(h.formato) && !soloVer ? `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                <label class="wbt-b azul" style="display:inline-flex;flex-direction:row;align-items:center">📎 ${h.media || h.previa ? "Cambiar archivo" : "Subir archivo"}<input type="file" id="wbt-arch" accept="${ACEPTA[h.formato]}" style="display:none"></label>
                <span style="font-size:12.5px;color:${h.media ? "#15803d" : "#6b7280"}">${h.subiendo ? "Subiendo…" : h.media ? "✓ " + esc(h.nombreArch || "Archivo subido") : h.previa ? "Se mantiene el archivo actual" : "Ningún archivo (máx. 8 MB)"}</span></div>
                <small>Es el ejemplo que verá Meta al revisarlo. ${h.formato === "IMAGE" ? "JPG o PNG." : h.formato === "VIDEO" ? "MP4." : "PDF."}</small>` : ""}<small data-err="cabecera"></small>
            </div>
            <div class="wbt-sec"><b>Mensaje</b>
              ${soloVer ? "" : `<div class="wbt-tool">
                <button data-varmenu>{ } Insertar variable ▾</button><button data-marca="*" title="Negrita"><b>B</b></button><button data-marca="_" title="Cursiva"><i>I</i></button><button data-marca="~" title="Tachado"><s>S</s></button>
                ${menuVars ? `<div class="wbt-vars">${VARIABLES.map((v) => `<button data-var="${v[0]}"><span>${v[1]}</span><code>#${v[0]}#</code></button>`).join("")}</div>` : ""}
              </div>`}
              <textarea id="wbt-cuerpo" class="wbt-in" maxlength="1024" placeholder="Hola #name#, hemos recibido tu pedido #pedido# 🎉" ${dis}>${esc(d.cuerpo)}</textarea>
              <small><span id="wbt-cont">${aLlaves(d.cuerpo).length}</span>/1024 · Escribe las variables entre numerales, como en BotSailor: <b>#name#</b>, <b>#precio1#</b>… Se convierten solas a {{name}} para Meta y luego las asignas en el Webhook de Shopify. No puede empezar ni terminar con una variable.</small><small data-err="cuerpo"></small>
            </div>
            <div class="wbt-sec"><b>Pie <small>(opcional)</small></b>
              <input id="wbt-pie" class="wbt-in" maxlength="60" value="${esc(d.pie)}" placeholder="Texto pequeño al final (máx. 60)" ${dis}><small data-err="pie"></small>
            </div>
            <div class="wbt-sec"><b>Botones <small>(opcional, máx. 10)</small></b>
              ${d.botones.map((b, i) => `<div class="wbt-bot">
                <span style="font-size:12px;font-weight:700;color:#0369a1;white-space:nowrap">${b.tipo === "respuesta" ? "↩ Respuesta" : b.tipo === "url" ? "↗ Enlace" : "📞 Llamada"}</span>
                <input class="wbt-in" data-btxt="${i}" maxlength="25" value="${esc(b.texto)}" placeholder="Texto del botón (máx. 25)" ${b.tipo === "respuesta" ? 'list="wbt-resp"' : ""} ${dis}>
                ${b.tipo === "url" ? `<input class="wbt-in" data-burl="${i}" value="${esc(b.url || "")}" placeholder="https://…" ${dis}>` : b.tipo === "telefono" ? `<input class="wbt-in" data-btel="${i}" value="${esc(b.telefono || "")}" placeholder="+34 600 000 000" ${dis}>` : '<small style="font-size:11.5px">Si coincide con el título de una respuesta automática, se envía al pulsarlo.</small>'}
                ${soloVer ? "<span></span>" : `<button class="wbt-acc rojo" data-bquitar="${i}" title="Quitar">${wbIco("quitar")}</button>`}
              </div>`).join("")}
              ${!soloVer && d.botones.length < 10 ? `<div class="wbt-tool"><button data-badd="respuesta">+ ↩ Respuesta rápida</button><button data-badd="url">+ ↗ Enlace</button><button data-badd="telefono">+ 📞 Llamada</button></div>` : ""}
              ${!d.botones.length && soloVer ? "<small>Sin botones</small>" : ""}
              <datalist id="wbt-resp">${respuestas.map((x) => `<option value="${esc(x.titulo)}">`).join("")}</datalist><small data-err="botones"></small>
            </div>
          </div>
          <div class="wbt-prev"><div style="font-weight:800;margin-bottom:8px">👁️ Vista previa</div><div id="wbt-vista">${burbuja(d)}</div>
            <small style="display:block;margin-top:8px;color:#6b7280">Las variables se rellenan con los datos del pedido que asignes en el Webhook de Shopify.</small>${soloVer ? "" : '<div id="wbt-modelos"></div>'}</div>
        </div>
        <div style="padding:14px 22px;border-top:1px solid #e5e7eb;display:flex;justify-content:flex-end;align-items:center;gap:10px"><span id="wbt-resumen" style="margin-right:auto;font-size:13px;font-weight:600"></span>
          <button data-cerrar class="wbt-b">${soloVer ? "Cerrar" : "Cancelar"}</button>
          ${soloVer ? "" : `<button id="wbt-guardar" class="wbt-b azul">📤 ${editando ? "Guardar y enviar a Meta" : "Enviar a revisión de Meta"}</button>`}
        </div></div>`;
    };
    const pintar = () => { pintarBase(); mostrarErrores(); pintarModelos(); };
    let intentado = false, modelos = [];
    const esAdmin = typeof currentUser !== "undefined" && currentUser && currentUser.role === "Administrador";
    const normNombre = (x) => String(x || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");

    // Revisa lo mismo que Meta antes de enviarlo. vacio = solo se marca tras pulsar Enviar.
    function validar() {
      const e = [];
      const add = (campo, msg, vacio) => e.push({ campo, msg, vacio: !!vacio });
      if (!editando) {
        const n = normNombre(d.nombre);
        if (!n) add("nombre", "Ponle un nombre al template.", true);
        else if (existentes.some((t) => t.name === n && t.language === d.idioma && (!d.conexion_id || t.conexion_id === d.conexion_id)))
          add("nombre", `Ya tienes un template "${n}" en este idioma. Usa otro nombre.`);
      }
      const h = d.cabecera;
      if (h.formato === "TEXT") {
        if (!String(h.texto || "").trim()) add("cabecera", "Escribe el texto de la cabecera o elige “Ninguna”.", true);
        else if (/\{\{/.test(aLlaves(h.texto))) add("cabecera", "La cabecera no puede llevar variables.");
      } else if (["IMAGE", "VIDEO", "DOCUMENT"].includes(h.formato) && !h.media && !h.previa && !h.subiendo) add("cabecera", "Sube el archivo de la cabecera.", true);
      const c = aLlaves(d.cuerpo);
      const vars = [...c.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]);
      if (!c.trim()) add("cuerpo", "Escribe el mensaje.", true);
      else {
        if (/^\s*\{\{[^{}]*\}\}/.test(c) || /\{\{[^{}]*\}\}\s*$/.test(c)) add("cuerpo", "No puede empezar ni terminar con una variable: añade texto antes y después.");
        if (/\}\}\s*\{\{/.test(c)) add("cuerpo", "No pongas dos variables seguidas: sepáralas con texto.");
        if ((c.match(/\{/g) || []).length !== (c.match(/\}/g) || []).length) add("cuerpo", "Hay una llave { } sin cerrar: escribe las variables así: #name#.");
        const abierta = c.match(/#[a-zA-Z][a-zA-Z0-9_]*(?![a-zA-Z0-9_#])/);
        if (abierta) add("cuerpo", `Falta cerrar la variable ${abierta[0]}: escríbela así: ${abierta[0]}#`);
        const num = vars.filter((v) => /^\d+$/.test(v)), nom = vars.filter((v) => !/^\d+$/.test(v));
        if (num.length && nom.length) add("cuerpo", "No mezcles variables numeradas ({{1}}) con variables por nombre ({{nombre}}).");
        const malas = [...new Set(nom.filter((v) => !/^[a-z][a-z0-9_]*$/.test(v)))];
        if (malas.length) add("cuerpo", `Variable no válida: ${malas.map((v) => "#" + v + "#").join(", ")}. Usa solo letras sin tilde, números y _ (ej.: #precio1#).`);
      }
      if (/\{\{/.test(aLlaves(d.pie))) add("pie", "El pie no puede llevar variables.");
      const textos = d.botones.map((b) => String(b.texto || "").trim().toLowerCase());
      d.botones.forEach((b, i) => {
        const n = "Botón " + (i + 1);
        if (!String(b.texto || "").trim()) add("botones", n + ": escribe el texto.", true);
        if (b.tipo === "url" && !/^https?:\/\/\S+\.\S+$/i.test(String(b.url || "").trim())) add("botones", n + ": el enlace debe empezar por https:// y ser válido.", !String(b.url || "").trim());
        if (b.tipo === "telefono" && String(b.telefono || "").replace(/\D/g, "").length < 8) add("botones", n + ": escribe el teléfono con el prefijo del país (+34…).", !String(b.telefono || "").trim());
      });
      if (textos.some((t, i) => t && textos.indexOf(t) !== i)) add("botones", "Hay dos botones con el mismo texto: Meta no lo permite.");
      if (d.botones.filter((b) => b.tipo === "url").length > 2) add("botones", "Máximo 2 botones de enlace.");
      if (d.botones.filter((b) => b.tipo === "telefono").length > 1) add("botones", "Máximo 1 botón de llamada.");
      return e;
    }
    function mostrarErrores() {
      const errs = validar().filter((x) => intentado || !x.vacio);
      ov.querySelectorAll("[data-err]").forEach((el) => {
        const mios = errs.filter((x) => x.campo === el.dataset.err);
        let html = mios.map((x) => `<span style="display:block;color:#dc2626;font-weight:600">⚠️ ${esc(x.msg)}</span>`).join("");
        if (el.dataset.err === "nombre" && !editando && d.nombre && normNombre(d.nombre) !== d.nombre && normNombre(d.nombre))
          html = `<span style="display:block;color:#0369a1;font-weight:600">Se guardará como: ${esc(normNombre(d.nombre))}</span>` + html;
        el.innerHTML = html;
      });
      const r = ov.querySelector("#wbt-resumen");
      if (r) r.innerHTML = soloVer ? "" : errs.length ? `<span style="color:#dc2626">⚠️ ${errs.length === 1 ? "1 cosa por corregir" : errs.length + " cosas por corregir"}</span>` : intentado || d.cuerpo ? '<span style="color:#16a34a">✓ Todo correcto</span>' : "";
    }
    function pintarModelos() {
      const cont = ov.querySelector("#wbt-modelos");
      if (!cont) return;
      cont.innerHTML = `<div style="margin-top:18px;border:1px solid #e5e7eb;border-radius:12px;padding:12px 14px">
        <div style="font-weight:800;margin-bottom:4px">📚 Plantillas predeterminadas</div>
        <small style="display:block;color:#6b7280;margin-bottom:10px">Pulsa una para rellenar el template con ella. Luego puedes cambiar lo que quieras.</small>
        ${modelos.length ? modelos.map((m) => `<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
          <button data-modelo="${m.id}" style="flex:1;text-align:left;min-height:36px;padding:6px 11px;border:1px solid #bae6fd;background:#f8fcff;border-radius:9px;font:inherit;font-size:13px;font-weight:700;color:#0369a1;cursor:pointer">${esc(m.titulo)}<span style="display:block;font-size:11.5px;font-weight:500;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px">${esc(aNumerales(m.datos.cuerpo).slice(0, 70))}</span></button>
          ${esAdmin ? `<button class="wbt-acc rojo" data-modborrar="${m.id}" title="Quitar de predeterminadas">${wbIco("borrar")}</button>` : ""}</div>`).join("") : '<small style="color:#9ca3af">Aún no hay plantillas predeterminadas.</small>'}
        ${esAdmin ? '<button id="wbt-modguardar" class="wbt-b" style="width:100%;margin-top:8px">⭐ Guardar este como predeterminada</button><small style="display:block;margin-top:6px;color:#6b7280">Solo tú (admin) ves este botón. Las predeterminadas les salen a todos los usuarios.</small>' : ""}
      </div>`;
    }
    const cargarModelos = () => api("/modelos").then((r) => { modelos = r; pintarModelos(); }).catch(() => {});
    const leer = () => {
      const q = (s) => ov.querySelector(s);
      if (q("#wbt-con")) d.conexion_id = Number(q("#wbt-con").value);
      if (q("#wbt-nombre")) d.nombre = q("#wbt-nombre").value;
      if (q("#wbt-idioma")) d.idioma = q("#wbt-idioma").value;
      if (q("#wbt-cabtxt")) d.cabecera.texto = q("#wbt-cabtxt").value;
      if (q("#wbt-cuerpo")) d.cuerpo = q("#wbt-cuerpo").value;
      if (q("#wbt-pie")) d.pie = q("#wbt-pie").value;
      ov.querySelectorAll("[data-btxt]").forEach((x) => { d.botones[+x.dataset.btxt].texto = x.value; });
      ov.querySelectorAll("[data-burl]").forEach((x) => { d.botones[+x.dataset.burl].url = x.value; });
      ov.querySelectorAll("[data-btel]").forEach((x) => { d.botones[+x.dataset.btel].telefono = x.value; });
    };
    const vista = () => { const v = ov.querySelector("#wbt-vista"); if (v) v.innerHTML = burbuja(d); const c = ov.querySelector("#wbt-cont"); if (c) c.textContent = aLlaves(d.cuerpo).length; mostrarErrores(); };
    let sel = [0, 0];
    const insertar = (antes, despues = "") => {
      const [a, b] = sel;
      d.cuerpo = d.cuerpo.slice(0, a) + antes + d.cuerpo.slice(a, b) + despues + d.cuerpo.slice(b);
      menuVars = false; pintar();
      const t2 = ov.querySelector("#wbt-cuerpo"); t2.focus();
      const pos = b + antes.length + despues.length; t2.setSelectionRange(pos, pos);
    };
    pintar();
    if (!soloVer) cargarModelos();
    // Recordar donde estaba el cursor del mensaje (al abrir el menu de variables se pierde el foco)
    const guardarSel = (e) => { if (e.target.id === "wbt-cuerpo") sel = [e.target.selectionStart, e.target.selectionEnd]; };
    ov.addEventListener("keyup", guardarSel); ov.addEventListener("mouseup", guardarSel);
    ov.addEventListener("input", (e) => { leer(); guardarSel(e); vista(); });
    ov.addEventListener("click", async (e) => {
      if (e.target === ov || e.target.closest("[data-cerrar]")) { ov.remove(); return; }
      if (soloVer) return;
      const mo = e.target.closest("[data-modelo],[data-modborrar],#wbt-modguardar");
      if (mo) {
        leer();
        if (mo.dataset.modelo) {
          const m = modelos.find((x) => String(x.id) === mo.dataset.modelo);
          if (!m) return;
          if (d.cuerpo.trim() && !confirm("Se reemplazará lo que has escrito por la plantilla “" + m.titulo + "”. ¿Seguir?")) return;
          const x = m.datos, xc = x.cabecera || {};
          if (!editando) { d.nombre = x.nombre || d.nombre; d.idioma = x.idioma || d.idioma; }
          d.categoria = x.categoria || "MARKETING";
          d.cabecera = { formato: xc.formato || "NONE", texto: xc.texto || "", media: xc.media || undefined, nombreArch: xc.media ? "Archivo de la plantilla" : "",
            local: xc.formato === "IMAGE" && xc.media ? (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatsapp/media/" + xc.media : "" };
          d.cuerpo = aNumerales(x.cuerpo || ""); d.pie = x.pie || ""; d.botones = JSON.parse(JSON.stringify(x.botones || []));
          pintar();
        } else if (mo.dataset.modborrar) {
          if (!confirm("¿Quitar esta plantilla predeterminada? Dejará de salirles a los usuarios.")) return;
          api("/modelos/" + mo.dataset.modborrar, { method: "DELETE" }).then(cargarModelos).catch((er) => aviso("Error", er.message, true));
        } else {
          if (!d.cuerpo.trim()) return aviso("Falta el mensaje", "Escribe el mensaje antes de guardarla.", true);
          if (["IMAGE", "VIDEO", "DOCUMENT"].includes(d.cabecera.formato) && !d.cabecera.media) return aviso("Falta el archivo", "Sube el archivo de la cabecera para guardarlo en la plantilla.", true);
          const titulo = prompt("Título de la plantilla predeterminada (lo verán los usuarios):", d.nombre ? normNombre(d.nombre).replace(/_/g, " ") : "");
          if (!titulo || !titulo.trim()) return;
          api("/modelos", { method: "POST", body: JSON.stringify({ titulo, datos: { nombre: normNombre(d.nombre), idioma: d.idioma, categoria: d.categoria,
            cabecera: { formato: d.cabecera.formato, texto: d.cabecera.texto, media: d.cabecera.media }, cuerpo: aLlaves(d.cuerpo), pie: d.pie, botones: d.botones } }) })
            .then(() => { aviso("Guardada", "Ya les sale a todos los usuarios como plantilla predeterminada."); cargarModelos(); })
            .catch((er) => aviso("No se pudo guardar", er.message, true));
        }
        return;
      }
      const el = e.target.closest("[data-cat],[data-cab],[data-varmenu],[data-var],[data-marca],[data-badd],[data-bquitar],#wbt-guardar");
      if (!el) { if (menuVars && !e.target.closest(".wbt-vars")) { menuVars = false; leer(); pintar(); } return; }
      leer();
      if (el.dataset.var) return insertar("#" + el.dataset.var + "#");
      if (el.dataset.marca) return insertar(el.dataset.marca, el.dataset.marca);
      if (el.dataset.cat) d.categoria = el.dataset.cat;
      else if (el.dataset.cab) {
        d.cabecera.formato = el.dataset.cab;
        d.cabecera.previa = base?.cabecera?.formato === el.dataset.cab ? base.cabecera.previa : "";
        delete d.cabecera.media; delete d.cabecera.local;
      }
      else if (el.hasAttribute("data-varmenu")) menuVars = !menuVars;
      else if (el.dataset.badd) d.botones.push({ tipo: el.dataset.badd, texto: "" });
      else if (el.dataset.bquitar) d.botones.splice(+el.dataset.bquitar, 1);
      else if (el.id === "wbt-guardar") {
        if (d.cabecera.subiendo) return aviso("Espera", "Aún se está subiendo el archivo.", true);
        intentado = true;
        const errs = validar();
        if (errs.length) {
          mostrarErrores();
          ov.querySelector("[data-err]:not(:empty)")?.scrollIntoView({ behavior: "smooth", block: "center" });
          return aviso("Revisa el template", errs[0].msg, true);
        }
        el.disabled = true; el.textContent = "Enviando a Meta…";
        try {
          const cuerpo = JSON.stringify({ tipo: tipoNuevo, conexion_id: d.conexion_id, nombre: d.nombre, idioma: d.idioma, categoria: d.categoria,
            cabecera: { formato: d.cabecera.formato, texto: d.cabecera.texto, media: d.cabecera.media }, cuerpo: aLlaves(d.cuerpo), pie: d.pie, botones: d.botones });
          if (editando) await api("/templates/" + d.id, { method: "PUT", body: cuerpo });
          else await api("/templates", { method: "POST", body: cuerpo });
          ov.remove();
          aviso("Enviado a Meta", "El template está en revisión. Suele tardar de unos minutos a unas horas.");
          alGuardar();
        } catch (er) { el.disabled = false; el.textContent = "📤 " + (editando ? "Guardar y enviar a Meta" : "Enviar a revisión de Meta"); aviso("Meta no lo aceptó", er.message, true); }
        return;
      }
      pintar();
    });
    ov.addEventListener("change", (e) => {
      if (e.target.id !== "wbt-arch" || !e.target.files[0]) return;
      const file = e.target.files[0];
      if (file.size > 8 * 1024 * 1024) return aviso("Archivo muy grande", "Máximo 8 MB.", true);
      leer();
      const h = d.cabecera;
      h.subiendo = true; h.local = h.formato === "IMAGE" ? URL.createObjectURL(file) : ""; pintar();
      const fr = new FileReader();
      fr.onload = async () => {
        try { const r = await api("/media", { method: "POST", body: JSON.stringify({ nombre: file.name, mime: file.type, base64: fr.result }) }); h.media = r.token; h.nombreArch = file.name; }
        catch (er) { h.local = ""; aviso("No se pudo subir", er.message, true); }
        h.subiendo = false; leer(); pintar();
      };
      fr.readAsDataURL(file);
    });
  }

  // Lista de templates dentro de Automatizaciones > Templates automaticos.
  // Devuelve las acciones de los botones de la cabecera de esa pestaña.
  window.wbBurbuja = burbuja;
  window.wbAEditor = aEditor;
  window.wbTplEstilos = estilos;
  window.wbTemplatesEn = function (box, tipo = "automatico") {
    estilos();
    let datos = { templates: [], conexiones: [], errores: [] }, q = "", cargando = true, error = "";
    const visibles = () => datos.templates.filter((t) => (t.tipo || "automatico") === tipo).filter((t) => !q || (t.name + " " + JSON.stringify(t.components || "")).toLowerCase().includes(q.toLowerCase()));

    const tabla = () => {
      if (cargando) return '<div class="wbt-vacio">Cargando templates desde Meta…</div>';
      if (error) return `<div class="wbt-vacio">⚠️ ${esc(error)}</div>`;
      if (!datos.conexiones.length) return `<div class="wbt-vacio"><div style="font-size:44px">📄</div><b style="color:inherit">Primero conecta tu número de WhatsApp</b><span>Los templates pertenecen a tu cuenta de WhatsApp Business.</span><button class="wbt-b azul" onclick="abrirWhatbot('integraciones')">Ir a Integraciones</button></div>`;
      if (!datos.templates.some((t) => (t.tipo || "automatico") === tipo)) return `<div class="wbt-vacio"><div style="font-size:44px">📄</div><b style="color:inherit">Aún no tienes templates aquí</b><span>Crea el primero con el botón “+ Crear template”${datos.templates.length ? " o pásalo desde la otra pestaña con el botón ⇄" : ""}.</span></div>`;
      const varios = datos.conexiones.length > 1;
      const vis = visibles();
      return `<div style="padding:4px 22px 20px;overflow-x:auto"><table>
        <thead><tr><th>#</th><th>ID</th><th>Nombre</th><th>Categoría</th><th>Cabecera</th><th>Estado</th>${varios ? "<th>Número</th>" : ""}<th style="text-align:right">Acciones</th></tr></thead>
        <tbody>${vis.map((t, i) => {
          const e = ESTADOS[t.status] || [t.status, "#6b7280", "#f3f4f6"];
          const H = (t.components || []).find((x) => x.type === "HEADER");
          const motivo = t.status === "REJECTED" && t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : "";
          return `<tr>
            <td style="font-weight:700">${i + 1}</td>
            <td style="color:#6b7280;font-size:12.5px">${esc(t.id)}</td>
            <td><b>${esc(t.name)}</b><div style="font-size:11.5px;color:#6b7280">${esc(IDIOMAS[t.language] || t.language)}</div></td>
            <td>${esc(CATEGORIAS[t.category] || t.category)}</td>
            <td>${H ? esc(CABECERAS[H.format]?.[1] || H.format) : "—"}</td>
            <td><span class="wbt-pill" style="color:${e[1]};background:${e[2]}" ${motivo ? `title="Motivo: ${esc(motivo)}"` : ""}>${esc(e[0])}</span></td>
            ${varios ? `<td style="white-space:nowrap">${esc(t.numero)}</td>` : ""}
            <td style="text-align:right;white-space:nowrap">
              <button class="wbt-acc" data-ver="${i}" title="Ver">${wbIco("ver")}</button>
              <button class="wbt-acc" data-editar="${i}" title="Editar">${wbIco("editar")}</button>
              <button class="wbt-acc" data-duplicar="${i}" title="Duplicar">${wbIco("duplicar")}</button>
              <button class="wbt-acc" data-mover="${i}" title="${tipo === "respuesta" ? "Pasar a Templates automáticos" : "Pasar a Templates respuestas"}">${wbIco("mover")}</button>
              <button class="wbt-acc rojo" data-borrar="${i}" title="Eliminar">${wbIco("borrar")}</button>
            </td></tr>`;
        }).join("")}</tbody></table>${!vis.length ? '<div class="wbt-vacio">Ningún template coincide con la búsqueda.</div>' : ""}</div>`;
    };
    const pintar = () => {
      box.innerHTML = `<div class="wbt">
        ${datos.errores?.length ? `<div style="margin:14px 22px 0;padding:10px 14px;border-radius:10px;background:#fee2e2;color:#991b1b;font-size:13px">⚠️ ${datos.errores.map(esc).join("<br>")}</div>` : ""}
        <div style="padding:16px 22px 8px"><input id="wbt-buscar" class="wbt-in" style="max-width:340px" placeholder="Buscar template…" value="${esc(q)}"></div>
        <div id="wbt-tabla">${tabla()}</div></div>`;
    };
    const cargar = async () => {
      cargando = true; error = ""; pintar();
      try { datos = await api("/templates"); } catch (e) { error = e.message; }
      cargando = false; pintar();
    };
    cargar();

    box.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-ver],[data-editar],[data-duplicar],[data-borrar],[data-mover]");
      if (!b) return;
      const t = visibles()[Number(b.dataset.ver ?? b.dataset.editar ?? b.dataset.duplicar ?? b.dataset.borrar ?? b.dataset.mover)];
      if (!t) return;
      if (b.dataset.mover) {
        const otro = tipo === "respuesta" ? "automatico" : "respuesta";
        try {
          await api("/templates/tipo", { method: "POST", body: JSON.stringify({ conexion_id: t.conexion_id, nombre: t.name, idioma: t.language, tipo: otro }) });
          t.tipo = otro;
          aviso("Movido", otro === "respuesta" ? "Ahora está en Templates respuestas." : "Ahora está en Templates automáticos.");
          const tb = box.querySelector("#wbt-tabla"); if (tb) tb.innerHTML = tabla();
        } catch (er) { aviso("No se pudo mover", er.message, true); }
        return;
      }
      if (b.dataset.ver) editor(aEditor(t), "ver", datos.conexiones, cargar, datos.templates);
      else if (b.dataset.editar) editor(aEditor(t), "editar", datos.conexiones, cargar, datos.templates);
      else if (b.dataset.duplicar) editor(aEditor(t), "duplicar", datos.conexiones, cargar, datos.templates, tipo);
      else if (confirm(`¿Eliminar el template "${t.name}"? Se borra también en Meta y no se puede deshacer.`)) {
        try { await api(`/templates/${t.id}?conexion_id=${t.conexion_id}&nombre=${encodeURIComponent(t.name)}`, { method: "DELETE" }); aviso("Eliminado", "Template eliminado en Meta."); cargar(); }
        catch (er) { aviso("No se pudo eliminar", er.message, true); }
      }
    });
    box.addEventListener("input", (e) => {
      if (e.target.id !== "wbt-buscar") return;
      q = e.target.value;
      const tb = box.querySelector("#wbt-tabla"); if (tb) tb.innerHTML = tabla();
    });
    return {
      sincronizar: cargar,
      nuevo: () => datos.conexiones.length ? editor(null, "nuevo", datos.conexiones, cargar, datos.templates, tipo) : aviso("Sin número", "Primero conecta tu número en Integraciones.", true),
    };
  };
})();

// =====================================================================
// WHATBOT — Webhook de Shopify (flujos: pedido de Shopify -> template)
// =====================================================================
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const BASE = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot";
  async function api(ruta, opts = {}) {
    const r = await fetch(BASE + ruta, { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const aviso = (t, m, err) => (typeof showToast === "function" ? showToast(t, m, err ? "#dc2626" : "#22c55e") : alert(m));
  const copiar = (txt) => (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(() => aviso("Copiado", "Enlace copiado al portapapeles.")).catch(() => prompt("Copia el enlace:", txt));

  const FORMATOS = [["", "Sin formato"], ["lista", "Unir lista (concat-list-items)"]];
  const SEPARADORES = [[", ", "Coma  ( , )"], [" - ", "Guion  ( - )"], [" / ", "Barra  ( / )"], [" | ", "Barra vertical  ( | )"], [" · ", "Punto  ( · )"], [" + ", "Más  ( + )"], [" ", "Espacio"]];
  const DATOS_ITEM = { name: "Nombre completo (name)", title: "Nombre del producto (title)", variant_title: "Variante (variant_title)", quantity: "Cantidad (quantity)",
    price: "Precio (price)", sku: "SKU (sku)", vendor: "Proveedor (vendor)" };
  const OPS = [["igual", "Igual (=)"], ["distinto", "Distinto (≠)"], ["contiene", "Contiene"], ["no_contiene", "No contiene"], ["empieza", "Empieza por"],
    ["vacio", "Está vacío"], ["no_vacio", "No está vacío"], ["mayor", "Mayor que"], ["menor", "Menor que"]];
  // Todos los campos del pedido: [ruta, valor]. En listas de objetos añade "lista>*>campo" (todos juntos)
  function aplanar(o, pre = "", out = []) {
    if (out.length > 900) return out;
    if (Array.isArray(o)) {
      if (o.length && o[0] && typeof o[0] === "object" && !Array.isArray(o[0])) {
        out.push([pre, `(${o.length} elemento${o.length === 1 ? "" : "s"})`]);
        for (const k of Object.keys(o[0])) if (o[0][k] == null || typeof o[0][k] !== "object") out.push([`${pre}>*>${k}`, o.map((x) => x && x[k]).filter((x) => x != null && x !== "").join(", ")]);
      }
      o.slice(0, 3).forEach((x, i) => aplanar(x, pre ? `${pre}>${i}` : String(i), out));
    } else if (o && typeof o === "object") {
      for (const k of Object.keys(o)) aplanar(o[k], pre ? `${pre}>${k}` : k, out);
    } else if (pre) out.push([pre, o == null ? "" : String(o)]);
    return out;
  }
  const leer = (o, ruta) => String(ruta || "").split(">").filter(Boolean).reduce((a, k) => (a == null ? a : a[k]), o);
  const corto = (v) => { const s = String(v ?? ""); return s.length > 38 ? s.slice(0, 36) + "…" : s; };

  function estilos() {
    if (window.wbTplEstilos) window.wbTplEstilos();
    if (document.getElementById("wbf-css")) return;
    const s = document.createElement("style");
    s.id = "wbf-css";
    s.textContent = `
      .wbf table{width:100%;border-collapse:collapse;font-size:13.5px}
      .wbf th{padding:10px 10px;border-bottom:1px solid var(--border);text-align:left;color:#6b7280;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px;white-space:nowrap}
      .wbf td{padding:14px 10px;border-bottom:1px solid var(--border);vertical-align:middle}
      .wbf tr:hover td{background:#f8fcff}
      .wbf-st{min-width:104px}.wbf-st b{font-size:13px}.wbf-st small{display:block;color:#6b7280;font-size:11.5px}
      .wbf-bar{height:5px;border-radius:9px;background:#e5e7eb;margin-top:4px;overflow:hidden}.wbf-bar i{display:block;height:100%;border-radius:9px}
      .wbf-sw{position:relative;display:inline-block;width:42px;height:24px;flex-shrink:0}.wbf-sw input{opacity:0;width:0;height:0}
      .wbf-sw span{position:absolute;inset:0;border-radius:24px;background:#d1d5db;cursor:pointer;transition:.2s}
      .wbf-sw span::before{content:"";position:absolute;width:18px;height:18px;left:3px;top:3px;border-radius:50%;background:#fff;transition:.2s;box-shadow:0 1px 3px rgba(0,0,0,.2)}
      .wbf-sw input:checked+span{background:#22c55e}.wbf-sw input:checked+span::before{transform:translateX(18px)}
      .wbf-url{display:flex;gap:8px}.wbf-url input{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;background:#f8fafc}
      .wbf-tabs{display:inline-flex;gap:4px;padding:4px;border:1px solid #e5e7eb;border-radius:11px;background:#f8fafc;flex-wrap:wrap}
      .wbf-tabs button{border:none;background:none;height:32px;padding:0 12px;border-radius:8px;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;color:#4b5563}
      .wbf-tabs button.on{background:#fff;color:#0369a1;box-shadow:0 1px 3px rgba(0,0,0,.1)}
      .wbf-fila{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:8px;padding:10px 0;border-bottom:1px dashed #e5e7eb}
      .wbf-fila:last-child{border-bottom:none}
      .wbf-et{grid-column:1/-1;font-size:11.5px;font-weight:800;letter-spacing:.3px;text-transform:uppercase;color:#16a34a}
      .wbf-lab{display:flex;flex-direction:column;gap:5px;font-size:12px;font-weight:600;color:#4b5563}
      .wbf-et.tel{color:#ea580c}.wbf-et.bot{color:#2563eb}
      .wbf-res{grid-column:1/-1;font-size:12px;color:#6b7280}.wbf-res b{color:#111827}.wbf-res .mal{color:#b45309}
      .wbf-regla{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,.8fr) minmax(0,1fr) 22px 30px;gap:8px;align-items:center}
      .wbf-x{width:30px;height:30px;border:none;border-radius:8px;background:#fee2e2;color:#dc2626;cursor:pointer;font-weight:800}
      .wbf-ok{font-weight:800;text-align:center}.wbf-help{font-size:12.5px;color:#4b5563;line-height:1.6;background:#f8fafc;border-radius:10px;padding:10px 14px}
      .wbf-help ol{margin:6px 0 0;padding-left:20px}
      .wbf-radio{display:flex;flex-direction:column;gap:6px}.wbf-radio label{flex-direction:row!important;align-items:center;gap:8px!important;font-weight:600}
      .wbf-pie{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 22px;border-top:1px solid #e5e7eb;flex-wrap:wrap}
      .wbf-dd{position:relative;min-width:0}
      .wbf-dd::after{content:"▾";position:absolute;right:12px;top:11px;color:#6b7280;pointer-events:none;font-size:13px}
      .wbf-ddb{text-align:left;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:30px!important;color:#111827}
      .wbf-ddb.vacio{color:#9ca3af}
      .wbf-ddp{position:absolute;left:0;right:0;min-width:300px;top:44px;z-index:30;background:#fff;border:1px solid #d1d5db;border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,.18);padding:8px}
      .wbf-ddl{max-height:290px;overflow:auto;margin-top:6px}
      .wbf-ddl [data-ddv]{padding:7px 10px;border-radius:7px;cursor:pointer;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .wbf-ddl [data-ddv]:hover,.wbf-ddl [data-ddv].act{background:#e0f2fe}
      .wbf-ddl [data-ddv].sel{background:#0ea5e9;color:#fff}
      .wbf-ddg{font-size:11px;font-weight:800;color:#6b7280;padding:8px 10px 4px;text-transform:uppercase;letter-spacing:.3px}
      .wbf-lista{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;gap:8px;background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:10px}
      .wbf-lista label{font-size:12px;color:#4b5563}
      .wbf-def{grid-column:1/-1;font-family:ui-monospace,Consolas,monospace;font-size:12px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:8px 10px;overflow-x:auto;white-space:nowrap}
      .wbf-dato{font-size:12.5px;padding:10px 12px;border-radius:10px;background:#f8fafc;border:1px solid #e5e7eb;line-height:1.6}
    `;
    document.head.appendChild(s);
  }

  const ESTADO_ENVIO = { enviado: ["Enviado", "#0284c7", "#e0f2fe"], delivered: ["Entregado", "#16a34a", "#dcfce7"], read: ["Leído", "#ca8a04", "#fef9c3"],
    failed: ["Fallido", "#dc2626", "#fee2e2"], fallido: ["Fallido", "#dc2626", "#fee2e2"], omitido: ["No cumple condición", "#6b7280", "#f3f4f6"],
    pendiente: ["En espera", "#7c3aed", "#ede9fe"], enviando: ["Enviando", "#7c3aed", "#ede9fe"] };

  function registro(f) {
    document.getElementById("wbt-modal")?.remove();
    const ov = document.createElement("div");
    ov.id = "wbt-modal"; ov.className = "wbt-m";
    ov.innerHTML = `<div class="wbt-mc" style="max-width:900px"><div class="wbt-mh"><b style="font-size:16px">📊 Registro · ${esc(f.nombre)}</b><button data-cerrar style="border:none;background:none;font-size:24px;cursor:pointer;color:#6b7280;line-height:1">×</button></div>
      <div id="wbf-reg" style="padding:10px 22px 22px;overflow:auto"><div class="wbt-vacio">Cargando…</div></div></div>`;
    document.body.appendChild(ov);
    ov.addEventListener("click", (e) => { if (e.target === ov || e.target.closest("[data-cerrar]")) ov.remove(); });
    api("/flujos/" + f.id + "/registro").then((filas) => {
      const box = ov.querySelector("#wbf-reg");
      if (!filas.length) { box.innerHTML = '<div class="wbt-vacio">Aún no ha llegado ningún pedido a este flujo.</div>'; return; }
      box.innerHTML = `<div class="wbf"><table><thead><tr><th>Fecha</th><th>Pedido</th><th>Teléfono</th><th>Estado</th><th>Detalle</th></tr></thead><tbody>${filas.map((x) => {
        const k = x.estado === "enviado" && ["delivered", "read", "failed"].includes(x.mestado) ? x.mestado : x.estado;
        const e = ESTADO_ENVIO[k] || [k, "#6b7280", "#f3f4f6"];
        const acc = Object.values(JSON.parse(x.acciones || "{}")).join(" · ");
        const det = [x.estado === "pendiente" ? "Se enviará el " + new Date(x.enviar_at).toLocaleString("es-ES") : x.motivo || x.merror || "", acc].filter(Boolean).join(" · ");
        return `<tr><td style="white-space:nowrap">${esc(new Date(x.created_at).toLocaleString("es-ES"))}</td><td><b>${esc(x.pedido || "—")}</b></td>
          <td style="white-space:nowrap">${x.telefono ? "+" + esc(x.telefono) : "—"}</td><td><span class="wbt-pill" style="color:${e[1]};background:${e[2]}">${esc(e[0])}</span></td>
          <td style="font-size:12.5px;color:#6b7280">${esc(det)}</td></tr>`;
      }).join("")}</tbody></table></div>`;
    }).catch((er) => { ov.querySelector("#wbf-reg").innerHTML = `<div class="wbt-vacio">⚠️ ${esc(er.message)}</div>`; });
  }

  // ---------- Editor de un flujo ----------
  async function editor(id, nuevo, alCerrar) {
    document.getElementById("wbt-modal")?.remove();
    const ov = document.createElement("div");
    ov.id = "wbt-modal"; ov.className = "wbt-m";
    ov.innerHTML = '<div class="wbt-mc"><div class="wbt-vacio">Cargando…</div></div>';
    document.body.appendChild(ov);
    let f, datos, respuestas = [], errorResp = "";
    try {
      [f, datos, respuestas] = await Promise.all([api("/flujos/" + id), api("/templates"), api("/respuestas").catch((e) => { errorResp = e.message; return []; })]);
    } catch (er) { ov.remove(); return aviso("Error", er.message, true); }
    const cfg = f.config;
    const btn = (i) => { const v = cfg.botones[i]; return (cfg.botones[i] = v && typeof v === "object" ? v : { respuesta: Number(v) || 0, accion: "", etiqueta: "" }); };
    for (const m of [cfg.telefono, ...Object.values(cfg.vars)]) m._fijo = !m.ruta && !!m.fijo;
    let muestra = f.muestra, vista = null, origen = "real", esperando = null, guardado = !nuevo;

    const aprobados = () => datos.templates.filter((t) => t.conexion_id === f.conexion_id && t.status === "APPROVED");
    const tpl = () => aprobados().find((t) => t.name === f.template && t.language === f.idioma);
    const varsDe = (t) => { const B = (t?.components || []).find((x) => x.type === "BODY"); return [...new Set([...String(B?.text || "").matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]))]; };
    const botonesDe = (t) => ((t?.components || []).find((x) => x.type === "BUTTONS")?.buttons || []).map((b, i) => ({ ...b, i })).filter((b) => b.type === "QUICK_REPLY");
    const VACIO = () => ({ ruta: "", formato: "", fijo: "" });
    const completarVars = () => { for (const v of varsDe(tpl())) if (!cfg.vars[v]) cfg.vars[v] = VACIO(); };
    completarVars();

    const campos = () => (muestra ? aplanar(muestra) : []);
    const txtCampo = ([r, v]) => r + (v != null && v !== "" ? " : " + corto(v) : "");
    // Opciones del desplegable: [valor, texto, grupo]
    const opcionesDe = (conFijo) => {
      const lista = campos(), out = [];
      if (conFijo) out.push(["__fijo", "✍️ Texto fijo (escribirlo yo)", ""]);
      lista.forEach((x) => out.push([x[0], txtCampo(x), conFijo ? "Datos del webhook" : ""]));
      return out;
    };
    const dd = (id, m, conFijo) => {
      const op = m._fijo ? ["__fijo", "✍️ Texto fijo"] : opcionesDe(false).find((o) => o[0] === m.ruta);
      const t = op ? op[1] : m.ruta || "Elige un campo…";
      return `<div class="wbf-dd" data-dd="${esc(id)}" data-confijo="${conFijo ? 1 : ""}"><button type="button" class="wbt-in wbf-ddb ${m._fijo || m.ruta ? "" : "vacio"}" title="${esc(t)}">${esc(t)}</button></div>`;
    };
    const valorDd = (id) => { const [k, x] = [id.slice(0, 2), id.slice(2)]; return k === "r:" ? cfg.reglas.lista[Number(x)] : mapaDe(x); };
    const abrirDd = (w) => {
      ov.querySelectorAll(".wbf-ddp").forEach((p) => p.remove());
      const m = valorDd(w.dataset.dd), ops = opcionesDe(!!w.dataset.confijo);
      const p = document.createElement("div");
      p.className = "wbf-ddp";
      p.innerHTML = '<input class="wbt-in" placeholder="🔍 Buscar campo (ej.: phone, total, name)…"><div class="wbf-ddl"></div>';
      w.appendChild(p);
      const inp = p.querySelector("input"), l = p.querySelector(".wbf-ddl");
      const pintarL = () => {
        const q = inp.value.trim().toLowerCase();
        let g = null, h = "";
        const vis = ops.filter((o) => !q || o[1].toLowerCase().includes(q));
        for (const o of vis) {
          if (o[2] && o[2] !== g) { g = o[2]; h += `<div class="wbf-ddg">${esc(g)}</div>`; }
          const sel = m._fijo ? o[0] === "__fijo" : o[0] === m.ruta;
          h += `<div data-ddv="${esc(o[0])}" class="${sel ? "sel" : ""}" title="${esc(o[1])}">${esc(o[1])}</div>`;
        }
        if (q && !vis.length) h = `<div class="wbf-ddg" style="text-transform:none">Ningún campo contiene “${esc(q)}”</div>`;
        l.innerHTML = h;
        const a = l.querySelector("[data-ddv]"); if (a && q) a.classList.add("act");
      };
      pintarL();
      inp.addEventListener("input", pintarL);
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Escape") p.remove();
        if (e.key === "Enter") { e.preventDefault(); const a = l.querySelector(".act") || l.querySelector("[data-ddv]"); if (a) elegirDd(w.dataset.dd, a.dataset.ddv); }
      });
      l.querySelector(".sel")?.scrollIntoView({ block: "center" });
      inp.focus();
    };
    const datosItem = (m) => {
      const v = muestra && m.ruta ? leer(muestra, m.ruta) : null;
      const claves = Array.isArray(v) && v[0] && typeof v[0] === "object" ? Object.keys(v[0]).filter((k) => v[0][k] == null || typeof v[0][k] !== "object") : Object.keys(DATOS_ITEM);
      return claves.sort((a, b) => (DATOS_ITEM[a] ? 0 : 1) - (DATOS_ITEM[b] ? 0 : 1));
    };
    const definicion = (nombre, m) => `<span style="color:#16a34a;font-weight:700">${esc(nombre)}</span> = <span style="color:#ea580c;font-weight:700">concat-list-items</span>( <i>subject</i>: <span style="color:#2563eb">${esc(m.ruta || "?")}</span> , <i>glue</i>: <span style="color:#2563eb">"${esc(m.sep ?? ", ")}"</span> , <i>position</i>: <span style="color:#2563eb">${esc(m.campo || "name")}</span> )`;
    const mapaDe = (clave) => (clave === "telefono" ? cfg.telefono : cfg.vars[clave.slice(4)]);
    const fila = (clave, etiqueta, clase, conFijo = true, conFormato = true) => {
      const m = mapaDe(clave);
      return `<div class="wbf-fila" data-mapa="${esc(clave)}">
        <div class="wbf-et ${clase}">${etiqueta}</div>
        ${dd("m:" + clave, m, conFijo)}
        ${m._fijo ? `<input class="wbt-in" data-fijo value="${esc(m.fijo)}" placeholder="Escribe el texto">` : conFormato ? `<select class="wbt-in" data-formato>${FORMATOS.map(([k, t]) => `<option value="${k}" ${m.formato === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>` : "<span></span>"}
        ${!m._fijo && m.formato === "lista" ? `<div class="wbf-lista">
          <label>Dato de cada elemento (position)<select class="wbt-in" data-lcampo>${datosItem(m).map((k) => `<option value="${esc(k)}" ${(m.campo || "name") === k ? "selected" : ""}>${esc(DATOS_ITEM[k] || k)}</option>`).join("")}</select></label>
          <label>Separador (glue)<select class="wbt-in" data-lsep>${SEPARADORES.map(([k, t]) => `<option value="${esc(k)}" ${(m.sep ?? ", ") === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
          <div class="wbf-def">${definicion(clave.startsWith("var:") ? clave.slice(4) : clave, m)}</div></div>` : ""}
        <div class="wbf-res" data-res="${esc(clave)}"></div></div>`;
    };

    const pintar = () => {
      const t = tpl(), vars = varsDe(t), bots = botonesDe(t);
      const varios = datos.conexiones.length > 1;
      const reglas = cfg.reglas.lista;
      const arriba = ov.querySelector(".wbt-mb")?.scrollTop || 0;
      ov.innerHTML = `<div class="wbt-mc" style="max-width:1180px">
        <div class="wbt-mh"><b style="font-size:16px">🔗 ${nuevo && !guardado ? "Nuevo flujo" : "Editar flujo"} · Webhook de Shopify</b><button data-cerrar style="border:none;background:none;font-size:24px;cursor:pointer;color:#6b7280;line-height:1">×</button></div>
        <div class="wbt-mb" style="grid-template-columns:minmax(0,1fr) 360px">
          <div style="display:flex;flex-direction:column;gap:14px">
            <div class="wbt-sec"><b>⚙️ Detalles del flujo</b><small>Ponle un nombre y elige el template de WhatsApp que se enviará.</small>
              <div style="display:grid;grid-template-columns:${varios ? "1fr 1fr 1fr" : "1fr 1fr"};gap:10px">
                <label>Nombre del flujo *<input class="wbt-in" id="wbf-nombre" value="${esc(f.nombre)}" maxlength="120" placeholder="Ej.: CONFIRMACIONES TIENDA"></label>
                ${varios ? `<label>Número de WhatsApp<select class="wbt-in" id="wbf-con">${datos.conexiones.map((c) => `<option value="${c.id}" ${c.id === f.conexion_id ? "selected" : ""}>${esc(c.numero || c.nombre || "Número " + c.id)}</option>`).join("")}</select></label>` : ""}
                <label>Template *<select class="wbt-in" id="wbf-tpl"><option value="">— Elige un template aprobado —</option>${aprobados().map((x) => `<option value="${esc(x.name + "|" + x.language)}" ${t && t.id === x.id ? "selected" : ""}>${esc(x.name)} (${esc(x.language)})</option>`).join("")}</select></label>
              </div>
              ${!aprobados().length ? '<div class="wbf-help">No tienes templates <b>aprobados</b> en este número. Créalo en <b>Templates automáticos</b> y espera a que Meta lo apruebe.</div>' : ""}
              ${f.template && !t ? `<div class="wbf-help" style="background:#fef3c7;color:#92400e">⚠️ El template <b>${esc(f.template)}</b> ya no está aprobado o no existe en Meta. Elige otro.</div>` : ""}
            </div>

            <div class="wbt-sec"><b>⚡ Enlace del webhook</b><small>Pega este enlace en Shopify para que te mande los pedidos.</small>
              <div class="wbf-url"><input class="wbt-in" readonly value="${esc(f.url)}" onclick="this.select()"><button class="wbt-b azul" data-copiar>Copiar</button></div>
              <details class="wbf-help"><summary style="cursor:pointer;font-weight:700">¿Cómo lo pongo en Shopify?</summary><ol>
                <li>En Shopify entra en <b>Configuración → Notificaciones → Webhooks</b>.</li>
                <li>Pulsa <b>Crear webhook</b>.</li>
                <li>Evento: <b>Creación de pedido</b> (o el que quieras, por ejemplo <b>Preparación de pedido</b> para el número de seguimiento).</li>
                <li>Formato: <b>JSON</b>. URL: pega el enlace de arriba. Versión: la más reciente.</li>
                <li>Guarda. Luego pulsa abajo <b>Capturar respuesta del webhook</b> y haz un pedido de prueba.</li></ol></details>
              <div class="wbf-tabs">${[["real", "⚡ Respuesta en tiempo real"], ["json", "{ } JSON propio"]].map(([k, l]) => `<button data-origen="${k}" class="${origen === k ? "on" : ""}">${l}</button>`).join("")}</div>
              ${origen === "real" ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button class="wbt-b" data-esperar>${esperando ? "⏹ Dejar de esperar" : muestra ? "↻ Volver a capturar" : "✓ Capturar respuesta del webhook"}</button>
                <span style="font-size:12.5px;color:#6b7280">${esperando ? "⏳ Esperando datos… haz ahora un pedido en tu tienda (o un pedido de prueba)." : "Pulsa capturar y haz un pedido en tu tienda: sus datos se cargarán aquí."}</span></div>`
              : `<textarea class="wbt-in" id="wbf-json" style="min-height:120px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder='{ "name": "#1001", "billing_address": { "phone": "+34600000000" } }'></textarea><div><button class="wbt-b" data-usarjson>Usar este JSON</button></div>`}
              <div class="wbf-dato">${muestra ? `✅ Pedido de muestra: <b>${esc(muestra.name || muestra.id || "—")}</b>${f.muestra_at ? " · recibido el " + esc(new Date(f.muestra_at).toLocaleString("es-ES")) : ""}` : "Aún no se han capturado datos. Cuando lleguen, aparecerán aquí abajo los pasos para asignar los datos, la espera y las condiciones."}</div>
            </div>

            ${muestra ? `<div class="wbt-sec"><b>🧩 Asignar los datos del webhook</b><small>Elige de qué campo de los datos capturados sale cada dato del template.</small>
              <div>
                ${fila("telefono", "📞 Teléfono *", "tel", false, false)}
                ${vars.map((v) => fila("var:" + v, "# Variable: " + esc(v) + " *", "")).join("")}
                ${!t ? '<div class="wbf-res" style="padding:8px 0">Elige un template para ver sus variables.</div>' : !vars.length ? '<div class="wbf-res" style="padding:8px 0">Este template no tiene variables.</div>' : ""}
                ${bots.map((b) => { const o = btn(b.i); return `<div class="wbf-fila"><div class="wbf-et bot">👆 Botón: ${esc(b.text)}</div>
                  <label class="wbf-lab">Respuesta automática<span style="display:flex;gap:8px"><select class="wbt-in" data-boton="${b.i}">
                    <option value="">— Selecciona una respuesta automática —</option>
                    ${respuestas.map((r) => `<option value="${r.id}" ${o.respuesta === r.id ? "selected" : ""}>💬 ${esc(r.titulo)}</option>`).join("")}</select>
                    <button class="wbt-b" data-recargar-resp title="Actualizar la lista de respuestas automáticas" style="flex-shrink:0">↻</button></span></label>
                  <label class="wbf-lab">Acción en Shopify<select class="wbt-in" data-baccion="${b.i}">
                    <option value="">Ninguna</option>
                    <option value="etiqueta" ${o.accion === "etiqueta" ? "selected" : ""}>🏷️ ETIQUETA EN SHOPIFY</option>
                    <option value="cancelar" ${o.accion === "cancelar" ? "selected" : ""}>❌ CANCELAR PEDIDO</option></select></label>
                  ${o.accion === "etiqueta" ? `<label class="wbf-lab" style="grid-column:1/-1">Etiqueta que se añadirá al pedido en Shopify *<input class="wbt-in" data-betiqueta="${b.i}" value="${esc(o.etiqueta)}" maxlength="40" placeholder="Ej.: CONFIRMADO"></label>` : ""}
                  <div class="wbf-res" style="grid-column:1/-1">${errorResp ? `<span class="mal">⚠️ No se pudieron cargar las respuestas automáticas: ${esc(errorResp)}</span>`
                    : !respuestas.length ? '<span class="mal">Aún no tienes respuestas automáticas. Créala en la pestaña <b>Respuestas automáticas</b> y pulsa ↻.</span>'
                    : !o.respuesta ? '<span class="mal">Recuerda que debes seleccionar una respuesta automática para darle una función real a tu botón.</span>'
                    : "Cuando el cliente pulse este botón, el bot le enviará esta respuesta automática."}
                    ${o.accion === "etiqueta" ? `<br>🏷️ Además, se añadirá la etiqueta <b>${esc(o.etiqueta || "…")}</b> al pedido en Shopify (las etiquetas que ya tenga se mantienen).`
                    : o.accion === "cancelar" ? "<br>❌ Además, se cancelará el pedido en Shopify (se repone el stock, sin reembolso ni aviso al cliente). Shopify no deja cancelar pedidos ya preparados o enviados." : ""}</div></div>`; }).join("")}
              </div>
            </div>

            <div class="wbt-sec"><b>⏱️ Enviar el mensaje con espera</b>
              <div style="display:flex;align-items:center;gap:10px"><span>Esperar</span><input class="wbt-in" id="wbf-espera" type="number" min="0" max="10080" value="${cfg.espera}" style="width:110px"><span>minutos después de que llegue el pedido</span></div>
              <small>0 = se envía al momento.</small>
            </div>

            <div class="wbt-sec"><div style="display:flex;justify-content:space-between;align-items:center"><b>🔎 Enviar solo si se cumplen estas condiciones</b><button class="wbt-b" data-regla style="height:32px">+ Añadir regla</button></div>
              ${reglas.length ? `<div class="wbf-radio"><label><input type="radio" name="wbf-modo" value="alguna" ${cfg.reglas.modo !== "todas" ? "checked" : ""}> Enviar si se cumple <b>alguna</b> regla</label>
                <label><input type="radio" name="wbf-modo" value="todas" ${cfg.reglas.modo === "todas" ? "checked" : ""}> Enviar solo si se cumplen <b>todas</b></label></div>
                ${reglas.map((r, i) => `<div class="wbf-regla" data-regla-i="${i}">${dd("r:" + i, r, false)}
                  <select class="wbt-in" data-rop>${OPS.map(([k, l]) => `<option value="${k}" ${r.op === k ? "selected" : ""}>${l}</option>`).join("")}</select>
                  <input class="wbt-in" data-rvalor value="${esc(r.valor)}" placeholder="Valor (ej.: Cash on Delivery (COD))" ${["vacio", "no_vacio"].includes(r.op) ? 'style="visibility:hidden"' : ""}>
                  <span class="wbf-ok" data-rok="${i}"></span><button class="wbf-x" data-rquitar="${i}" title="Quitar">✕</button></div>`).join("")}`
                : '<small>Sin reglas: se envía con todos los pedidos. Ejemplo: <b>payment_gateway_names>0</b> igual a <b>Cash on Delivery (COD)</b> para escribir solo a los pedidos contra reembolso, o <b>tags</b> contiene <b>COD</b>.</small>'}
              <div id="wbf-cumple"></div>
            </div>` : ""}
          </div>
          <div class="wbt-prev" style="display:flex;flex-direction:column;gap:12px">
            <b style="font-size:14px">Vista previa ${muestra ? "con el pedido de muestra" : ""}</b>
            <div id="wbf-prev"></div>
            ${muestra ? `<div class="wbt-sec"><b>📲 Enviar una prueba</b><small>Manda ya el template con el pedido de muestra (sin mirar las condiciones). Guarda antes los cambios.</small>
              <input class="wbt-in" id="wbf-tel" placeholder="+34 600 000 000"><button class="wbt-b" data-prueba>Enviar prueba</button></div>` : ""}
          </div>
        </div>
        <div class="wbf-pie"><label style="display:flex;align-items:center;gap:10px;font-weight:700"><span class="wbf-sw"><input type="checkbox" id="wbf-activo" ${f.activo ? "checked" : ""}><span></span></span> Flujo activo</label>
          <span style="display:flex;gap:10px"><button class="wbt-b" data-cerrar>Cancelar</button><button class="wbt-b azul" data-guardar>💾 Guardar flujo</button></span></div>
      </div>`;
      // Volver a donde estaba (al redibujar, la ventana subia arriba del todo)
      const mb = ov.querySelector(".wbt-mb"); if (mb) mb.scrollTop = arriba;
      pintarVista();
    };

    // Resultado con el pedido de muestra (lo calcula el servidor, igual que al enviar)
    const pintarVista = () => {
      const t = tpl();
      const prev = ov.querySelector("#wbf-prev");
      if (prev) {
        if (!t) prev.innerHTML = '<div class="wbt-wa" style="display:flex;align-items:center;justify-content:center;color:#6b7280;font-size:13px">Elige un template</div>';
        else {
          const d = window.wbAEditor ? window.wbAEditor(t) : { cuerpo: "" };
          const val = (vista && vista.valores) || {};
          d.cuerpo = String(d.cuerpo || "").replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (m, v) => (val[v] ? val[v] : m));
          prev.innerHTML = window.wbBurbuja ? window.wbBurbuja(d) : esc(d.cuerpo);
        }
      }
      ov.querySelectorAll("[data-res]").forEach((el) => {
        const k = el.dataset.res;
        if (!vista || !vista.hay) { el.innerHTML = ""; return; }
        const v = k === "telefono" ? (vista.telefono ? "+" + vista.telefono : "") : (vista.valores || {})[k.slice(4)];
        el.innerHTML = v ? `Resultado: <b>${esc(v)}</b>` : k === "telefono" ? '<span class="mal">⚠️ Este pedido no trae teléfono en ese campo</span>'
          : '<span class="mal">⚠️ Vacío en este pedido: se enviará “-”</span>';
      });
      (cfg.reglas.lista || []).forEach((r, i) => {
        const el = ov.querySelector(`[data-rok="${i}"]`);
        const ok = vista && vista.hay && vista.reglas ? vista.reglas[i] : null;
        if (el) el.innerHTML = ok == null ? "" : ok ? '<span style="color:#16a34a" title="Se cumple con el pedido de muestra">✓</span>' : '<span style="color:#dc2626" title="No se cumple con el pedido de muestra">✗</span>';
      });
      const c = ov.querySelector("#wbf-cumple");
      if (c) c.innerHTML = vista && vista.hay && cfg.reglas.lista.some((r) => r.ruta)
        ? `<div class="wbf-dato" style="${vista.cumple ? "background:#dcfce7;border-color:#bbf7d0;color:#166534" : "background:#fee2e2;border-color:#fecaca;color:#991b1b"}">${vista.cumple ? "✓ Con el pedido de muestra <b>se enviaría</b>." : "✗ Con el pedido de muestra <b>no se enviaría</b> (no cumple las condiciones)."}</div>` : "";
    };
    const configParaEnviar = () => {
      const limpio = (m) => ({ ruta: m._fijo ? "" : m.ruta || "", formato: m.formato || "", fijo: m._fijo ? m.fijo || "" : "", campo: m.campo || "", sep: m.sep ?? "" });
      const vars = {};
      for (const v of varsDe(tpl())) vars[v] = limpio(cfg.vars[v] || VACIO());
      const bots = {};
      for (const b of botonesDe(tpl())) { const o = btn(b.i); if (o.respuesta || o.accion) bots[b.i] = o; }
      return { telefono: limpio(cfg.telefono), vars, botones: bots, espera: cfg.espera, reglas: cfg.reglas };
    };
    let tv = null;
    const recalcular = (ya) => {
      clearTimeout(tv);
      tv = setTimeout(async () => {
        if (!muestra) { vista = null; return pintarVista(); }
        try { vista = await api("/flujos/" + f.id + "/vista", { method: "POST", body: JSON.stringify({ config: configParaEnviar() }) }); } catch (e) { vista = null; }
        pintarVista();
      }, ya ? 0 : 400);
    };
    const nuevaMuestra = (m, at) => { muestra = m; f.muestra_at = at || f.muestra_at; pintar(); recalcular(true); };
    const pararEspera = () => { if (esperando) clearInterval(esperando); esperando = null; };
    const cerrar = async () => {
      pararEspera();
      ov.remove();
      if (nuevo && !guardado) await api("/flujos/" + f.id, { method: "DELETE" }).catch(() => {});
      alCerrar();
    };

    const recordarCabecera = () => { f.nombre = ov.querySelector("#wbf-nombre").value; f.activo = ov.querySelector("#wbf-activo").checked; };
    function elegirDd(id, v) {
      if (id.startsWith("r:")) cfg.reglas.lista[Number(id.slice(2))].ruta = v;
      else {
        const m = mapaDe(id.slice(2));
        m._fijo = v === "__fijo";
        m.ruta = m._fijo ? "" : v;
        const val = muestra && m.ruta ? leer(muestra, m.ruta) : null;
        // Una lista de productos se une como en BotSailor (name con guion)
        if ((m.ruta === "line_items" || (Array.isArray(val) && val[0] && typeof val[0] === "object"))) { m.formato = "lista"; m.campo = m.campo || "name"; m.sep = m.sep || " - "; }
      }
      recordarCabecera(); pintar(); recalcular(true);
    }

    pintar();
    recalcular(true);

    ov.addEventListener("click", async (e) => {
      const el = e.target;
      const opDd = el.closest("[data-ddv]");
      if (opDd) return elegirDd(opDd.closest("[data-dd]").dataset.dd, opDd.dataset.ddv);
      if (el.closest(".wbf-ddp")) return;
      const bDd = el.closest(".wbf-ddb");
      if (bDd) { const w = bDd.closest("[data-dd]"); return w.querySelector(".wbf-ddp") ? w.querySelector(".wbf-ddp").remove() : abrirDd(w); }
      ov.querySelectorAll(".wbf-ddp").forEach((p) => p.remove());
      if (el === ov || el.closest("[data-cerrar]")) return cerrar();
      if (el.closest("[data-copiar]")) return copiar(f.url);
      const o = el.closest("[data-origen]");
      if (o) { origen = o.dataset.origen; if (origen !== "real") pararEspera(); return pintar(); }
      if (el.closest("[data-esperar]")) {
        if (esperando) { pararEspera(); return pintar(); }
        const desde = f.muestra_at || "", inicio = Date.now();
        esperando = setInterval(async () => {
          if (!document.body.contains(ov) || Date.now() - inicio > 10 * 60000) { pararEspera(); if (document.body.contains(ov)) pintar(); return; }
          try {
            const r = await api(`/flujos/${f.id}/captura?desde=${encodeURIComponent(desde)}`);
            if (r.muestra) { pararEspera(); nuevaMuestra(r.muestra, r.muestra_at); aviso("Pedido recibido", "Ya puedes asignar sus datos."); }
          } catch (er) { /* reintenta */ }
        }, 3000);
        return pintar();
      }
      if (el.closest("[data-usarjson]")) {
        let m;
        try { m = JSON.parse(ov.querySelector("#wbf-json").value); } catch (er) { return aviso("JSON no válido", "Revisa que esté completo y bien copiado.", true); }
        try { const r = await api("/flujos/" + f.id + "/muestra", { method: "POST", body: JSON.stringify({ muestra: m }) }); nuevaMuestra(m, r.muestra_at); }
        catch (er) { aviso("No se pudo usar", er.message, true); }
        return;
      }
      if (el.closest("[data-recargar-resp]")) {
        try { respuestas = await api("/respuestas"); errorResp = ""; } catch (er) { errorResp = er.message; }
        recordarCabecera(); return pintar();
      }
      if (el.closest("[data-regla]")) { cfg.reglas.lista.push({ ruta: "", op: "igual", valor: "" }); pintar(); return recalcular(true); }
      const q = el.closest("[data-rquitar]");
      if (q) { cfg.reglas.lista.splice(Number(q.dataset.rquitar), 1); pintar(); return recalcular(true); }
      if (el.closest("[data-prueba]")) {
        const tel = ov.querySelector("#wbf-tel").value.trim();
        if (!guardado) return aviso("Guarda primero", "Guarda el flujo antes de enviar la prueba.", true);
        el.disabled = true; el.textContent = "Enviando…";
        try { await api("/flujos/" + f.id + "/prueba", { method: "POST", body: JSON.stringify({ telefono: tel }) }); aviso("Prueba enviada", "Mira el WhatsApp de " + tel + "."); }
        catch (er) { aviso("No se pudo enviar", er.message, true); }
        el.disabled = false; el.textContent = "Enviar prueba";
        return;
      }
      if (el.closest("[data-guardar]")) {
        const t = tpl();
        f.nombre = ov.querySelector("#wbf-nombre").value.trim();
        f.activo = ov.querySelector("#wbf-activo").checked;
        if (!f.nombre) return aviso("Falta el nombre", "Ponle un nombre al flujo.", true);
        if (f.activo && !t) return aviso("Falta el template", "Elige el template que se enviará.", true);
        if (f.activo && !cfg.telefono.ruta) return aviso("Falta el teléfono", "Elige de qué campo sale el teléfono del cliente.", true);
        const sinAsignar = varsDe(t).filter((v) => { const m = cfg.vars[v]; return !m || (m._fijo ? !String(m.fijo || "").trim() : !m.ruta); });
        if (f.activo && sinAsignar.length) return aviso("Faltan variables", "Asigna: " + sinAsignar.map((v) => "{{" + v + "}}").join(", "), true);
        const sinEtiqueta = botonesDe(t).find((x) => btn(x.i).accion === "etiqueta" && !btn(x.i).etiqueta.trim());
        if (sinEtiqueta) return aviso("Falta la etiqueta", `Escribe la etiqueta que se pondrá en Shopify al pulsar “${sinEtiqueta.text}”.`, true);
        const b = el.closest("[data-guardar]");
        b.disabled = true; b.textContent = "Guardando…";
        try {
          await api("/flujos/" + f.id, { method: "PUT", body: JSON.stringify({ nombre: f.nombre, activo: f.activo, conexion_id: f.conexion_id, template: t ? t.name : "", idioma: t ? t.language : "", config: configParaEnviar() }) });
          guardado = true; pararEspera(); ov.remove(); alCerrar();
          aviso("Flujo guardado", f.activo ? "Activo: los pedidos que lleguen al enlace enviarán el WhatsApp." : "Guardado (desactivado).");
        } catch (er) { b.disabled = false; b.textContent = "💾 Guardar flujo"; aviso("No se pudo guardar", er.message, true); }
      }
    });
    ov.addEventListener("change", (e) => {
      const el = e.target;
      if (el.id === "wbf-tpl") {
        const [n, l] = el.value.split("|");
        f.template = n || null; f.idioma = l || null;
        completarVars(); f.nombre = ov.querySelector("#wbf-nombre").value; pintar(); return recalcular(true);
      }
      if (el.id === "wbf-con") { f.conexion_id = Number(el.value); f.template = null; f.nombre = ov.querySelector("#wbf-nombre").value; pintar(); return recalcular(true); }
      const fm = el.closest("[data-mapa]");
      if (fm) {
        const m = mapaDe(fm.dataset.mapa);
        if (el.matches("[data-formato]")) {
          m.formato = el.value;
          if (m.formato === "lista") { m.campo = m.campo || "name"; m.sep = m.sep || " - "; }
          recordarCabecera(); pintar();
        } else if (el.matches("[data-lcampo]")) { m.campo = el.value; recordarCabecera(); pintar(); }
        else if (el.matches("[data-lsep]")) { m.sep = el.value; recordarCabecera(); pintar(); }
        return recalcular(true);
      }
      if (el.matches("[data-boton]")) { btn(el.dataset.boton).respuesta = Number(el.value) || 0; recordarCabecera(); return pintar(); }
      if (el.matches("[data-baccion]")) { btn(el.dataset.baccion).accion = el.value; recordarCabecera(); pintar(); const e2 = ov.querySelector(`[data-betiqueta="${el.dataset.baccion}"]`); if (e2) e2.focus(); return; }
      const rg = el.closest("[data-regla-i]");
      if (rg) {
        const r = cfg.reglas.lista[Number(rg.dataset.reglaI)];
        if (el.matches("[data-rop]")) { r.op = el.value; const vi = rg.querySelector("[data-rvalor]"); vi.style.visibility = ["vacio", "no_vacio"].includes(r.op) ? "hidden" : ""; }
        return recalcular();
      }
      if (el.name === "wbf-modo") { cfg.reglas.modo = el.value; return recalcular(); }
    });
    ov.addEventListener("input", (e) => {
      const el = e.target;
      if (el.id === "wbf-espera") cfg.espera = Math.max(0, Math.min(10080, Math.round(Number(el.value) || 0)));
      else if (el.matches("[data-fijo]")) { mapaDe(el.closest("[data-mapa]").dataset.mapa).fijo = el.value; recalcular(); }
      else if (el.matches("[data-betiqueta]")) btn(el.dataset.betiqueta).etiqueta = el.value;
      else if (el.matches("[data-rvalor]")) { cfg.reglas.lista[Number(el.closest("[data-regla-i]").dataset.reglaI)].valor = el.value; recalcular(); }
    });
  }

  // ---------- Lista de flujos (pestaña Webhook de Shopify) ----------
  window.wbFlujosEn = function (box) {
    estilos();
    let flujos = [], conexiones = [], cargando = true, error = "";
    const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
    const stat = (n, base, color, txt, extra = "") => `<td class="wbf-st"><b>${txt} (${pct(n, base)}%)</b><small>${n}/${base}${extra}</small><div class="wbf-bar"><i style="width:${pct(n, base)}%;background:${color}"></i></div></td>`;
    const pintar = () => {
      if (cargando) { box.innerHTML = '<div class="wbt-vacio">Cargando flujos…</div>'; return; }
      if (error) { box.innerHTML = `<div class="wbt-vacio">⚠️ ${esc(error)}</div>`; return; }
      if (!conexiones.length) { box.innerHTML = `<div class="wbt-vacio"><div style="font-size:44px">🔗</div><b style="color:inherit">Primero conecta tu número de WhatsApp</b><button class="wbt-b azul" onclick="abrirWhatbot('integraciones')">Ir a Integraciones</button></div>`; return; }
      if (!flujos.length) { box.innerHTML = `<div class="wbt-vacio"><div style="font-size:44px">🔗</div><b style="color:inherit">Aún no tienes flujos</b><span>Crea uno con “+ Crear flujo”: te damos un enlace, lo pegas en Shopify y cada pedido que entre enviará tu template de WhatsApp<br>(por ejemplo, la confirmación del pedido contra reembolso).</span></div>`; return; }
      box.innerHTML = `<div class="wbf" style="padding:6px 22px 20px;overflow-x:auto"><table>
        <thead><tr><th>#</th><th>Flujo</th><th>Activo</th><th>Acciones</th><th>Recibidos</th><th>Enviados</th><th>Entregados</th><th>Leídos</th><th>Fallidos</th><th>No cumplen</th></tr></thead>
        <tbody>${flujos.map((f, i) => {
          const s = f.stats;
          return `<tr><td style="font-weight:700">${i + 1}</td>
            <td><b>${esc(f.nombre)}</b><div style="font-size:12px;color:#6b7280">Template: ${f.template ? esc(f.template) : '<span style="color:#b45309">sin elegir</span>'}${f.config.espera ? ` · espera ${f.config.espera} min` : ""}</div></td>
            <td><label class="wbf-sw" title="${f.activo ? "Desactivar" : "Activar"}"><input type="checkbox" data-activo="${f.id}" ${f.activo ? "checked" : ""}><span></span></label></td>
            <td style="white-space:nowrap"><button class="wbt-acc" data-editar="${f.id}" title="Editar">${wbIco("editar")}</button><button class="wbt-acc" data-copiar="${f.id}" title="Copiar el enlace para Shopify">${wbIco("enlace")}</button><button class="wbt-acc" data-registro="${f.id}" title="Registro de envíos">${wbIco("registro")}</button><button class="wbt-acc" data-duplicar="${f.id}" title="Duplicar">${wbIco("duplicar")}</button><button class="wbt-acc rojo" data-borrar="${f.id}" title="Eliminar">${wbIco("borrar")}</button></td>
            <td style="font-weight:800;color:#0ea5e9;font-size:15px">${s.recibidos}</td>
            ${stat(s.enviados, s.recibidos, "#0ea5e9", "Enviados", s.pendientes ? ` · ⏱ ${s.pendientes} en espera` : "")}
            ${stat(s.entregados, s.enviados, "#22c55e", "Entregados")}
            ${stat(s.leidos, s.entregados, "#eab308", "Leídos")}
            ${stat(s.fallidos, s.recibidos, "#ef4444", "Fallidos")}
            ${stat(s.omitidos, s.recibidos, "#6b7280", "Condición")}</tr>`;
        }).join("")}</tbody></table></div>`;
    };
    const cargar = async () => {
      cargando = true; error = ""; pintar();
      try {
        const [fl, cs] = await Promise.all([api("/flujos"), api("/conexiones")]);
        flujos = fl; conexiones = Array.isArray(cs) ? cs : cs.conexiones || [];
      } catch (e) { error = e.message; }
      cargando = false; pintar();
    };
    cargar();

    box.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-editar],[data-copiar],[data-registro],[data-duplicar],[data-borrar]");
      if (!b) return;
      const f = flujos.find((x) => x.id === Number(b.dataset.editar || b.dataset.copiar || b.dataset.registro || b.dataset.duplicar || b.dataset.borrar));
      if (!f) return;
      if (b.dataset.editar) editor(f.id, false, cargar);
      else if (b.dataset.copiar) copiar(f.url);
      else if (b.dataset.registro) registro(f);
      else if (b.dataset.duplicar) api("/flujos/" + f.id + "/duplicar", { method: "POST" }).then(() => { aviso("Duplicado", "La copia tiene su propio enlace y está desactivada."); cargar(); }).catch((er) => aviso("Error", er.message, true));
      else if (confirm(`¿Eliminar el flujo "${f.nombre}"? Su enlace dejará de funcionar en Shopify.`)) api("/flujos/" + f.id, { method: "DELETE" }).then(cargar).catch((er) => aviso("Error", er.message, true));
    });
    box.addEventListener("change", async (e) => {
      const el = e.target.closest("[data-activo]");
      if (!el) return;
      try { await api("/flujos/" + el.dataset.activo + "/activo", { method: "POST", body: JSON.stringify({ activo: el.checked }) }); const f = flujos.find((x) => x.id === Number(el.dataset.activo)); if (f) f.activo = el.checked; }
      catch (er) { el.checked = !el.checked; aviso("No se pudo cambiar", er.message, true); }
    });
    return {
      nuevo: async () => {
        if (!conexiones.length) return aviso("Sin número", "Primero conecta tu número en Integraciones.", true);
        try { const f = await api("/flujos", { method: "POST", body: JSON.stringify({ conexion_id: conexiones[0].id, nombre: "Nuevo flujo" }) }); editor(f.id, true, cargar); }
        catch (er) { aviso("Error", er.message, true); }
      },
    };
  };
})();

// =====================================================================
// WHATBOT — Buscador de chats de la barra superior (por nombre o parte del número)
// =====================================================================
(function () {
  const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const COLORES = ["#0ea5e9", "#8b5cf6", "#f59e0b", "#10b981", "#ef4444", "#ec4899", "#14b8a6", "#6366f1"];
  const colorDe = (t) => COLORES[[...String(t)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORES.length];
  const iniciales = (n) => String(n).trim().split(/\s+/).slice(0, 2).map((p) => p[0] || "").join("").toUpperCase();
  const numero = (wa) => "+" + String(wa || "");
  let espera = null, ctrl = null, resultados = [], marcado = -1;
  const drop = () => document.getElementById("wbSearchDrop");
  function cerrar() { const d = drop(); if (d) { d.classList.remove("open"); d.innerHTML = ""; } resultados = []; marcado = -1; }
  function pintar(cargando) {
    const d = drop(); if (!d) return;
    d.innerHTML = cargando && !resultados.length
      ? `<div class="search-item" style="color:#6b7280">Buscando…</div>`
      : resultados.length ? resultados.map((c, i) => {
          const nombre = c.nombre || numero(c.wa_id);
          return `<div class="search-item wb-search-item${i === marcado ? " activo" : ""}" data-wbchat="${c.id}" style="${i === marcado ? "background:rgba(14,165,233,.10)" : ""}">
            <div class="wb-search-av" style="background:${colorDe(c.wa_id)}">${esc(iniciales(c.nombre || "#"))}</div>
            <div class="wb-search-txt"><b>${esc(nombre)}</b><small>${c.nombre ? esc(numero(c.wa_id)) + " · " : ""}${esc(c.ultimo_texto || "")}</small></div>
            ${c.no_leidos ? `<span class="wb-search-nl">${c.no_leidos}</span>` : ""}
          </div>`; }).join("")
      : `<div class="search-item" style="color:#6b7280">No hay chats con “${esc(document.getElementById("wbSearch")?.value || "")}”</div>`;
    d.classList.add("open");
  }
  function abrir(id) {
    cerrar();
    const i = document.getElementById("wbSearch"); if (i) { i.value = ""; i.blur(); }
    if (typeof abrirWhatbot === "function") abrirWhatbot("chat", id);
  }
  window.wbBuscarChats = function (texto) {
    const q = String(texto || "").trim();
    clearTimeout(espera);
    if (q.length < 2) return cerrar();
    pintar(true);
    espera = setTimeout(async () => {
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      try {
        const r = await fetch((typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot/chats/buscar?q=" + encodeURIComponent(q),
          { headers: { Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) }, signal: ctrl.signal });
        resultados = r.ok ? await r.json() : [];
        marcado = resultados.length ? 0 : -1;
        pintar(false);
      } catch (e) { if (e.name !== "AbortError") { resultados = []; pintar(false); } }
    }, 250);
  };
  window.wbBuscarTecla = function (e) {
    if (e.key === "Escape") { cerrar(); e.target.blur(); return; }
    if (!resultados.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      marcado = (marcado + (e.key === "ArrowDown" ? 1 : -1) + resultados.length) % resultados.length;
      pintar(false);
    } else if (e.key === "Enter" && marcado >= 0) { e.preventDefault(); abrir(resultados[marcado].id); }
  };
  document.addEventListener("click", (e) => {
    const it = e.target.closest && e.target.closest("[data-wbchat]");
    if (it) return abrir(Number(it.dataset.wbchat));
    if (!e.target.closest || !e.target.closest(".wb-search")) cerrar();
  });
})();

// =====================================================================
// WHATBOT — Comentarios: comentarios de Facebook e Instagram y mensajes
// de Messenger / Instagram Direct en una sola bandeja (abiertos/resueltos)
// =====================================================================
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const API = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot/social";
  const cab = () => ({ "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) });
  async function api(ruta, opts = {}) {
    const r = await fetch(API + ruta, { ...opts, headers: cab() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const aviso = (t, m, error) => (typeof showToast === "function" ? showToast(t, m, error ? "#dc2626" : "#0ea5e9") : alert(m));
  const FB = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M22 12a10 10 0 1 0-11.6 9.9v-7H7.9V12h2.5V9.8c0-2.5 1.5-3.9 3.8-3.9 1.1 0 2.2.2 2.2.2v2.5h-1.3c-1.2 0-1.6.8-1.6 1.6V12h2.8l-.4 2.9h-2.3v7A10 10 0 0 0 22 12z"/></svg>';
  const IG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor"/></svg>';
  const MS = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.4 2 2 6.1 2 11.7c0 2.9 1.2 5.5 3.3 7.3v3.5l3.2-1.8c1.1.3 2.3.5 3.5.5 5.6 0 10-4.1 10-9.6S17.6 2 12 2zm1 12.9-2.6-2.7-5 2.7 5.5-5.8 2.6 2.7 4.9-2.7-5.4 5.8z"/></svg>';
  const CANAL = {
    facebook: { n: "Comentario de Facebook", c: "#1877f2", i: FB },
    instagram: { n: "Comentario de Instagram", c: "#e1306c", i: IG },
    messenger: { n: "Messenger", c: "#0084ff", i: MS },
    instagram_dm: { n: "Instagram Direct", c: "#c13584", i: IG },
  };
  const esComentario = (c) => c === "facebook" || c === "instagram";
  const hora = (d) => {
    if (!d) return "";
    const f = new Date(d), hoy = new Date();
    if (f.toDateString() === hoy.toDateString()) return f.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
    return f.toLocaleDateString("es-ES", { day: "2-digit", month: "short" }) + (f.getFullYear() !== hoy.getFullYear() ? " " + f.getFullYear() : "");
  };
  const fechaHora = (d) => new Date(d).toLocaleString("es-ES", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  const iniciales = (n) => String(n || "?").replace(/^@/, "").trim().split(/\s+/).slice(0, 2).map((p) => p[0] || "").join("").toUpperCase() || "?";

  function estilos() {
    if (document.getElementById("wb-com-css")) return;
    const s = document.createElement("style");
    s.id = "wb-com-css";
    s.textContent = `
      .wbc{display:grid;grid-template-columns:350px minmax(0,1fr);height:calc(100vh - 190px);min-height:520px;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:#fff}
      body.dark .wbc{background:var(--card)}
      .wbc-izq{border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0}
      .wbc-est{display:flex;gap:4px;padding:12px 12px 0}
      .wbc-est button{flex:1;border:none;background:#f1f5f9;border-radius:9px;padding:8px 6px;font:inherit;font-size:12.5px;font-weight:700;color:#475569;cursor:pointer}
      .wbc-est button.on{background:#0ea5e9;color:#fff}
      .wbc-est button i{font-style:normal;opacity:.8;margin-left:4px}
      .wbc-fil{display:flex;gap:6px;padding:10px 12px;flex-wrap:wrap}
      .wbc-fil button{border:1px solid var(--border);background:#fff;border-radius:999px;padding:4px 10px;font:inherit;font-size:11.5px;font-weight:700;color:#475569;cursor:pointer;display:flex;align-items:center;gap:5px}
      .wbc-fil button svg{width:13px;height:13px}
      .wbc-fil button.on{border-color:#0ea5e9;background:#f0f9ff;color:#0369a1}
      .wbc-bus{padding:0 12px 10px}
      .wbc-bus input{width:100%;height:36px;border:1px solid var(--border);border-radius:9px;padding:0 12px;font:inherit;font-size:13px;box-sizing:border-box;background:transparent;color:inherit}
      .wbc-sync{width:36px;height:36px;flex-shrink:0;border:1px solid var(--border);border-radius:9px;background:#fff;color:#0284c7;font-size:17px;font-weight:800;cursor:pointer}
      .wbc-sync:hover{background:#f0f9ff;border-color:#7dd3fc}
      .wbc-sync.gira{animation:wbcGiro .8s linear infinite;pointer-events:none}
      @keyframes wbcGiro{to{transform:rotate(360deg)}}
      .wbc-lista{flex:1;overflow-y:auto;border-top:1px solid var(--border)}
      .wbc-it{display:flex;gap:10px;padding:12px;border-bottom:1px solid var(--border);cursor:pointer;align-items:flex-start}
      .wbc-it:hover{background:#f8fafc}
      .wbc-it.on{background:#f0f9ff;box-shadow:inset 3px 0 0 #0ea5e9}
      body.dark .wbc-it:hover,body.dark .wbc-it.on{background:rgba(14,165,233,.08)}
      .wbc-av{width:38px;height:38px;border-radius:50%;background:#e0f2fe;color:#0369a1;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:13px;flex-shrink:0;position:relative;background-size:cover;background-position:center}
      .wbc-av .cn{position:absolute;right:-3px;bottom:-3px;width:18px;height:18px;border-radius:50%;color:#fff;display:flex;align-items:center;justify-content:center;border:2px solid #fff}
      .wbc-av .cn svg{width:10px;height:10px}
      .wbc-tx{flex:1;min-width:0}
      .wbc-tx .l1{display:flex;justify-content:space-between;gap:8px;font-size:13px}
      .wbc-tx .l1 b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .wbc-tx .l1 small{color:#94a3b8;font-size:11px;white-space:nowrap}
      .wbc-tx .l2{font-size:12.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
      .wbc-tx .l3{display:flex;gap:6px;align-items:center;margin-top:4px;font-size:11px;color:#94a3b8}
      .wbc-nl{background:#ef4444;color:#fff;border-radius:999px;font-size:10.5px;font-weight:800;padding:1px 7px}
      .wbc-res{font-size:10px;font-weight:800;color:#15803d;background:#dcfce7;border-radius:5px;padding:1px 6px}
      .wbc-der{display:flex;flex-direction:column;min-height:0;min-width:0}
      .wbc-cab{padding:14px 20px;border-bottom:1px solid var(--border);display:flex;gap:14px;align-items:flex-start;justify-content:space-between}
      .wbc-cab h3{margin:0 0 6px;font-size:15.5px;font-weight:800;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .wbc-meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;color:#64748b}
      .wbc-meta a{color:#0284c7;font-weight:700;text-decoration:none}
      .wbc-badge{font-size:10.5px;font-weight:800;border-radius:6px;padding:3px 8px;text-transform:uppercase;letter-spacing:.3px}
      .wbc-badge.abierto{background:#ffedd5;color:#c2410c}
      .wbc-badge.resuelto{background:#dcfce7;color:#15803d}
      .wbc-bt{height:36px;padding:0 14px;border-radius:9px;font:inherit;font-size:13px;font-weight:800;cursor:pointer;white-space:nowrap;border:1px solid #22c55e;background:#22c55e;color:#fff}
      .wbc-bt.reabrir{background:#fff;color:#c2410c;border-color:#fed7aa}
      .wbc-cuerpo{flex:1;overflow-y:auto;padding:18px 20px;display:flex;flex-direction:column;gap:14px;background:#f8fafc}
      body.dark .wbc-cuerpo{background:transparent}
      .wbc-post{align-self:center;width:100%;max-width:380px;border:1px solid var(--border);border-radius:12px;background:#fff;overflow:hidden;flex-shrink:0}
      body.dark .wbc-post{background:var(--card)}
      .wbc-post img{display:block;width:100%;max-height:300px;object-fit:cover;background:#0f172a}
      .wbc-post div{padding:10px 12px;font-size:12.5px;white-space:pre-wrap;max-height:110px;overflow:hidden}
      .wbc-post a{display:block;padding:8px 12px;border-top:1px solid var(--border);font-size:12px;font-weight:700;color:#0284c7;text-decoration:none}
      .wbc-m{display:flex;gap:10px;align-items:flex-start;max-width:85%;flex-shrink:0}
      .wbc-m.pag{align-self:flex-end;flex-direction:row-reverse}
      .wbc-m.res{margin-left:46px}
      .wbc-bur{background:#fff;border:1px solid var(--border);border-radius:12px;padding:9px 12px;font-size:13.5px;white-space:pre-wrap;word-break:break-word}
      body.dark .wbc-bur{background:var(--card)}
      .wbc-m.pag .wbc-bur{background:#e0f2fe;border-color:#bae6fd}
      .wbc-m.oc .wbc-bur{opacity:.55;border-style:dashed}
      .wbc-m.el .wbc-bur{opacity:.5;text-decoration:line-through}
      .wbc-bur img{display:block;max-width:240px;max-height:240px;border-radius:8px;margin-top:6px}
      .wbc-pie{font-size:11px;color:#94a3b8;margin-top:4px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
      .wbc-m.pag .wbc-pie{justify-content:flex-end}
      .wbc-pie button{border:none;background:none;padding:0;font:inherit;font-size:11px;font-weight:700;color:#0284c7;cursor:pointer}
      .wbc-pie button.rojo{color:#dc2626}
      .wbc-tag{font-size:10px;font-weight:800;border-radius:5px;padding:1px 6px;background:#f1f5f9;color:#475569}
      .wbc-resp{border-top:1px solid var(--border);padding:12px 16px;display:flex;flex-direction:column;gap:8px}
      .wbc-resp textarea{width:100%;min-height:64px;max-height:180px;resize:vertical;border:1px solid var(--border);border-radius:10px;padding:10px 12px;font:inherit;font-size:13.5px;box-sizing:border-box;background:transparent;color:inherit}
      .wbc-resp .fila{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
      .wbc-resp .fila small{font-size:11.5px;color:#64748b}
      .wbc-resp .fila div{display:flex;gap:8px}
      .wbc-env{height:38px;padding:0 16px;border:none;border-radius:10px;background:#0ea5e9;color:#fff;font:inherit;font-size:13px;font-weight:800;cursor:pointer}
      .wbc-env.sec{background:#fff;color:#15803d;border:1px solid #bbf7d0}
      .wbc-env:disabled{opacity:.5;cursor:default}
      .wbc-vacio{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:40px 20px;text-align:center;color:#64748b;font-size:13.5px}
      .wbc-vacio div{font-size:42px;line-height:1}
      .wbc-vacio button{margin-top:6px}
      @media (max-width:900px){.wbc{grid-template-columns:1fr;height:auto}.wbc-der{min-height:520px}}
      .wbm-pag{display:flex;gap:12px;align-items:center;min-width:0}
      .wbm-pag .ft{width:42px;height:42px;border-radius:50%;background:#1877f2 center/cover;color:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .wbm-pag .ft svg{width:22px;height:22px}
      .wbm-pag b{display:block;font-size:14px}
      .wbm-pag small{display:block;font-size:12px;color:#6b7280;line-height:1.4}
      .wbi-fila.wbm-fila{grid-template-columns:minmax(220px,2fr) minmax(160px,1.2fr) minmax(140px,1fr) 160px}
    `;
    document.head.appendChild(s);
  }

  // ---------------- Integraciones > Facebook e Instagram ----------------
  let alVolver = null;
  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin || !ev.data || ev.data.tipo !== "wb-social") return;
    aviso(ev.data.ok ? "✅ Conectado" : "No se pudo conectar", ev.data.texto || "", !ev.data.ok);
    if (alVolver) alVolver();
  });
  async function abrirConexion() {
    // La ventana se abre ya (si no, el navegador la bloquea) y luego se le pone la dirección
    const w = window.open("about:blank", "wbsocial", "width=640,height=760");
    try {
      const { url } = await api("/conectar-url");
      if (w) w.location.href = url; else location.href = url;
    } catch (e) { if (w) w.close(); aviso("No se pudo abrir Facebook", e.message, true); }
  }
  window.wbPintarMetaSocial = function (el) {
    estilos();
    el.innerHTML = `
      <div class="wbi">
        <div class="wbi-hero">
          <div class="wbi-izq" style="background:linear-gradient(135deg,#eff6ff 0%,#fdf2f8 100%)">
            <div class="wbi-cab">
              <div class="wbi-logo" style="background:#dbeafe;color:#1877f2">${FB}</div>
              <div class="wbi-tit">Facebook e Instagram</div>
            </div>
            <div class="wbi-sub">Conecta tus páginas de Facebook y sus cuentas de Instagram para atender todos los comentarios y mensajes en <b>WhatBot → Comentarios</b>.</div>
            <ul class="wbi-lista">
              <li><i style="background:#1877f2">✓</i><span><b>Comentarios de Facebook e Instagram</b>, también los de tus anuncios.</span></li>
              <li><i style="background:#1877f2">✓</i><span><b>Mensajes de Messenger e Instagram Direct</b> en la misma bandeja.</span></li>
              <li><i style="background:#1877f2">✓</i><span><b>Responde, oculta o elimina</b> sin salir de WhatBot.</span></li>
              <li><i style="background:#1877f2">✓</i><span><b>Abiertos y resueltos</b>: si el cliente vuelve a escribir, se reabre solo.</span></li>
            </ul>
          </div>
          <div class="wbi-der">
            <div class="wbi-ilus"><div class="aro" style="background:#dbeafe"><div class="bola" style="background:#1877f2;box-shadow:0 8px 20px rgba(24,119,242,.35)">${FB}</div></div></div>
            <div class="wbi-seguro" style="color:#1877f2">🛡️ Conexión segura con Meta</div>
            <button class="wbi-btn" id="wbm-conectar" style="background:#1877f2;box-shadow:0 6px 16px rgba(24,119,242,.3)">${FB}<span>Conectar Facebook e Instagram →</span></button>
            <div class="wbi-nota">Se abrirá una ventana de Facebook: elige tus páginas y acepta todos los permisos. La cuenta de Instagram debe ser profesional y estar vinculada a la página.</div>
          </div>
        </div>
        <div>
          <div class="wbi-sec-tit" style="margin-bottom:10px">Páginas conectadas <span id="wbm-n">0</span></div>
          <div class="wbi-tabla" id="wbm-tabla"><div class="wbi-vacio">Cargando…</div></div>
        </div>
      </div>`;
    const pintar = async () => {
      const t = el.querySelector("#wbm-tabla");
      if (!t) return;
      let pags = [];
      try { pags = await api("/paginas"); } catch (e) { t.innerHTML = `<div class="wbi-vacio" style="color:#dc2626">${esc(e.message)}</div>`; return; }
      el.querySelector("#wbm-n").textContent = pags.length;
      t.innerHTML = !pags.length ? `<div class="wbi-vacio">Aún no has conectado ninguna página. Pulsa <b>Conectar Facebook e Instagram</b>.</div>` : `
        <div class="wbi-fila cab wbm-fila"><div>Página de Facebook</div><div>Instagram</div><div>Conectada</div><div style="text-align:right">Acciones</div></div>
        ${pags.map((p) => `<div class="wbi-fila wbm-fila">
          <div class="wbm-pag"><div class="ft" ${p.foto ? `style="background-image:url('${esc(p.foto)}')"` : ""}>${p.foto ? "" : FB}</div><div style="min-width:0"><b>${esc(p.nombre)}</b><small>Comentarios y Messenger</small>${p.last_error ? `<small style="color:#dc2626">⚠️ ${esc(p.last_error)}</small>` : ""}</div></div>
          <div class="wbi-num">${p.ig_usuario ? "@" + esc(p.ig_usuario) + "<small>Comentarios e Instagram Direct</small>" : '<span style="color:#94a3b8;font-weight:600">Sin Instagram vinculado</span>'}</div>
          <div class="wbi-fecha">${new Date(p.created_at).toLocaleString("es-ES", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</div>
          <div class="wbi-acc"><button class="wbi-a des" data-wbmdes="${p.id}">✕ Desconectar</button></div>
        </div>`).join("")}`;
    };
    alVolver = () => { if (document.body.contains(el)) pintar(); };
    pintar();
    el.querySelector(".wbi").addEventListener("click", (e) => {
      if (e.target.closest("#wbm-conectar")) return abrirConexion();
      const d = e.target.closest("[data-wbmdes]");
      if (d) {
        if (!confirm("¿Desconectar esta página? Se borrarán sus comentarios y mensajes de WhatBot (en Facebook e Instagram no se borra nada).")) return;
        api("/paginas/" + d.dataset.wbmdes, { method: "DELETE" })
          .then(() => { aviso("Desconectada", "La página ya no está conectada a WhatBot."); pintar(); })
          .catch((er) => aviso("No se pudo desconectar", er.message, true));
      }
    });
  };

  // ---------------- Bandeja de Comentarios ----------------
  const st = { estado: "abierto", canal: "", q: "", hilos: [], abiertos: 0, resueltos: 0, paginas: null, activo: null, det: null, enviando: false, borrador: "" };
  let raiz = null, sondeo = null, tBus = null;

  function htmlAvatar(nombre, foto, canal) {
    const c = CANAL[canal] || CANAL.facebook;
    return `<div class="wbc-av" ${foto ? `style="background-image:url('${esc(foto)}')"` : ""}>${foto ? "" : esc(iniciales(nombre))}<span class="cn" style="background:${c.c}">${c.i}</span></div>`;
  }
  function htmlLista() {
    if (st.paginas === 0) return "";
    if (!st.hilos.length) return `<div class="wbc-vacio" style="padding:30px 16px"><div>${st.estado === "abierto" ? "🎉" : "📭"}</div>${st.q ? "Nada coincide con la búsqueda." : st.estado === "abierto" ? "No tienes nada pendiente." : "No hay conversaciones."}</div>`;
    return st.hilos.map((h) => `
      <div class="wbc-it ${st.activo === h.id ? "on" : ""}" data-hilo="${h.id}">
        ${htmlAvatar(h.autor_nombre, h.autor_foto, h.canal)}
        <div class="wbc-tx">
          <div class="l1"><b>${esc(h.autor_nombre || "Cliente")}</b><small>${hora(h.ultimo_at)}</small></div>
          <div class="l2">${esc(h.ultimo_texto || h.titulo || "")}</div>
          <div class="l3">${esc((CANAL[h.canal] || {}).n || "")} · ${esc(h.canal.startsWith("instagram") && h.ig_usuario ? "@" + h.ig_usuario : h.pagina || "")}
            ${h.estado === "resuelto" && st.estado !== "resuelto" ? '<span class="wbc-res">Resuelto</span>' : ""}
            ${h.no_leidos ? `<span class="wbc-nl" style="margin-left:auto">${h.no_leidos}</span>` : ""}</div>
        </div>
      </div>`).join("");
  }
  function htmlDetalle() {
    if (st.paginas === 0) return `<div class="wbc-vacio"><div>💬</div><b style="color:#111827;font-size:15px">Conecta tus páginas de Facebook e Instagram</b>
      Aquí verás los comentarios de tus publicaciones y anuncios, y los mensajes de Messenger e Instagram Direct.
      <button class="wbc-env" data-irconectar>Conectar Facebook e Instagram →</button></div>`;
    if (!st.det) return `<div class="wbc-vacio"><div>💬</div>${st.activo ? "Cargando…" : "Elige una conversación de la lista."}</div>`;
    const h = st.det.hilo, ms = st.det.mensajes, c = CANAL[h.canal] || CANAL.facebook;
    const comentario = esComentario(h.canal);
    const titulo = h.titulo || (ms.find((m) => m.de === "cliente") || {}).texto || h.autor_nombre || "Conversación";
    const cuenta = h.canal.startsWith("instagram") && h.ig_usuario ? "@" + h.ig_usuario : h.pagina;
    const vieja = !comentario && h.ultimo_cliente_at && Date.now() - new Date(h.ultimo_cliente_at).getTime() > 24 * 3600 * 1000;
    const borrado = comentario && h.raiz_eliminada;
    const cerrado = vieja || borrado;
    const post = comentario && (h.post_imagen || h.post_texto) ? `<div class="wbc-post">
        ${h.post_imagen ? `<img src="${esc(h.post_imagen)}" alt="" loading="lazy">` : ""}
        ${h.post_texto ? `<div>${esc(h.post_texto)}</div>` : ""}
        ${h.post_url ? `<a href="${esc(h.post_url)}" target="_blank" rel="noopener">Ver publicación ↗</a>` : ""}</div>` : "";
    const primero = ms.length ? ms[0].id : null;
    return `
      <div class="wbc-cab">
        <div style="min-width:0">
          <h3>${esc(titulo)}</h3>
          <div class="wbc-meta"><span class="wbc-badge ${h.estado}">${h.estado === "resuelto" ? "Resuelto" : "Abierto"}</span>
            <span style="display:flex;align-items:center;gap:5px;color:${c.c};font-weight:700"><span style="width:14px;height:14px;display:inline-flex">${c.i}</span>${esc(c.n)}</span>
            <span>· ${esc(cuenta || "")}</span>
            ${h.post_url ? `<a href="${esc(h.post_url)}" target="_blank" rel="noopener">Ver en ${h.canal === "instagram" ? "Instagram" : "Facebook"} ↗</a>` : ""}</div>
        </div>
        ${h.estado === "resuelto" ? '<button class="wbc-bt reabrir" data-estado="abierto">↺ Reabrir</button>' : '<button class="wbc-bt" data-estado="resuelto">✓ Resuelto</button>'}
      </div>
      <div class="wbc-cuerpo" id="wbc-cuerpo">
        ${post}
        ${ms.map((m) => {
          const pag = m.de === "pagina";
          const acc = comentario && !m.eliminado ? `${!pag ? `<button data-ocultar="${m.id}" data-v="${m.oculto ? 0 : 1}">${m.oculto ? "Mostrar" : "Ocultar"}</button>` : ""}<button class="rojo" data-borrar="${m.id}">Eliminar</button>` : "";
          const adj = m.adjunto ? (/\.(jpe?g|png|gif|webp)(\?|$)|scontent|fbcdn|cdninstagram/i.test(m.adjunto) ? `<img src="${esc(m.adjunto)}" alt="" loading="lazy">` : `<a href="${esc(m.adjunto)}" target="_blank" rel="noopener">📎 Ver adjunto</a>`) : "";
          return `<div class="wbc-m ${pag ? "pag" : ""} ${comentario && m.id !== primero && !pag ? "res" : ""} ${m.oculto ? "oc" : ""} ${m.eliminado ? "el" : ""}">
            ${pag ? `<div class="wbc-av" style="background-color:#0ea5e9;color:#fff;${h.pagina_foto ? `background-image:url('${esc(h.pagina_foto)}')` : ""}">${h.pagina_foto ? "" : esc(iniciales(m.autor_nombre))}</div>` : htmlAvatar(m.autor_nombre || h.autor_nombre, h.autor_foto, h.canal)}
            <div style="min-width:0">
              <div class="wbc-bur">${esc(m.texto || "")}${adj}</div>
              <div class="wbc-pie"><span>${esc(m.autor_nombre || (pag ? "Tú" : "Cliente"))}${m.por ? " · " + esc(m.por) : ""} · ${fechaHora(m.at)}</span>
                ${m.oculto ? '<span class="wbc-tag">Oculto</span>' : ""}${m.eliminado ? '<span class="wbc-tag" style="color:#dc2626">Eliminado</span>' : ""}${acc}</div>
            </div></div>`;
        }).join("")}
      </div>
      <div class="wbc-resp">
        <textarea id="wbc-texto" placeholder="${comentario ? "Escribe tu respuesta pública al comentario…" : "Escribe tu mensaje…"}" ${cerrado ? "disabled" : ""}>${esc(st.borrador || "")}</textarea>
        <div class="fila">
          <small>${borrado ? "🗑️ Este comentario se ha borrado en " + (h.canal === "instagram" ? "Instagram" : "Facebook") + ": ya no se puede responder." : vieja ? "⏰ Han pasado más de 24 h desde el último mensaje: Meta ya no deja contestar por aquí." : comentario ? "La respuesta se publica debajo del comentario, a la vista de todos." : "Meta deja contestar durante 24 h desde el último mensaje del cliente."}</small>
          <div><button class="wbc-env sec" data-enviar="1" ${cerrado ? "disabled" : ""}>Responder y resolver</button><button class="wbc-env" data-enviar="0" ${cerrado ? "disabled" : ""}>Responder</button></div>
        </div>
      </div>`;
  }
  function pintarLista() {
    if (!raiz) return;
    const l = raiz.querySelector(".wbc-lista");
    if (l) l.innerHTML = htmlLista();
    const e = raiz.querySelector(".wbc-est");
    if (e) e.innerHTML = `<button data-est="abierto" class="${st.estado === "abierto" ? "on" : ""}">Abiertos<i>${st.abiertos}</i></button><button data-est="resuelto" class="${st.estado === "resuelto" ? "on" : ""}">Resueltos<i>${st.resueltos}</i></button><button data-est="" class="${st.estado === "" ? "on" : ""}">Todos</button>`;
  }
  function pintarDetalle(abajo) {
    if (!raiz) return;
    const d = raiz.querySelector(".wbc-der");
    const ta = d.querySelector("#wbc-texto");
    if (ta) st.borrador = ta.value;
    const foco = ta && document.activeElement === ta;
    const c0 = d.querySelector("#wbc-cuerpo");
    const alFinal = !c0 || c0.scrollHeight - c0.scrollTop - c0.clientHeight < 60;
    const arriba = c0 ? c0.scrollTop : 0;
    d.innerHTML = htmlDetalle();
    const c = d.querySelector("#wbc-cuerpo");
    if (c && (abajo || alFinal)) c.scrollTop = c.scrollHeight;
    else if (c) c.scrollTop = arriba;
    const ta2 = d.querySelector("#wbc-texto");
    if (foco && ta2 && !ta2.disabled) { ta2.focus(); ta2.setSelectionRange(ta2.value.length, ta2.value.length); }
  }
  async function cargarLista() {
    const p = new URLSearchParams({ estado: st.estado, canal: st.canal, q: st.q });
    const r = await api("/hilos?" + p);
    st.hilos = r.hilos; st.abiertos = r.abiertos; st.resueltos = r.resueltos; st.paginas = r.paginas;
  }
  async function cargarDetalle() {
    if (!st.activo) { st.det = null; return; }
    const id = st.activo;
    const r = await api("/hilos/" + id);
    if (id === st.activo) st.det = r;
  }
  const firma = (d) => (d ? JSON.stringify([d.hilo.estado, d.mensajes.map((m) => [m.id, m.oculto, m.eliminado, m.texto])]) : "");
  function arrancarSondeo() {
    clearInterval(sondeo);
    sondeo = setInterval(async () => {
      if (!raiz || !document.body.contains(raiz)) { clearInterval(sondeo); return; }
      if (document.hidden || st.enviando) return;
      try {
        await cargarLista(); pintarLista();
        if (st.activo) {
          const antes = firma(st.det);
          await cargarDetalle();
          if (firma(st.det) !== antes) pintarDetalle(false);
        }
      } catch {}
    }, 8000);
  }
  async function abrirHilo(id) {
    st.activo = id; st.det = null; st.borrador = "";
    const ta0 = raiz && raiz.querySelector("#wbc-texto"); if (ta0) ta0.value = "";
    pintarLista(); pintarDetalle(true);
    try { await cargarDetalle(); } catch (e) { aviso("Error", e.message, true); }
    const h = st.hilos.find((x) => x.id === id);
    if (h) h.no_leidos = 0;
    pintarLista(); pintarDetalle(true);
  }
  async function recargar() {
    try { await cargarLista(); } catch (e) { aviso("Error", e.message, true); }
    pintarLista(); pintarDetalle(false);
  }

  // Qué ha encontrado en Meta cada página (botón ↻)
  function resumenSync(r) {
    const err = (t) => `<div style="color:#dc2626;font-size:12px;margin-top:2px">⚠️ ${esc(t)}</div>`;
    const fila = (titulo, x, txt) => `<div style="padding:6px 0;border-top:1px dashed #e5e7eb"><b style="font-size:12.5px">${titulo}</b>
      <div style="font-size:12.5px;color:#475569">${x && x.error ? "" : txt(x || {})}</div>${x && x.error ? err(x.error) : ""}</div>`;
    const html = (r.paginas || []).map((p) => {
      const z = p.resumen || {};
      const fb = z["comentarios de Facebook"] || {};
      return `<div style="border:1px solid #e5e7eb;border-radius:12px;padding:10px 14px;margin-bottom:10px">
        <div style="font-weight:800;font-size:14px;margin-bottom:4px">${esc(p.pagina)} ${p.instagram ? '<span style="color:#c13584;font-weight:700;font-size:12px">@' + esc(p.instagram) + "</span>" : '<span style="color:#94a3b8;font-weight:600;font-size:12px">sin Instagram</span>'}</div>
        ${fila("Comentarios de Facebook", fb, (x) => `${x.publicaciones || 0} publicaciones y ${x.anuncios || 0} anuncios revisados · <b>${x.comentarios || 0}</b> comentarios de los últimos 7 días`)}
        ${fb.error_anuncios ? err("Anuncios: " + fb.error_anuncios) : ""}
        ${fila("Messenger", z.Messenger, (x) => `${x.conversaciones || 0} conversaciones revisadas · <b>${x.recientes || 0}</b> con mensajes de los últimos 7 días`)}
        ${p.instagram ? fila("Comentarios de Instagram", z["comentarios de Instagram"], (x) => `${x.publicaciones || 0} publicaciones · <b>${x.comentarios || 0}</b> comentarios de los últimos 7 días`)
          + fila("Instagram Direct", z["Instagram Direct"], (x) => `${x.conversaciones || 0} conversaciones · <b>${x.recientes || 0}</b> de los últimos 7 días`) : ""}
      </div>`;
    }).join("") || '<div style="color:#64748b">No hay páginas conectadas.</div>';
    document.getElementById("wbc-resumen")?.remove();
    const ov = document.createElement("div");
    ov.id = "wbc-resumen";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px";
    ov.innerHTML = `<div style="background:#fff;color:#1f2937;border-radius:16px;width:100%;max-width:560px;max-height:88vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.3)">
      <div style="padding:14px 18px;border-bottom:1px solid #e5e7eb;display:flex;justify-content:space-between;align-items:center"><b style="font-size:15px">↻ Traído de Facebook e Instagram</b>
        <button data-cerrar style="border:none;background:none;font-size:22px;cursor:pointer;color:#6b7280">×</button></div>
      <div style="padding:14px 18px;overflow-y:auto"><div style="font-size:13px;margin-bottom:10px">${r.nuevos ? `<b>${r.nuevos}</b> conversación(es) nueva(s).` : "No hay conversaciones nuevas."}</div>${html}</div></div>`;
    ov.addEventListener("click", (e) => { if (e.target === ov || e.target.closest("[data-cerrar]")) ov.remove(); });
    document.body.appendChild(ov);
  }

  window.wbRenderComentarios = function (box) {
    estilos();
    box.className = "card";
    box.style.padding = "0"; box.style.border = "none"; box.style.background = "transparent";
    st.det = null; st.activo = null; st.paginas = null; st.borrador = "";
    box.innerHTML = `<div class="wbc">
      <div class="wbc-izq">
        <div class="wbc-est"></div>
        <div class="wbc-fil">${[["", "Todos", ""], ["facebook", "Facebook", FB], ["instagram", "Instagram", IG], ["messenger", "Messenger", MS], ["instagram_dm", "IG Direct", IG]]
          .map(([k, n, i]) => `<button data-canal="${k}" class="${st.canal === k ? "on" : ""}">${i}${n}</button>`).join("")}</div>
        <div class="wbc-bus" style="display:flex;gap:6px"><input placeholder="Buscar por nombre o texto…" value="${esc(st.q)}"><button class="wbc-sync" data-sync title="Traer de Facebook e Instagram los comentarios y mensajes de los últimos 7 días">↻</button></div>
        <div class="wbc-lista"><div class="wbc-vacio" style="padding:30px">Cargando…</div></div>
      </div>
      <div class="wbc-der"><div class="wbc-vacio">Cargando…</div></div>
    </div>`;
    raiz = box.querySelector(".wbc");
    recargar().then(() => { if (st.hilos.length && window.innerWidth > 900) abrirHilo(st.hilos[0].id); });
    arrancarSondeo();

    raiz.querySelector(".wbc-bus input").addEventListener("input", (e) => {
      clearTimeout(tBus);
      tBus = setTimeout(() => { st.q = e.target.value.trim(); recargar(); }, 300);
    });
    raiz.addEventListener("input", (e) => { if (e.target.id === "wbc-texto") st.borrador = e.target.value; });
    raiz.addEventListener("click", async (e) => {
      const t = e.target;
      const est = t.closest("[data-est]");
      if (est) { st.estado = est.dataset.est; return recargar(); }
      const sy = t.closest("[data-sync]");
      if (sy) {
        sy.classList.add("gira");
        try {
          const r = await api("/sincronizar", { method: "POST" });
          await recargar();
          resumenSync(r);
        } catch (er) { aviso("No se pudo actualizar", er.message, true); }
        sy.classList.remove("gira");
        return;
      }
      const can = t.closest("[data-canal]");
      if (can) { st.canal = can.dataset.canal; raiz.querySelectorAll("[data-canal]").forEach((b) => b.classList.toggle("on", b === can)); return recargar(); }
      const it = t.closest("[data-hilo]");
      if (it) return abrirHilo(Number(it.dataset.hilo));
      if (t.closest("[data-irconectar]")) return typeof abrirWhatbot === "function" && abrirWhatbot("integraciones", "meta");
      const ce = t.closest("[data-estado]");
      if (ce && st.det) {
        try {
          await api("/hilos/" + st.det.hilo.id + "/estado", { method: "POST", body: JSON.stringify({ estado: ce.dataset.estado }) });
          st.det.hilo.estado = ce.dataset.estado;
          pintarDetalle(false); await recargar();
        } catch (er) { aviso("Error", er.message, true); }
        return;
      }
      const oc = t.closest("[data-ocultar]");
      if (oc) {
        const ocultar = oc.dataset.v === "1";
        try {
          await api("/mensajes/" + oc.dataset.ocultar + "/ocultar", { method: "POST", body: JSON.stringify({ ocultar }) });
          await cargarDetalle(); pintarDetalle(false);
          aviso(ocultar ? "Comentario oculto" : "Comentario visible", ocultar ? "Ya solo lo ven su autor y sus amigos." : "Vuelve a verse para todos.");
        } catch (er) { aviso("No se pudo", er.message, true); try { await cargarDetalle(); pintarDetalle(false); } catch {} }
        return;
      }
      const bo = t.closest("[data-borrar]");
      if (bo) {
        if (!confirm("¿Eliminar este comentario? Se borra también en Facebook/Instagram y no se puede deshacer.")) return;
        try { await api("/mensajes/" + bo.dataset.borrar, { method: "DELETE" }); await cargarDetalle(); pintarDetalle(false); aviso("Eliminado", "El comentario se ha eliminado."); }
        catch (er) { aviso("No se pudo eliminar", er.message, true); }
        return;
      }
      const en = t.closest("[data-enviar]");
      if (en && st.det && !st.enviando) {
        const ta = raiz.querySelector("#wbc-texto");
        const texto = (ta?.value || "").trim();
        if (!texto) return ta?.focus();
        st.enviando = true;
        raiz.querySelectorAll("[data-enviar]").forEach((b) => (b.disabled = true));
        try {
          await api("/hilos/" + st.det.hilo.id + "/responder", { method: "POST", body: JSON.stringify({ texto, resolver: en.dataset.enviar === "1" }) });
          st.borrador = ""; if (ta) ta.value = "";
          await cargarDetalle(); await cargarLista();
          pintarLista(); pintarDetalle(true);
        } catch (er) {
          aviso("No se pudo enviar", er.message, true);
          raiz.querySelectorAll("[data-enviar]").forEach((b) => (b.disabled = false));
          try { await cargarDetalle(); pintarDetalle(false); } catch {}
        }
        st.enviando = false;
      }
    });
    raiz.addEventListener("keydown", (e) => {
      if (e.target.id === "wbc-texto" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) raiz.querySelector('[data-enviar="0"]')?.click();
    });
  };
})();

// =====================================================================
// WHATBOT — Plan de facturación (planes y pagos aparte de ProfitCOD)
// =====================================================================
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const API = (typeof API_BASE !== "undefined" ? API_BASE : "") + "/api/whatbot-planes";
  const cab = () => ({ "Content-Type": "application/json", Authorization: "Bearer " + (typeof getActiveToken === "function" ? getActiveToken() : localStorage.getItem("token")) });
  async function api(ruta, opts = {}) {
    const r = await fetch(API + ruta, { ...opts, headers: cab() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Error " + r.status);
    return j;
  }
  const aviso = (t, m, error) => (typeof showToast === "function" ? showToast(t, m, error ? "#dc2626" : "#0ea5e9") : alert(m));
  const euros = (n) => Number(n || 0).toLocaleString("es-ES", { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 }) + " €";
  const dia = (d) => (d ? new Date(d).toLocaleDateString("es-ES", { day: "numeric", month: "long", year: "numeric" }) : "—");
  // Vuelta desde el pago de Stripe (?wbpago=ok): se lee al cargar, antes de que la app cambie la URL
  let vueltaPago = new URLSearchParams(location.search).get("wbpago");
  const ESTADOS = { active: ["Activo", "ok"], trialing: ["Activo", "ok"], past_due: ["Pago pendiente", "aviso"], unpaid: ["Sin pagar", "mal"],
    canceled: ["Cancelado", "mal"], incomplete: ["Pago sin completar", "aviso"], incomplete_expired: ["Caducado", "mal"], paused: ["Pausado", "aviso"] };

  function estilos() {
    if (document.getElementById("wb-plan-css")) return;
    const s = document.createElement("style");
    s.id = "wb-plan-css";
    s.textContent = `
      .wbp{display:flex;flex-direction:column;gap:20px}
      .wbp-tabs{display:flex;gap:6px;border-bottom:1px solid var(--border);flex-wrap:wrap}
      .wbp-tab{border:none;background:none;font:inherit;font-size:14px;font-weight:700;color:#6b7280;padding:10px 14px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}
      .wbp-tab.on{color:#0284c7;border-bottom-color:#0ea5e9}
      .wbp-caja{border:1px solid var(--border);border-radius:16px;background:#fff;padding:22px 24px}
      body.dark .wbp-caja{background:var(--card)}
      .wbp-tit{font-size:16px;font-weight:800;margin-bottom:4px}
      .wbp-sub{font-size:13px;color:#6b7280;line-height:1.55}
      .wbp-actual{display:flex;align-items:center;gap:18px;flex-wrap:wrap;background:linear-gradient(135deg,#f0fdf4,#f0f9ff)}
      body.dark .wbp-actual{background:var(--card)}
      .wbp-actual .ico{width:52px;height:52px;border-radius:14px;background:#22c55e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:24px;flex-shrink:0}
      .wbp-actual .txt{flex:1;min-width:220px}
      .wbp-actual b{font-size:18px}
      .wbp-est{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;border-radius:999px;padding:3px 10px;margin-left:8px;vertical-align:middle}
      .wbp-est.ok{background:#dcfce7;color:#15803d}.wbp-est.aviso{background:#fef3c7;color:#b45309}.wbp-est.mal{background:#fee2e2;color:#b91c1c}
      .wbp-uso{display:flex;flex-direction:column;gap:8px}
      .wbp-uso .fila{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}
      .wbp-uso .num{font-size:22px;font-weight:900}
      .wbp-uso .num small{font-size:14px;font-weight:600;color:#6b7280}
      .wbp-barra{height:10px;border-radius:999px;background:#e5e7eb;overflow:hidden}
      .wbp-barra i{display:block;height:100%;border-radius:999px;background:#22c55e}
      .wbp-barra.aviso i{background:#f59e0b}.wbp-barra.lleno i{background:#ef4444}
      .wbp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,340px));gap:20px;justify-content:center}
      .wbp-card{position:relative;border:1px solid var(--border);border-radius:18px;background:#fff;padding:28px 24px 24px;display:flex;flex-direction:column;gap:14px}
      body.dark .wbp-card{background:var(--card)}
      .wbp-card.dest{border:2px solid #0ea5e9;box-shadow:0 10px 28px rgba(14,165,233,.15)}
      .wbp-card.mio{border:2px solid #22c55e}
      .wbp-cinta{position:absolute;top:-12px;left:50%;transform:translateX(-50%);font-size:11.5px;font-weight:800;color:#fff;background:#0ea5e9;border-radius:999px;padding:4px 12px;white-space:nowrap}
      .wbp-card.mio .wbp-cinta{background:#22c55e}
      .wbp-nom{font-size:18px;font-weight:800}
      .wbp-precio{font-size:36px;font-weight:900;letter-spacing:-.5px}
      .wbp-precio small{font-size:14px;font-weight:600;color:#6b7280;letter-spacing:0}
      .wbp-car{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:9px;flex:1}
      .wbp-car li{display:flex;gap:9px;font-size:13.5px;line-height:1.45}
      .wbp-car li::before{content:"✓";width:18px;height:18px;border-radius:50%;background:#dcfce7;color:#16a34a;font-size:11px;font-weight:900;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:1px}
      .wbp-btn{height:44px;border:none;border-radius:11px;background:#0ea5e9;color:#fff;font:inherit;font-size:14.5px;font-weight:800;cursor:pointer;padding:0 18px;transition:.15s}
      .wbp-btn:hover{background:#0284c7}
      .wbp-btn:disabled{opacity:.6;cursor:default}
      .wbp-btn.sec{background:#fff;color:#0284c7;border:1px solid #bae6fd}
      .wbp-btn.sec:hover{background:#f0f9ff}
      .wbp-btn.verde{background:#22c55e}.wbp-btn.verde:hover{background:#16a34a}
      .wbp-btn.mini{height:42px;font-size:12.5px;padding:0 12px;border-radius:9px}
      .wbp-vacio{padding:40px 20px;text-align:center;color:#6b7280;font-size:14px;line-height:1.6}
      .wbp-nota{border-radius:12px;padding:12px 14px;font-size:13px;line-height:1.55;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412}
      .wbp-nota.azul{background:#f0f9ff;border-color:#bae6fd;color:#075985}
      .wbp-tabla{width:100%;border-collapse:collapse;font-size:13.5px}
      .wbp-tabla th{text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px;color:#6b7280;font-weight:700;padding:10px 12px;border-bottom:1px solid var(--border)}
      .wbp-tabla td{padding:13px 12px;border-bottom:1px solid var(--border);vertical-align:middle}
      .wbp-tabla tr:last-child td{border-bottom:none}
      .wbp-campo{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:700}
      .wbp-campo small{font-weight:500;color:#6b7280;line-height:1.45}
      .wbp-campo input{height:42px;border:1px solid var(--border);border-radius:10px;padding:0 12px;font:inherit;font-size:14px;font-weight:500;background:#fff;color:inherit}
      body.dark .wbp-campo input{background:transparent}
      .wbp-dos{display:grid;grid-template-columns:1fr 1fr;gap:16px}
      .wbp-sep{border-top:1px solid var(--border);padding-top:18px}
      .wbp-copiar{display:flex;gap:8px}
      .wbp-copiar input{flex:1;font-family:ui-monospace,monospace;font-size:12.5px}
      .wbp-pasos{margin:8px 0 0;padding-left:20px;font-size:13px;font-weight:500;line-height:1.75;color:#374151}
      body.dark .wbp-pasos{color:inherit}
      .wbp-pasos code{background:#f1f5f9;border-radius:5px;padding:1px 6px;font-size:12px}
      body.dark .wbp-pasos code{background:rgba(255,255,255,.08)}
      .wbp-modo{font-size:11.5px;font-weight:800;border-radius:999px;padding:3px 10px;margin-left:8px}
      .wbp-modo.live{background:#dcfce7;color:#15803d}.wbp-modo.test{background:#fef3c7;color:#b45309}
      @media (max-width:700px){.wbp-dos{grid-template-columns:1fr}}
    `;
    document.head.appendChild(s);
  }

  // ---------------- Vista del cliente: su plan, su uso y los planes ----------------
  function htmlUso(uso) {
    if (!uso) return "";
    const lim = uso.limite;
    const pct = lim ? Math.min(100, Math.round((uso.usados / lim) * 100)) : 0;
    const cls = lim && uso.usados >= lim ? "lleno" : pct >= 80 ? "aviso" : "";
    return `<div class="wbp-caja wbp-uso">
      <div class="fila"><div class="wbp-tit" style="margin:0">Chats nuevos este mes</div>
        <div class="num">${uso.usados.toLocaleString("es-ES")} <small>${lim ? "de " + lim.toLocaleString("es-ES") : uso.plan ? "· ilimitados" : ""}</small></div></div>
      ${lim ? `<div class="wbp-barra ${cls}"><i style="width:${pct}%"></i></div>` : ""}
      <div class="wbp-sub">Cuenta cada cliente nuevo con el que se abre un chat (por ejemplo, cada pedido que recibe la confirmación automática). Los mensajes dentro de cada chat son ilimitados.
        ${uso.hasta ? ` El contador vuelve a 0 el <b>${dia(uso.hasta)}</b>.` : ""}</div>
      ${lim && uso.usados >= lim ? `<div class="wbp-nota">Has llegado al límite de tu plan: las automatizaciones ya no abren chats nuevos hasta que se renueve. Los chats que ya tienes siguen funcionando. Pásate a <b>Ilimitado</b> para seguir sin límite.</div>` : ""}
    </div>`;
  }

  function htmlPlanes(est, admin) {
    const sus = est.suscripcion;
    const mio = sus && sus.activa && sus.plan ? sus.plan.id : null;
    let h = "";
    if (admin) {
      h += `<div class="wbp-caja"><div class="wbp-tit">Vista previa de los planes</div>
        <div class="wbp-sub">Así ven los planes tus clientes. Las cuentas de administrador no pagan WhatBot: solo ven y gestionan. Las cuentas de apoyo nunca ven esta pantalla; usan el plan de la cuenta que las creó.</div></div>`;
    } else if (sus && sus.plan) {
      const [txt, cls] = ESTADOS[sus.estado] || [sus.estado, "aviso"];
      const fin = sus.estado === "canceled" ? "" : sus.plan_pendiente
        ? `El <b>${dia(sus.periodo_fin)}</b> pasarás al plan ${esc(sus.plan_pendiente.nombre)} (${euros(sus.plan_pendiente.precio)}/mes).`
        : sus.cancela_al_final
        ? `Se cancela el <b>${dia(sus.periodo_fin)}</b>. Hasta entonces puedes seguir usándolo.`
        : `Se renueva el <b>${dia(sus.periodo_fin)}</b>.`;
      h += `<div class="wbp-caja wbp-actual">
        <div class="ico">💳</div>
        <div class="txt"><div class="wbp-sub">Tu plan de WhatBot</div><b>${esc(sus.plan.nombre)}</b> <span class="wbp-est ${cls}">${esc(txt)}</span>
          <div class="wbp-sub" style="margin-top:4px">${euros(sus.plan.precio)}/mes${fin ? " · " + fin : ""}</div>
          ${sus.estado === "past_due" ? `<div class="wbp-sub" style="color:#b45309;margin-top:4px">No se pudo cobrar la última renovación. Revisa tu tarjeta en “Gestionar suscripción”.</div>` : ""}</div>
        ${sus.puede_gestionar ? `<button class="wbp-btn sec" data-portal>Gestionar suscripción</button>` : ""}
      </div>`;
    } else {
      h += `<div class="wbp-caja"><div class="wbp-tit">Elige tu plan de WhatBot</div>
        <div class="wbp-sub">WhatBot no tiene días de prueba: elige un plan para empezar a usarlo. Se contrata aparte de ProfitCOD (puedes tener uno de los dos o ambos, con la misma cuenta).<br>Hoy pagas solo la parte proporcional de lo que queda de mes y, desde el día 1, el mes completo. Puedes cancelar cuando quieras.</div></div>`;
    }
    if (mio && !admin) h += htmlUso(est.uso);
    if (!est.pagos_listos) {
      h += `<div class="wbp-nota">${admin ? "Los pagos de WhatBot aún no están activos: completa las claves y los dos Price ID en la pestaña <b>Stripe</b>." : "Los pagos de WhatBot aún no están disponibles. Vuelve a intentarlo más tarde."}</div>`;
    }
    h += `<div class="wbp-grid" style="margin-top:6px">${est.planes.map((p) => {
      const es = p.id === mio;
      const dest = p.id === "ilimitado";
      const cinta = es ? "Tu plan" : dest ? "Sin límites" : "";
      const pend = sus && sus.plan_pendiente;
      const boton = admin ? "" : es && pend
        ? `<button class="wbp-btn verde" data-contratar="${p.id}">Quedarme en ${esc(p.nombre)}</button>`
        : pend && pend.id === p.id
        ? `<button class="wbp-btn sec" disabled>Empieza el ${dia(sus.periodo_fin)}</button>`
        : es
        ? (sus.cancela_al_final ? `<button class="wbp-btn verde" data-contratar="${p.id}">Reactivar plan</button>` : `<button class="wbp-btn sec" disabled>Plan actual</button>`)
        : `<button class="wbp-btn ${dest ? "" : "sec"}" data-contratar="${p.id}" ${est.pagos_listos ? "" : "disabled"}>${mio ? "Cambiar a este plan" : "Contratar"}</button>`;
      return `<div class="wbp-card ${es ? "mio" : dest ? "dest" : ""}">
        ${cinta ? `<div class="wbp-cinta">${cinta}</div>` : ""}
        <div class="wbp-nom">${esc(p.nombre)}</div>
        <div class="wbp-precio">${euros(p.precio)} <small>/mes</small></div>
        <ul class="wbp-car">${p.caracteristicas.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
        ${boton}
      </div>`;
    }).join("")}</div>
    <div class="wbp-sub" style="text-align:center">Un <b>chat nuevo</b> es cada cliente distinto con el que se abre conversación en el mes; da igual cuántos mensajes os enviéis.<br>Al contratar pagas la parte proporcional hasta fin de mes; cada día 1 se renueva con el precio completo.<br>Pago seguro con Stripe. Puedes cancelar cuando quieras desde “Gestionar suscripción”.</div>`;
    return h;
  }

  // ---------------- Administrador ----------------
  function htmlStripe(c) {
    return `<div class="wbp-caja" style="display:flex;flex-direction:column;gap:18px;max-width:820px">
      <div><div class="wbp-tit">Claves de Stripe de WhatBot ${c.modo ? `<span class="wbp-modo ${c.modo}">${c.modo === "live" ? "Modo real" : "Modo prueba"}</span>` : ""}</div>
        <div class="wbp-sub">Son aparte de las de ProfitCOD. Puedes usar la misma cuenta de Stripe o una distinta: los cobros de WhatBot no se mezclan con los de ProfitCOD.</div></div>
      <label class="wbp-campo">Clave publicable<input id="wbp-pk" placeholder="pk_live_…" value="${esc(c.stripe_public_key)}" autocomplete="off"></label>
      <label class="wbp-campo">Clave secreta<input id="wbp-sk" placeholder="sk_live_…" value="${esc(c.stripe_secret_key)}" autocomplete="off">
        <small>Stripe → Desarrolladores → Claves de API. Se guarda cifrada y nunca se vuelve a mostrar entera.</small></label>
      <div class="wbp-sep"><div class="wbp-tit">Price ID de cada plan</div>
        <div class="wbp-sub">En Stripe → Catálogo de productos, crea un producto por plan con un precio <b>recurrente mensual</b> y copia aquí su Price ID (empieza por <code>price_</code>).</div></div>
      <div class="wbp-dos">
        <label class="wbp-campo">Plan Básico · 9,99 €/mes<input id="wbp-pb" placeholder="price_…" value="${esc(c.stripe_price_basico)}" autocomplete="off"><small>Hasta 200 chats nuevos al mes.</small></label>
        <label class="wbp-campo">Plan Ilimitado · 19,99 €/mes<input id="wbp-pi" placeholder="price_…" value="${esc(c.stripe_price_ilimitado)}" autocomplete="off"><small>Chats y mensajes ilimitados.</small></label>
      </div>
      <div class="wbp-campo wbp-sep">URL del webhook (pégala en Stripe)
        <div class="wbp-copiar"><input id="wbp-url" readonly value="${esc(c.webhook_url)}"><button class="wbp-btn sec mini" data-copiar>Copiar</button></div>
        <ol class="wbp-pasos">
          <li>En Stripe ve a <b>Desarrolladores → Webhooks → Añadir destino</b>.</li>
          <li>Pega esta URL y marca estos eventos: <code>checkout.session.completed</code> <code>customer.subscription.created</code> <code>customer.subscription.updated</code> <code>customer.subscription.deleted</code> <code>invoice.payment_succeeded</code> <code>invoice.payment_failed</code></li>
          <li>Guarda y copia el <b>secreto de firma</b> (empieza por <code>whsec_</code>) en el campo de abajo.</li>
        </ol></div>
      <label class="wbp-campo">Secreto de firma del webhook<input id="wbp-wh" placeholder="whsec_…" value="${esc(c.stripe_webhook_secret)}" autocomplete="off"></label>
      <div class="wbp-nota azul">Para que tus clientes puedan cambiar la tarjeta, ver sus facturas o cancelar desde “Gestionar suscripción”, activa en Stripe el <b>Portal de clientes</b> (Configuración → Facturación → Portal de clientes).</div>
      <div><button class="wbp-btn verde" data-guardar-stripe>Guardar</button></div>
    </div>`;
  }

  // ---------------- Gestión de clientes (admin) ----------------
  // Las mismas cuentas que en ProfitCOD, pero con su plan de WhatBot. Sin días
  // gratis (WhatBot no tiene prueba) ni permisos (en WhatBot el acceso es completo).
  const NOMBRE_PLAN = { basico: "Básico", ilimitado: "Ilimitado" };
  const COLOR_PLAN = { basico: "#22c55e", ilimitado: "#0ea5e9" };
  const seccionDe = (u) => (u.role !== "cliente" ? "otros" : u.activa && u.plan ? u.plan : "sin_plan");
  const pildora = (txt, color) => `<span style="display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700;color:${color};background:${color}1f;border:1px solid ${color}55;white-space:nowrap">${txt}</span>`;
  function planDe(u) {
    if (u.role === "admin") return `<span class="wbp-sub">No paga</span>`;
    if (u.role === "apoyo") return `<span class="wbp-sub">Usa el plan de ${esc(u.creador || "su creador")}</span>`;
    if (!u.activa || !u.plan) return `<div style="display:flex">${pildora(u.estado === "past_due" ? "Pago fallido" : "Sin plan", u.estado === "past_due" ? "#ef4444" : "#6b7280")}</div>`;
    const extra = u.plan_pendiente ? `Pasa a ${NOMBRE_PLAN[u.plan_pendiente]} el ${dia(u.periodo_fin)}`
      : u.cancela_al_final ? `Cancela el ${dia(u.periodo_fin)}` : `Renueva el ${dia(u.periodo_fin)}`;
    return `<div style="display:flex;flex-direction:column;align-items:flex-start;gap:2px">${pildora(NOMBRE_PLAN[u.plan], COLOR_PLAN[u.plan])}<span style="font-size:10.5px;color:#9ca3af">${extra}</span></div>`;
  }
  const COLS = "grid-template-columns:2fr 1fr 1.6fr 1.6fr 1fr .6fr .8fr;";
  function filaCuenta(u) {
    const chats = u.role === "cliente" ? `<b>${u.chats.toLocaleString("es-ES")}</b>${u.limite ? `&nbsp;<span class="wbp-sub">de ${u.limite}</span>` : u.activa ? `&nbsp;<span class="wbp-sub">· ilimitados</span>` : ""}` : `<span class="wbp-sub">—</span>`;
    return `<div class="client-row" style="${COLS}">
      <div style="font-size:13px;word-break:break-all">${esc(u.email)}</div>
      <div class="password-cell"><span>••••••••</span><button class="reset-icon" onclick="resetPassword('${u.id}')" title="Generar nueva contraseña"><svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button></div>
      <div>${u.role === "admin" ? "Administrador" : u.role === "apoyo" ? "Apoyo" : "Cliente"}</div>
      <div>${planDe(u)}</div>
      <div>${chats}</div>
      <div class="view-eye" onclick="viewClient('${u.id}')" title="Entrar como esta cuenta"><svg viewBox="0 0 24 24"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg></div>
      ${u.role !== "admin" ? `<div><label class="user-switch"><input type="checkbox" ${u.active !== 0 ? "checked" : ""} onchange="toggleUserStatus('${u.id}', this.checked)"><span class="user-slider"></span></label></div>` : `<div style="color:#a1a1a1;font-size:12px;text-align:center">—</div>`}
    </div>`;
  }
  window.wbRenderClientes = async function (box) {
    estilos();
    box.className = "card";
    box.innerHTML = `<div id="wbc-cards" class="clientes-plan-cards"></div>
      <div class="client-table"><div class="client-row client-head" style="${COLS}"><div>Email</div><div>Contraseña</div><div>Rol</div><div>Plan de WhatBot</div><div>Chats nuevos este mes</div><div>Ver</div><div>Estado</div></div>
      <div id="wbc-tabla"><div style="padding:18px;color:#a1a1a1;font-size:13px;text-align:center">Cargando…</div></div></div>`;
    let cuentas;
    try { cuentas = await api("/admin/cuentas"); }
    catch (e) { box.querySelector("#wbc-tabla").innerHTML = `<div style="padding:18px;color:#dc2626">No se pudo cargar: ${esc(e.message)}</div>`; return; }
    const SECC = [
      { key: "todos", name: "Todos", color: "#e3e3e3" },
      { key: "basico", name: "Básico", color: COLOR_PLAN.basico },
      { key: "ilimitado", name: "Ilimitado", color: COLOR_PLAN.ilimitado },
      { key: "sin_plan", name: "Sin plan", color: "#6b6b6b" },
    ];
    let sel = "todos";
    const pintar = () => {
      box.querySelector("#wbc-cards").innerHTML = SECC.map((x) => `<div class="clientes-plan-card${x.key === sel ? " active" : ""}" style="--plan-color:${x.color}" data-sec="${x.key}">
        <div class="clientes-plan-card-name">${x.name}</div><div class="clientes-plan-card-num">${x.key === "todos" ? cuentas.length : cuentas.filter((u) => seccionDe(u) === x.key).length}</div></div>`).join("");
      const lista = sel === "todos" ? cuentas : cuentas.filter((u) => seccionDe(u) === sel);
      box.querySelector("#wbc-tabla").innerHTML = lista.length ? lista.map(filaCuenta).join("")
        : `<div style="padding:18px;color:#a1a1a1;font-size:13px;text-align:center">No hay cuentas en esta sección</div>`;
    };
    box.querySelector("#wbc-cards").addEventListener("click", (e) => { const c = e.target.closest("[data-sec]"); if (c) { sel = c.dataset.sec; pintar(); } });
    pintar();
  };

  // ---------------- Pantalla ----------------
  window.wbRenderPlan = function (box) {
    estilos();
    const admin = typeof currentUser !== "undefined" && currentUser?.role === "Administrador";
    box.className = "card";
    box.style.padding = "0";
    box.style.border = "none";
    box.style.background = "transparent";
    let pestana = "planes";
    let estado = null;

    // Vuelta desde Stripe
    const recienPagado = vueltaPago === "ok";
    if (recienPagado) aviso("✅ Pago completado", "Tu plan de WhatBot se activará en unos segundos.");
    vueltaPago = null;

    box.innerHTML = `<div class="wbp">
      ${admin ? `<div class="wbp-tabs">
        <button class="wbp-tab on" data-tab="planes">Planes</button>
        <button class="wbp-tab" data-tab="stripe">Stripe</button></div>` : ""}
      <div id="wbp-cont"><div class="wbp-caja wbp-vacio">Cargando…</div></div></div>`;
    const cont = box.querySelector("#wbp-cont");

    async function pintar() {
      box.querySelectorAll(".wbp-tab").forEach((t) => t.classList.toggle("on", t.dataset.tab === pestana));
      try {
        if (pestana === "planes") cont.innerHTML = htmlPlanes(estado = await api("/estado"), admin);
        else cont.innerHTML = htmlStripe(await api("/admin/config"));
      } catch (e) { cont.innerHTML = `<div class="wbp-caja wbp-vacio">No se pudo cargar: ${esc(e.message)}</div>`; }
    }
    pintar();

    // Tras pagar: esperar el aviso de Stripe (unos segundos) y abrir WhatBot
    if (recienPagado) (async () => {
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const e = await api("/estado").catch(() => null);
        if (e?.suscripcion?.activa) {
          window.wbAccesoRefrescar?.();
          if (pestana === "planes" && box.isConnected) pintar();
          aviso("✅ Plan activo", "Ya puedes usar WhatBot.");
          return;
        }
      }
    })();

    box.querySelector(".wbp").addEventListener("click", async (e) => {
      const tab = e.target.closest("[data-tab]");
      if (tab) { pestana = tab.dataset.tab; return pintar(); }

      const con = e.target.closest("[data-contratar]");
      if (con) {
        const p = estado?.planes.find((x) => x.id === con.dataset.contratar);
        const act = estado?.suscripcion?.activa && estado.suscripcion.plan;
        if (p && act && act.id !== p.id && !estado.suscripcion.plan_pendiente) {
          const msg = p.id === "ilimitado"
            ? `Vas a cambiar de ${act.nombre} a ${p.nombre} (${euros(p.precio)}/mes).\n\nSe cobra ahora solo la diferencia de los días que quedan y el cambio es inmediato.`
            : `Vas a cambiar de ${act.nombre} a ${p.nombre} (${euros(p.precio)}/mes).\n\nComo este mes ya está pagado, sigues con ${act.nombre} hasta el ${dia(estado.suscripcion.periodo_fin)}. Desde ese día pasas a ${p.nombre}: pagarás ${euros(p.precio)}/mes y tendrás hasta ${p.chats} chats nuevos al mes. Ahora no se cobra ni se devuelve nada.`;
          if (!confirm(msg)) return;
        }
        con.disabled = true;
        const txt = con.textContent;
        con.textContent = "Abriendo el pago…";
        try {
          const r = await api("/suscribir", { method: "POST", body: JSON.stringify({ plan: con.dataset.contratar }) });
          if (r.url) { location.href = r.url; return; }
          aviso("Listo", r.msg || "Plan actualizado.");
          pintar();
        } catch (er) { con.disabled = false; con.textContent = txt; aviso("No se pudo", er.message, true); }
        return;
      }

      const portal = e.target.closest("[data-portal]");
      if (portal) {
        portal.disabled = true;
        try { const r = await api("/portal", { method: "POST" }); location.href = r.url; }
        catch (er) { portal.disabled = false; aviso("No se pudo abrir", er.message, true); }
        return;
      }

      if (e.target.closest("[data-copiar]")) {
        const i = cont.querySelector("#wbp-url");
        navigator.clipboard?.writeText(i.value).then(() => aviso("Copiada", "Pégala en Stripe como URL del webhook."), () => { i.select(); document.execCommand("copy"); });
        return;
      }
      const gs = e.target.closest("[data-guardar-stripe]");
      if (gs) {
        gs.disabled = true;
        const v = (id) => cont.querySelector(id).value;
        try {
          await api("/admin/config", { method: "PUT", body: JSON.stringify({
            stripe_public_key: v("#wbp-pk"), stripe_secret_key: v("#wbp-sk"), stripe_webhook_secret: v("#wbp-wh"),
            stripe_price_basico: v("#wbp-pb"), stripe_price_ilimitado: v("#wbp-pi") }) });
          aviso("Guardado", "Stripe de WhatBot configurado.");
          pintar();
        } catch (er) { gs.disabled = false; aviso("No se pudo guardar", er.message, true); }
      }
    });
  };
})();
