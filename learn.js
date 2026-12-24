/* Прогноз, который учится на поездках (версия 0.6).
   1. Участки улиц: каждая поездка оставляет скорость по клеткам ~65×70 м вдоль пути, по направлению движения,
      часу и типу дня (будни со школой, будни без школы, выходные, праздники). Прогноз — время по карте,
      где скорость каждой клетки взята из своих поездок в такой же час и день (если есть), иначе из более
      общего уровня, иначе скорость улицы по знаку.
   2. Поправка на ошибки: после каждой поездки видно, во сколько раз факт отличался от времени по карте;
      медиана последних поездок умножает прогноз, а их разброс даёт «не дольше» (p90).
   3. Ереванские факторы: праздники и школьные часы (стартовый список, который поездки перекрывают, как только
      есть свои данные), погода на старте (Open-Meteo, без ключа), разовые замедления у стадионов и площадок
      и повторяющиеся замедления, которые приложение находит само.
   4. Время Яндекса: Router API Яндекса по ключу, который вводится в настройках на телефоне.
   Тот же код в Android-версии: Learn.kt. */
(function (G) {
'use strict';
const T = G.T;
const L = T.Learn = {};

/* ---------- стартовый список: праздники, школа, площадки ---------- */
/** Нерабочие дни Армении (по закону о праздниках; правительство может переносить дни — их можно добавить вручную). */
L.HOLIDAYS = ['01-01', '01-02', '01-06', '01-28', '03-08', '04-24', '05-01', '05-09', '05-28', '07-05', '09-21', '12-31'];
/** Учебный год: 1 сентября – 31 мая; каникулы примерно: последняя неделя октября, 25 декабря – 7 января. Весенние
 *  каникулы меняются год от года, их приложение увидит по поездкам. */
L.SCHOOL_BREAKS = [['10-25', '10-31'], ['12-25', '12-31'], ['01-01', '01-07']];
/** Школьные часы, когда на дорогах больше машин: утро 8:00–9:15, после уроков 13:30–15:30 (предположение, его
 *  перекрывают свои поездки). */
L.SCHOOL_RUNS = [[480, 555], [810, 930]];
/** Места, где бывают матчи и концерты: разовые замедления рядом с ними подписываются их именем. */
L.VENUES = [
  { name: 'стадион «Раздан»', lat: 40.18040, lon: 44.49497 },
  { name: 'СКК им. Карена Демирчяна', lat: 40.18806, lon: 44.48333 },
  { name: 'Каскад', lat: 40.19111, lon: 44.51556 }
];
/** Стартовые множители, пока своих поездок с этим условием меньше трёх. */
L.SEED = { rain: 1.1, snow: 1.35, school_run: 1.1, holiday: 0.9 };

const pad = n => (n < 10 ? '0' : '') + n;
const md = ms => { const d = new Date(ms); return pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const mod = ms => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes(); };
const isoDay = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };

/** extra: даты, добавленные вручную, «ГГГГ-ММ-ДД» (перенесённые выходные и т. п.). */
L.isHoliday = (ms, extra) => L.HOLIDAYS.includes(md(ms)) || !!(extra && extra.includes(isoDay(ms)));
L.isSchoolDay = (ms, extra) => {
  const d = new Date(ms), wd = d.getDay(), m = d.getMonth() + 1, k = md(ms);
  if (wd === 0 || wd === 6 || L.isHoliday(ms, extra)) return false;
  if (m >= 6 && m <= 8) return false;
  return !L.SCHOOL_BREAKS.some(([a, b]) => k >= a && k <= b);
};
/** Тип дня: holiday, weekend, school (будни с уроками), work (будни без уроков). */
L.dayType = (ms, extra) => {
  if (L.isHoliday(ms, extra)) return 'holiday';
  const wd = new Date(ms).getDay();
  if (wd === 0 || wd === 6) return 'weekend';
  return L.isSchoolDay(ms, extra) ? 'school' : 'work';
};
L.DAY_LABEL = { holiday: 'праздник', weekend: 'выходной', school: 'будни, школа', work: 'будни, каникулы' };
L.isSchoolRun = (ms, extra) => L.isSchoolDay(ms, extra) && L.SCHOOL_RUNS.some(([a, b]) => { const m = mod(ms); return m >= a && m < b; });

/* ---------- погода (Open-Meteo, бесплатно, без ключа) ---------- */
L.weatherUrl = (lat, lon) => `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,precipitation,rain,showers,snowfall,weather_code`;
/** Ответ Open-Meteo → {code, precip, snow, temp, cls: dry|rain|snow}. */
L.parseWeather = js => {
  const c = js && js.current; if (!c) return null;
  const code = c.weather_code ?? null, snow = c.snowfall ?? 0, precip = c.precipitation ?? ((c.rain || 0) + (c.showers || 0));
  let cls = 'dry';
  if (snow > 0 || (code >= 71 && code <= 77) || code === 85 || code === 86) cls = 'snow';
  else if (precip > 0.1 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) cls = 'rain';
  return { code, precip: Math.round(precip * 10) / 10, snow: Math.round(snow * 10) / 10, temp: c.temperature_2m ?? null, cls };
};
L.WEATHER_LABEL = { dry: 'без осадков', rain: 'дождь', snow: 'снег' };
L.weather = async (lat, lon, ms = 5000) => {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(L.weatherUrl(lat, lon), { signal: ctl.signal }); return r.ok ? L.parseWeather(await r.json()) : null; }
  catch (e) { return null; } finally { clearTimeout(tm); }
};

