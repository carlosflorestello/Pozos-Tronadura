/* =====================================================================
   TRONADURA · app de avance de pozos  (v1)
   - Funciona sin conexión: las marcas quedan en el celular y se envían
     solas cuando vuelve internet.
   - Los datos viven en Supabase; las claves se validan en la base de datos.
   ===================================================================== */
(function (root) {
'use strict';

const CONFIG = Object.assign({ SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }, root.TRONADURA_CONFIG || {});
const HAS_DOM = typeof document !== 'undefined' && !!document.getElementById;
const VERSION_APP = 'v10.1';

/* ---------------------------------------------------------------------
   Constantes y utilidades
   --------------------------------------------------------------------- */
const AREAS = [
  { id: 'perforacion', nombre: 'Perforación',   icono: '🔩' },
  { id: 'geologia',    nombre: 'Geología',      icono: '🪨' },
  { id: 'tronadura',   nombre: 'Tronadura',     icono: '💥' },
  { id: 'qaqc',        nombre: 'OGC',           icono: '🧪' },
  { id: 'geomensura',  nombre: 'Geomensura',    icono: '📐' },
  { id: 'admin',       nombre: 'Administrador', icono: '👑' }
];
const PINTAN = ['perforacion', 'geologia', 'tronadura', 'qaqc'];   // áreas con capa de pintado
const COLOR_SIN_MARCA = '#6b7280';
const HIT_PX = 18;

const GRUPOS = [1, 2, 3, 4];
const GRUPO_VIGENCIA_MS = 12 * 3600 * 1000;   // el grupo elegido se vuelve a preguntar pasadas 12 h
/* Turno según la hora de Chile: día 08:00-20:00, noche 20:00-08:00. La noche cuenta en la fecha en que partió. */
function turnoDe(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  const h = Number(o.hour);
  let fecha = o.year + '-' + o.month + '-' + o.day;
  if (h < 8) { const d = new Date(Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day)) - 86400000); fecha = d.toISOString().slice(0, 10); }
  const turno = h >= 8 && h < 20 ? 'dia' : 'noche';
  return { turno, fecha, key: fecha + '|' + turno, nombre: turno === 'dia' ? 'día' : 'noche' };
}
const nombreArea = (id) => (AREAS.find((a) => a.id === id) || {}).nombre || id;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const keyOf = (p, w, a) => p + '|' + w + '|' + a;
const $ = (id) => document.getElementById(id);

function fmtHora(t) {
  if (!t) return '';
  const d = new Date(t);
  const hoy = new Date();
  const hm = d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === hoy.toDateString()) return hm;
  return d.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit' }) + ' ' + hm;
}
function listaIds(ids, max) {
  max = max || 15;
  const a = ids.slice(0, max).join(', ');
  return ids.length > max ? a + ' y ' + (ids.length - max) + ' más' : a;
}

/* ---------------------------------------------------------------------
   Estado de la app
   --------------------------------------------------------------------- */
const S = {
  sessions: {},        // área -> {token, nombre, expira}   (puede haber varias guardadas)
  session: null,       // sesión activa {area, token, nombre, expira}
  pinChecks: {},       // área -> {salt, hash}  (para validar la clave sin internet)
  cache: null,         // datos vigentes bajados del servidor (normalizados)
  archivados: {},      // planoId -> {plano, pozos, marcas:Map}  (planos tronados abiertos)
  queue: [],           // marcas pendientes de enviar
  pend: new Map(),     // índice de la cola: p|w|a -> marca
  screen: 'home',
  view: 'geologia',    // capa que se está viendo
  programa: {},        // 'fecha|turno' -> grupo programado (calendario 7x7)
  grupo: null,         // {g, t}: grupo de Geología elegido en este teléfono
  halo: true,          // halo de seguridad de 20 m (solo se dibuja en la vista Tronadura)
  planoId: null,
  archivado: false,
  mode: 'punto',       // punto | area | varios | recta (solo OGC)
  recta: null,         // recta divisoria de OGC: {plano, a:[x,y], b:[x,y]|null}
  rectaForzar: 'libre',// libre | horizontal | vertical
  brush: undefined,    // undefined = nada elegido | 'borrar' | id de estado
  sel: new Set(),
  undo: null,
  syncing: false,
  syncAgain: false,
  offline: false,
  error: null,
  lastSync: null,
  vp: { s: 1, tx: 0, ty: 0, fit: 1 },
  fitKey: null,
  userMoved: false,
  rect: null,
  pinBuf: '',
  pinArea: null,
  pinBusy: false
};
let geoCache = new WeakMap();

function resetState() {   // solo para pruebas
  Object.assign(S, {
    sessions: {}, session: null, pinChecks: {}, cache: null, archivados: {}, queue: [],
    pend: new Map(), view: 'geologia', planoId: null, archivado: false, mode: 'punto',
    brush: undefined, sel: new Set(), undo: null, syncing: false, syncAgain: false,
    offline: false, error: null, lastSync: null, fitKey: null
  });
  geoCache = new WeakMap();
}

/* ---------------------------------------------------------------------
   Almacenamiento local (IndexedDB, con respaldo en memoria)
   --------------------------------------------------------------------- */
const mem = new Map();
let idb = null;
const Store = {
  init() {
    return new Promise((res) => {
      if (typeof indexedDB === 'undefined') return res();
      try {
        const r = indexedDB.open('tronadura', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => { idb = r.result; res(); };
        r.onerror = () => res();
        r.onblocked = () => res();
      } catch (e) { res(); }
    });
  },
  get(k) {
    return new Promise((res) => {
      if (!idb) return res(mem.get(k));
      try {
        const r = idb.transaction('kv').objectStore('kv').get(k);
        r.onsuccess = () => res(r.result);
        r.onerror = () => res(undefined);
      } catch (e) { res(mem.get(k)); }
    });
  },
  set(k, v) {
    return new Promise((res) => {
      if (!idb) { mem.set(k, v); return res(); }
      try {
        const tx = idb.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(v, k);
        tx.oncomplete = () => res();
        tx.onerror = () => { mem.set(k, v); res(); };
        tx.onabort = () => { mem.set(k, v); res(); };
      } catch (e) { mem.set(k, v); res(); }
    });
  }
};

/* ---------------------------------------------------------------------
   Llamadas a Supabase (funciones RPC)
   --------------------------------------------------------------------- */
function configurado() {
  return !!CONFIG.SUPABASE_URL && !/TU-PROYECTO/.test(CONFIG.SUPABASE_URL) &&
         !!CONFIG.SUPABASE_ANON_KEY && !/TU-CLAVE/.test(CONFIG.SUPABASE_ANON_KEY);
}

async function rpc(fn, args) {
  if (!configurado()) {
    const e = new Error('Falta configurar config.js (dirección y clave pública de Supabase).');
    e.config = true;
    throw e;
  }
  const headers = { 'Content-Type': 'application/json', apikey: CONFIG.SUPABASE_ANON_KEY };
  if (/^eyJ/.test(CONFIG.SUPABASE_ANON_KEY)) headers.Authorization = 'Bearer ' + CONFIG.SUPABASE_ANON_KEY;
  let r;
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 25000) : null;
  try {
    r = await fetch(CONFIG.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {
      method: 'POST', headers, body: JSON.stringify(args || {}), signal: ctl ? ctl.signal : undefined
    });
  } catch (err) {
    const e = new Error('Sin conexión');
    e.red = true;
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body = null;
  try { body = await r.json(); } catch (_) { /* sin cuerpo */ }
  if (!r.ok) {
    const msg = (body && (body.message || body.error_description || body.error || body.hint)) || ('Error ' + r.status);
    const e = new Error(msg);
    e.status = r.status;
    e.sesion = /SESION_INVALIDA/.test(msg);
    throw e;
  }
  return body;
}

/* ---------------------------------------------------------------------
   Lector del CSV de Geomensura (sin encabezados, 7 columnas por posición)
   1 Este · 2 Norte · 3 Largo · 4 ID pozo · 5 Cota · 6 Versión · 7 Código plano
   --------------------------------------------------------------------- */
/* Resuelve los pozos con ID repetido de un plano. modo: primero | ultimo | ninguno | renombrar */
function resolverDuplicados(plano, modo, desde) {
  const filas = plano.dup.filas, rep = new Set(plano.dup.repetidos);
  const cuenta = new Map(); const total = new Map();
  for (const f of filas) total.set(f.id, (total.get(f.id) || 0) + 1);
  let sig = Number(desde);
  const out = [];
  for (const f of filas) {
    if (!rep.has(f.id)) { out.push(f); continue; }
    const k = (cuenta.get(f.id) || 0) + 1; cuenta.set(f.id, k);
    if (modo === 'primero') { if (k === 1) out.push(f); }
    else if (modo === 'ultimo') { if (k === total.get(f.id)) out.push(f); }
    else if (modo === 'renombrar') { out.push(k === 1 ? f : Object.assign({}, f, { id: sig++ })); }
    /* ninguno: no se agrega ninguno de los repetidos */
  }
  plano.pozos = out; plano.dupResuelto = modo; plano.dup = null;
}
function parseCsv(texto) {
  const errores = [];
  const avisos = [];
  const lineas = String(texto || '').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length);
  if (!lineas.length) return { planos: [], errores: ['El archivo está vacío.'], avisos, filas: 0 };

  const sep = lineas[0].indexOf(';') >= 0 ? ';' : (lineas[0].indexOf('\t') >= 0 ? '\t' : ',');
  const filas = [];
  lineas.forEach((l, i) => {
    let cols = l.split(sep).map((c) => c.trim());
    if (sep === ';') cols = cols.map((c) => c.replace(',', '.'));   // decimales con coma
    if (i === 0 && cols.length === 7 && !isFinite(Number(cols[0]))) {
      avisos.push('Se ignoró la primera fila porque parece un encabezado.');
      return;
    }
    if (cols.length !== 7) { errores.push('Fila ' + (i + 1) + ': trae ' + cols.length + ' columnas y se esperaban 7.'); return; }
    const n = cols.map((c) => (c === '' ? NaN : Number(c)));
    if (n.slice(0, 6).some((x) => !isFinite(x))) { errores.push('Fila ' + (i + 1) + ': hay valores que no son números.'); return; }
    if (!Number.isInteger(n[3]) || n[3] < 0) { errores.push('Fila ' + (i + 1) + ': el ID del pozo debe ser un número entero.'); return; }
    if (!/^\d{4,}$/.test(cols[6])) { errores.push('Fila ' + (i + 1) + ': el código de plano "' + cols[6] + '" no es válido.'); return; }
    filas.push({ fila: i + 1, este: n[0], norte: n[1], largo: n[2], id: n[3], cota: n[4], version: n[5], codigo: cols[6] });
  });

  const grupos = new Map();
  for (const f of filas) {
    if (!grupos.has(f.codigo)) grupos.set(f.codigo, []);
    grupos.get(f.codigo).push(f);
  }
  const planos = [];
  for (const [codigo, fs] of grupos) {
    const porId = new Map();
    for (const f of fs) { if (!porId.has(f.id)) porId.set(f.id, []); porId.get(f.id).push(f); }
    const repetidos = [...porId.entries()].filter((x) => x[1].length > 1);
    const toPozo = (f) => ({ id: f.id, este: f.este, norte: f.norte, largo: f.largo, cota: f.cota });
    const plano = { id: codigo, banco: codigo.slice(0, 3), nombre: codigo.slice(3), pozos: [] };
    if (repetidos.length) {
      plano.dup = { filas: fs.map(toPozo), repetidos: repetidos.map((x) => x[0]) };
    } else plano.pozos = fs.map(toPozo);
    planos.push(plano);
  }
  return { planos, errores, avisos, filas: filas.length };
}

/* ---------------------------------------------------------------------
   Datos: normalización, planos y marcas
   --------------------------------------------------------------------- */
function normPozos(arr) {
  return (arr || []).map((p) => ({
    id: p.id, e: Number(p.e), n: Number(p.n),
    l: p.l == null ? null : Number(p.l), c: p.c == null ? null : Number(p.c), v: p.v !== false
  }));
}
function normMarcas(arr) {
  const m = new Map();
  for (const x of arr || []) m.set(x.w + '|' + x.a, { s: x.s, t: x.t, g: x.g == null ? null : x.g, tu: x.tu || null });
  return m;
}
function setCache(raw) {
  const c = {
    ahora: raw.ahora, areas: raw.areas || [], estados: raw.estados || [],
    planos: raw.planos || [], tronados: raw.tronados || [], pozos: {}, marcas: {}, estadoPorId: {}
  };
  for (const e of c.estados) c.estadoPorId[e.id] = e;
  const pz = {};
  for (const p of raw.pozos || []) { if (!pz[p.p]) pz[p.p] = []; pz[p.p].push(p); }
  for (const id of Object.keys(pz)) c.pozos[id] = normPozos(pz[id].map((p) => ({ id: p.id, e: p.e, n: p.n, l: p.l, c: p.c, v: p.v })));
  const mk = {};
  for (const m of raw.marcas || []) { if (!mk[m.p]) mk[m.p] = []; mk[m.p].push(m); }
  for (const id of Object.keys(mk)) c.marcas[id] = normMarcas(mk[id]);
  S.cache = c;
}
function normArchivado(raw) {
  return { plano: raw.plano, pozos: normPozos(raw.pozos), marcas: normMarcas(raw.marcas) };
}

