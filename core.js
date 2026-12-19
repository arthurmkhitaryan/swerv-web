/* Тест пробок, веб-версия: логика без интерфейса (геометрия, прогноз, счёт, пробки, экспорт, карта города).
   Перенесено из Android-версии 0.3 (Model.kt, Geo.kt, EtaEstimator.kt, Traffic.kt, ExportFormat.kt, CityMap.kt). */
(function (G) {
'use strict';
const T = G.T = G.T || {};

/* ---------- геометрия ---------- */
const R = 6371000;
const rad = d => d * Math.PI / 180;
T.dist = function (lat1, lon1, lat2, lon2) {
  const p1 = rad(lat1), p2 = rad(lat2), dp = rad(lat2 - lat1), dl = rad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};
const inLat = v => v >= 38.5 && v <= 41.5, inLon = v => v >= 43 && v <= 47;
/** «40.18110, 44.51360», ссылка Яндекс Карт (ll=долгота,широта) или Google (@широта,долгота). */
T.parseLatLon = function (text) {
  const nums = (String(text).match(/-?\d{1,3}\.\d+/g) || []).map(Number);
  if (nums.length < 2) return null;
  for (let i = 0; i < nums.length - 1; i++) {
    const a = nums[i], b = nums[i + 1];
    if (inLat(a) && inLon(b)) return [a, b];
    if (inLon(a) && inLat(b)) return [b, a];
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (Math.abs(nums[i]) <= 90 && Math.abs(nums[i + 1]) <= 180) return [nums[i], nums[i + 1]];
  }
  return null;
};

/* ---------- форматы ---------- */
const pad = n => String(n).padStart(2, '0');
T.fmt = {
  minutes(s) { const m = Math.round(s / 60); return m < 60 ? m + ' мин' : Math.floor(m / 60) + ' ч ' + pad(m % 60) + ' мин'; },
  minSec(s) {
    const a = Math.abs(Math.round(s)), sign = s < 0 ? '−' : '';
    const h = Math.floor(a / 3600), m = Math.floor(a % 3600 / 60), x = a % 60;
    if (h > 0) return sign + h + ' ч ' + pad(m) + ' мин ' + pad(x) + ' с';
    if (m > 0) return sign + m + ' мин ' + pad(x) + ' с';
    return sign + x + ' с';
  },
  timer(s) {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return h > 0 ? h + ':' + pad(m) + ':' + pad(x) : pad(m) + ':' + pad(x);
  },
  clock(ms) { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); },
  dateTime(ms) { const d = new Date(ms); return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); },
  km(m) { return (m / 1000).toFixed(1).replace('.', ',') + ' км'; },
  dec1(v) { return v.toFixed(1).replace('.', ','); },
  pct(v) { return Math.round(v * 100) + '%'; },
  errorWords(pred, fact) {
    const d = pred - fact;
    if (Math.abs(d) < 30) return 'почти точно';
    return d > 0 ? 'на ' + T.fmt.minSec(d) + ' дольше факта' : 'на ' + T.fmt.minSec(-d) + ' короче факта';
  }
};

/* ---------- события ---------- */
T.EVENTS = { accident: 'Авария', closure: 'Перекрытие', stop: 'Заправка или остановка', other: 'Другое', gps_gap: 'Пауза записи: экран был выключен' };
T.eventLabel = t => T.EVENTS[t] || t;