/* ---------- время Яндекса (Distance Matrix API или Router API, ключ в настройках) ---------- */
/** Ключ выдаётся на один сервис Яндекса: Distance Matrix API или Router API. Пробуем оба, рабочий запоминаем. */
L.YA_APIS = ['matrix', 'route'];
L.yandexUrl = (key, fLat, fLon, tLat, tLon, api = 'route') => api === 'matrix'
  ? `https://api.routing.yandex.net/v2/distancematrix?origins=${fLat.toFixed(6)},${fLon.toFixed(6)}&destinations=${tLat.toFixed(6)},${tLon.toFixed(6)}&mode=driving&apikey=${encodeURIComponent(key)}`
  : `https://api.routing.yandex.net/v2/route?apikey=${encodeURIComponent(key)}&waypoints=${fLat.toFixed(6)},${fLon.toFixed(6)}|${tLat.toFixed(6)},${tLon.toFixed(6)}&mode=driving`;
/** Ответ Router API или Distance Matrix API → {secs, meters, traffic}; null, если маршрута нет. */
L.parseYandex = js => {
  if (js && js.rows) {
    const el = js.rows[0] && js.rows[0].elements && js.rows[0].elements[0];
    if (!el || el.status !== 'OK' || !el.duration) return null;
    return { secs: el.duration.value, meters: el.distance ? el.distance.value : null, traffic: js.traffic_type || null };
  }
  const route = js && (js.route || (js.routes && js.routes[0])); if (!route || !route.legs) return null;
  let s = 0, m = 0, ok = false;
  for (const leg of route.legs) {
    if (leg.status && leg.status !== 'OK') return null;
    for (const st of leg.steps || []) { s += (st.duration || 0) + (st.waiting_duration || 0); m += st.length || 0; ok = true; }
  }
  return ok ? { secs: s, meters: m, traffic: js.traffic_type || null } : null;
};
/** Текст ошибки из ответа Яндекса, если он его прислал. */
const yaErrText = js => { try { const e = js && (js.errors || js.error); return (Array.isArray(e) ? e.join('; ') : e ? String(e.message || e) : '').replace(/[.\s]+$/, ''); } catch (x) { return ''; } };
async function yaOnce(key, fLat, fLon, tLat, tLon, api, ms) {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(L.yandexUrl(key, fLat, fLon, tLat, tLon, api), { signal: ctl.signal });
    let js = null; try { js = await r.json(); } catch (e) { }
    if (r.status === 401 || r.status === 403) return { status: r.status, error: 'Яндекс не принял ключ (' + r.status + (yaErrText(js) ? ': ' + yaErrText(js) : '') + ')' };
    if (r.status === 429) return { status: 429, error: 'лимит запросов Яндекса исчерпан' + (yaErrText(js) ? ' (' + yaErrText(js) + ')' : '') };
    if (!r.ok) return { status: r.status, error: 'Яндекс ответил ошибкой ' + r.status + (yaErrText(js) ? ': ' + yaErrText(js) : '') };
    const v = L.parseYandex(js);
    return v ? { min: Math.max(1, Math.round(v.secs / 60)), secs: v.secs, traffic: v.traffic, api } : { status: 200, error: 'Яндекс не построил маршрут между этими точками' };
  } catch (e) {
    return { status: 0, error: e.name === 'AbortError' ? 'Яндекс не ответил за ' + Math.round(ms / 1000) + ' секунд'
      : 'запрос не дошёл до Яндекса: нет интернета, или браузер не пустил запрос к Яндексу с этого сайта (CORS)' };
  } finally { clearTimeout(tm); }
}
/** {min, secs, traffic, api} или {error}. prefer — сервис, который сработал в прошлый раз. */
L.yandex = async (key, fLat, fLon, tLat, tLon, prefer, ms = 8000) => {
  const order = prefer ? [prefer, ...L.YA_APIS.filter(x => x !== prefer)] : L.YA_APIS;
  let first = null;
  for (const api of order) {
    const r = await yaOnce(key, fLat, fLon, tLat, tLon, api, ms);
    if (r.min != null) return r;
    if (!first) first = r;
    if (r.status !== 401 && r.status !== 403) return r; // ключ подошёл к сервису, ошибка другая — второй не спрашиваем
  }
  return { error: first.error + '. Проверьте, что ключ выдан для Distance Matrix API или Router API, прошло 15 минут после выдачи и в ограничениях ключа разрешён этот сайт' };
};

