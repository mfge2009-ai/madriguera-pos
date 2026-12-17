// ═══════════════════════════════════════════════════════════════
//  ASISTENCIA — lógica compartida (sin Firebase, sin pantalla)
//  La usan: asistencia/index.html (celular), asistencia/reloj.html
//  (pantalla del QR) y el POS (módulo Asistencia, solo admin).
//
//  marca: {id, uid, tipo, ts(ms), origen:'qr'|'wifi'|'ubicacion'|'admin', motivo?, regreso?(ms),
//          anula?(id), dist?, prec?, disp?}
//  tipo:  entrada | pausa | permiso | regreso | salida | anula
//
//  Reglas de cálculo (configurables en lm_asist_cfg/local):
//   - Se paga solo el tiempo entre una entrada/regreso y la siguiente
//     pausa/permiso/salida. Pausas y permisos NO se pagan.
//   - Un tramo sin cierre (olvidó marcar la salida) NO se paga hasta que
//     administración registre la salida con su motivo.
//   - Por día (el del inicio del tramo): hasta 8 h ordinarias; lo que
//     pasa de 8 h es suplementario (50 %; 100 % entre 00:00 y 06:00).
//   - Tolerancia (cfg.tolSup, 15 min por defecto): si el exceso del día
//     sobre 8 h no pasa de la tolerancia, no es suplementario y no se paga
//     (son los minutos de más al marcar la salida). Si la pasa, todo el
//     exceso es suplementario.
//   - Tiempo no laborado (desde el 01-dic-2026, decisión de Mafer): el
//     descuento del personal de sueldo fijo se mide por los minutos que
//     faltaron para completar la jornada pactada del día (jornadaPactada /
//     tiempoNoLaborado), no por el minuto de llegada. Quien llega tarde y
//     recupera el tiempo quedándose no tiene descuento, y las suplementarias
//     conservan su recargo. Las salidas anticipadas también cuentan.
//     El atraso se calcula para TODO el personal y queda como evidencia; en el
//     personal por horas no genera descuento, porque ese tiempo ya no se paga.
//   - Día de descanso del trabajador (fuera de su horario) o feriado:
//     todas las horas son extraordinarias (100 %).
//   - Recargo nocturno 25 % sobre horas ordinarias entre 19:00 y 06:00.
// ═══════════════════════════════════════════════════════════════

export const TIPOS = ['entrada','pausa','permiso','regreso','salida'];
export const TIPO_TXT = {entrada:'Entrada', pausa:'Inicio de pausa', permiso:'Salida con permiso',
  regreso:'Regreso', salida:'Salida', anula:'Anulación'};
export const CFG_DEF = {radio:80, precMax:150, tolEntrada:0, tolRetorno:15, pausaMax:60, faltaJornadas:1,
  nocturno:true, descansoExtra:true, feriados:[], tolSup:15};

const MIN = 60000;
export const r2 = n => Math.round((+n || 0) * 100) / 100;
export const pad = n => String(n).padStart(2, '0');
export const diaDe = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
export const horaDe = ms => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
export const inicioDia = dia => { const [y, m, d] = dia.split('-').map(Number); return new Date(y, m - 1, d, 0, 0, 0, 0).getTime(); };
export const diaSiguiente = dia => { const [y, m, d] = dia.split('-').map(Number); return diaDe(new Date(y, m - 1, d + 1, 12).getTime()); };
export const msDeHora = (dia, hhmm) => { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return inicioDia(dia) + (h * 60 + (m || 0)) * MIN; };
export const fmtMin = m => { m = Math.round(m || 0); const s = m < 0 ? '-' : ''; m = Math.abs(m); return s + Math.floor(m / 60) + 'h' + pad(m % 60); };