function datosPlano() {
  if (S.archivado) return S.archivados[S.planoId] || null;
  if (!S.cache) return null;
  const pl = S.cache.planos.find((p) => p.id === S.planoId);
  if (!pl) return null;
  return { plano: pl, pozos: S.cache.pozos[pl.id] || [], marcas: S.cache.marcas[pl.id] || new Map() };
}
function ensurePlano() {
  if (S.archivado && S.archivados[S.planoId]) return;
  S.archivado = false;
  if (!S.cache) return;
  if (!S.cache.planos.some((p) => p.id === S.planoId)) S.planoId = S.cache.planos.length ? S.cache.planos[0].id : null;
}

function rebuildPend() {
  S.pend = new Map();
  for (const it of S.queue) S.pend.set(keyOf(it.p, it.w, it.a), it);
}
function enqueue(it) {
  const k = keyOf(it.p, it.w, it.a);
  const old = S.pend.get(k);
  if (old) { const i = S.queue.indexOf(old); if (i >= 0) S.queue.splice(i, 1); }
  S.queue.push(it);
  S.pend.set(k, it);
}
const persistQueue = () => Store.set('queue', S.queue);

// Marca efectiva de un pozo en una capa: lo pendiente en el celular pisa lo del servidor.
function marcaDe(datos, wid, area) {
  if (!S.archivado) {
    const p = S.pend.get(keyOf(datos.plano.id, wid, area));
    if (p) return { s: p.s, t: p.t, g: p.g == null ? null : p.g, pend: true };
  }
  const m = datos.marcas.get(wid + '|' + area);
  return m ? { s: m.s, t: m.t, g: m.g, tu: m.tu } : null;
}
const estadoDe = (s) => (S.cache && S.cache.estadoPorId[s]) || null;
const colorDe = (s) => { const e = estadoDe(s); return e ? e.color : COLOR_SIN_MARCA; };
function estadosDeArea(area) {
  return S.cache ? S.cache.estados.filter((e) => e.area === area).sort((a, b) => a.orden - b.orden || a.id - b.id) : [];
}
/* Brecha de muestreo: pozos que Perforación ya informó (estado distinto del base) y Geología aún no resuelve. */
function esBase(area, s) {
  if (s == null) return true;
  const e = estadosDeArea(area).filter((x) => x.activo)[0];
  return !!e && e.id === s;
}
function pendientesMuestreo(datos) {
  const ids = new Set();
  let perforados = 0;
  if (!datos) return { ids, perforados, pendientes: 0 };
  // Zona estéril (v10.1): lo pendiente son solo los pozos propuestos con doble anillo rosado, no toda la zona.
  const me = muestreoEsteril(datos, geoDe(datos));
  for (const p of datos.pozos) {
    if (p.v === false) continue;
    if (me.zonaIds.has(p.id) && !me.activos.has(p.id)) continue;
    const mp = marcaDe(datos, p.id, 'perforacion');
    if (!mp || esBase('perforacion', mp.s)) continue;
    perforados++;
    const mg = marcaDe(datos, p.id, 'geologia');
    if (esBase('geologia', mg ? mg.s : null)) ids.add(p.id);
  }
  return { ids, perforados, pendientes: ids.size };
}

/* Pozos que Geología resolvió en el turno actual (y cuántos por el grupo indicado). */
function produccionTurno(datos, key, grupo) {
  let turno = 0, g = 0;
  if (!datos) return { turno, grupo: g };
  for (const p of datos.pozos) {
    const m = marcaDe(datos, p.id, 'geologia');
    if (!m || m.s == null || esBase('geologia', m.s) || !m.t) continue;
    if (turnoDe(m.t).key !== key) continue;
    turno++;
    if (grupo != null && m.g === grupo) g++;
  }
  return { turno, grupo: g };
}
function openGrupo() {
  const actual = grupoVigente();
  const prog = programadoAhora();
  const tt = turnoDe(Date.now());
  const sh = openSheet('¿Qué grupo eres?',
    '<p class="mut">Cada pozo que muestrees queda registrado con tu grupo y el turno (día 08:00-20:00, noche 20:00-08:00).</p>' +
    (prog ? '<p class="sug">Según el calendario, ahora (turno ' + tt.nombre + ') le toca al <b>grupo ' + prog + '</b>.</p>' : '') +
    '<div class="grupos">' + GRUPOS.map((n) => '<button class="gbtn' + (actual === n ? ' on' : '') + (prog === n ? ' sug' : '') + '" data-act="setgrupo" data-g="' + n + '">Grupo ' + n + (prog === n ? '<small>le toca ahora</small>' : '') + '</button>').join('') + '</div>' +
    '<p class="mut small">Se vuelve a preguntar pasadas 12 horas.</p>');
  return sh;
}

/* Orden de la lista de planos: primero banco, luego polvorazo. */
function ordenPlanos(lista) {
  const num = (t) => { const n = Number(String(t).replace(/\D/g, '')); return Number.isFinite(n) ? n : 0; };
  return [...lista].sort((a, b) => num(a.banco) - num(b.banco) || String(a.banco).localeCompare(String(b.banco)) ||
    num(a.nombre) - num(b.nombre) || String(a.nombre).localeCompare(String(b.nombre)));
}

/* Pozos largos (alargue o hundimiento): 15 m o más, salvo los precortes. */
const LARGO_MIN_M = 15;
const COLOR_LARGO = '#e879f9';
const esLargo = (p) => p.l != null && p.l >= LARGO_MIN_M && !p.pre;

/* Precortes, detectados por geometría: filas de pozos muy juntos y alineados.
   Se buscan cadenas de pozos con separación de hasta PRE_DIST_M entre vecinos, de al menos PRE_MIN pozos,
   casi en línea recta (dispersión perpendicular de hasta PRE_DESV_M). Los valores son ajustables. */
const PRE_DIST_M = 3.5, PRE_MIN = 4, PRE_DESV_M = 1.5;
const COLOR_PRECORTE = '#a3e635';
function detectaPrecortes(pts) {
  const n = pts.length, D = PRE_DIST_M, celdas = new Map();
  const padre = pts.map((_, i) => i);
  const raiz = (i) => { while (padre[i] !== i) { padre[i] = padre[padre[i]]; i = padre[i]; } return i; };
  const key = (cx, cy) => cx + ',' + cy;
  pts.forEach((p, i) => { const k = key(Math.floor(p.x / D), Math.floor(p.y / D)); if (!celdas.has(k)) celdas.set(k, []); celdas.get(k).push(i); });
  pts.forEach((p, i) => {
    const cx = Math.floor(p.x / D), cy = Math.floor(p.y / D);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const j of celdas.get(key(cx + dx, cy + dy)) || []) {
        if (j <= i) continue;
        if (Math.hypot(pts[j].x - p.x, pts[j].y - p.y) <= D) padre[raiz(i)] = raiz(j);
      }
    }
  });
  const comps = new Map();
  for (let i = 0; i < n; i++) { const r = raiz(i); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(i); }
  const pre = new Set();
  for (const idx of comps.values()) {
    if (idx.length < PRE_MIN) continue;
    let mx = 0, my = 0;
    for (const i of idx) { mx += pts[i].x; my += pts[i].y; }
    mx /= idx.length; my /= idx.length;
    let sxx = 0, syy = 0, sxy = 0;
    for (const i of idx) { const dx = pts[i].x - mx, dy = pts[i].y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    sxx /= idx.length; syy /= idx.length; sxy /= idx.length;
    const tr = sxx + syy, det = sxx * syy - sxy * sxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l2 = tr / 2 - disc;   // varianza perpendicular a la línea
    if (Math.sqrt(Math.max(0, l2)) <= PRE_DESV_M) for (const i of idx) pre.add(pts[i].id);
  }
  return pre;
}

/* Recta divisoria (OGC): reparte los pozos a la izquierda o a la derecha de la recta A→B. */
function divideRecta(geo, a, b, tol) {
  tol = tol == null ? 0.25 : tol;
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  const izq = [], der = [], sobre = [];
  for (const p of geo.pts) {
    const dist = (dx * (p.y - a[1]) - dy * (p.x - a[0])) / L;   // >0 izquierda, <0 derecha (norte arriba)
    if (Math.abs(dist) <= tol) sobre.push(p.id); else if (dist > 0) izq.push(p.id); else der.push(p.id);
  }
  return { izq, der, sobre };
}

/* ---------------- Muestreo estéril (v10) ----------------
   Zona = pozos que OGC marcó como Estéril, sin precortes. Meta = 10 % de la zona, redondeado hacia arriba.
   La app propone pozos repartidos de forma homogénea (k-means con semillas separadas). Es solo una guía:
   cada pozo de la zona que Geología marca «Muestreado» cuenta, y suelta la propuesta sin muestrear más cercana. */