/* ---------- участки улиц: модель скоростей ---------- */
const CELL_LAT = 0.0006, CELL_LON = 0.0008;
L.cell = (lat, lon) => Math.floor(lat / CELL_LAT) * 1000000 + Math.floor(lon / CELL_LON);
/** Направление движения: 0 — север, 1 — восток, 2 — юг, 3 — запад. */
L.dir = deg => Math.floor((((deg % 360) + 360 + 45) % 360) / 90);
const bearing = (la1, lo1, la2, lo2) => Math.atan2((lo2 - lo1) * Math.cos(la1 * Math.PI / 180), la2 - la1) * 180 / Math.PI;
const dayClass = dt => dt === 'weekend' || dt === 'holiday' ? 'off' : 'wd';
const median = a => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const quant = (a, q) => T.quantile(a, q);
/** Ключи от точного к общему: день и час → тип дня и 3 часа → тип дня → любое время. */
const keys = (cell, dir, ms, dt) => {
  const h = new Date(ms).getHours();
  return [cell + '|' + dir + '|' + dt + '|' + h, cell + '|' + dir + '|' + dayClass(dt) + '|' + Math.floor(h / 3), cell + '|' + dir + '|' + dayClass(dt), cell + '|' + dir];
};
const NEED = [2, 2, 2, 1];

/**
 * Наблюдения одной поездки: средняя скорость в каждой клетке пути по направлению движения (без 100 м у старта и финиша).
 * t = {points:[{t,lat,lon,speed}], destLat?, destLon?}. Возвращает [{c, dir, t, v, lat, lon}]. Тот же код на сервере.
 */
L.observe = function (t) {
  const p = t.points; if (!p || p.length < 5) return null;
  const s0 = p[0], acc = new Map();
  let lastB = null;
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i];
    if (T.dist(s0.lat, s0.lon, b.lat, b.lon) < 100 || (t.destLat != null && T.dist(b.lat, b.lon, t.destLat, t.destLon) < 100)) continue;
    const dt = (b.t - a.t) / 1000; if (dt <= 0 || dt > 30) continue;
    const d = T.dist(a.lat, a.lon, b.lat, b.lon);
    let v = b.speed; if (v == null || v < 0) v = d / dt;
    if (d > 3) lastB = bearing(a.lat, a.lon, b.lat, b.lon);
    if (lastB == null) continue;
    const c = L.cell(b.lat, b.lon), dir = L.dir(lastB), k = c + '|' + dir;
    let e = acc.get(k); if (!e) acc.set(k, e = { c, dir, s: 0, n: 0, t: b.t, lat: b.lat, lon: b.lon });
    e.s += v; e.n++;
  }
  return [...acc.values()].map(e => ({ c: e.c, dir: e.dir, t: e.t, v: Math.round(e.s / e.n * 100) / 100, lat: e.lat, lon: e.lon }));
};