/* ---------- наш прогноз, версия 1 ---------- */
const isWeekend = ms => { const d = new Date(ms).getDay(); return d === 0 || d === 6; };
const minuteOfDay = ms => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes(); };
const minuteGap = (a, b) => { const d = Math.abs(a - b); return Math.min(d, 1440 - d); };
/** Будни 8:00–10:00 и 17:00–20:00 считаются часом пик. */
T.isPeak = ms => { if (isWeekend(ms)) return false; const m = minuteOfDay(ms); return (m >= 480 && m < 600) || (m >= 1020 && m < 1200); };
T.quantile = function (values, q) {
  if (!values.length) return NaN;
  const s = values.slice().sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const pos = q * (s.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};
function fromSample(sample, method) {
  const med = T.quantile(sample, 0.5);
  const p90 = sample.length >= 5 ? T.quantile(sample, 0.9) : med * 1.25;
  const eta = Math.round(med);
  return { etaS: eta, p90S: Math.max(eta, Math.round(p90)), method, n: sample.length };
}
/** history: [{startMs, durationS}] завершённых и учтённых поездок маршрута; straightM: по прямой до финиша. */
T.estimate = function (history, nowMs, straightM) {
  const wk = isWeekend(nowMs), mod = minuteOfDay(nowMs);
  const clean = history.filter(h => h.durationS >= 30 && h.durationS <= 6 * 3600);
  const pick = (same, win) => clean.filter(h => (!same || isWeekend(h.startMs) === wk) && minuteGap(minuteOfDay(h.startMs), mod) <= win).map(h => h.durationS);
  const day = wk ? 'выходные' : 'будни';
  let t = pick(true, 30); if (t.length >= 5) return fromSample(t, 'профиль: ' + day + ', ±30 мин, ' + t.length + ' поездок');
  t = pick(true, 60); if (t.length >= 3) return fromSample(t, 'профиль: ' + day + ', ±60 мин, ' + t.length + ' поездок');
  t = pick(false, 60); if (t.length >= 3) return fromSample(t, 'профиль: ±60 мин, ' + t.length + ' поездок');
  const all = clean.map(h => h.durationS);
  if (all.length >= 3) return fromSample(all, 'все поездки маршрута: ' + all.length);
  if (straightM > 0) {
    const kmh = T.isPeak(nowMs) ? 15 : 22;
    const eta = Math.floor(straightM * 1.4 / (kmh / 3.6) + 60);
    return { etaS: eta, p90S: Math.floor(eta * 1.35), method: 'грубая оценка по расстоянию (мало поездок)', n: 0 };
  }
  return null;
};
/** Остаток пути: стартовый прогноз в доле оставшегося расстояния по прямой. */
T.remaining = function (etaS, elapsedS, initialM, leftM) {
  if (etaS == null) return null;
  if (isFinite(initialM) && isFinite(leftM) && initialM > 100) return Math.round(etaS * Math.max(0, Math.min(1, leftM / initialM)));
  return Math.max(0, etaS - elapsedS);
};

/* ---------- счёт: мы против Яндекса ---------- */
T.score = function (rows) {
  const both = rows.filter(r => r.ourS != null && r.yandexS != null && r.factS > 0);
  if (!both.length) return null;
  let aeO = 0, aeY = 0, peO = 0, peY = 0, lO = 0, lY = 0, cN = 0, c = 0;
  for (const r of both) {
    aeO += Math.abs(r.ourS - r.factS); aeY += Math.abs(r.yandexS - r.factS);
    peO += Math.abs(r.ourS - r.factS) / r.factS; peY += Math.abs(r.yandexS - r.factS) / r.factS;
    if (r.factS > r.ourS + 120) lO++;
    if (r.factS > r.yandexS + 120) lY++;
    if (r.ourP90S != null) { cN++; if (r.factS <= r.ourP90S) c++; }
  }
  const n = both.length;
  return { n, maeOur: aeO / n / 60, maeYa: aeY / n / 60, mapeOur: peO / n, mapeYa: peY / n, lateOur: lO / n, lateYa: lY / n, p90: cN ? c / cN : null };
};

/* ---------- пробки по нашим трекам ---------- */
T.JAM_KMH = 10; T.JAM_MIN_S = 60;
T.speedClass = kmh => kmh < 10 ? 0 : kmh < 20 ? 1 : kmh < 35 ? 2 : 3; // пробка, тяжело, плотно, свободно
T.speedLabel = kmh => ['пробка', 'тяжело', 'плотно', 'свободно'][T.speedClass(kmh)];
/** points: [{t, lat, lon, acc, speed}] → {line:[lat,lon,...], cls:[...], kmh:[...], jams:[{t,durS,lat,lon,m}]} */
T.buildTrack = function (points, fLat, fLon, fR) {
  const good = points.filter(p => p.acc == null || p.acc <= 40);
  const out = { line: [], cls: [], kmh: [], jams: [] };
  if (good.length < 2) { if (good.length === 1) out.line = [good[0].lat, good[0].lon]; return out; }
  const n = good.length, raw = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const a = good[i], b = good[i + 1], dt = (b.t - a.t) / 1000;
    const d = T.dist(a.lat, a.lon, b.lat, b.lon);
    raw[i] = (b.speed != null && !isNaN(b.speed) && b.speed >= 0) ? b.speed * 3.6 : dt > 0 ? d / dt * 3.6 : 0;
  }
  const kmh = raw.map((_, i) => { let s = 0, c = 0; for (let j = Math.max(0, i - 2); j <= Math.min(raw.length - 1, i + 2); j++) { s += raw[j]; c++; } return s / c; });
  const start = good[0];
  for (let i = 0; i < kmh.length;) {
    if (kmh[i] >= T.JAM_KMH) { i++; continue; }
    let j = i, m = 0;
    while (j < kmh.length && kmh[j] < T.JAM_KMH) { m += T.dist(good[j].lat, good[j].lon, good[j + 1].lat, good[j + 1].lon); j++; }
    const p0 = good[i], durS = Math.round((good[j].t - p0.t) / 1000);
    const nearStart = T.dist(p0.lat, p0.lon, start.lat, start.lon) < 80 && i < 5;
    const nearFinish = isFinite(fLat) && T.dist(p0.lat, p0.lon, fLat, fLon) <= Math.max(fR || 0, 60) * 1.5;
    if (durS >= T.JAM_MIN_S && !nearStart && !nearFinish) out.jams.push({ t: p0.t, durS, lat: p0.lat, lon: p0.lon, m });
    i = j;
  }
  const step = Math.max(1, Math.floor(n / 2000)), idx = [];
  for (let k = 0; k < n; k += step) idx.push(k);
  if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
  for (let m = 0; m < idx.length; m++) {
    out.line.push(good[idx[m]].lat, good[idx[m]].lon);
    if (m < idx.length - 1) {
      let s = 0, c = 0;
      for (let q = idx[m]; q < Math.min(idx[m + 1], kmh.length); q++) { s += kmh[q]; c++; }
      const v = c ? s / c : 0;
      out.kmh.push(v); out.cls.push(T.speedClass(v));
    }
  }
  return out;
};
T.jamSeconds = jams => jams.reduce((a, j) => a + j.durS, 0);