const ESTERIL_PCT = 10, COLOR_PROPUESTA = '#fb7185';
const propCache = { key: null, ids: [] };
function seleccionHomogenea(pts, k) {
  const n = pts.length;
  if (!n || k <= 0) return [];
  if (k >= n) return pts.map((p) => p.id);
  let cx = 0, cy = 0;
  for (const p of pts) { cx += p.x; cy += p.y; }
  cx /= n; cy /= n;
  const d2 = (a, b) => (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y);
  let first = pts[0], bd = Infinity;
  for (const p of pts) { const d = d2(p, { x: cx, y: cy }); if (d < bd || (d === bd && p.id < first.id)) { bd = d; first = p; } }
  const cen = [{ x: first.x, y: first.y }];
  const dmin = pts.map((p) => d2(p, cen[0]));
  while (cen.length < k) {
    let bi = 0, bv = -1;
    for (let i = 0; i < n; i++) if (dmin[i] > bv) { bv = dmin[i]; bi = i; }
    cen.push({ x: pts[bi].x, y: pts[bi].y });
    for (let i = 0; i < n; i++) { const d = d2(pts[i], cen[cen.length - 1]); if (d < dmin[i]) dmin[i] = d; }
  }
  for (let it = 0; it < 10; it++) {
    const sx = new Float64Array(k), sy = new Float64Array(k), sn = new Int32Array(k);
    for (const p of pts) {
      let bj = 0, bv = Infinity;
      for (let j = 0; j < k; j++) { const d = d2(p, cen[j]); if (d < bv) { bv = d; bj = j; } }
      sx[bj] += p.x; sy[bj] += p.y; sn[bj]++;
    }
    let mov = 0;
    for (let j = 0; j < k; j++) if (sn[j]) { const nx = sx[j] / sn[j], ny = sy[j] / sn[j]; mov += Math.abs(nx - cen[j].x) + Math.abs(ny - cen[j].y); cen[j] = { x: nx, y: ny }; }
    if (mov < 1e-6) break;
  }
  const usado = new Set(), out = [];
  for (const c of cen) {
    let best = null, bv = Infinity;
    for (const p of pts) { if (usado.has(p.id)) continue; const d = d2(p, c); if (d < bv || (d === bv && best && p.id < best.id)) { bv = d; best = p; } }
    if (best) { usado.add(best.id); out.push(best.id); }
  }
  return out;
}
function estadoGeologiaMuestreado() {
  const e = estadosDeArea('geologia').filter((x) => x.activo && normTxt(x.nombre) === 'muestreado')[0];
  return e ? e.id : null;
}
function muestreoEsteril(datos, geo) {
  const vacio = { zona: 0, meta: 0, hechos: 0, propuestos: new Set(), activos: new Set(), zonaIds: new Set(), cumplido: false };
  if (!datos || !geo) return vacio;
  const idE = estadoQaqc('esteril');
  if (idE == null) return vacio;
  const zona = [];
  for (const p of geo.pts) {
    if (p.pre || p.v === false) continue;
    const mk = marcaDe(datos, p.id, 'qaqc');
    if (mk && mk.s != null && mk.s === idE) zona.push(p);
  }
  if (!zona.length) return vacio;
  const meta = Math.ceil(zona.length / (100 / ESTERIL_PCT));
  const key = datos.plano.id + '|' + meta + '|' + zona.map((p) => p.id).join(',');
  if (propCache.key !== key) { propCache.key = key; propCache.ids = seleccionHomogenea(zona, meta); }
  const propuestos = new Set(propCache.ids);
  const zonaIds = new Set(zona.map((p) => p.id));
  const idM = estadoGeologiaMuestreado();
  const muestreados = [];
  if (idM != null) for (const p of zona) { const mg = marcaDe(datos, p.id, 'geologia'); if (mg && mg.s != null && mg.s === idM) muestreados.push(p); }
  const activos = new Set(propuestos);
  const orden = muestreados.slice().sort((a, b) => (propuestos.has(b.id) ? 1 : 0) - (propuestos.has(a.id) ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const s of orden) {
    if (activos.has(s.id)) { activos.delete(s.id); continue; }
    let best = null, bv = Infinity;
    for (const id of activos) { const q = geo.byId.get(id); const d = (q.x - s.x) * (q.x - s.x) + (q.y - s.y) * (q.y - s.y); if (d < bv) { bv = d; best = id; } }
    if (best != null) activos.delete(best);
  }
  return { zona: zona.length, meta, hechos: muestreados.length, propuestos, activos, zonaIds, cumplido: muestreados.length >= meta };
}

/* QAQC: clasificación del plano según las marcas Mineral / Estéril de sus pozos. */
function estadoQaqc(nombre) {
  const e = estadosDeArea('qaqc').filter((x) => x.activo && normTxt(x.nombre) === nombre)[0];
  return e ? e.id : null;
}
function clasificaQaqc(datos) {
  const idM = estadoQaqc('mineral'), idE = estadoQaqc('esteril');
  let m = 0, e = 0, n = 0;
  if (!datos) return { m, e, n, total: 0, texto: '' };
  for (const p of datos.pozos) {
    if (p.v === false) continue;
    const mk = marcaDe(datos, p.id, 'qaqc');
    if (mk && mk.s != null && mk.s === idM) m++;
    else if (mk && mk.s != null && mk.s === idE) e++;
    else n++;
  }
  const total = m + e + n;
  const pc = (x) => (total ? Math.round(100 * x / total) : 0);
  let texto;
  if (!m && !e) texto = 'Sin clasificar';
  else if (m && e) texto = 'Plano mixto: ' + pc(m) + '% mineral · ' + pc(e) + '% estéril' + (n ? ' · ' + pc(n) + '% sin definir' : '');
  else if (m) texto = n ? 'Mineral: ' + m + ' de ' + total + ' pozos definidos' : 'Plano mineral (completo)';
  else texto = n ? 'Estéril: ' + e + ' de ' + total + ' pozos definidos' : 'Plano estéril (completo)';
  return { m, e, n, total, texto };
}

function contar(datos, area) {
  const out = { sin: 0, por: {} };
  for (const p of datos.pozos) {
    const m = marcaDe(datos, p.id, area);
    if (!m || m.s == null) out.sin++; else out.por[m.s] = (out.por[m.s] || 0) + 1;
  }
  return out;
}

/* ---------------- Halo de seguridad (Tronadura) ----------------
   Un solo halo general: la unión de círculos de HALO_M metros alrededor de cada
   pozo con avance de carguío ("Con avance"). El borde queda a 20 m del pozo
   cargado más externo. */
const HALO_M = 20;
const normTxt = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
function estadosConAvance() {
  const ids = new Set();
  if (S.cache) for (const e of S.cache.estados) if (e.area === 'tronadura' && normTxt(e.nombre) === 'con avance') ids.add(e.id);
  return ids;
}
function pozosCargados(datos, geo) {
  const out = [];
  if (!datos || !geo) return out;
  const ids = estadosConAvance();
  if (!ids.size) return out;
  for (const p of geo.pts) {
    const m = marcaDe(datos, p.id, 'tronadura');
    if (m && m.s != null && ids.has(m.s)) out.push(p);
  }
  return out;
}
let haloCv = null;
function dibujaHalo(ctx, W, H, dpr, vp, cargados) {
  if (!cargados.length) return;
  const R = HALO_M * vp.s;
  const bw = 3;
  const vis = [];
  for (const p of cargados) {
    const q = toScreen(vp, p.x, p.y);
    if (q[0] < -R - bw || q[0] > W + R + bw || q[1] < -R - bw || q[1] > H + R + bw) continue;
    vis.push(q);
  }
  if (!vis.length) return;
  // relleno: unión de círculos (todos con el mismo sentido, relleno no-cero)
  ctx.beginPath();
  for (const q of vis) { ctx.moveTo(q[0] + R, q[1]); ctx.arc(q[0], q[1], R, 0, Math.PI * 2); }
  ctx.fillStyle = 'rgba(251,146,60,.16)';
  ctx.fill();
  // borde del contorno general: (unión con radio R+bw) menos (unión con radio R)
  if (!haloCv) haloCv = document.createElement('canvas');
  if (haloCv.width !== Math.round(W * dpr) || haloCv.height !== Math.round(H * dpr)) {
    haloCv.width = Math.round(W * dpr); haloCv.height = Math.round(H * dpr);
  }
  const o = haloCv.getContext('2d');
  o.setTransform(dpr, 0, 0, dpr, 0, 0);
  o.clearRect(0, 0, W, H);
  o.globalCompositeOperation = 'source-over';
  o.beginPath();
  for (const q of vis) { o.moveTo(q[0] + R + bw, q[1]); o.arc(q[0], q[1], R + bw, 0, Math.PI * 2); }
  o.fillStyle = '#fb923c';
  o.fill();
  o.globalCompositeOperation = 'destination-out';
  o.beginPath();
  for (const q of vis) { o.moveTo(q[0] + R, q[1]); o.arc(q[0], q[1], R, 0, Math.PI * 2); }
  o.fill();
  o.globalCompositeOperation = 'source-over';
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(haloCv, 0, 0);
  ctx.restore();
}

function grupoVigente() {
  const g = S.grupo;
  return g && GRUPOS.indexOf(g.g) >= 0 && Date.now() - g.t < GRUPO_VIGENCIA_MS ? g.g : null;
}
function setGrupo(n) {
  S.grupo = { g: n, t: Date.now() };
  Store.set('grupo', S.grupo);
}
function programadoAhora() {
  const g = S.programa[turnoDe(Date.now()).key];
  return GRUPOS.indexOf(g) >= 0 ? g : null;
}
const pideGrupo = () => S.view === 'geologia';   // solo Geología lleva grupo

function canPaint() {
  const a = S.session && S.session.area;
  if (!a || S.archivado) return false;
  if (PINTAN.indexOf(S.view) < 0) return false;
  return a === 'admin' || a === S.view;
}
const brushValue = () => (S.brush === 'borrar' ? null : S.brush);

// Aplica un estado (o borra la marca) a varios pozos. Devuelve cuántos cambiaron.
function applyToWells(ids, estadoId) {
  if (!canPaint()) return 0;
  const datos = datosPlano();
  if (!datos) return 0;
  const grupo = pideGrupo() ? grupoVigente() : null;
  if (pideGrupo() && !grupo) {
    if (HAS_DOM) { toast('Primero elige tu grupo.', 2200); openGrupo(); }
    return 0;
  }
  const t = Date.now();
  const antes = [];
  let n = 0;
  for (const w of ids) {
    const prev = marcaDe(datos, w, S.view);
    const prevS = prev ? prev.s : null;
    if (prevS === estadoId) continue;
    antes.push({ w, s: prevS });
    enqueue({ p: datos.plano.id, w, a: S.view, s: estadoId, t, by: S.session.area, g: grupo });
    n++;
  }
  if (n) {
    S.undo = { planoId: datos.plano.id, area: S.view, items: antes };
    persistQueue();
    if (HAS_DOM) { renderDock(); renderSync(); requestDraw(); }
    flushSoon();
  }
  return n;
}
function undoLast() {
  const u = S.undo;
  if (!u || !canPaint() || u.planoId !== S.planoId || u.area !== S.view) return 0;
  const t = Date.now();
  for (const it of u.items) enqueue({ p: u.planoId, w: it.w, a: u.area, s: it.s, t, by: S.session.area, g: u.area === 'geologia' ? grupoVigente() : null });
  S.undo = null;
  persistQueue();
  if (HAS_DOM) { renderDock(); renderSync(); requestDraw(); }
  flushSoon();
  return u.items.length;
}

/* ---------------------------------------------------------------------
   Sincronización
   --------------------------------------------------------------------- */
let flushTimer = null;
function flushSoon() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { sync(); }, 1500);
}

function quitarDeCola(items) {
  const set = new Set(items);
  S.queue = S.queue.filter((i) => !set.has(i));
  for (const it of items) {
    const k = keyOf(it.p, it.w, it.a);
    if (S.pend.get(k) === it) S.pend.delete(k);
  }
}

// Envía las marcas pendientes, agrupadas por la sesión con que se hicieron.
async function flushQueue() {
  const areas = [...new Set(S.queue.map((i) => i.by))];
  let vencida = null;
  let omitidas = 0;
  for (const area of areas) {
    const ses = S.sessions[area];
    if (!ses) continue;
    const items = S.queue.filter((i) => i.by === area);
    for (let i = 0; i < items.length; i += 400) {
      const chunk = items.slice(i, i + 400);
      try {
        const res = await rpc('aplicar_marcas', {
          p_token: ses.token,
          p_marcas: chunk.map((x) => (x.g != null ? { p: x.p, w: x.w, a: x.a, s: x.s, t: x.t, g: x.g } : { p: x.p, w: x.w, a: x.a, s: x.s, t: x.t }))
        });
        quitarDeCola(chunk);
        omitidas += (res && res.omitidas) || 0;
        await persistQueue();
      } catch (e) {
        if (e.sesion) { vencida = area; break; }
        throw e;
      }
    }
  }
  if (omitidas && HAS_DOM) {
    toast(omitidas + ' marca(s) no se aplicaron: la opción fue desactivada, el plano ya está tronado o hay un cambio más reciente.', 6000);
  }
  if (vencida) {
    const e = new Error('La sesión de ' + nombreArea(vencida) + ' venció. Entra de nuevo con la clave para enviar las marcas pendientes.');
    e.sesion = true;
    throw e;
  }
}

async function pullAll() {
  const previos = {};
  if (S.cache) for (const p of S.cache.planos) previos[p.id] = p;
  const raw = await rpc('bajar_todo', { p_token: S.session.token });
  setCache(raw);
  await Store.set('cache', raw);
  try {   // calendario de turnos (si la base aún no lo tiene, se ignora)
    const prog = await rpc('bajar_programa', { p_token: S.session.token });
    const mp = {};
    for (const x of prog || []) mp[x.f + '|' + x.tu] = x.g;
    S.programa = mp;
    await Store.set('programa', mp);
    if (HAS_DOM && document.querySelector('#sheet [data-act=setgrupo]')) openGrupo();   // el selector ya estaba abierto: ahora con la sugerencia
  } catch (e) { if (e.red) throw e; }
  ensurePlano();
  const avisos = [];
  for (const p of S.cache.planos) {
    const a = previos[p.id];
    if (a && p.version > a.version) {
      avisos.push('El plano ' + p.nombre + ' se actualizó (carga ' + p.version + ')' +
        (p.faltantes ? ' (' + p.faltantes + ' pozo(s) ya no vienen en la nueva carga)' : '') + '.');
    }
  }
  if (avisos.length && HAS_DOM) toast(avisos.join(' '), 7000);
}

async function sync() {
  if (S.syncing) { S.syncAgain = true; return; }
  S.syncing = true;
  if (HAS_DOM) renderSync();
  try {
    await flushQueue();
    if (S.session) {
      await pullAll();
      S.lastSync = Date.now();
    }
    S.offline = false;
    S.error = null;
  } catch (e) {
    if (e.red) S.offline = true;
    else if (e.sesion) { S.error = e.message && e.message !== 'SESION_INVALIDA' ? e.message : 'La sesión venció. Cierra sesión y entra de nuevo con la clave.'; }
    else S.error = e.message;
  } finally {
    S.syncing = false;
    if (HAS_DOM && S.screen === 'app') refreshAll();
    if (S.syncAgain) { S.syncAgain = false; sync(); }
  }
}

/* ---------------------------------------------------------------------
   Entrada con clave (en línea contra el servidor; sin internet, contra la copia local)
   --------------------------------------------------------------------- */
function randHex() {
  let out = '';
  try {
    const a = root.crypto.getRandomValues(new Uint8Array(8));
    for (const b of a) out += b.toString(16).padStart(2, '0');
  } catch (e) { out = String(Math.random()).slice(2) + String(Date.now()); }
  return out;
}
async function hashPin(area, pin, salt) {
  const data = new TextEncoder().encode(salt + '|' + area + '|' + pin);
  if (root.crypto && root.crypto.subtle) {
    const buf = await root.crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h = 5381;
  for (const b of data) h = ((h << 5) + h + b) | 0;
  return 'x' + (h >>> 0).toString(16);
}

async function activarSesion(area) {
  S.session = Object.assign({ area }, S.sessions[area]);
  await Store.set('active', area);
  S.view = PINTAN.indexOf(area) >= 0 ? area : (PINTAN.indexOf(S.view) >= 0 ? S.view : 'geologia');
  S.brush = undefined;
  S.sel.clear();
  S.undo = null;
  S.fitKey = null;
}

async function tryLogin(area, pin) {
  try {
    const r = await rpc('login', { p_area: area, p_pin: pin });
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'No se pudo entrar', restantes: r && r.restantes };
    S.sessions[area] = { token: r.token, nombre: r.nombre, expira: r.expira };
    const salt = randHex();
    S.pinChecks[area] = { salt, hash: await hashPin(area, pin, salt) };
    await Promise.all([Store.set('sessions', S.sessions), Store.set('pinChecks', S.pinChecks)]);
    await activarSesion(area);
    return { ok: true };
  } catch (e) {
    if (!e.red) return { ok: false, error: e.message };
    const chk = S.pinChecks[area];
    const ses = S.sessions[area];
    if (chk && ses && ses.expira > Date.now()) {
      if ((await hashPin(area, pin, chk.salt)) === chk.hash) {
        await activarSesion(area);
        return { ok: true, offline: true };
      }
      return { ok: false, error: 'Clave incorrecta' };
    }
    return { ok: false, error: 'Sin conexión. La primera vez en este equipo hay que entrar con internet.' };
  }
}