/**
 * Модель по готовым поездкам: trips = [{startMs, durationS, destLat, destLon, points:[{t,lat,lon,speed}] или obs, model?, weather?}].
 * Возвращает скорости участков, поправку на ошибки, множители условий, разовые и повторяющиеся замедления.
 */
/**
 * 0.10: годится ли поездка для поправки. Не годятся поездки дольше 3 часов (её никто не остановил) и с паузами записи
 * больше 5 минут или больше 30% времени (конец такой поездки — когда нажали «Закончить», а не когда приехали).
 * gapS — секунды без GPS (веб: экран был выключен; Android 0.10 и сервер: gap_s).
 */
L.MAX_S = 3 * 3600;
L.tripOk = t => t.ok !== false && t.endReason !== 'timeout' && t.durationS <= L.MAX_S && !(t.gapS > 300 || t.gapS > t.durationS * 0.3);
/**
 * 0.10: поправка по отношениям факт / время по карте: медиана, притянутая к 1,15, пока поездок мало (4 воображаемые
 * поездки с 1,15 рядом с настоящими), в пределах 0,7–2,0. До 0.10 была простая медиана с потолком 2,5,
 * и несколько битых поездок давали ×2,50 на всех маршрутах.
 */
L.K_PRIOR = 1.15;
L.correction = function (ratios) {
  if (ratios.length < 3) return L.K_PRIOR;
  const med = median(ratios.map(r => Math.max(0.5, Math.min(3, r)))), n = ratios.length, w = 4;
  return Math.max(0.7, Math.min(2, Math.exp((n * Math.log(med) + w * Math.log(L.K_PRIOR)) / (n + w))));
};
L.build = function (trips, extra, opts) {
  const kSince = (opts && opts.kSince) || 0;
  const obs = [new Map(), new Map(), new Map(), new Map()], cells = new Set(), perTrip = [];
  for (const t of trips) {
    const ol = t.obs || L.observe(t); if (!ol) continue;
    const list = [];
    for (const e of ol) {
      const v = e.v, dt = L.dayType(e.t, extra), ks = keys(e.c, e.dir, e.t, dt);
      for (let lv = 0; lv < 4; lv++) { let arr = obs[lv].get(ks[lv]); if (!arr) obs[lv].set(ks[lv], arr = []); arr.push(v); }
      cells.add(e.c); list.push({ ks, v, t: e.t, lat: e.lat, lon: e.lon });
    }
    perTrip.push(list);
  }
  const speed = [new Map(), new Map(), new Map(), new Map()], count = [new Map(), new Map(), new Map(), new Map()];
  for (let lv = 0; lv < 4; lv++) for (const [k, arr] of obs[lv]) if (arr.length >= NEED[lv]) { speed[lv].set(k, median(arr)); count[lv].set(k, arr.length); }
  // Разовые замедления: клетка в этой поездке вдвое медленнее своей обычной скорости (по другим поездкам).
  const slow = [];
  for (const list of perTrip) for (const o of list) {
    const all = obs[3].get(o.ks[3]); if (!all || all.length < 4) continue;
    const usual = median(all); if (!(usual > 2) || o.v > usual * 0.5) continue;
    const venue = L.VENUES.find(x => T.dist(x.lat, x.lon, o.lat, o.lon) < 1200) || null;
    slow.push({ t: o.t, lat: o.lat, lon: o.lon, ratio: usual / Math.max(0.5, o.v), venue: venue ? venue.name : null });
  }
  // Повторяющиеся: замедления в одном месте (до 300 м), в тот же час (±1), в разные дни того же рода (будни или выходные).
  const groups = [];
  for (const s of slow) {
    const d = new Date(s.t), wd = d.getDay(), h = d.getHours(), day = isoDay(s.t), dc = dayClass(L.dayType(s.t, extra));
    let g = groups.find(x => x.dc === dc && Math.abs(x.h - h) <= 1 && T.dist(x.lat, x.lon, s.lat, s.lon) < 300);
    if (!g) groups.push(g = { dc, h, lat: s.lat, lon: s.lon, days: new Set(), wds: new Set(), venue: s.venue, ratio: 0, n: 0 });
    g.days.add(day); g.wds.add(wd); g.ratio += s.ratio; g.n++;
  }
  const wdText = g => g.wds.size >= 4 && g.dc === 'wd' ? 'будням' : [...g.wds].sort().map(x => L.WD[x]).join(', ');
  const recurring = groups.filter(g => g.days.size >= 2).map(g => ({ when: wdText(g), h: g.h, lat: g.lat, lon: g.lon, days: g.days.size, venue: g.venue, ratio: g.ratio / g.n }));
  const oneOff = groups.filter(g => g.days.size < 2 && g.venue).map(g => ({ t: [...g.days][0], h: g.h, venue: g.venue, ratio: g.ratio / g.n }));
  // Поправка на ошибки: факт / время по карте на старте, по последним 30 годным поездкам (0.10: без битых, после сброса).
  const fit = trips.filter(t => t.model && t.model.rawS > 30 && t.durationS > 30 && L.tripOk(t) && t.startMs >= kSince).sort((a, b) => a.startMs - b.startMs);
  const ratio = t => t.durationS / t.model.rawS;
  const recent = fit.slice(-30).map(ratio);
  const k = L.correction(recent);
  const spread = recent.length >= 5 ? Math.max(1.1, Math.min(2, quant(recent, 0.9) / median(recent))) : 1.3;
  // Множители условий: свои, когда есть по 3 поездки с условием и без него, иначе стартовые.
  const factors = {};
  for (const cond of Object.keys(L.SEED)) {
    const has = t => (t.model.cond || []).includes(cond);
    const a = fit.filter(has).map(ratio), b = fit.filter(t => !has(t)).map(ratio);
    factors[cond] = a.length >= 3 && b.length >= 3 ? { f: Math.max(0.7, Math.min(2, median(a) / median(b))), n: a.length, own: true } : { f: L.SEED[cond], n: a.length, own: false };
  }
  return { speed, count, cells, k, spread, nFit: recent.length, factors, recurring, oneOff, trips: perTrip.length, id: Math.random() };
};