// ── Geocerca ──────────────────────────────────────────────────
export function distanciaM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
// Cuadro que verifican las reglas de Firestore (no saben calcular distancias).
export function cajaGeocerca(lat, radio) {
  const dLat = radio / 111320;
  const dLng = radio / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  return {dLat: +dLat.toFixed(7), dLng: +dLng.toFixed(7)};
}
export function dentroGeocerca(cfg, lat, lng, prec) {
  if (!cfg || typeof cfg.lat !== 'number') return {ok: false, motivo: 'La ubicación del local no está configurada.'};
  const dist = Math.round(distanciaM(cfg.lat, cfg.lng, lat, lng));
  if (prec > (cfg.precMax || CFG_DEF.precMax)) return {ok: false, dist, motivo: 'La señal de ubicación es imprecisa (±' + Math.round(prec) + ' m). Acércate a la puerta o activa el Wi-Fi.'};
  const enCaja = Math.abs(lat - cfg.lat) <= cfg.dLat && Math.abs(lng - cfg.lng) <= cfg.dLng;
  if (!enCaja || dist > (cfg.radio || CFG_DEF.radio) * 1.42) return {ok: false, dist, motivo: 'Estás a ' + dist + ' m de La Madriguera. Solo se puede marcar en el local.'};
  return {ok: true, dist};
}

// ── Marcas válidas (descarta las anuladas por administración) ──
export function marcasValidas(marcas) {
  const anuladas = new Set(marcas.filter(m => m.tipo === 'anula' && m.anula).map(m => m.anula));
  return marcas.filter(m => m.tipo !== 'anula' && !anuladas.has(m.id) && TIPOS.includes(m.tipo))
    .sort((a, b) => a.ts - b.ts || (a.id || '').localeCompare(b.id || ''));
}

// ── Recorrido de las marcas de UNA persona ───────────────────
// Devuelve tramos pagables, estado al final y anomalías.
export function recorrer(marcas, ahora = Date.now()) {
  const ms = marcasValidas(marcas);
  const tramos = [], anomalias = [];
  let estado = 'fuera', abierto = null, desde = null, regreso = null, motivo = '';
  for (const m of ms) {
    // Un turno abierto hace más de 16 h (o una entrada de otro día con el turno anterior abierto) no se une al siguiente:
    // queda como «sin salida» y no se paga hasta que administración la registre.
    if (estado === 'dentro' && abierto != null && (m.ts - abierto > 16 * 60 * MIN || (m.tipo === 'entrada' && diaDe(abierto) !== diaDe(m.ts)))) {
      anomalias.push({ts: abierto, sinSalida: true, txt: 'Sin marca de salida desde ' + diaDe(abierto) + ' ' + horaDe(abierto) + ' (no se paga hasta registrar la salida)'});
      estado = 'fuera'; abierto = null;
      if (m.tipo !== 'entrada' && m.tipo !== 'regreso') { anomalias.push({ts: m.ts, txt: TIPO_TXT[m.tipo] + ' sin entrada previa el ' + diaDe(m.ts) + ' a las ' + horaDe(m.ts)}); desde = m.ts; continue; }
    }
    if (m.tipo === 'entrada') {
      if (estado === 'dentro') { anomalias.push({ts: m.ts, txt: 'Entrada repetida a las ' + horaDe(m.ts) + ' (ya estaba dentro desde ' + horaDe(abierto) + ')'}); continue; }
      if ((estado === 'pausa' || estado === 'permiso') && desde != null && diaDe(desde) === diaDe(m.ts)) anomalias.push({ts: m.ts, txt: 'Marcó entrada en lugar de regreso a las ' + horaDe(m.ts)});
      abierto = m.ts; estado = 'dentro'; desde = m.ts; regreso = null; motivo = '';
    } else if (m.tipo === 'regreso') {
      if (estado === 'dentro') { anomalias.push({ts: m.ts, txt: 'Regreso sin pausa ni permiso a las ' + horaDe(m.ts)}); continue; }
      if (estado === 'fuera') anomalias.push({ts: m.ts, txt: 'Regreso sin entrada previa a las ' + horaDe(m.ts) + ' (se toma como entrada)'});
      abierto = m.ts; estado = 'dentro'; desde = m.ts; regreso = null; motivo = '';
    } else { // pausa | permiso | salida
      if (estado === 'dentro') { tramos.push({ini: abierto, fin: m.ts}); abierto = null; }
      else if (m.tipo !== 'salida' || estado === 'fuera') anomalias.push({ts: m.ts, txt: TIPO_TXT[m.tipo] + ' sin estar dentro a las ' + horaDe(m.ts)});
      estado = m.tipo === 'salida' ? 'fuera' : m.tipo; desde = m.ts;
      regreso = m.tipo === 'permiso' ? (m.regreso || null) : null;
      motivo = m.tipo === 'permiso' ? (m.motivo || '') : '';
    }
  }
  let enCurso = null;
  if (estado === 'dentro' && abierto != null) {
    if (diaDe(abierto) === diaDe(ahora) && ahora - abierto < 16 * 60 * MIN) enCurso = {ini: abierto, fin: ahora};
    else anomalias.push({ts: abierto, sinSalida: true, txt: 'Sin marca de salida desde ' + diaDe(abierto) + ' ' + horaDe(abierto) + ' (no se paga hasta registrar la salida)'});
  }
  return {tramos, estado, desde, regreso, motivo, enCurso, anomalias, marcas: ms};
}