/* ---------- экспорт ---------- */
T.iso = ms => ms == null ? '' : new Date(ms).toISOString();
T.csvCell = function (v) {
  if (v == null || (typeof v === 'number' && !isFinite(v))) return '';
  const s = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
T.csvLine = (...cells) => cells.map(T.csvCell).join(',') + '\n';
T.TRIPS_HEADER = 'trip_uid,car_id,route_id,route_name,start_iso,end_iso,start_ms,end_ms,duration_s,' +
  'our_eta_s,our_p90_s,our_method,our_n,yandex_eta_min,yandex_eta_s,err_our_s,err_yandex_s,end_reason,valid,peak,' +
  'distance_m,point_count,interval_s,time_source,start_lat,start_lon,end_lat,end_lon,dest_lat,dest_lon,events,gap_s,platform,yandex_source,day_type,weather,map_s\n';
T.durationS = t => t.endMs == null ? null : Math.round((t.endMs - t.startMs) / 1000);
T.tripRow = function (t, events) {
  const dur = T.durationS(t), ya = t.yandexMin != null ? t.yandexMin * 60 : null;
  return T.csvLine(t.uid, t.carId, t.routeId, t.routeName, T.iso(t.startMs), T.iso(t.endMs), t.startMs, t.endMs, dur,
    t.etaS, t.p90S, t.method, t.n, t.yandexMin, ya,
    dur != null && t.etaS != null ? t.etaS - dur : null, dur != null && ya != null ? ya - dur : null,
    t.endReason, t.valid !== false, T.isPeak(t.startMs), Math.round(t.distanceM || 0), t.pointCount || 0, t.intervalS, t.timeSource || 'device',
    t.startLat, t.startLon, t.endLat, t.endLon, t.destLat, t.destLon, events.map(e => e.type).join(';'), Math.round(t.gapS || 0), 'web',
    t.yandexSource || (t.yandexMin != null ? 'manual' : null), t.dayType || null, t.weather ? t.weather.cls : null, t.model ? t.model.rawS : null);
};
T.POINTS_HEADER = 'trip_uid,t_gps_iso,t_gps_ms,t_device_ms,lat,lon,accuracy_m,speed_mps,bearing_deg,altitude_m\n';
T.EVENTS_HEADER = 'trip_uid,t_iso,t_ms,type,lat,lon\n';
T.ETA_HEADER = 'trip_uid,t_iso,t_ms,elapsed_s,our_remaining_s,dist_to_finish_m\n';
T.ROUTES_HEADER = 'route_id,name,dest_lat,dest_lon,radius_m\n';
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
T.gpx = function (name, pts) {
  let s = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="am.traffic.tester.web" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>' + xml(name) + '</name><trkseg>\n';
  for (const p of pts) {
    s += '<trkpt lat="' + p.lat + '" lon="' + p.lon + '">' + (p.alt != null ? '<ele>' + p.alt + '</ele>' : '') + '<time>' + T.iso(p.t) + '</time>' +
      (p.speed != null ? '<extensions><speed>' + p.speed + '</speed></extensions>' : '') + '</trkpt>\n';
  }
  return s + '</trkseg></trk>\n</gpx>\n';
};
T.tripJson = function (t, events) {
  return {
    trip_uid: t.uid, car_id: t.carId, route_id: t.routeId, route_name: t.routeName, start: T.iso(t.startMs), end: t.endMs ? T.iso(t.endMs) : null,
    duration_s: T.durationS(t), our_eta_s: t.etaS ?? null, our_p90_s: t.p90S ?? null, our_method: t.method ?? null, yandex_eta_min: t.yandexMin ?? null,
    end_reason: t.endReason ?? null, valid: t.valid !== false, peak: T.isPeak(t.startMs), distance_m: Math.round(t.distanceM || 0), point_count: t.pointCount || 0,
    time_source: t.timeSource || 'device', gap_s: Math.round(t.gapS || 0), platform: 'web', dest: [t.destLat, t.destLon],
    yandex_source: t.yandexSource || (t.yandexMin != null ? 'manual' : null), day_type: t.dayType || null, weather: t.weather || null, map_s: t.model ? t.model.rawS : null, conditions: t.model ? t.model.cond : [],
    events: events.map(e => ({ t: T.iso(e.t), type: e.type, lat: e.lat ?? null, lon: e.lon ?? null }))
  };
};
T.readme = (carId, ms) => `Выгрузка веб-версии «Тест пробок»
Машина: ${carId}
Выгружено: ${T.iso(ms)} (UTC)

Формат тот же, что у Android-версии, плюс колонки в trips.csv: gap_s, platform, yandex_source (api — время Яндекса
подставлено само, manual — вписано), day_type (school, work, weekend, holiday), weather (dry, rain, snow), map_s
(время по карте со скоростями своих поездок на старте).
Все времена в UTC (ISO-8601) и в миллисекундах Unix. Веб-версия берёт время из часов телефона
(time_source = device): браузер не отдаёт время GPS отдельно.

trips.csv        одна строка на поездку
  duration_s       факт: от нажатия «Начать» до въезда в радиус финиша (или ручного стопа)
  our_eta_s        наш прогноз на старте, our_p90_s граница «в 9 из 10 случаев не дольше»
  our_method       чем посчитан прогноз (профиль маршрута или грубая оценка)
  yandex_eta_min   что показывал Яндекс Навигатор на старте (ввёл водитель)
  err_*_s          прогноз минус факт; плюс значит переоценили, минус значит опоздали
  end_reason       arrived (автостоп на финише), manual, cancelled
  valid            0 если водитель отметил «не учитывать» или отменил поездку
  peak             1 для будней 8–10 и 17–20 по часовому поясу телефона
  events           отметки в пути: accident, closure, stop, other, gps_gap
  gap_s            сколько секунд запись стояла, потому что экран был выключен или открыто другое приложение
  platform         web для этой версии
points.csv       GPS-точки всех поездок (точность, скорость м/с, курс)
events.csv       отметки в пути с временем и координатами
eta_updates.csv  наш остаток пути раз в минуту
routes.csv       тестовые маршруты этого телефона
trips.json       то же, что trips.csv, с событиями
gpx/             трек каждой поездки в GPX

Поездки с большим gap_s лучше не брать для оценки трека, но время поездки в них верное:
старт и финиш записаны по часам.
`;

/* ---------- ZIP без сжатия ---------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
/** files: [{name, data: string|Uint8Array}] → Uint8Array */
T.zip = function (files, when) {
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date(when || Date.now());
  const dTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dTime, true); h.setUint16(12, dDate, true); h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, dTime, true); c.setUint16(14, dDate, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
    c.setUint16(28, name.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + data.length;
  }
  const cSize = central.reduce((a, b) => a + b.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cSize, true); e.setUint32(16, off, true);
  const all = parts.concat(central, [new Uint8Array(e.buffer)]);
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
  return out;
};
T.crc32 = crc32;