/* ---------- общая модель (сервер Swerv) ---------- */
/** Модель в виде для сервера и телефона: скорости участков по уровням [ключ, м/с, наблюдений], поправка и множители. */
L.toShared = function (m) {
  const r2 = x => Math.round(x * 100) / 100;
  return { v: 1, speed: m.speed.map((mp, lv) => [...mp].map(([k, v]) => [k, r2(v), m.count ? m.count[lv].get(k) || 1 : 1])),
    k: r2(m.k), spread: r2(m.spread), nFit: m.nFit, factors: m.factors, trips: m.trips };
};
/** Модель с сервера в том же виде, что L.build. */
L.fromShared = function (j) {
  if (!j || j.v !== 1 || !Array.isArray(j.speed)) return null;
  const speed = [], count = [], cells = new Set();
  for (let lv = 0; lv < 4; lv++) {
    const sm = new Map(), cm = new Map();
    for (const [k, v, n] of j.speed[lv] || []) { sm.set(k, v); cm.set(k, n); if (lv === 3) cells.add(+k.split('|')[0]); }
    speed.push(sm); count.push(cm);
  }
  return { speed, count, cells, k: j.k || 1.15, spread: j.spread || 1.3, nFit: j.nFit || 0, factors: j.factors || {}, recurring: [], oneOff: [],
    trips: j.trips || 0, id: 'S' + (j.version || ''), shared: { trips: j.trips || 0, cars: j.cars || 0, version: j.version || '', builtAt: j.built_at || null } };
};
/**
 * Общая модель поверх своей: для каждого ключа берётся то, где больше наблюдений (на сервере есть и свои
 * поездки, если они отправлены). Поправка на ошибки своя, когда своих поездок с ней 10+, иначе общая.
 * Без общей модели остаётся своя (откат на локальную).
 */
L.merge = function (local, shared) {
  if (!shared) return local;
  if (!local || !local.trips) return Object.assign({}, shared, { recurring: local ? local.recurring : [], oneOff: local ? local.oneOff : [] });
  const speed = [], count = [];
  for (let lv = 0; lv < 4; lv++) {
    const sm = new Map(shared.speed[lv]), cm = new Map(shared.count[lv]);
    for (const [k, v] of local.speed[lv]) {
      const n = local.count ? local.count[lv].get(k) || 1 : 1;
      if (!sm.has(k) || (cm.get(k) || 0) < n) { sm.set(k, v); cm.set(k, n); }
    }
    speed.push(sm); count.push(cm);
  }
  const own = local.nFit >= 10 || shared.nFit < 3, factors = {};
  for (const c of new Set([...Object.keys(local.factors || {}), ...Object.keys(shared.factors || {})])) {
    const a = local.factors[c], b = shared.factors[c];
    factors[c] = a && a.own ? a : b && b.own ? b : a || b;
  }
  return { speed, count, cells: new Set([...shared.cells, ...local.cells]), k: own ? local.k : shared.k, spread: own ? local.spread : shared.spread,
    nFit: own ? local.nFit : shared.nFit, factors, recurring: local.recurring, oneOff: local.oneOff, trips: local.trips, id: local.id + '+' + shared.id, shared: shared.shared };
};