// ── Clasificación de minutos de un conjunto de tramos ─────────
// horario: {'0':{ini,fin}, ... '6':{...}} (0 = domingo). Vacío = sin horario.
function esDiaExtra(dia, horario, cfg) {
  if ((cfg.feriados || []).includes(dia)) return true;
  if (cfg.descansoExtra === false) return false;
  if (!horario || !Object.keys(horario).length) return false;
  const dow = String(new Date(inicioDia(dia)).getDay());
  return !horario[dow];
}
export function clasificar(tramos, horario, cfg = CFG_DEF) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const porDia = {};
  for (const t of tramos) { const d = diaDe(t.ini); (porDia[d] = porDia[d] || []).push(t); }
  const res = {};
  for (const dia of Object.keys(porDia).sort()) {
    const extra = esDiaExtra(dia, horario, cfg);
    const c = {dia, extra, total: 0, ord: 0, noc: 0, sup50: 0, sup100: 0, ext: 0, tol: 0};
    let acum = 0;
    for (const t of porDia[dia].sort((a, b) => a.ini - b.ini)) {
      for (let x = t.ini; x < t.fin; x += MIN) {
        const w = Math.min(1, (t.fin - x) / MIN);
        const h = new Date(x).getHours();
        const noct = h >= 19 || h < 6, madrugada = h < 6;
        if (extra) c.ext += w;
        else if (acum < 480) { c.ord += w; if (noct && cfg.nocturno !== false) c.noc += w; }
        else if (madrugada) c.sup100 += w;
        else c.sup50 += w;
        acum += w; c.total += w;
      }
    }
    const exceso = c.sup50 + c.sup100, tolSup = Math.max(0, +cfg.tolSup || 0);
    if (exceso > 0 && exceso <= tolSup + 1e-9) { c.tol = exceso; c.total -= exceso; c.sup50 = 0; c.sup100 = 0; }
    for (const k of ['total','ord','noc','sup50','sup100','ext','tol']) c[k] = Math.round(c[k] * 100) / 100;
    res[dia] = c;
  }
  return res;
}
export function montoDe(c, tarifa) {
  const t = (+tarifa || 0) / 60;
  return r2(t * (c.ord + c.noc * 0.25 + c.sup50 * 1.5 + c.sup100 * 2 + c.ext * 2));
}
export function sumar(dias) {
  const s = {total: 0, ord: 0, noc: 0, sup50: 0, sup100: 0, ext: 0, tol: 0};
  for (const c of Object.values(dias)) for (const k in s) s[k] += c[k] || 0;
  for (const k in s) s[k] = Math.round(s[k] * 100) / 100;
  return s;
}