/* ---------- проекция веб-Меркатора ---------- */
T.lonToX = (lon, z) => (lon + 180) / 360 * 256 * 2 ** z;
T.latToY = (lat, z) => { const s = Math.sin(rad(lat)); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 * 2 ** z; };
T.xToLon = (x, z) => x / (256 * 2 ** z) * 360 - 180;
T.yToLat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / (256 * 2 ** z); return 180 / Math.PI * Math.atan(Math.sinh(n)); };

/* ---------- улицы всей Армении: armenia.bin (OpenStreetMap, собран tools/make_city.py) ---------- */
const BASE_Z = 16;
T.CITY = { LAT0: 38.8, LAT1: 41.31, LON0: 43.4, LON1: 46.7, BASE_Z };
/** Рамка Армении. Точка в рамке, но далеко от дорог (соседние страны) — маршрут уходит в OSRM. */
T.cityCovers = (lat, lon) => lat >= 38.8 && lat <= 41.31 && lon >= 43.4 && lon <= 46.7;
/** Старая рамка Еревана: для подписей и центра карты по умолчанию. */
T.inYerevan = (lat, lon) => lat >= 40.06 && lat <= 40.26 && lon >= 44.38 && lon <= 44.66;
T.parseCity = function (buf) {
  const d = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let o = 0;
  const i32 = () => { const v = d.getInt32(o); o += 4; return v; };
  const u16 = () => { const v = d.getUint16(o); o += 2; return v; };
  const i16 = () => { const v = d.getInt16(o); o += 2; return v; };
  const u8r = () => u8[o++];
  const varint = () => { let r = 0, s = 0, b; do { b = u8[o++]; r |= (b & 0x7F) << s; s += 7; } while (b & 0x80); return r >>> 0; };
  const unzig = v => (v >>> 1) ^ -(v & 1);
  if (dec.decode(u8.subarray(0, 4)) !== 'YRV2') throw new Error('bad city file');
  o = 4;
  const nn = i32(), names = new Array(nn);
  for (let i = 0; i < nn; i++) { const len = u16(); names[i] = dec.decode(u8.subarray(o, o + len)); o += len; }
  const n = i32();
  const cls = new Uint8Array(n), oneway = new Uint8Array(n), speed = new Uint8Array(n), nameIdx = new Int16Array(n), start = new Uint32Array(n + 1);
  let lat = new Int32Array(250000), lon = new Int32Array(250000), p = 0;
  for (let w = 0; w < n; w++) {
    cls[w] = u8r(); oneway[w] = u8r(); speed[w] = u8r(); nameIdx[w] = i16();
    const cnt = u16(); start[w] = p;
    if (p + cnt > lat.length) { const nl = new Int32Array((p + cnt) * 2); nl.set(lat); lat = nl; const nl2 = new Int32Array((p + cnt) * 2); nl2.set(lon); lon = nl2; }
    let a = i32(), b = i32(); lat[p] = a; lon[p] = b; p++;
    for (let k = 1; k < cnt; k++) { a += unzig(varint()); b += unzig(varint()); lat[p] = a; lon[p] = b; p++; }
  }
  start[n] = p;
  const nl = i32(), lc = new Uint8Array(nl), ln = new Int16Array(nl), ls = new Uint32Array(nl + 1), la = [], lo = [];
  for (let w = 0; w < nl; w++) {
    lc[w] = u8r(); ln[w] = i16(); const cnt = u16(); ls[w] = la.length;
    let a = i32(), b = i32(); la.push(a); lo.push(b);
    for (let k = 1; k < cnt; k++) { a += unzig(varint()); b += unzig(varint()); la.push(a); lo.push(b); }
  }
  ls[nl] = la.length;
  const c = { names, cls, oneway, speed, nameIdx, start, lat: lat.subarray(0, p), lon: lon.subarray(0, p), ways: n,
    lcls: lc, lname: ln, lstart: ls, llat: Int32Array.from(la), llon: Int32Array.from(lo) };
  // Точки в пикселях мира на зуме 16 от северо-западного угла района.
  const ox = T.lonToX(T.CITY.LON0, BASE_Z), oy = T.latToY(T.CITY.LAT1, BASE_Z);
  const proj = (LA, LO) => {
    const px = new Float32Array(LA.length), py = new Float32Array(LA.length);
    for (let k = 0; k < LA.length; k++) { px[k] = T.lonToX(LO[k] / 1e5, BASE_Z) - ox; py[k] = T.latToY(LA[k] / 1e5, BASE_Z) - oy; }
    return [px, py];
  };
  const bboxes = (px, py, st, m) => {
    const bb = new Float32Array(m * 4);
    for (let w = 0; w < m; w++) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = st[w]; k < st[w + 1]; k++) { if (px[k] < x0) x0 = px[k]; if (px[k] > x1) x1 = px[k]; if (py[k] < y0) y0 = py[k]; if (py[k] > y1) y1 = py[k]; }
      bb[w * 4] = x0; bb[w * 4 + 1] = y0; bb[w * 4 + 2] = x1; bb[w * 4 + 3] = y1;
    }
    return bb;
  };
  [c.px, c.py] = proj(c.lat, c.lon);
  [c.lpx, c.lpy] = proj(c.llat, c.llon);
  c.bbox = bboxes(c.px, c.py, c.start, n);
  c.lbbox = bboxes(c.lpx, c.lpy, c.lstart, nl);
  return c;
};