async function logout() {
  const area = S.session && S.session.area;
  const pendientes = S.queue.filter((i) => i.by === area).length;
  if (area && !pendientes && S.sessions[area]) {
    const token = S.sessions[area].token;
    delete S.sessions[area];
    delete S.pinChecks[area];
    await Store.set('sessions', S.sessions);
    await Store.set('pinChecks', S.pinChecks);
    rpc('cerrar_sesion', { p_token: token }).catch(() => {});
  }
  S.session = null;
  await Store.set('active', null);
  if (HAS_DOM) {
    renderHome();
    if (pendientes) toast('Quedan ' + pendientes + ' marcas por enviar; se enviarán solas cuando haya internet.', 5000);
  }
}

/* ---------------------------------------------------------------------
   Geometría del plano
   --------------------------------------------------------------------- */
function buildGeo(pozos) {
  if (!pozos.length) return null;
  let minE = Infinity, minN = Infinity, maxE = -Infinity, maxN = -Infinity;
  for (const p of pozos) {
    if (p.e < minE) minE = p.e; if (p.e > maxE) maxE = p.e;
    if (p.n < minN) minN = p.n; if (p.n > maxN) maxN = p.n;
  }
  const pts = pozos.map((p) => ({ id: p.id, x: p.e - minE, y: p.n - minN, l: p.l, c: p.c, v: p.v !== false }));
  const pre = detectaPrecortes(pts);
  for (const p of pts) p.pre = pre.has(p.id);
  return { pts, minE, minN, w: maxE - minE, h: maxN - minN, byId: new Map(pts.map((p) => [p.id, p])), nPre: pre.size };
}
function geoDe(datos) {
  if (!datos) return null;
  let g = geoCache.get(datos.pozos);
  if (g === undefined) { g = buildGeo(datos.pozos); geoCache.set(datos.pozos, g); }
  return g;
}
function fitView(geo, W, H, pad) {
  pad = pad == null ? 28 : pad;
  const w = Math.max(geo.w, 1), h = Math.max(geo.h, 1);
  const s = Math.max(0.01, Math.min((W - 2 * pad) / w, (H - 2 * pad) / h));
  return { s, fit: s, tx: (W - geo.w * s) / 2, ty: (H + geo.h * s) / 2 };
}
const toScreen = (vp, x, y) => [x * vp.s + vp.tx, vp.ty - y * vp.s];
function hitTest(geo, vp, sx, sy, maxD) {
  maxD = maxD || HIT_PX;
  let best = null, bd = maxD * maxD;
  for (const p of geo.pts) {
    const q = toScreen(vp, p.x, p.y);
    const d = (q[0] - sx) * (q[0] - sx) + (q[1] - sy) * (q[1] - sy);
    if (d <= bd) { bd = d; best = p; }
  }
  return best;
}
function inRect(geo, vp, r) {
  const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1);
  const y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
  const ids = [];
  for (const p of geo.pts) {
    const q = toScreen(vp, p.x, p.y);
    if (q[0] >= x0 && q[0] <= x1 && q[1] >= y0 && q[1] <= y1) ids.push(p.id);
  }
  return ids;
}
function zoomAt(cx, cy, f) {
  const vp = S.vp;
  const s2 = clamp(vp.s * f, vp.fit * 0.4, Math.min(vp.fit * 90, 400));
  const k = s2 / vp.s;
  vp.tx = cx - (cx - vp.tx) * k;
  vp.ty = cy - (cy - vp.ty) * k;
  vp.s = s2;
}

/* =====================================================================
   INTERFAZ  (solo se ejecuta en el navegador)
   ===================================================================== */
let app = null;
let drawPending = false;

function toast(msg, ms) {
  if (!HAS_DOM) return;
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), ms || 2400);
}

function saveUi() {
  Store.set('ui', { view: S.view, planoId: S.planoId, archivado: S.archivado });
}

/* ---------------- Portada ---------------- */
function renderHome() {
  S.screen = 'home';
  const pend = S.queue.length;
  app.innerHTML =
    '<div class="home">' +
      '<div class="logo">⛏️</div><h1>TRONADURA</h1>' +
      '<p class="sub">Selecciona tu área para ingresar</p>' +
      (configurado() ? '' : '<div class="warn">Falta configurar <b>config.js</b> con la dirección y la clave pública de Supabase.</div>') +
      '<div class="tiles">' +
        AREAS.map((a) => '<button class="tile" data-act="area" data-area="' + a.id + '">' +
          '<span class="ico">' + a.icono + '</span><b>' + esc(a.nombre) + '</b></button>').join('') +
      '</div>' +
      '<div class="foot">' + VERSION_APP + ' · funciona sin conexión' + (pend ? ' · ' + pend + ' marca(s) por enviar' : '') + '</div>' +
    '</div>';
}

/* ---------------- Teclado de clave ---------------- */
function renderPin(msg, error) {
  S.screen = 'pin';
  const a = AREAS.find((x) => x.id === S.pinArea);
  const dots = [0, 1, 2, 3].map((i) => '<i class="' + (i < S.pinBuf.length ? 'on' : '') + '"></i>').join('');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'x', '0', '<'].map((k) => {
    if (k === 'x') return '<button class="key ghost" data-act="pincancel">Volver</button>';
    if (k === '<') return '<button class="key ghost" data-act="pinback" aria-label="Borrar">⌫</button>';
    return '<button class="key" data-act="pinkey" data-k="' + k + '">' + k + '</button>';
  }).join('');
  app.innerHTML =
    '<div class="pin">' +
      '<div class="logo">' + a.icono + '</div><h2>' + esc(a.nombre) + '</h2>' +
      '<p class="sub">Ingresa tu clave de 4 dígitos</p>' +
      '<div class="dots' + (error ? ' bad' : '') + '">' + dots + '</div>' +
      '<p class="pinmsg' + (error ? ' err' : '') + '">' + esc(msg || '') + '</p>' +
      '<div class="keys">' + keys + '</div>' +
    '</div>';
}
async function pinPress(k) {
  if (S.pinBusy || S.pinBuf.length >= 4) return;
  S.pinBuf += k;
  if (S.pinBuf.length < 4) return renderPin();
  S.pinBusy = true;
  renderPin('Verificando…');
  const r = await tryLogin(S.pinArea, S.pinBuf);
  S.pinBusy = false;
  S.pinBuf = '';
  if (r.ok) {
    renderApp();
    if (S.session && S.session.area === 'geologia' && !grupoVigente()) openGrupo();
    if (r.offline) toast('Entraste sin conexión. Las marcas se enviarán cuando vuelva internet.', 4000);
    sync();
  } else {
    renderPin(r.error + (r.restantes != null && r.restantes > 0 ? ' · te quedan ' + r.restantes + ' intento(s)' : ''), true);
  }
}

/* ---------------- Pantalla principal ---------------- */
function renderApp() {
  S.screen = 'app';
  app.innerHTML =
    '<div class="shell">' +
      '<header class="top">' +
        '<button class="ib" data-act="menu" aria-label="Menú">☰</button>' +
        '<div class="who"><b id="who"></b><small id="whoSub"></small></div>' +
        '<select id="selPlano" aria-label="Plano"></select>' +
        '<button id="sync" class="sync" data-act="sync"></button>' +
      '</header>' +
      '<nav id="tabs" class="tabs"></nav>' +
      '<main class="stage" id="stage">' +
        '<canvas id="cv"></canvas>' +
        '<div id="hint" class="hint"></div>' +
        '<div id="info" class="info" hidden></div>' +
        '<div class="zoom"><button data-act="zin" aria-label="Acercar">＋</button><button data-act="zout" aria-label="Alejar">－</button><button data-act="zfit" aria-label="Ver todo">⤢</button></div>' +
      '</main>' +
      '<footer class="dock" id="dock"></footer>' +
    '</div>';
  $('selPlano').addEventListener('change', (e) => {
    const v = e.target.value;
    if (!v) return;
    S.archivado = v.charAt(0) === 'a';
    S.planoId = v.slice(2);
    S.sel.clear(); S.undo = null; S.fitKey = null; S.userMoved = false;
    saveUi();
    refreshAll();
  });
  bindCanvas($('cv'));
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { resizeCanvas(); requestDraw(); }).observe($('stage'));
  S.fitKey = null;
  S.userMoved = false;
  refreshAll();
}

function refreshAll() {
  if (S.screen !== 'app') return;
  renderTop(); renderTabs(); renderDock(); renderSync();
  resizeCanvas();
  fitIfNeeded();
  renderHint();
  requestDraw();
}

function renderTop() {
  $('who').textContent = nombreArea(S.session.area);
  $('whoSub').textContent = canPaint() ? 'Editando' : 'Solo vista';
  const sel = $('selPlano');
  let opts = '';
  const planos = ordenPlanos(S.cache ? S.cache.planos : []);
  for (const p of planos) {
    opts += '<option value="v:' + esc(p.id) + '"' + (!S.archivado && p.id === S.planoId ? ' selected' : '') + '>' +
      'banco ' + esc(p.banco) + ' · ' + esc(p.nombre) + ' · carga ' + p.version + '</option>';
  }
  if (S.archivado && S.archivados[S.planoId]) {
    const pl = S.archivados[S.planoId].plano;
    opts += '<option value="a:' + esc(pl.id) + '" selected>' + 'banco ' + esc(pl.banco) + ' · ' + esc(pl.nombre) + ' · tronado</option>';
  }
  if (!opts) opts = '<option value="">Sin planos</option>';
  sel.innerHTML = opts;
}

function renderTabs() {
  $('tabs').innerHTML = PINTAN.map((a) =>
    '<button class="tab' + (a === S.view ? ' on' : '') + '" data-act="tab" data-v="' + a + '">' + esc(nombreArea(a)) + '</button>').join('');
}

function renderSync() {
  const b = $('sync');
  if (!b) return;
  const pend = S.queue.length;
  let txt, cls;
  if (S.syncing) { txt = 'Sincronizando…'; cls = 'busy'; }
  else if (S.error) { txt = '⚠ ' + (S.error.length > 28 ? 'Error al sincronizar' : S.error); cls = 'bad'; }
  else if (S.offline) { txt = 'Sin conexión' + (pend ? ' · ' + pend + ' por enviar' : ''); cls = 'off'; }
  else if (pend) { txt = pend + ' por enviar'; cls = 'off'; }
  else if (S.lastSync) { txt = '✓ ' + fmtHora(S.lastSync); cls = 'ok'; }
  else { txt = 'Sincronizar'; cls = 'off'; }
  b.className = 'sync ' + cls;
  b.textContent = txt;
  b.title = S.error || '';
}

function renderHint() {
  const h = $('hint');
  if (!h) return;
  const d = datosPlano();
  let t = '';
  if (!d) t = '';
  else if (canPaint()) {
    if (S.mode === 'recta' && S.view === 'qaqc') t = (S.recta && S.recta.a && !S.recta.b) ? 'Toca el segundo punto de la recta' : 'Toca dos puntos del plano para trazar la recta';
    else if (S.brush === undefined) t = 'Elige una opción abajo para pintar';
    else if (S.mode === 'area') t = 'Arrastra para dibujar un recuadro';
    else if (S.mode === 'varios') t = 'Toca pozos para seleccionarlos y luego aplica';
  }
  h.textContent = t;
  h.style.display = t ? 'block' : 'none';
}

function chip(color, nombre, n, attrs, on, dis) {
  return '<button class="chip' + (on ? ' on' : '') + (dis ? ' dis' : '') + '" ' + attrs + '><i style="background:' + color + '"></i>' +
    esc(nombre) + ' <em>' + n + '</em></button>';
}