// ── Jornada pactada y tiempo no laborado ─────────────────────
// jornadaPactada: minutos de TRABAJO que el horario del día obliga a cumplir.
// Es la permanencia del horario menos el almuerzo que corresponda, con tope de
// 8 h (la jornada ordinaria legal). En La Madriguera el horario de 11:30 a
// 20:00 (y el domingo de 09:30 a 18:00) da 8 h 30 de permanencia = 8 h de
// trabajo + 30 min de almuerzo.
// tiempoNoLaborado: los minutos que faltaron para cumplirla. No se calcula en
// feriados ni en días de descanso. Un día sin marcas es una FALTA de día
// completo y se cuenta aparte: sumarlo aquí lo infla en una jornada entera.
export const JORNADA_MIN = 480;
export function jornadaPactada(dia, horario, cfg = CFG_DEF) {
  const h = horario && horario[String(new Date(inicioDia(dia)).getDay())];
  if (!h) return 0;
  const min = Math.round((msDeHora(dia, h.fin) - msDeHora(dia, h.ini)) / MIN);
  const alm = cfg && cfg.almuerzoMin != null ? +cfg.almuerzoMin : 30;
  // El almuerzo solo se descuenta donde el cálculo lo aplica: turnos de al
  // menos 4 h 30 que empiezan antes de las 13:00.
  const conAlmuerzo = min >= 270 && +String(h.ini).split(':')[0] < 13;
  return Math.max(0, Math.min(JORNADA_MIN, min - (conAlmuerzo ? alm : 0)));
}
export function tiempoNoLaborado(c, horario, cfg = CFG_DEF) {
  if (!c || c.extra) return 0;
  return Math.max(0, jornadaPactada(c.dia, horario, cfg) - c.total);
}