/** Скорость участка (м/с) из своих поездок для точки, направления и момента; уровень 0 — тот же час и тип дня. */
L.speedAt = function (m, lat, lon, deg, ms, extra) {
  const c = L.cell(lat, lon); if (!m.cells.has(c)) return null;
  const ks = keys(c, L.dir(deg), ms, L.dayType(ms, extra));
  for (let lv = 0; lv < 4; lv++) { const v = m.speed[lv].get(ks[lv]); if (v != null) return { v, lv }; }
  return null;
};
/** Функция для router.js: скорость по точке и курсу в момент ms. */
L.speedFn = (m, ms, extra) => {
  const fn = (la, lo, deg) => { const s = L.speedAt(m, la, lo, deg, ms, extra); return s ? s.v : undefined; };
  fn.cells = m.cells; fn.key = m.id + '|' + L.dayType(ms, extra) + '|' + new Date(ms).getHours();
  return fn;
};

/** Условия поездки, которые меняют прогноз: погода, праздник, школьный час. */
L.conditions = (ms, weather, extra) => {
  const c = [];
  if (weather && weather.cls !== 'dry') c.push(weather.cls);
  if (L.isHoliday(ms, extra)) c.push('holiday');
  if (L.isSchoolRun(ms, extra)) c.push('school_run');
  return c;
};
L.COND_LABEL = { rain: 'дождь', snow: 'снег', holiday: 'праздник', school_run: 'школьный час' };

/**
 * Наш прогноз по участкам. variant — быстрый путь из router.js, посчитанный со скоростями L.speedFn на этот момент
 * (variant.secs — «время по карте»), learnedShare — доля пути с данными своих поездок.
 * Множитель праздника и школьного часа берётся только там, где участков этого типа дня ещё нет.
 */
L.estimate = function (m, variant, learnedShare, ms, weather, extra) {
  const cond = L.conditions(ms, weather, extra);
  let f = m.k;
  for (const c of cond) {
    const x = m.factors[c]; if (!x) continue;
    if ((c === 'holiday' || c === 'school_run') && !x.own && learnedShare > 0.5) continue; // уже в скоростях участков
    f *= x.f;
  }
  const eta = Math.round(variant.secs * f), p90 = Math.round(eta * m.spread);
  const whose = m.shared ? 'поездкам всех машин' : 'своим поездкам';
  const parts = [learnedShare >= 0.01 ? 'участки улиц: ' + Math.round(learnedShare * 100) + '% пути по ' + whose : 'время по карте: поездок на этом пути ещё нет'];
  if (m.nFit >= 3) parts.push('поправка ×' + m.k.toFixed(2) + ' по ' + m.nFit + ' поездкам');
  if (m.shared) parts.push('общий прогноз: ' + m.shared.trips + ' поездок');
  if (cond.length) parts.push(cond.map(c => L.COND_LABEL[c]).join(', '));
  return { etaS: eta, p90S: p90, method: parts.join(' · '), n: m.nFit, rawS: Math.round(variant.secs), cond };
};
/** Смешать с профилем маршрута: чем больше поездок по этому маршруту в это время, тем больше его вес. */
L.blend = function (seg, prof) {
  if (!seg) return prof;
  if (!prof || !prof.n) return seg;
  const w = prof.n / (prof.n + 4);
  return { etaS: Math.round(prof.etaS * w + seg.etaS * (1 - w)), p90S: Math.round(prof.p90S * w + seg.p90S * (1 - w)),
    method: seg.method + ' · вместе с профилем маршрута (' + prof.n + ' поездок, вес ' + Math.round(w * 100) + '%)', n: prof.n, rawS: seg.rawS, cond: seg.cond };
};
L.WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
})(typeof window !== 'undefined' ? window : globalThis);