function renderDock() {
  const d = $('dock');
  if (!d) return;
  const datos = datosPlano();
  if (!datos) {
    d.innerHTML = '<div class="banner">' + (S.cache ? 'No hay planos vigentes. Geomensura debe cargar uno.' :
      'Aún no hay datos en este equipo. Conéctate a internet para descargar los planos.') + '</div>';
    return;
  }
  let html = '';
  const falt = S.archivado ? 0 : (datos.plano.faltantes || 0);
  if (falt) html += '<div class="banner warn">⚠ ' + falt + ' pozo(s) ya no vienen en la última carga del plano. Se conservaron con su avance.</div>';

  const cnt = contar(datos, S.view);
  const estados = estadosDeArea(S.view);
  const paint = canPaint();
  const geoL = geoDe(datos);
  const hayLargo = geoL && geoL.pts.some(esLargo);
  if (hayLargo || (geoL && geoL.nPre)) {
    html += '<div class="halo-row leyenda"><span>' +
      (hayLargo ? '<b style="color:' + COLOR_LARGO + '">Número magenta</b> = pozo largo (alargue o hundimiento, ' + LARGO_MIN_M + ' m o más). ' : '') +
      (geoL.nPre ? '<b style="color:' + COLOR_PRECORTE + '">Número verde</b> = precorte (' + geoL.nPre + ' pozos, por su ubicación en línea).' : '') + '</span></div>';
  }
  if ((S.view === 'geologia' || S.view === 'qaqc') && !S.archivado) {
    const me = muestreoEsteril(datos, geoL);
    if (me.zona) {
      html += '<div class="halo-row brecha"><span>🎯 Zona estéril: <b>' + me.zona + '</b> pozos (sin precortes) · meta ' + ESTERIL_PCT + '%: <b>' + me.meta + '</b> · muestreados: <b>' + me.hechos + '</b> de ' + me.meta + (me.cumplido ? ' ✔' : '') + '</span>' +
        (me.activos.size ? '<span class="prop">◎ doble anillo rosado = propuesto (' + me.activos.size + ')</span>' : '') + '</div>';
    }
  }
  if (S.view === 'geologia' && !S.archivado) {
    const b = pendientesMuestreo(datos);
    html += '<div class="halo-row brecha"><span>🧪 Pendientes de muestreo: <b>' + b.pendientes + '</b> de ' + b.perforados + ' perforados</span>' +
      (b.pendientes ? '<span class="cel">○ anillo celeste = pozo por muestrear</span>' : '') + '</div>';
    const tt = turnoDe(Date.now());
    const gv = grupoVigente();
    const dt = produccionTurno(datos, tt.key, gv);
    html += '<div class="halo-row brecha"><span>Turno ' + tt.nombre + ' · este turno: <b>' + dt.turno + '</b> pozos resueltos' + (gv ? ' (grupo ' + gv + ': <b>' + dt.grupo + '</b>)' : '') + '</span>' +
      (canPaint() ? '<button class="mode grp' + (gv ? ' on' : '') + '" data-act="grupo">' + (gv ? 'Grupo ' + gv + ' ▾' : 'Elegir grupo') + '</button>' : '') + '</div>';
  }
  if (S.view === 'qaqc' && !S.archivado) {
    const cq = clasificaQaqc(datos);
    html += '<div class="halo-row brecha"><span>🧪 <b>' + esc(cq.texto) + '</b></span></div>';
    if (canPaint()) {
      html += '<div class="modes"><button class="mode qa" data-act="qaplano" data-t="mineral">Todo el plano mineral</button>' +
        '<button class="mode qa" data-act="qaplano" data-t="esteril">Todo el plano estéril</button></div>';
    }
  }
  if (S.view === 'tronadura') {
    const nc = pozosCargados(datos, geoDe(datos)).length;
    html += '<div class="halo-row"><button class="mode halo' + (S.halo ? ' on' : '') + '" data-act="halo" aria-pressed="' + (S.halo ? 'true' : 'false') + '">Halo ' + HALO_M + ' m: ' + (S.halo ? 'activado' : 'apagado') + '</button>' +
      '<span>' + (nc ? 'Desde el último pozo cargado (' + nc + ' con avance)' : 'Aún no hay pozos con avance') + '</span></div>';
  }

  if (S.archivado) {
    html += '<div class="banner">Plano tronado · solo vista</div>';
  } else if (!paint) {
    const a = S.session.area;
    html += '<div class="banner">' + (PINTAN.indexOf(a) >= 0 || a === 'admin'
      ? 'Estás viendo ' + esc(nombreArea(S.view)) + ' en modo lectura.'
      : esc(nombreArea(a)) + ' no marca avance. Usa ☰ para cargar planos.') + '</div>';
  } else {
    html += '<div class="modes">' +
      ['punto:Punto a punto', 'area:Por área', 'varios:Varios puntos'].concat(S.view === 'qaqc' ? ['recta:Dividir con recta'] : []).map((m) => {
        const p = m.split(':');
        return '<button class="mode' + (S.mode === p[0] ? ' on' : '') + '" data-act="mode" data-m="' + p[0] + '">' + p[1] + '</button>';
      }).join('') +
      '<button class="mode undo" data-act="undo"' + (S.undo ? '' : ' disabled') + '>↶ Deshacer</button></div>';
    if (S.mode === 'recta' && S.view === 'qaqc') {
      html += '<div class="modes"><span class="mut small">Recta:</span>' +
        ['libre:Libre', 'horizontal:Horizontal', 'vertical:Vertical'].map((m) => { const p = m.split(':');
          return '<button class="mode' + (S.rectaForzar === p[0] ? ' on' : '') + '" data-act="rforzar" data-f="' + p[0] + '">' + p[1] + '</button>'; }).join('') +
        '<button class="mode" data-act="rborrar"' + (S.recta ? '' : ' disabled') + '>Borrar recta</button></div>';
    }
    if (S.mode === 'varios') {
      html += '<div class="selbar"><span>' + S.sel.size + ' seleccionado(s)</span>' +
        '<button class="btn" data-act="applysel"' + (S.sel.size ? '' : ' disabled') + '>Aplicar</button>' +
        '<button class="btn ghost" data-act="clearsel"' + (S.sel.size ? '' : ' disabled') + '>Limpiar</button></div>';
    }
  }

  html += '<div class="chips">';
  if (paint) {
    html += chip(COLOR_SIN_MARCA, 'Sin marca', cnt.sin, 'data-act="brush" data-b="borrar"', S.brush === 'borrar');
    for (const e of estados) {
      if (e.activo) html += chip(e.color, e.nombre, cnt.por[e.id] || 0, 'data-act="brush" data-b="' + e.id + '"', S.brush === e.id);
      else if (cnt.por[e.id]) html += chip(e.color, e.nombre + ' (inactiva)', cnt.por[e.id], 'disabled', false, true);
    }
  } else {
    html += chip(COLOR_SIN_MARCA, 'Sin marca', cnt.sin, 'disabled', false, true);
    for (const e of estados) if (e.activo || cnt.por[e.id]) html += chip(e.color, e.nombre, cnt.por[e.id] || 0, 'disabled', false, true);
  }
  html += '</div>';
  d.innerHTML = html;
}

/* ---------------- Lienzo ---------------- */
function requestDraw() {
  if (!HAS_DOM || drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; draw(); });
}
function resizeCanvas() {
  const cv = $('cv');
  if (!cv) return;
  const dpr = root.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    if (!S.userMoved) S.fitKey = null;
    fitIfNeeded();
  }
}
function fitIfNeeded() {
  const cv = $('cv');
  if (!cv || !cv.clientWidth) return;
  const key = (S.archivado ? 'a:' : 'v:') + S.planoId;
  if (S.fitKey === key) return;
  const g = geoDe(datosPlano());
  if (!g) return;
  S.vp = fitView(g, cv.clientWidth, cv.clientHeight);
  S.fitKey = key;
}
function refit() {
  S.fitKey = null; S.userMoved = false;
  fitIfNeeded(); requestDraw();
}

function niceLen(maxM) {
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500];
  let best = steps[0];
  for (const s of steps) if (s <= maxM) best = s;
  return best;
}