// ── Recuperación de tiempo no laborado (13-dic-2026) ──────────
// Decisión de Mafer: el tiempo que el trabajador repone DESPUÉS de haber
// quedado debiendo minutos cubre ese tiempo no laborado dentro de la MISMA
// QUINCENA, en vez de descontarse y pagarse como suplementario a la vez.
//
// Orden de consumo, el más favorable al trabajador: primero el excedente que
// NO lleva recargo (el que todavía cabe dentro de las 8 h del día), después el
// suplementario al 50 % y por último el del 100 %. Así solo se renuncia al
// recargo cuando ya no queda excedente llano con que cubrir la deuda.
//
// Dos límites deliberados:
//  · Solo cuenta el excedente POSTERIOR al día que se debe. Primero se debe el
//    tiempo y después se repone; al revés, esas horas ya nacieron como
//    suplementarias y descontarlas del recargo sería quitarle algo ya ganado.
//  · Nunca se usa el excedente de feriados ni de días de descanso (c.extra):
//    esas horas son extraordinarias al 100 % y se pagan aparte.
//
// Solo aplica al personal de SUELDO FIJO. En el personal por horas no hay nada
// que compensar: el tiempo no laborado simplemente no se paga.
export function excedenteJornada(c, horario, cfg = CFG_DEF) {
  if (!c || c.extra) return 0;
  return Math.max(0, c.total - jornadaPactada(c.dia, horario, cfg));
}
// ── Regla de las 40 horas semanales (15-dic-2026) ─────────────
// Acuerdo Ministerial MDT-2026-059, art. 9: los recargos por horas
// suplementarias y extraordinarias del art. 55 del Código del Trabajo se pagan
// SOLO cuando el trabajador supera las 40 horas en la semana. El reparto de la
// jornada deja de medirse día por día.
//
// Requisito que la habilita: mutuo consentimiento constando en el contrato o
// en una adenda (art. 10 del mismo acuerdo). Mafer confirmó el 15-dic-2026 que
// el contrato es de miércoles a domingo, con lunes y martes de descanso
// sustituido, y que tiene la conformidad firmada en físico.
//
// Lo que hace esta función: dentro de cada semana de lunes a domingo, el
// tiempo que pasó de las 8 h del día deja de ser suplementario mientras la
// semana no llegue a las 40 h; esos minutos vuelven a ser ordinarios. Los
// minutos NO desaparecen: siguen trabajados y siguen contando en el total, de
// modo que el personal por horas los cobra igual, solo que sin recargo, y en
// el de sueldo fijo quedan cubiertos por el sueldo.
//
// Dos límites deliberados:
//  · Los feriados y los días de descanso (c.extra) NO entran en esta regla.
//    Trabajar un día que debía ser de descanso no es repartir la jornada: es
//    perder el descanso, y el art. 55 num. 4 lo paga al 100 % sin importar
//    cuántas horas tenga la semana. Se quedan como están.
//  · Cuando la semana SÍ pasa de 40 h, se conserva como suplementario lo más
//    valioso para el trabajador: primero se vuelve ordinario el recargo del
//    50 % y solo después el del 100 %.
export const SEMANA_MIN = 2400;
// Lunes de la semana a la que pertenece el día.
export function semanaDe(dia) {
  const d = new Date(inicioDia(dia));
  const atras = (d.getDay() + 6) % 7;
  return diaDe(new Date(d.getFullYear(), d.getMonth(), d.getDate() - atras, 12).getTime());
}
export function regla40(dias, cfg = CFG_DEF) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const tope = cfg.semanaMin != null ? Math.max(0, +cfg.semanaMin) : SEMANA_MIN;
  const semanas = {};
  for (const c of Object.values(dias || {})) {
    if (!c || c.extra) continue;
    const k = semanaDe(c.dia);
    (semanas[k] = semanas[k] || []).push(c);
  }
  const det = [];
  for (const lunes of Object.keys(semanas).sort()) {
    const cs = semanas[lunes].sort((a, b) => a.dia.localeCompare(b.dia));
    const ord = cs.reduce((s, c) => s + (c.ord || 0), 0);
    const s50 = cs.reduce((s, c) => s + (c.sup50 || 0), 0);
    const s100 = cs.reduce((s, c) => s + (c.sup100 || 0), 0);
    const sup = r2(s50 + s100);
    const fila = {lunes, ordinarias: r2(ord), sup50: s50, sup100: s100,
      semana: r2(ord + sup), tope, sinRecargo: 0, conRecargo: sup, dias: cs.map(c => c.dia)};
    if (sup <= 0.004) { det.push(fila); continue; }
    // Cuánto del excedente todavía cabe dentro de las 40 h de la semana.
    let cupo = Math.max(0, Math.min(sup, tope - ord));
    if (cupo <= 0.004) { det.push(fila); continue; }
    fila.sinRecargo = r2(cupo);
    fila.conRecargo = r2(sup - cupo);
    // Se vuelve ordinario primero el 50 % y después el 100 %.
    for (const clase of ['sup50', 'sup100']) {
      for (const c of cs) {
        if (cupo <= 0.004) break;
        const hay = +c[clase] || 0;
        if (hay <= 0) continue;
        const pasa = Math.min(hay, cupo);
        c[clase] = r2(hay - pasa);
        c.ord = r2((c.ord || 0) + pasa);
        c.sinRecargo = r2((c.sinRecargo || 0) + pasa);
        cupo = r2(cupo - pasa);
      }
    }
    det.push(fila);
  }
  const sinRecargo = r2(det.reduce((s, f) => s + f.sinRecargo, 0));
  return {semanas: det, sinRecargo, conRecargo: r2(det.reduce((s, f) => s + f.conRecargo, 0)),
    excedidas: det.filter(f => f.conRecargo > 0.004).length};
}