/** Поиск улицы или трассы по названию без интернета, по всей Армении. Одноимённые улицы в разных
 *  городах — отдельные строки (дальше 3 км друг от друга); ближе к точке (lat0, lon0) — выше. */
T.searchStreets = function (c, q, lat0 = 40.1792, lon0 = 44.5133) {
  const norm = s => s.toLowerCase().replace(/ё/g, 'е').replace(/\b(ул|улица|пр|пр-т|проспект|пл|площадь|пер|переулок|бул|бульвар|ш|шоссе|трасса)\.?\s*/g, '').replace(/[^a-zа-я0-9Ա-և -]/g, ' ').replace(/\s+/g, ' ').trim();
  const qn = norm(q.replace(/,?\s*(ереван|yerevan|երևան|армения|armenia)/ig, '').replace(/\d+[а-я]?\b/g, ''));
  if (qn.length < 2) return [];
  const stem = qn.length > 4 ? qn.replace(/(ая|ой|ий|ого|ы|а|я|и|е|у)$/, '') : qn;
  const found = [];
  for (let w = 0; w < c.lcls.length; w++) {
    const ni = c.lname[w]; if (ni < 0) continue;
    const name = c.names[ni], nn = norm(name);
    if (!nn.includes(stem)) continue;
    const a = c.lstart[w], b = c.lstart[w + 1];
    let len = 0; for (let k = a + 1; k < b; k++) len += Math.hypot(c.lpx[k] - c.lpx[k - 1], c.lpy[k] - c.lpy[k - 1]);
    const mid = a + Math.floor((b - a) / 2), lat = c.llat[mid] / 1e5, lon = c.llon[mid] / 1e5;
    const same = found.find(r => r.ni === ni && T.dist(r.lat, r.lon, lat, lon) < 3000);
    if (same) { if (len > same.len) Object.assign(same, { len, lat, lon }); continue; }
    found.push({ ni, name, len, lat, lon, starts: nn.startsWith(stem) || nn.split(' ').some(x => x.startsWith(stem)) });
  }
  for (const r of found) r.km = T.dist(lat0, lon0, r.lat, r.lon) / 1000;
  return found.sort((x, y) => (y.starts - x.starts) || (x.km - y.km)).slice(0, 8)
    .map(r => ({ name: r.name, sub: (/^трасса/.test(r.name) ? 'трасса' : 'улица') + ' · без интернета, середина', lat: r.lat, lon: r.lon, km: r.km }));
};