function draw() {
  const cv = $('cv');
  if (!cv || S.screen !== 'app') return;
  const ctx = cv.getContext('2d');
  const dpr = root.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const datos = datosPlano();
  const geo = geoDe(datos);
  if (!geo) {
    ctx.fillStyle = '#8b93a3'; ctx.font = '14px system-ui,sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(S.cache ? 'No hay planos vigentes' : 'Sin datos todavía', W / 2, H / 2);
    return;
  }
  const vp = S.vp;
  const r = clamp(vp.s * 1.1, 4, 14);
  const conEtiqueta = vp.s > 4.4;
  ctx.font = clamp(r * 1.15, 9, 12) + 'px system-ui,sans-serif';
  ctx.textAlign = 'center';
  if (S.view === 'tronadura' && S.halo) dibujaHalo(ctx, W, H, dpr, vp, pozosCargados(datos, geo));
  const pendM = (S.view === 'geologia' && !S.archivado) ? pendientesMuestreo(datos).ids : null;
  const mEst = ((S.view === 'geologia' || S.view === 'qaqc') && !S.archivado) ? muestreoEsteril(datos, geo) : null;
  for (const p of geo.pts) {
    const q = toScreen(vp, p.x, p.y);
    if (q[0] < -20 || q[0] > W + 20 || q[1] < -20 || q[1] > H + 20) continue;
    const m = marcaDe(datos, p.id, S.view);
    ctx.beginPath();
    ctx.arc(q[0], q[1], r, 0, Math.PI * 2);
    ctx.fillStyle = m && m.s != null ? colorDe(m.s) : COLOR_SIN_MARCA;
    ctx.fill();
    if (pendM && pendM.has(p.id)) {   // perforado y sin muestrear
      ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 3.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (mEst && mEst.activos.has(p.id)) {   // propuesto para muestreo (10 % de la zona estéril)
      ctx.strokeStyle = COLOR_PROPUESTA; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 6.5, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 2.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (!p.v) {   // ya no viene en la última carga del plano
      ctx.setLineDash([3, 3]); ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 3, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    }
    if (m && m.pend) {   // marca todavía no enviada
      ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 0.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (S.sel.has(p.id)) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(q[0], q[1], r + 3, 0, Math.PI * 2); ctx.stroke();
    }
    if (conEtiqueta) {
      const fs = clamp(r * 1.15, 9, 12);
      if (p.pre) { ctx.font = 'bold ' + fs + 'px system-ui,sans-serif'; ctx.fillStyle = COLOR_PRECORTE; }
      else if (esLargo(p)) { ctx.font = 'bold ' + fs + 'px system-ui,sans-serif'; ctx.fillStyle = COLOR_LARGO; }
      else ctx.fillStyle = 'rgba(232,234,240,.85)';
      ctx.fillText(p.id, q[0], q[1] + r + 11);
      if (p.pre || esLargo(p)) ctx.font = fs + 'px system-ui,sans-serif';
    }
  }
  if (S.recta && S.recta.a && S.view === 'qaqc' && S.mode === 'recta' && S.recta.plano === S.planoId) {
    const A = toScreen(vp, S.recta.a[0], S.recta.a[1]);
    ctx.save();
    ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = 'bold 12px system-ui,sans-serif';
    let B = null;
    if (S.recta.b) {
      B = toScreen(vp, S.recta.b[0], S.recta.b[1]);
      const L = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, ux = (B[0] - A[0]) / L, uy = (B[1] - A[1]) / L, far = 5000;
      ctx.setLineDash([8, 5]);
      ctx.beginPath(); ctx.moveTo(A[0] - ux * far, A[1] - uy * far); ctx.lineTo(A[0] + ux * far, A[1] + uy * far); ctx.stroke();
      ctx.setLineDash([]);
      const mx = (A[0] + B[0]) / 2, my = (A[1] + B[1]) / 2;
      ctx.beginPath(); ctx.moveTo(mx + ux * 9, my + uy * 9); ctx.lineTo(mx - ux * 6 + uy * 6, my - uy * 6 - ux * 6); ctx.lineTo(mx - ux * 6 - uy * 6, my - uy * 6 + ux * 6); ctx.closePath(); ctx.fill();
      const lx = uy, ly = -ux;   // izquierda de la dirección A→B en pantalla
      ctx.fillStyle = '#22d3ee'; ctx.fillText('Izquierda', mx + lx * 34, my + ly * 34 + 4); ctx.fillText('Derecha', mx - lx * 34, my - ly * 34 + 4);
    }
    for (const [P, t] of [[A, 'A'], [B, 'B']]) {
      if (!P) continue;
      ctx.fillStyle = '#4f7cff'; ctx.beginPath(); ctx.arc(P[0], P[1], 9, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillText(t, P[0], P[1] + 4);
    }
    ctx.restore();
  }
  if (S.rect) {
    const x = Math.min(S.rect.x0, S.rect.x1), y = Math.min(S.rect.y0, S.rect.y1);
    const w = Math.abs(S.rect.x1 - S.rect.x0), h = Math.abs(S.rect.y1 - S.rect.y0);
    ctx.fillStyle = 'rgba(79,124,255,.18)'; ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#4f7cff'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]); ctx.strokeRect(x, y, w, h); ctx.setLineDash([]);
  }
  // escala y norte
  const len = niceLen(Math.min(120 / vp.s, 500));
  const px = len * vp.s;
  const bx = 12, by = H - 14;
  ctx.strokeStyle = '#e8eaf0'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(bx, by - 4); ctx.lineTo(bx, by); ctx.lineTo(bx + px, by); ctx.lineTo(bx + px, by - 4); ctx.stroke();
  ctx.fillStyle = '#e8eaf0'; ctx.font = '11px system-ui,sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(len + ' m', bx, by - 8);
  ctx.textAlign = 'right'; ctx.fillText('N ↑', W - 12, 20);
}

function notaEsteril(datos, p) {
  const me = muestreoEsteril(datos, geoDe(datos));
  if (!me.zona) return '';
  if (p.pre) return '';
  if (me.activos.has(p.id)) return '<p class="prop">◎ Propuesto para muestreo (zona estéril, ' + ESTERIL_PCT + '%)</p>';
  if (me.zonaIds.has(p.id)) return '<p class="mut small">Zona estéril · no está en la propuesta</p>';
  return '';
}
function showInfo(p) {
  const datos = datosPlano();
  const i = $('info');
  if (!datos || !i) return;
  const lineas = PINTAN.map((a) => {
    const m = marcaDe(datos, p.id, a);
    const e = m && m.s != null ? estadoDe(m.s) : null;
    return '<div class="row"><i style="background:' + (e ? e.color : COLOR_SIN_MARCA) + '"></i><span>' + esc(nombreArea(a)) + '</span><b>' +
      esc(e ? e.nombre : 'Sin marca') + '</b><small>' + (m && m.t ? fmtHora(m.t) + (a === 'geologia' && m.g ? ' · G' + m.g + ' ' + turnoDe(m.t).nombre : '') + (m.pend ? ' · sin enviar' : '') : '') + '</small></div>';
  }).join('');
  i.innerHTML = '<button class="x" data-act="hideinfo" aria-label="Cerrar">✕</button><h4>Pozo ' + p.id + '</h4>' +
    '<p class="mut">' + (p.l != null ? 'Largo ' + p.l.toFixed(1) + ' m' + (p.pre ? ' (precorte)' : esLargo(p) ? ' (pozo largo)' : '') : '') + (p.c != null ? ' · Cota ' + p.c.toFixed(2) : '') +
    (p.v ? '' : ' · <span class="amb">ya no viene en la última carga</span>') + '</p>' + notaEsteril(datos, p) + lineas;
  i.hidden = false;
}
function hideInfo() { const i = $('info'); if (i) i.hidden = true; }

function onTap(x, y) {
  const geo = geoDe(datosPlano());
  if (!geo) return;
  if (S.mode === 'recta' && S.view === 'qaqc' && canPaint()) { hideInfo(); tapRecta(x, y, geo); return; }
  const hit = hitTest(geo, S.vp, x, y);
  if (!hit) { hideInfo(); return; }
  if (!canPaint() || S.mode === 'area') { showInfo(hit); return; }
  if (S.mode === 'recta' && S.view === 'qaqc') { hideInfo(); return; }
  hideInfo();
  if (S.mode === 'varios') {
    if (S.sel.has(hit.id)) S.sel.delete(hit.id); else S.sel.add(hit.id);
    renderDock(); requestDraw();
    return;
  }
  if (S.brush === undefined) { toast('Elige primero una opción de pintado abajo.'); return; }
  const n = applyToWells([hit.id], brushValue());
  const e = S.brush === 'borrar' ? null : estadoDe(S.brush);
  toast('Pozo ' + hit.id + ' · ' + (e ? e.nombre : 'sin marca') + (n ? '' : ' (sin cambios)'), 1100);
}
/* ---- Recta divisoria (OGC) ---- */
function tapRecta(sx, sy, geo) {
  const w = [(sx - S.vp.tx) / S.vp.s, (S.vp.ty - sy) / S.vp.s];
  let r = S.recta;
  if (!r || r.plano !== S.planoId || r.b) { S.recta = { plano: S.planoId, a: w, b: null }; }
  else {
    let b = w;
    if (S.rectaForzar === 'horizontal') b = [w[0], r.a[1]]; else if (S.rectaForzar === 'vertical') b = [r.a[0], w[1]];
    if (Math.hypot(b[0] - r.a[0], b[1] - r.a[1]) * S.vp.s < 12) { toast('Toca un punto más lejos del primero.'); return; }
    r.b = b;
    abrirRecta(geo);
  }
  renderDock(); renderHint(); requestDraw();
}
function abrirRecta(geo) {
  const r = S.recta;
  if (!r || !r.b) return;
  const idM = estadoQaqc('mineral'), idE = estadoQaqc('esteril');
  if (idM == null || idE == null) { toast('Faltan las opciones Mineral o Estéril en OGC. Revisa Opciones del administrador.', 4000); return; }
  const { izq, der, sobre } = divideRecta(geo, r.a, r.b);
  const sel = { izq: 'nada', der: 'nada' };
  const cM = (estadoDe(idM) || {}).color || '#f59e0b', cE = (estadoDe(idE) || {}).color || '#14b8a6';
  const fila = (lado, nombre, n) => '<div class="card"><b>Lado ' + nombre + '</b> · ' + n + ' pozo(s)<div class="modes">' +
    '<button class="mode" data-r="' + lado + ':mineral"><i style="background:' + cM + '"></i>Mineral</button>' +
    '<button class="mode" data-r="' + lado + ':esteril"><i style="background:' + cE + '"></i>Estéril</button>' +
    '<button class="mode" data-r="' + lado + ':nada">Sin cambio</button></div></div>';
  const sh = openSheet('Dividir el plano con la recta',
    '<p class="mut">Mirando desde el punto A hacia el punto B. ¿Qué es cada lado?</p>' + fila('izq', 'izquierdo', izq.length) + fila('der', 'derecho', der.length) +
    (sobre.length ? '<p class="mut small">' + sobre.length + ' pozo(s) justo sobre la recta no se pintan.</p>' : '') +
    '<div class="selbar"><button class="btn" id="rAplicar" disabled>Aplicar</button><button class="btn ghost" data-act="closesheet">Cancelar</button></div>');
  const pintar = () => {
    sh.querySelectorAll('button[data-r]').forEach((b) => { const p = b.dataset.r.split(':'); b.classList.toggle('on', sel[p[0]] === p[1]); });
    sh.querySelector('#rAplicar').disabled = sel.izq === 'nada' && sel.der === 'nada';
  };
  pintar();
  sh.addEventListener('click', (ev) => {
    const o = ev.target.closest('button[data-r]');
    if (o) { const p = o.dataset.r.split(':'); sel[p[0]] = p[1]; pintar(); return; }
    if (ev.target.closest('#rAplicar')) {
      let items = [], tot = 0;
      const planoId = S.planoId;
      for (const [lado, ids] of [['izq', izq], ['der', der]]) {
        if (sel[lado] === 'nada') continue;
        S.undo = null;
        tot += applyToWells(ids, sel[lado] === 'mineral' ? idM : idE);
        if (S.undo) items = items.concat(S.undo.items);
      }
      S.undo = items.length ? { planoId, area: S.view, items } : null;
      S.recta = null;
      closeSheet();
      toast(tot + ' pozo(s) pintados.', 2200);
      renderDock(); renderHint(); requestDraw();
    }
  });
}
function finishRect() {
  const r = S.rect;
  S.rect = null;
  if (!r) return;
  const geo = geoDe(datosPlano());
  if (!geo) return;
  if (S.brush === undefined) { toast('Elige primero una opción de pintado abajo.'); return; }
  const ids = inRect(geo, S.vp, r);
  if (!ids.length) { toast('No hay pozos dentro del recuadro.'); return; }
  const n = applyToWells(ids, brushValue());
  const e = S.brush === 'borrar' ? null : estadoDe(S.brush);
  toast(n + ' de ' + ids.length + ' pozo(s) → ' + (e ? e.nombre : 'sin marca'), 1800);
}

function bindCanvas(cv) {
  const ptr = new Map();
  let g = null;
  const pos = (e) => { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  const two = () => { const v = [...ptr.values()]; return { d: Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y) || 1, cx: (v[0].x + v[1].x) / 2, cy: (v[0].y + v[1].y) / 2 }; };

  cv.addEventListener('contextmenu', (e) => e.preventDefault());
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = pos(e);
    zoomAt(p[0], p[1], Math.exp(-e.deltaY * 0.0015));
    S.userMoved = true; requestDraw();
  }, { passive: false });

  cv.addEventListener('pointerdown', (e) => {
    try { cv.setPointerCapture(e.pointerId); } catch (_) { /* nada */ }
    const p = pos(e);
    ptr.set(e.pointerId, { x: p[0], y: p[1], x0: p[0], y0: p[1], pan: e.pointerType === 'mouse' && (e.button === 1 || e.button === 2 || e.shiftKey) });
    if (ptr.size === 1) g = { mode: 'one', moved: false, noRect: false };
    else if (ptr.size === 2) { const t = two(); g = { mode: 'two', moved: true, noRect: true, d: t.d, cx: t.cx, cy: t.cy }; S.rect = null; }
    e.preventDefault();
  });

  cv.addEventListener('pointermove', (e) => {
    const q = ptr.get(e.pointerId);
    if (!q || !g) return;
    const p = pos(e);
    if (ptr.size >= 2 && g.mode === 'two') {
      q.x = p[0]; q.y = p[1];
      const t = two();
      zoomAt(t.cx, t.cy, t.d / g.d);
      S.vp.tx += t.cx - g.cx; S.vp.ty += t.cy - g.cy;
      g.d = t.d; g.cx = t.cx; g.cy = t.cy;
      S.userMoved = true; requestDraw();
    } else if (ptr.size === 1) {
      const dx = p[0] - q.x, dy = p[1] - q.y;
      q.x = p[0]; q.y = p[1];
      if (!g.moved && Math.hypot(p[0] - q.x0, p[1] - q.y0) > 8) g.moved = true;
      if (g.moved) {
        if (S.mode === 'area' && canPaint() && !q.pan && !g.noRect) S.rect = { x0: q.x0, y0: q.y0, x1: p[0], y1: p[1] };
        else { S.vp.tx += dx; S.vp.ty += dy; S.userMoved = true; }
        requestDraw();
      }
    }
  });

  const up = (e) => {
    const q = ptr.get(e.pointerId);
    if (!q) return;
    ptr.delete(e.pointerId);
    if (ptr.size === 0) {
      if (g && g.mode === 'one') {
        if (!g.moved && e.type === 'pointerup') onTap(q.x, q.y);
        else if (S.rect) finishRect();
      }
      S.rect = null; g = null; requestDraw();
    } else if (ptr.size === 1) {
      g = { mode: 'one', moved: true, noRect: true };
      const r = [...ptr.values()][0];
      r.x0 = r.x; r.y0 = r.y;
    }
  };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
}

/* ---------------- Paneles ---------------- */
function openSheet(titulo, html, mount) {
  closeSheet();
  const el = document.createElement('div');
  el.className = 'sheet';
  el.id = 'sheet';
  el.innerHTML = '<div class="sheet-card"><div class="sheet-head"><b>' + esc(titulo) + '</b><button class="ib" data-act="closesheet" aria-label="Cerrar">✕</button></div><div class="sheet-body">' + html + '</div></div>';
  document.body.appendChild(el);
  if (mount) mount(el);
  return el;
}
function closeSheet() { const s = document.getElementById('sheet'); if (s) s.remove(); }

async function needOnline(fn) {
  try { return await fn(); } catch (e) {
    if (e.red) toast('Esta acción necesita conexión a internet.', 3000);
    else if (e.sesion) toast('La sesión venció. Cierra sesión y entra de nuevo.', 4000);
    else toast(e.message || 'No se pudo completar la acción.', 4500);
    return undefined;
  }
}

function openMenu() {
  const a = S.session.area;
  const items = [['sync', '🔄', 'Sincronizar ahora']];
  if (a === 'geomensura' || a === 'admin') items.push(['cargar', '📐', 'Cargar planos (CSV)']);
  if ((a === 'tronadura' || a === 'admin') && datosPlano()) {
    items.push(S.archivado ? ['reabrir', '↩️', 'Reabrir plano (volver a vigentes)'] : ['tronar', '💥', 'Marcar este plano como tronado']);
  }
  if (a === 'geomensura' || a === 'admin') items.push(['delplano', '🗑️', 'Eliminar planos']);
  items.push(['tronados', '🗂️', 'Planos tronados']);
  if (a === 'admin') items.push(['admin', '⚙️', 'Opciones, colores y claves']);
  items.push(['logout', '🚪', 'Cerrar sesión']);
  openSheet('Menú · ' + nombreArea(a),
    '<div class="menu">' + items.map((i) => '<button class="mi" data-act="mi" data-m="' + i[0] + '"><span>' + i[1] + '</span>' + i[2] + '</button>').join('') + '</div>' +
    '<p class="mut small">App ' + VERSION_APP + ' · ' + (S.queue.length ? S.queue.length + ' marca(s) por enviar' : 'todo enviado') + '</p>');
}

async function menuAction(m) {
  closeSheet();
  if (m === 'sync') { await sync(); if (!S.error && !S.offline) toast('Sincronizado.'); else if (S.offline) toast('Sin conexión.'); }
  else if (m === 'cargar') openCargar();
  else if (m === 'delplano') openEliminarPlanos();
  else if (m === 'admin') openAdmin();
  else if (m === 'tronados') openTronados();
  else if (m === 'logout') logout();
  else if (m === 'tronar' || m === 'reabrir') {
    const d = datosPlano();
    if (!d) return;
    const tronar = m === 'tronar';
    const nom = d.plano.nombre;
    if (!confirm(tronar ? 'Marcar el plano ' + nom + ' como TRONADO?\nPasará a la carpeta de tronados y ya no se podrá pintar.' : 'Reabrir el plano ' + nom + ' como vigente?')) return;
    if (S.queue.some((i) => i.p === d.plano.id)) { await sync(); }
    const ok = await needOnline(async () => {
      await rpc('marcar_tronado', { p_token: S.session.token, p_plano: d.plano.id, p_tronado: tronar });
      return true;
    });
    if (ok) {
      const id = d.plano.id;
      delete S.archivados[id];
      S.archivado = false;
      if (tronar) S.planoId = null; else S.planoId = id;
      S.fitKey = null; S.undo = null; S.sel.clear();
      await sync();
      toast(tronar ? 'Plano movido a tronados.' : 'Plano reabierto.');
      refreshAll();
    }
  }
}

/* ---- Eliminar planos (Geomensura y administrador) ---- */
function persistArchivados() {
  const plain = {};
  for (const k of Object.keys(S.archivados)) {
    const a = S.archivados[k];
    plain[k] = { plano: a.plano, pozos: a.pozos.map((p) => ({ id: p.id, e: p.e, n: p.n, l: p.l, c: p.c, v: p.v })),
                 marcas: [...a.marcas].map(([key, v]) => { const s = key.split('|'); return { w: Number(s[0]), a: s[1], s: v.s, t: v.t }; }) };
  }
  Store.set('archivados', plain);
}
function openEliminarPlanos() {
  const sh = openSheet('Eliminar planos',
    '<p class="mut">Elige el plano que quieres eliminar. Se borra con todos sus pozos y marcas y no se puede deshacer. Los demás planos no se tocan.</p><div id="ellista"></div>');
  const pintar = () => {
    const vig = ordenPlanos(S.cache ? S.cache.planos : []);
    const tro = S.cache ? S.cache.tronados : [];
    const fila = (p, txt) => '<div class="card"><b>banco ' + esc(p.banco) + ' · ' + esc(p.nombre) + '</b> · carga ' + p.version + ' · ' + txt +
      '<br><button class="btn warn" data-act="delplan" data-id="' + esc(p.id) + '">🗑️ Eliminar este plano</button></div>';
    sh.querySelector('#ellista').innerHTML = (vig.length || tro.length)
      ? (vig.length ? '<h3>Vigentes</h3>' + vig.map((p) => fila(p, p.pozos + ' pozos')).join('') : '') +
        (tro.length ? '<h3>Tronados</h3>' + tro.map((p) => fila(p, 'tronado')).join('') : '')
      : '<p class="mut">No hay planos cargados.</p>';
  };
  pintar();
  sh.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button[data-act="delplan"]');
    if (!b) return;
    const id = b.dataset.id;
    const todos = (S.cache ? S.cache.planos : []).concat(S.cache ? S.cache.tronados : []);
    const p = todos.find((x) => x.id === id);
    if (!p) return;
    const vig = S.cache.planos.some((x) => x.id === id);
    const nPoz = vig ? (S.cache.pozos[id] || []).length : null;
    if (!confirm('¿Eliminar el plano banco ' + p.banco + ' · ' + p.nombre + '?\n' + (nPoz != null ? 'Tiene ' + nPoz + ' pozos con sus marcas.\n' : '') +
      'Se borra todo y esto NO se puede deshacer.')) return;
    const r = await needOnline(() => rpc('eliminar_plano', { p_token: S.session.token, p_plano: id }));
    if (!r) return;
    S.queue = S.queue.filter((i) => i.p !== id); persistQueue();
    if (S.archivados[id]) { delete S.archivados[id]; persistArchivados(); }
    if (S.planoId === id) { S.planoId = null; S.archivado = false; S.fitKey = null; S.sel.clear(); S.undo = null; }
    S.recta = null;
    await sync();
    toast('Plano eliminado (' + r.pozos + ' pozos, ' + r.marcas + ' marcas).', 3500);
    pintar(); refreshAll();
  });
}