export function recuperacion(dias, horario, cfg = CFG_DEF, omitir = null) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const fuera = omitir instanceof Set ? omitir : new Set(omitir || []);
  const lista = Object.values(dias || {})
    .filter(c => c && !c.extra && !fuera.has(c.dia))
    .sort((a, b) => a.dia.localeCompare(b.dia));
  // Un día no puede deber y sobrar a la vez: tiempoNoLaborado y
  // excedenteJornada son las dos caras de la misma resta.
  const deudas = [], fuentes = [];
  for (const c of lista) {
    const falta = tiempoNoLaborado(c, horario, cfg);
    if (falta > 0) { deudas.push({dia: c.dia, min: falta, queda: falta}); continue; }
    const exc = excedenteJornada(c, horario, cfg);
    if (exc <= 0) continue;
    const s50 = Math.min(exc, c.sup50 || 0);
    const s100 = Math.min(exc - s50, c.sup100 || 0);
    fuentes.push({dia: c.dia, llano: Math.max(0, exc - s50 - s100), sup50: s50, sup100: s100});
  }
  const usado = {llano: 0, sup50: 0, sup100: 0}, pares = [];
  // Una pasada por clase: se agota el excedente llano de TODO el periodo antes
  // de tocar el suplementario, para que el recargo se pierda solo si no hay
  // otra forma de cubrir la deuda.
  for (const clase of ['llano', 'sup50', 'sup100']) {
    for (const f of fuentes) {
      let libre = f[clase];
      if (libre <= 0) continue;
      for (const d of deudas) {
        if (d.queda <= 0 || d.dia > f.dia) continue;   // solo lo anterior
        const m = Math.min(libre, d.queda);
        if (m <= 0) continue;
        d.queda = r2(d.queda - m); libre = r2(libre - m); f[clase] = r2(f[clase] - m);
        usado[clase] = r2(usado[clase] + m);
        pares.push({deuda: d.dia, fuente: f.dia, min: m, clase});
        if (libre <= 0) break;
      }
    }
  }
  const porDia = {};
  for (const x of pares) porDia[x.deuda] = r2((porDia[x.deuda] || 0) + x.min);
  return {
    total: r2(usado.llano + usado.sup50 + usado.sup100),
    llano: usado.llano, sup50: usado.sup50, sup100: usado.sup100,
    conRecargo: r2(usado.sup50 + usado.sup100),
    pares, porDia,
    pendiente: deudas.filter(d => d.queda > 0).map(d => ({dia: d.dia, min: d.queda})),
    sobrante: fuentes.filter(f => f.llano + f.sup50 + f.sup100 > 0)
      .map(f => ({dia: f.dia, min: r2(f.llano + f.sup50 + f.sup100)}))
  };
}

// ── Puntualidad: atrasos, salidas anticipadas y faltas ────────
export function puntualidad(marcas, horario, desdeDia, hastaDia, cfg = CFG_DEF, ahora = Date.now()) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const ms = marcasValidas(marcas), out = [];
  if (!horario || !Object.keys(horario).length) return out;
  for (let dia = desdeDia; dia <= hastaDia; dia = diaSiguiente(dia)) {
    const t = inicioDia(dia), h = horario[String(new Date(t).getDay())];
    if (!h || (cfg.feriados || []).includes(dia)) continue;
    const ini = msDeHora(dia, h.ini), fin = msDeHora(dia, h.fin);
    const delDia = ms.filter(m => diaDe(m.ts) === dia);
    const ent = delDia.find(m => m.tipo === 'entrada');
    if (!ent) {
      if (ahora > ini + cfg.tolEntrada * MIN) out.push({dia, tipo: dia === diaDe(ahora) ? 'sin_entrada' : 'falta', min: 0,
        txt: dia === diaDe(ahora) ? 'No ha marcado entrada (horario ' + h.ini + ')' : 'Falta: sin marcas (horario ' + h.ini + '–' + h.fin + ')'});
      continue;
    }
    const atraso = Math.floor((ent.ts - ini) / MIN);   // minutos completos después de la hora de entrada
    if (atraso > cfg.tolEntrada) out.push({dia, tipo: 'atraso', min: atraso, txt: 'Atraso de ' + atraso + ' min (entró ' + horaDe(ent.ts) + ', horario ' + h.ini + ')'});
    const sal = [...delDia].reverse().find(m => m.tipo === 'salida');
    if (sal && sal.ts < fin - cfg.tolEntrada * MIN) {
      const ant = Math.round((fin - sal.ts) / MIN);
      out.push({dia, tipo: 'salida_anticipada', min: ant, txt: 'Salió ' + ant + ' min antes (' + horaDe(sal.ts) + ', horario hasta ' + h.fin + ')'});
    }
  }
  return out;
}

