// Hora REAL en que un envío de MRW pasó a su estado actual, sacada del
// propio historial de MRW (<Publicado> de cada evento), para guardarla en
// orders.estado_cambiado_at en vez de la hora en que ProfitCOD lo detecta.
// Así una entrega de las 20:47 detectada a las 8:03 (pausa nocturna, app
// cerrada...) sale como de las 20:47 en avisos y listados.
//
// MRW da <Publicado> en hora de España sin zona ("2026-12-15T20:47:12");
// si algún día viene con zona (Z / +01:00) se respeta.

function madridAUtc(y, mo, d, h, mi, s) {
  const g = Date.UTC(y, mo - 1, d, h, mi, s);
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(g));
  const v = k => Number(f.find(p => p.type === k).value);
  const enMadrid = Date.UTC(v("year"), v("month") - 1, v("day"), v("hour") % 24, v("minute"), v("second"));
  return new Date(g - (enMadrid - g));
}

function fechaPublicado(txt) {
  const t = String(txt || "").trim();
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  if (m[7]) { const d = new Date(t); return isNaN(d) ? null : d; }
  return madridAUtc(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0));
}

// Eventos [{estado, fecha: Date|null}] en orden, desde la respuesta SOAP
function eventosMRW(xml) {
  const scope = String(xml || "").match(/<\w*:?SeguimientoAbonado[^>]*>([\s\S]*?)<\/\w*:?SeguimientoAbonado>/);
  if (!scope) return [];
  return [...scope[1].matchAll(/<\w*:?Seguimiento>([\s\S]*?)<\/\w*:?Seguimiento>/g)].map(m => {
    const d = m[1].match(/<\w*:?EstadoDescripcion[^>]*>([^<]+)<\/\w*:?EstadoDescripcion>/);
    const p = m[1].match(/<\w*:?Publicado[^>]*>([^<]+)<\/\w*:?Publicado>/);
    return d && d[1].trim() ? { estado: d[1].trim(), fecha: p ? fechaPublicado(p[1]) : null } : null;
  }).filter(Boolean);
}

// ISO UTC del primer evento a partir del cual el historial ya da `nuevoStatus`
// (con la misma regla resolve que decide el estado), o null si no se puede
// saber o la fecha no es razonable (futura o de hace más de 90 días).
function horaCambioMRW(xml, nuevoStatus, resolve) {
  try {
    const ev = eventosMRW(xml);
    if (!ev.length) return null;
    const estados = ev.map(e => e.estado);
    if (resolve(estados) !== nuevoStatus) return null;
    let k = ev.length - 1;
    while (k > 0 && resolve(estados.slice(0, k)) === nuevoStatus) k--;
    const f = ev[k].fecha;
    if (!f) return null;
    const ahora = Date.now();
    if (f.getTime() > ahora + 10 * 60 * 1000 || f.getTime() < ahora - 90 * 86400000) return null;
    return f.toISOString();
  } catch { return null; }
}

module.exports = { horaCambioMRW, eventosMRW, fechaPublicado };