/* ---- Planos tronados ---- */
function openTronados() {
  const lista = S.cache ? S.cache.tronados : [];
  openSheet('Planos tronados',
    lista.length
      ? '<div class="menu">' + lista.map((p) => '<button class="mi" data-act="abrirarch" data-id="' + esc(p.id) + '"><span>🗂️</span>' +
          'banco ' + esc(p.banco) + ' · ' + esc(p.nombre) + ' · carga ' + p.version +
          '<small>' + (p.tronado ? 'Tronado ' + fmtHora(p.tronado) : '') + (S.archivados[p.id] ? ' · guardado en este equipo' : '') + '</small></button>').join('') + '</div>'
      : '<p class="mut">Todavía no hay planos tronados.</p>');
}
async function abrirArchivado(id) {
  closeSheet();
  let ya = S.archivados[id];
  if (!ya || !S.offline) {
    const raw = await needOnline(() => rpc('bajar_plano', { p_token: S.session.token, p_plano: id }));
    if (raw) {
      S.archivados[id] = normArchivado(raw);
      const plain = {};
      for (const k of Object.keys(S.archivados)) {
        const a = S.archivados[k];
        plain[k] = { plano: a.plano, pozos: a.pozos.map((p) => ({ id: p.id, e: p.e, n: p.n, l: p.l, c: p.c, v: p.v })),
                     marcas: [...a.marcas].map(([key, v]) => { const s = key.split('|'); return { w: Number(s[0]), a: s[1], s: v.s, t: v.t }; }) };
      }
      Store.set('archivados', plain);
      ya = S.archivados[id];
    }
  }
  if (!ya) { toast('Ese plano no está guardado en este equipo y no hay conexión.', 4000); return; }
  S.archivado = true; S.planoId = id; S.fitKey = null; S.userMoved = false; S.sel.clear(); S.undo = null;
  saveUi();
  refreshAll();
}

/* ---- Geomensura: cargar planos ---- */
/* Pozos que ya no vienen y cuyo punto EXACTO (misma coordenada) lo ocupa ahora un pozo con otro ID */
function paresCambioId(planoId) {
  const d = S.cache && S.cache.pozos[planoId];
  if (!d) return [];
  const viejos = d.filter((p) => !p.v), nuevos = d.filter((p) => p.v);
  const usados = new Set(), pares = [];
  for (const o of viejos) {
    const n = nuevos.find((q) => q.id !== o.id && !usados.has(q.id) && Math.abs(q.e - o.e) < 0.0005 && Math.abs(q.n - o.n) < 0.0005);
    if (n) { usados.add(n.id); pares.push({ de: o.id, a: n.id, e: o.e, n: o.n }); }
  }
  return pares;
}

function openCargar() {
  let entradas = [];
  const sh = openSheet('Cargar planos',
    '<p class="mut">Sube el CSV de Geomensura (sin encabezados). Si el plano ya existe, la última carga lo reemplaza y el avance ya pintado se conserva.</p>' +
    '<label class="file"><input id="csv" type="file" accept=".csv,.txt,text/csv,text/plain" multiple><span>📄 Elegir archivo(s)</span></label>' +
    '<div id="prev"></div><div id="idrev"></div><h3>Planos vigentes</h3><div id="lista"></div>');

  const pintarLista = () => {
    const cont = sh.querySelector('#lista');
    const pl = ordenPlanos(S.cache ? S.cache.planos : []);
    cont.innerHTML = pl.length ? pl.map((p) =>
      '<div class="card"><b>banco ' + esc(p.banco) + ' · ' + esc(p.nombre) + '</b>' + ' · carga ' + p.version + ' · ' + p.pozos + ' pozos' +
      (p.faltantes ? '<div class="amb">⚠ ' + p.faltantes + ' pozo(s) ya no vienen en la última carga.</div>' +
        (paresCambioId(p.id).length ? '<div class="amb">🔁 ' + paresCambioId(p.id).length + ' pozo(s) parecen haber cambiado de ID (misma coordenada exacta).</div>' +
          '<button class="btn" data-act="cambioid" data-id="' + esc(p.id) + '">Revisar cambios de ID</button> ' : '') +
        '<button class="btn warn" data-act="delfalt" data-id="' + esc(p.id) + '">Revisar y eliminar</button>' : '') + '</div>').join('')
      : '<p class="mut">Todavía no hay planos cargados.</p>';
  };
  pintarLista();

  const pintarPrev = (resultados) => {
    const cont = sh.querySelector('#prev');
    let h = '';
    const errores = [];
    for (const en of entradas) {
      if (en.errores.length) { h += '<div class="card bad"><b>' + esc(en.archivo) + '</b><br>' + en.errores.slice(0, 6).map(esc).join('<br>') + (en.errores.length > 6 ? '<br>…y ' + (en.errores.length - 6) + ' más' : '') + '</div>'; errores.push(en.archivo); }
      for (const av of en.avisos) h += '<div class="card"><small class="mut">' + esc(en.archivo) + ': ' + esc(av) + '</small></div>';
      for (const p of en.planos) {
        if (p.dup) {
          const ei = entradas.indexOf(en), pi = en.planos.indexOf(p);
          const maxId = Math.max.apply(null, p.dup.filas.map((f) => f.id)) + 1;
          h += '<div class="card bad"><b>Plano ' + esc(p.nombre) + '</b> · ' + esc(en.archivo) + '<br>Hay ' + p.dup.repetidos.length + ' ID de pozo repetido(s): ' + esc(listaIds(p.dup.repetidos, 10)) + '.' +
            '<p class="mut small">Elige qué hacer con los repetidos para poder subir el plano:</p>' +
            '<div class="dupbtns"><button class="btn" data-act="dupres" data-m="primero" data-e="' + ei + '" data-p="' + pi + '">Dejar solo el primero</button> ' +
            '<button class="btn" data-act="dupres" data-m="ultimo" data-e="' + ei + '" data-p="' + pi + '">Dejar solo el último</button> ' +
            '<button class="btn warn" data-act="dupres" data-m="ninguno" data-e="' + ei + '" data-p="' + pi + '">Eliminar todos los repetidos</button></div>' +
            '<div class="dupren"><label class="small mut">Renombrar: el primero conserva su ID y los demás reciben IDs nuevos desde <input type="number" class="dupstart" value="' + maxId + '" min="0" style="width:90px"></label> ' +
            '<button class="btn" data-act="dupres" data-m="renombrar" data-e="' + ei + '" data-p="' + pi + '">Renombrar repetidos</button></div></div>';
          errores.push('dup:' + p.id);
          continue;
        }
        const vig = S.cache && S.cache.planos.find((x) => x.id === p.id);
        const tro = S.cache && S.cache.tronados.find((x) => x.id === p.id);
        let estado = 'Plano nuevo.', bloqueado = false;
        if (tro) { estado = 'Este plano ya está tronado: no admite versiones nuevas.'; bloqueado = true; }
        else if (vig) estado = 'Reemplaza al plano cargado antes' + (vig.actualizado ? ' (' + new Date(vig.actualizado).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' }) + ')' : '') + ' y conserva el avance. Queda vigente esta carga.';
        p._bloqueado = bloqueado;
        const nota = p.dupResuelto ? '<div class="amb">ID repetidos: ' + ({ primero: 'se dejó solo el primero de cada uno', ultimo: 'se dejó solo el último de cada uno', ninguno: 'se eliminaron todos los repetidos', renombrar: 'se renombraron con IDs nuevos' })[p.dupResuelto] + '.</div>' : '';
        h += '<div class="card' + (bloqueado ? ' bad' : '') + '"><b>Banco ' + esc(p.banco) + ' · plano ' + esc(p.nombre) + '</b>' + ' · ' + p.pozos.length + ' pozos<br><small class="mut">' + esc(en.archivo) + '</small><div>' + esc(estado) + '</div>' + nota + '</div>';
        if (bloqueado) errores.push(en.archivo);
      }
    }
    const todos = entradas.flatMap((e) => e.planos);
    const ids = todos.map((p) => p.id);
    if (new Set(ids).size !== ids.length) { h += '<div class="card bad">Hay un mismo plano en más de un archivo. Sube uno por vez.</div>'; errores.push('dup'); }
    if (resultados) h += resultados;
    else if (todos.length) h += '<button class="btn" data-act="subir"' + (errores.length ? ' disabled' : '') + '>Subir ' + todos.length + ' plano(s)</button>';
    cont.innerHTML = h;
  };

  sh.querySelector('#csv').addEventListener('change', async (e) => {
    entradas = [];
    for (const f of e.target.files) {
      let txt = '';
      try { txt = await f.text(); } catch (_) { txt = ''; }
      const r = parseCsv(txt);
      entradas.push({ archivo: f.name, planos: r.planos, errores: r.errores, avisos: r.avisos });
    }
    pintarPrev();
  });

  sh.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'subir') {
      b.disabled = true; b.textContent = 'Subiendo…';
      const todos = entradas.flatMap((x) => x.planos);
      let res = '';
      for (const p of todos) {
        try {
          const r = await rpc('cargar_plano', {
            p_token: S.session.token,
            p_plano: { id: p.id, nombre: p.nombre, banco: p.banco },
            p_pozos: p.pozos
          });
          res += '<div class="card ok"><b>✓ Plano ' + esc(p.nombre) + '</b> subido (' + r.total + ' pozos).' +
            '<div>' + (r.primera_vez ? 'Plano nuevo: todos los pozos parten sin marca.' :
              r.nuevos + ' pozo(s) nuevo(s) entran sin marca.') + '</div>' +
            (r.movidos ? '<div class="amb">↔ ' + r.movidos + ' pozo(s) cambiaron de coordenadas y conservan su estado: ' + esc(listaIds(r.ids_movidos)) + '.</div>' : '') +
            (r.ids_faltantes && r.ids_faltantes.length && r.ids_nuevos && r.ids_nuevos.length ? '<div class="amb">🔁 Si algún pozo solo cambió de ID, usa «Revisar cambios de ID» en la lista de planos.</div>' : '') +
            (r.faltantes ? '<div class="amb">⚠ ' + r.faltantes + ' pozo(s) ya no vienen en esta carga (se conservan con su avance): ' + esc(listaIds(r.ids_faltantes)) + '.</div>' : '') +
            '</div>';
        } catch (err) {
          res += '<div class="card bad"><b>✗ Plano ' + esc(p.nombre) + '</b><br>' + esc(err.red ? 'Sin conexión. No se subió.' : err.message) + '</div>';
        }
      }
      entradas = [];
      await sync();
      pintarPrev(res);
      pintarLista();
    } else if (b.dataset.act === 'dupres') {
      const pl = entradas[Number(b.dataset.e)] && entradas[Number(b.dataset.e)].planos[Number(b.dataset.p)];
      if (!pl || !pl.dup) return;
      let desde = 0;
      if (b.dataset.m === 'renombrar') {
        const inp = b.closest('.card').querySelector('.dupstart');
        desde = Number(inp && inp.value);
        const usados = new Set(pl.dup.filas.map((f) => f.id));
        if (!Number.isInteger(desde) || desde < 0 || usados.has(desde)) { toast('Ingresa un ID inicial entero que no exista en el plano.'); return; }
      }
      resolverDuplicados(pl, b.dataset.m, desde);
      pintarPrev();
    } else if (b.dataset.act === 'cambioid') {
      const id = b.dataset.id, pares = paresCambioId(id);
      const box = sh.querySelector('#idrev');
      box.innerHTML = '<div class="card"><b>Cambios de ID con la misma coordenada</b><p class="mut small">Marca los que quieres traspasar: el avance del pozo antiguo pasa al nuevo y el antiguo se elimina.</p>' +
        pares.map((p, i) => '<label class="idpar"><input type="checkbox" checked data-i="' + i + '"> El pozo <b>' + p.de + '</b> ahora es el <b>' + p.a + '</b></label>').join('') +
        '<button class="btn" data-act="cambioidok" data-id="' + esc(id) + '">Traspasar avance y eliminar los antiguos</button></div>';
      box.scrollIntoView({ block: 'nearest' });
    } else if (b.dataset.act === 'cambioidok') {
      const id = b.dataset.id, pares = paresCambioId(id);
      const sel = Array.from(sh.querySelectorAll('#idrev input:checked')).map((c) => pares[Number(c.dataset.i)]).filter(Boolean);
      if (!sel.length) { toast('No hay ningún pozo marcado.'); return; }
      const r = await needOnline(() => rpc('traspasar_avance', { p_token: S.session.token, p_plano: id, p_pares: sel.map((p) => ({ de: p.de, a: p.a })) }));
      if (r) { await sync(); sh.querySelector('#idrev').innerHTML = ''; toast(r.traspasados + ' pozo(s) traspasados' + (r.omitidos ? ', ' + r.omitidos + ' omitidos.' : '.')); pintarLista(); }
    } else if (b.dataset.act === 'delfalt') {
      const id = b.dataset.id;
      const d = S.cache && S.cache.pozos[id];
      const ids = d ? d.filter((p) => !p.v).map((p) => p.id) : [];
      if (!ids.length) return;
      if (!confirm('Se eliminarán ' + ids.length + ' pozo(s) del plano, con su avance:\n' + listaIds(ids, 25) + '\n\nEsto no se puede deshacer. ¿Continuar?')) return;
      const n = await needOnline(() => rpc('eliminar_pozos', { p_token: S.session.token, p_plano: id, p_ids: ids }));
      if (n != null) { await sync(); toast(n + ' pozo(s) eliminados.'); pintarLista(); }
    }
  });
}