// ── Alertas del momento (tablero de hoy, Inicio del POS, reloj) ─
export function alertasAhora(persona, marcasHoy, cfg = CFG_DEF, ahora = Date.now()) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const r = recorrer(marcasHoy, ahora), out = [];
  const nombre = persona.nombre || 'Trabajador';
  if (r.estado === 'permiso' && r.regreso && ahora > r.regreso + cfg.tolRetorno * MIN) {
    const min = Math.round((ahora - r.regreso) / MIN);
    out.push({sev: 'alta', tipo: 'no_regreso', txt: nombre + ' no ha regresado del permiso', desc: 'Salió ' + horaDe(r.desde) + (r.motivo ? ' («' + r.motivo + '»)' : '') + '; regreso previsto ' + horaDe(r.regreso) + ' · ' + fmtMin(min) + ' de retraso. Ese tiempo no se paga.'});
  }
  if (r.estado === 'pausa' && ahora - r.desde > cfg.pausaMax * MIN)
    out.push({sev: 'media', tipo: 'pausa_larga', txt: nombre + ' lleva ' + fmtMin((ahora - r.desde) / MIN) + ' en pausa', desc: 'Desde ' + horaDe(r.desde) + '. La pausa no se paga.'});
  const h = persona.horario && persona.horario[String(new Date(ahora).getDay())];
  const hoy = diaDe(ahora);
  if (h && !(cfg.feriados || []).includes(hoy)) {
    if (!r.marcas.length && ahora > msDeHora(hoy, h.ini) + cfg.tolEntrada * MIN && ahora < msDeHora(hoy, h.fin))
      out.push({sev: 'media', tipo: 'sin_entrada', txt: nombre + ' no ha marcado entrada', desc: 'Su horario empezó a las ' + h.ini + '.'});
    if (r.estado === 'dentro' && ahora > msDeHora(hoy, h.fin) + 60 * MIN)
      out.push({sev: 'baja', tipo: 'sin_salida', txt: nombre + ' sigue dentro después de su horario', desc: 'Horario hasta ' + h.fin + '. ¿Olvidó marcar la salida?'});
  }
  return out;
}