/* ---------- маршрут без интернета: Дейкстра по встроенным улицам ---------- */
T.cityRoute = function (c, fLat, fLon, tLat, tLon) {
  if (!T.cityCovers(fLat, fLon) || !T.cityCovers(tLat, tLon)) return null;
  if (!c.graph) {
    const key = new Map(), nodeOf = new Int32Array(c.lat.length);
    let nodes = 0;
    for (let k = 0; k < c.lat.length; k++) {
      const kk = c.lat[k] * 100000000 + c.lon[k];
      let id = key.get(kk); if (id === undefined) { id = nodes++; key.set(kk, id); }
      nodeOf[k] = id;
    }
    const nLat = new Int32Array(nodes), nLon = new Int32Array(nodes);
    for (let k = 0; k < c.lat.length; k++) { nLat[nodeOf[k]] = c.lat[k]; nLon[nodeOf[k]] = c.lon[k]; }
    const deg = new Int32Array(nodes + 1), drivable = w => c.cls[w] <= 5;
    for (let w = 0; w < c.ways; w++) { if (!drivable(w)) continue; for (let k = c.start[w]; k < c.start[w + 1] - 1; k++) { deg[nodeOf[k]]++; if (!c.oneway[w]) deg[nodeOf[k + 1]]++; } }
    const first = new Int32Array(nodes + 1);
    for (let i = 0; i < nodes; i++) first[i + 1] = first[i] + deg[i];
    const fill = first.slice(), m = first[nodes], to = new Int32Array(m), cost = new Float32Array(m), len = new Float32Array(m);
    for (let w = 0; w < c.ways; w++) {
      if (!drivable(w)) continue;
      const mps = Math.max(5, c.speed[w]) / 3.6, pen = c.cls[w] === 4 ? 1.4 : c.cls[w] === 5 ? 3 : 1;
      for (let k = c.start[w]; k < c.start[w + 1] - 1; k++) {
        const a = nodeOf[k], b = nodeOf[k + 1], d = T.dist(c.lat[k] / 1e5, c.lon[k] / 1e5, c.lat[k + 1] / 1e5, c.lon[k + 1] / 1e5), t = d / mps * pen;
        to[fill[a]] = b; cost[fill[a]] = t; len[fill[a]] = d; fill[a]++;
        if (!c.oneway[w]) { to[fill[b]] = a; cost[fill[b]] = t; len[fill[b]] = d; fill[b]++; }
      }
    }
    c.graph = { nLat, nLon, first, to, cost, len };
  }
  const g = c.graph, n = g.nLat.length;
  const nearest = (la, lo) => {
    const a = la * 1e5, b = lo * 1e5, cs = Math.cos(rad(la)); let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) { if (g.first[i + 1] === g.first[i]) continue; const dy = g.nLat[i] - a, dx = (g.nLon[i] - b) * cs, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } }
    return best;
  };
  const s = nearest(fLat, fLon), t = nearest(tLat, tLon);
  if (s < 0 || t < 0) return null;
  const dist = new Float32Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), prevLen = new Float32Array(n), done = new Uint8Array(n);
  let hk = new Float32Array(1024), hv = new Int32Array(1024), hs = 0;
  const push = (k, v) => {
    if (hs === hk.length) { const a = new Float32Array(hs * 2); a.set(hk); hk = a; const b = new Int32Array(hs * 2); b.set(hv); hv = b; }
    let i = hs++; while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; }
    hk[i] = k; hv[i] = v;
  };
  const pop = () => {
    const v = hv[0], k = hk[--hs], x = hv[hs]; let i = 0;
    while (true) { let ch = 2 * i + 1; if (ch >= hs) break; if (ch + 1 < hs && hk[ch + 1] < hk[ch]) ch++; if (hk[ch] >= k) break; hk[i] = hk[ch]; hv[i] = hv[ch]; i = ch; }
    if (hs > 0) { hk[i] = k; hv[i] = x; }
    return v;
  };
  dist[s] = 0; push(0, s);
  while (hs > 0) {
    const u = pop(); if (done[u]) continue; done[u] = 1; if (u === t) break;
    for (let e = g.first[u]; e < g.first[u + 1]; e++) { const v = g.to[e], nd = dist[u] + g.cost[e]; if (nd < dist[v]) { dist[v] = nd; prev[v] = u; prevLen[v] = g.len[e]; push(nd, v); } }
  }
  if (!done[t]) return null;
  const pts = []; let meters = 0;
  for (let v = t; v !== -1; v = prev[v]) { pts.push(v); if (prev[v] !== -1) meters += prevLen[v]; }
  pts.reverse();
  const line = []; let secs = 0;
  for (let i = 0; i < pts.length; i++) {
    line.push(g.nLat[pts[i]] / 1e5, g.nLon[pts[i]] / 1e5);
    if (i > 0) { const a = pts[i - 1]; for (let e = g.first[a]; e < g.first[a + 1]; e++) if (g.to[e] === pts[i]) { secs += g.cost[e]; break; } }
  }
  return { meters, secs, line, offline: true };
};
})(typeof window !== 'undefined' ? window : globalThis);