/* ---- Administrador: opciones, colores y claves ---- */
function openAdmin() {
  let areaSel = 'geologia';
  const sh = openSheet('Opciones, colores y claves',
    '<h3>Opciones de pintado</h3><p class="mut small">Los cambios valen para todos los planos. Una opción en uso no se borra: se desactiva.</p>' +
    '<select id="admArea" class="full">' + PINTAN.map((a) => '<option value="' + a + '">' + esc(nombreArea(a)) + '</option>').join('') + '</select>' +
    '<div id="admList"></div><h3>Claves de acceso</h3><div id="admPins"></div>');

  const pintar = () => {
    const ests = estadosDeArea(areaSel);
    sh.querySelector('#admList').innerHTML = ests.map((e) =>
      '<div class="erow" data-id="' + e.id + '"><input type="color" class="c" value="' + esc(e.color) + '">' +
      '<input type="text" class="n" value="' + esc(e.nombre) + '" maxlength="60">' +
      '<input type="number" class="o" value="' + e.orden + '" title="Orden">' +
      '<label class="chk"><input type="checkbox" class="a"' + (e.activo ? ' checked' : '') + '> activa</label>' +
      '<button class="btn" data-act="saveest">Guardar</button></div>').join('') +
      '<div class="erow new"><input type="color" class="c" value="#3b82f6"><input type="text" class="n" placeholder="Nueva opción (ej. Ø 6 1/2 pulg)" maxlength="60">' +
      '<input type="number" class="o" value="' + (ests.length + 1) + '" title="Orden"><label class="chk"><input type="checkbox" class="a" checked> activa</label>' +
      '<button class="btn" data-act="addest">Agregar</button></div>';
  };
  const pintarPins = () => {
    sh.querySelector('#admPins').innerHTML = AREAS.map((a) =>
      '<div class="erow" data-area="' + a.id + '"><span class="pn">' + a.icono + ' ' + esc(a.nombre) + '</span>' +
      '<input type="password" class="pin4" inputmode="numeric" maxlength="4" placeholder="4 dígitos" autocomplete="new-password">' +
      '<button class="btn" data-act="savepin">Cambiar</button></div>').join('');
  };
  pintar(); pintarPins();
  sh.querySelector('#admArea').addEventListener('change', (e) => { areaSel = e.target.value; pintar(); });

  sh.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    const row = b.closest('.erow');
    if (b.dataset.act === 'saveest' || b.dataset.act === 'addest') {
      const nombre = row.querySelector('.n').value.trim();
      if (!nombre) { toast('Escribe un nombre para la opción.'); return; }
      const id = b.dataset.act === 'saveest' ? Number(row.dataset.id) : null;
      const r = await needOnline(() => rpc('guardar_estado', {
        p_token: S.session.token, p_id: id, p_area: areaSel, p_nombre: nombre,
        p_color: row.querySelector('.c').value, p_activo: row.querySelector('.a').checked,
        p_orden: parseInt(row.querySelector('.o').value, 10) || 0
      }));
      if (r != null) { await sync(); pintar(); toast('Guardado.'); }
    } else if (b.dataset.act === 'savepin') {
      const pin = row.querySelector('.pin4').value.trim();
      if (!/^\d{4}$/.test(pin)) { toast('La clave debe tener exactamente 4 dígitos.'); return; }
      const area = row.dataset.area;
      const r = await needOnline(async () => { await rpc('cambiar_pin', { p_token: S.session.token, p_area: area, p_pin: pin }); return true; });
      if (r) {
        row.querySelector('.pin4').value = '';
        if (area === S.session.area) {   // la clave local de este equipo también cambia
          const salt = randHex();
          S.pinChecks[area] = { salt, hash: await hashPin(area, pin, salt) };
          Store.set('pinChecks', S.pinChecks);
        }
        toast('Clave de ' + nombreArea(area) + ' cambiada. Se cerraron sus otras sesiones.', 3500);
      }
    }
  });
}

/* ---------------- Eventos globales ---------------- */
function onClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const act = b.dataset.act;
  switch (act) {
    case 'area': S.pinArea = b.dataset.area; S.pinBuf = ''; renderPin(); break;
    case 'pinkey': pinPress(b.dataset.k); break;
    case 'pinback': if (!S.pinBusy) { S.pinBuf = S.pinBuf.slice(0, -1); renderPin(); } break;
    case 'pincancel': S.pinBuf = ''; renderHome(); break;
    case 'menu': openMenu(); break;
    case 'closesheet': closeSheet(); break;
    case 'mi': menuAction(b.dataset.m); break;
    case 'abrirarch': abrirArchivado(b.dataset.id); break;
    case 'tab': S.view = b.dataset.v; S.recta = null; if (S.mode === 'recta' && S.view !== 'qaqc') S.mode = 'punto'; S.sel.clear(); S.undo = null; S.brush = undefined; saveUi(); refreshAll(); hideInfo(); break;
    case 'rforzar': S.rectaForzar = b.dataset.f; renderDock(); break;
    case 'rborrar': S.recta = null; renderDock(); renderHint(); requestDraw(); break;
    case 'mode': S.mode = b.dataset.m; S.sel.clear(); S.rect = null; S.recta = null; renderDock(); renderHint(); requestDraw(); break;
    case 'brush': S.brush = b.dataset.b === 'borrar' ? 'borrar' : Number(b.dataset.b); renderDock(); renderHint(); break;
    case 'applysel': {
      if (S.brush === undefined) { toast('Elige primero una opción de pintado.'); break; }
      const n = applyToWells([...S.sel], brushValue());
      S.sel.clear(); renderDock(); requestDraw();
      toast(n + ' pozo(s) pintados.', 1500);
      break;
    }
    case 'clearsel': S.sel.clear(); renderDock(); requestDraw(); break;
    case 'qaplano': {
      const d = datosPlano();
      const id = estadoQaqc(b.dataset.t);
      if (!d || id == null) { toast('No existe la opción ' + (b.dataset.t === 'mineral' ? 'Mineral' : 'Estéril') + ' en OGC. Revisa Opciones del administrador.', 4000); break; }
      const ids = d.pozos.filter((p) => p.v !== false).map((p) => p.id);
      if (!confirm('Marcar los ' + ids.length + ' pozos del plano ' + d.plano.nombre + ' como ' + (b.dataset.t === 'mineral' ? 'MINERAL' : 'ESTÉRIL') + '?\nPuedes usar Deshacer justo después.')) break;
      const n = applyToWells(ids, id);
      toast(n + ' pozo(s) → ' + (b.dataset.t === 'mineral' ? 'mineral' : 'estéril'), 2000);
      break;
    }
    case 'grupo': openGrupo(); break;
    case 'setgrupo': setGrupo(Number(b.dataset.g)); closeSheet(); renderDock(); toast('Grupo ' + b.dataset.g + ' · turno ' + turnoDe(Date.now()).nombre, 1800); break;
    case 'halo': S.halo = !S.halo; Store.set('halo', S.halo); renderDock(); requestDraw(); break;
    case 'undo': { const n = undoLast(); if (n) toast('Deshecho (' + n + ' pozo(s)).', 1500); break; }
    case 'zin': zoomAt(($('cv').clientWidth) / 2, ($('cv').clientHeight) / 2, 1.6); S.userMoved = true; requestDraw(); break;
    case 'zout': zoomAt(($('cv').clientWidth) / 2, ($('cv').clientHeight) / 2, 1 / 1.6); S.userMoved = true; requestDraw(); break;
    case 'zfit': refit(); break;
    case 'hideinfo': hideInfo(); break;
    case 'sync': sync().then(() => { if (S.error) toast(S.error, 5000); }); break;
    default: break;
  }
}

function onKey(e) {
  if (S.screen !== 'pin') return;
  if (/^\d$/.test(e.key)) pinPress(e.key);
  else if (e.key === 'Backspace' && !S.pinBusy) { S.pinBuf = S.pinBuf.slice(0, -1); renderPin(); }
  else if (e.key === 'Escape') { S.pinBuf = ''; renderHome(); }
}

async function init() {
  app = $('app');
  await Store.init();
  const [sessions, pinChecks, queue, cache, arch, ui, active, halo, grupo, programa] = await Promise.all(
    ['sessions', 'pinChecks', 'queue', 'cache', 'archivados', 'ui', 'active', 'halo', 'grupo', 'programa'].map((k) => Store.get(k)));
  S.grupo = grupo || null;
  S.programa = programa || {};
  S.halo = halo !== false;
  S.sessions = sessions || {};
  S.pinChecks = pinChecks || {};
  S.queue = Array.isArray(queue) ? queue : [];
  rebuildPend();
  if (cache) { try { setCache(cache); } catch (e) { S.cache = null; } }
  if (arch) for (const id of Object.keys(arch)) S.archivados[id] = normArchivado(arch[id]);
  if (ui) { S.view = ui.view || S.view; S.planoId = ui.planoId || null; S.archivado = !!ui.archivado; }
  ensurePlano();

  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  root.addEventListener('online', () => sync());
  root.addEventListener('offline', () => { S.offline = true; renderSync(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  setInterval(() => { if (!document.hidden && !S.syncing) sync(); }, 45000);

  if (active && S.sessions[active] && S.sessions[active].expira > Date.now()) {
    S.session = Object.assign({ area: active }, S.sessions[active]);
    if (PINTAN.indexOf(active) >= 0) S.view = S.view && PINTAN.indexOf(S.view) >= 0 ? S.view : active;
    renderApp();
    sync();
  } else {
    renderHome();
    if (S.queue.length) sync();
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------------------------------------------------------------------
   Arranque y exportación para pruebas
   --------------------------------------------------------------------- */
const API = {
  S, Store, rpc, parseCsv, resolverDuplicados, buildGeo, fitView, hitTest, inRect, toScreen, zoomAt,
  setCache, normArchivado, datosPlano, ensurePlano, marcaDe, contar, enqueue, rebuildPend,
  applyToWells, undoLast, flushQueue, pullAll, sync, tryLogin, hashPin, logout, resetState,
  ordenPlanos, esLargo, LARGO_MIN_M, detectaPrecortes, divideRecta, canPaint, estadosDeArea, geoDe, pozosCargados, dibujaHalo, HALO_M, pendientesMuestreo, clasificaQaqc, muestreoEsteril, seleccionHomogenea, turnoDe, grupoVigente, setGrupo, produccionTurno, programadoAhora, openGrupo
};
if (typeof module !== 'undefined' && module.exports) module.exports = API;
if (HAS_DOM && root.TRONADURA_DEBUG) root.__tronadura = API;   // solo para pruebas; apagado por defecto
if (HAS_DOM) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
})(typeof globalThis !== 'undefined' ? globalThis : window);