// ── Mismo celular usado por varias personas (posible marcación por otro) ─
// ── MARCAS CON UBICACIÓN DUDOSA (14-dic-2026) ────────────────
// El servidor ya rechaza las marcas fuera del radio: una marca guardada
// SIEMPRE dice estar dentro. Lo que no puede comprobar es que esa posición sea
// una lectura real del GPS. Esto no bloquea nada —un falso positivo dejaría a
// alguien sin poder marcar— sino que señala lo que hay que contrastar.
//
//  · coord_repetida: la misma coordenada al séptimo decimal, más de una vez.
//    Un GPS real nunca repite: entre dos lecturas siempre hay deriva de varios
//    metros, aunque el aparato esté quieto. Se ignoran las marcas del mismo
//    minuto, que son el mismo toque repetido.
//  · fuera_posible: dist + prec > radio. La posición informada cae dentro,
//    pero con ese margen de error la persona pudo estar afuera.
//  · disp_nuevo: la persona marcó desde un aparato distinto al que venía
//    usando. Por sí solo no prueba nada (cambió de celular), pero acompaña.
export function sospechasUbicacion(marcas, cfg = CFG_DEF) {
  cfg = Object.assign({}, CFG_DEF, cfg || {});
  const radio = +cfg.radio > 0 ? +cfg.radio : 80;
  const ms = (marcas || []).filter(m => m && m.origen === 'ubicacion' && m.lat != null && m.lng != null)
    .map(m => ({...m, _t: (m.ts && m.ts.seconds ? m.ts.seconds * 1000 : +m.ts) || 0}))
    .sort((a, b) => a._t - b._t);
  const out = [];
  // 1) coordenadas repetidas, por persona
  const porUid = new Map();
  for (const m of ms) {
    if (!porUid.has(m.uid)) porUid.set(m.uid, new Map());
    const c = (+m.lat).toFixed(7) + ',' + (+m.lng).toFixed(7);
    const mapa = porUid.get(m.uid);
    if (!mapa.has(c)) mapa.set(c, []);
    mapa.get(c).push(m);
  }
  for (const [uid, mapa] of porUid) {
    for (const [c, lista] of mapa) {
      // un mismo toque repetido en el mismo minuto no cuenta
      const distintas = [];
      for (const m of lista) if (!distintas.some(x => Math.abs(x._t - m._t) < 60000)) distintas.push(m);
      if (distintas.length < 2) continue;
      const dias = [...new Set(distintas.map(m => diaDe(m._t)))];
      out.push({
        tipo: 'coord_repetida', sev: dias.length > 1 ? 'alta' : 'media',
        uid, nombre: distintas[0].nombre || '', coord: c,
        veces: distintas.length, dias, marcas: distintas,
        txt: (distintas[0].nombre || 'Alguien') + ': la misma coordenada exacta en ' + distintas.length + ' marcas'
          + (dias.length > 1 ? ' de ' + dias.length + ' días distintos' : ' del mismo día'),
        desc: 'Coordenada ' + c + (distintas[0].prec != null ? ' con precisión de ' + Math.round(distintas[0].prec) + ' m' : '')
          + ' en ' + dias.join(', ') + '. Un GPS real no repite la misma lectura: conviene contrastar con las cámaras de esos momentos.'
      });
    }
  }
  // 2) la posición pudo caer fuera del radio
  for (const m of ms) {
    const d = +m.dist || 0, p = +m.prec || 0;
    if (d + p <= radio) continue;
    out.push({
      tipo: 'fuera_posible', sev: 'media', uid: m.uid, nombre: m.nombre || '',
      marcas: [m], dias: [diaDe(m._t)],
      txt: (m.nombre || 'Alguien') + ': marca con margen de error que sale del local',
      desc: diaDe(m._t) + ' ' + horaDe(m._t) + ' · a ' + Math.round(d) + ' m del punto, con ' + Math.round(p)
        + ' m de margen: la persona pudo estar hasta a ' + Math.round(d + p) + ' m, y el radio es de ' + radio + ' m.'
    });
  }
  // 3) aparato distinto al que venía usando
  const vistos = new Map();
  for (const m of ms) {
    if (!m.disp) continue;
    if (!vistos.has(m.uid)) { vistos.set(m.uid, new Set([m.disp])); continue; }
    const s = vistos.get(m.uid);
    if (s.has(m.disp)) continue;
    s.add(m.disp);
    out.push({
      tipo: 'disp_nuevo', sev: 'baja', uid: m.uid, nombre: m.nombre || '',
      marcas: [m], dias: [diaDe(m._t)],
      txt: (m.nombre || 'Alguien') + ' marcó desde un celular distinto',
      desc: 'Desde el ' + diaDe(m._t) + ' ' + horaDe(m._t) + ' usa otro aparato. Puede ser un cambio de celular; se anota por si acompaña a otra señal.'
    });
  }
  const orden = {alta: 0, media: 1, baja: 2};
  return out.sort((a, b) => orden[a.sev] - orden[b.sev] || String(a.nombre).localeCompare(String(b.nombre)));
}

export function dispositivosCompartidos(marcas) {
  const por = {};
  for (const m of marcas) if (m.disp && ['qr', 'wifi', 'ubicacion'].includes(m.origen)) (por[m.disp] = por[m.disp] || new Set()).add(m.uid);
  return Object.entries(por).filter(([, s]) => s.size > 1).map(([disp, s]) => ({disp, uids: [...s]}));
}

// Botones que corresponden al estado actual
export function accionesPara(estado) {
  if (estado === 'dentro') return ['pausa','permiso','salida'];
  if (estado === 'pausa' || estado === 'permiso') return ['regreso','salida'];
  return ['entrada'];
}

// Token aleatorio para el QR (base64url, 16 bytes)
export function nuevoToken() {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
