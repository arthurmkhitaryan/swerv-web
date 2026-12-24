/* Тест пробок · веб-версия для iPhone (Safari, экран «Домой»). Экраны и запись поездки. */
{
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const F = T.fmt;
const app = $('#app');
const VERSION = '0.10-web';

/* ---------- настройки (localStorage, с запасным вариантом в памяти) ---------- */
const mem = {};
const store = {
  get(k, d) { try { const v = localStorage.getItem('tt.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return k in mem ? mem[k] : d; } },
  set(k, v) { mem[k] = v; try { localStorage.setItem('tt.' + k, JSON.stringify(v)); } catch (e) { } }
};
function carId() {
  let c = store.get('car');
  if (!c) { c = 'CAR-' + Array.from(crypto.getRandomValues(new Uint8Array(3)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase(); store.set('car', c); }
  return c;
}

/* ---------- база: IndexedDB, если её нет — в памяти ---------- */
const STORES = ['routes', 'trips', 'points', 'events', 'eta'];
const DB = {
  idb: null, mem: null,
  async open() {
    try {
      this.idb = await new Promise((res, rej) => {
        const r = indexedDB.open('traffic-test', 2);
        r.onupgradeneeded = () => {
          const d = r.result;
          for (const s of STORES) {
            if (d.objectStoreNames.contains(s)) continue;
            const os = d.createObjectStore(s, { keyPath: 'id', autoIncrement: true });
            if (['points', 'events', 'eta'].includes(s)) os.createIndex('trip', 'tripId');
          }
          // 0.7: общая модель с сервера и прочее «ключ → значение».
          if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'id' });
        };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
        setTimeout(() => rej(new Error('timeout')), 4000);
      });
    } catch (e) { this.idb = null; this.mem = Object.fromEntries(STORES.concat('kv').map(s => [s, new Map()])); this.seq = 1; }
  },
  async kvGet(k) { try { const v = await this.get('kv', k); return v ? v.v : null; } catch (e) { return null; } },
  async kvSet(k, v) { try { if (!this.idb) { this.mem.kv.set(k, { id: k, v }); return; } await this.req('kv', 'readwrite', os => os.put({ id: k, v })); } catch (e) { } },
  req(store, mode, fn) {
    return new Promise((res, rej) => {
      const tx = this.idb.transaction(store, mode), os = tx.objectStore(store), r = fn(os);
      tx.oncomplete = () => res(r && 'result' in r ? r.result : undefined); tx.onerror = () => rej(tx.error);
    });
  },
  async all(s) { if (!this.idb) return [...this.mem[s].values()].map(x => ({ ...x })); return this.req(s, 'readonly', os => os.getAll()); },
  async byTrip(s, id) { if (!this.idb) return [...this.mem[s].values()].filter(x => x.tripId === id).map(x => ({ ...x })); return this.req(s, 'readonly', os => os.index('trip').getAll(id)); },
  async get(s, id) { if (!this.idb) { const v = this.mem[s].get(id); return v && { ...v }; } return this.req(s, 'readonly', os => os.get(id)); },
  async put(s, obj) {
    if (!this.idb) { if (obj.id == null) obj.id = this.seq++; this.mem[s].set(obj.id, { ...obj }); return obj.id; }
    if (obj.id == null) delete obj.id;
    const id = await this.req(s, 'readwrite', os => os.put(obj)); obj.id = id; return id;
  },
  async putMany(s, list) {
    if (!this.idb) { for (const o of list) await this.put(s, o); return; }
    await new Promise((res, rej) => { const tx = this.idb.transaction(s, 'readwrite'), os = tx.objectStore(s); for (const o of list) { if (o.id == null) delete o.id; os.put(o); } tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  },
  async del(s, id) { if (!this.idb) { this.mem[s].delete(id); return; } return this.req(s, 'readwrite', os => os.delete(id)); },
  async delTrip(id) { for (const s of ['points', 'events', 'eta']) for (const x of await this.byTrip(s, id)) await this.del(s, x.id); await this.del('trips', id); }
};

/* ---------- город ---------- */
G_loadCity();
function G_loadCity() {
  const done = b => { window.CITY = T.parseCity(b); CityMapView.redrawAll(); };
  const fallback = () => {
    const s = document.createElement('script'); s.src = 'yerevan-data.js';
    s.onload = () => { try { const bin = atob(window.CITY_B64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); window.CITY_B64 = null; done(u.buffer); } catch (e) { window.CITY_ERR = true; } };
    s.onerror = () => { window.CITY_ERR = true; };
    document.head.appendChild(s);
  };
  fetch('armenia.bin').then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
    .then(b => { if (b.byteLength < 1000) throw new Error('short'); done(b); })
    .catch(fallback);
}

/* ---------- часы: обычные, а в демо-поездке ускоренные ---------- */
const clock = { k: 1, a: 0, b: 0, now() { return this.k === 1 ? Date.now() : Math.round(this.b + (Date.now() - this.a) * this.k); }, fast(k) { this.b = this.now(); this.a = Date.now(); this.k = k; }, normal() { this.k = 1; } };

/* ---------- GPS: настоящий или демо ---------- */
const GPS = {
  last: null, status: 'wait', err: '', watch: null, subs: new Set(), sim: null,
  demo() { return store.get('demo', false); },
  start() {
    if (this.demo()) { this.startDemo(); return; }
    if (this.watch != null) return;
    if (!('geolocation' in navigator)) { this.status = 'no'; this.err = 'В этом браузере нет геолокации'; this.emit(); return; }
    try {
      this.watch = navigator.geolocation.watchPosition(p => this.fix({
        t: p.timestamp || Date.now(), lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy,
        speed: p.coords.speed, heading: p.coords.heading, alt: p.coords.altitude
      }), e => {
        this.status = 'no';
        this.err = e.code === 1 ? 'Нет доступа к геолокации' : e.code === 3 ? 'GPS: ищем спутники… (на улице быстрее)' : 'GPS недоступен';
        if (e.code === 3) this.status = 'wait';
        this.emit();
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    } catch (e) { this.status = 'no'; this.err = 'GPS недоступен в этом окне'; this.emit(); }
  },
  stop() { if (this.watch != null) { navigator.geolocation.clearWatch(this.watch); this.watch = null; } this.stopDemo(); },
  restart() { this.stop(); this.last = null; this.status = 'wait'; this.start(); this.emit(); },
  fix(f) { this.last = f; this.status = 'ok'; this.err = ''; this.emit(f); },
  emit(f) { for (const s of this.subs) s(f); },
  fresh() { return this.last && clock.now() - this.last.t < 30000 ? this.last : null },
  /* Демо: стоим на площади Республики, а в поездке едем по улицам к финишу, с пробкой посередине. */
  startDemo() {
    this.stopDemo();
    const home = DEMO_START;
    this.sim = setInterval(() => {
      const t = clock.now(), d = this.drive;
      if (d) {
        const el = (t - d.t0) / 1000;
        let s = 0, pos = d.prof.length - 1;
        for (let i = 0; i < d.prof.length; i++) if (d.prof[i].t > el) { pos = i; break; }
        const a = d.prof[Math.max(0, pos - 1)], b = d.prof[pos];
        const q = b.t > a.t ? Math.min(1, (el - a.t) / (b.t - a.t)) : 1;
        s = a.s + (b.s - a.s) * q;
        const [lat, lon] = alongLine(d.line, d.cum, s);
        const speed = (b.s - a.s) / Math.max(1, b.t - a.t);
        this.fix({ t, lat: lat + (Math.random() - .5) * 2e-5, lon: lon + (Math.random() - .5) * 2e-5, acc: 5 + Math.random() * 4, speed, heading: null, alt: 990 });
      } else {
        this.fix({ t, lat: home[0] + (Math.random() - .5) * 1e-5, lon: home[1] + (Math.random() - .5) * 1e-5, acc: 6, speed: 0, heading: null, alt: 990 });
      }
    }, 1000 / Math.max(1, Math.min(4, clock.k)));
  },
  stopDemo() { if (this.sim) clearInterval(this.sim); this.sim = null; },
  planDrive(dLat, dLon, planLine) {
    const c = window.CITY, from = this.last || { lat: DEMO_START[0], lon: DEMO_START[1] };
    const r = planLine ? null : c && T.Router.route(c, from.lat, from.lon, dLat, dLon);
    const line = planLine && planLine.length >= 4 ? planLine : r ? r.line : [from.lat, from.lon, dLat, dLon];
    const cum = cumLen(line), total = cum[cum.length - 1];
    this.drive = { line, cum, t0: clock.now(), prof: speedProfile(total) };
  }
};
const DEMO_START = [40.17765, 44.51255];
function cumLen(line) { const c = [0]; for (let i = 2; i < line.length; i += 2) c.push(c[c.length - 1] + T.dist(line[i - 2], line[i - 1], line[i], line[i + 1])); return c; }
function alongLine(line, cum, s) {
  if (s <= 0) return [line[0], line[1]];
  for (let i = 1; i < cum.length; i++) if (cum[i] >= s) { const q = (s - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]); return [line[i * 2 - 2] + (line[i * 2] - line[i * 2 - 2]) * q, line[i * 2 - 1] + (line[i * 2 + 1] - line[i * 2 - 1]) * q]; }
  return [line[line.length - 2], line[line.length - 1]];
}
/** Профиль демо-поездки: разгон, плотный поток, пробка на трети пути, свободный конец, стоянка на финише. */
function speedProfile(total, jam = true) {
  const parts = [[0.12, 22], [0.18, 30], [0.08, 14], [jam ? 0.14 : 0.1, jam ? 3.6 : 18], [0.1, 16], [0.38, 34]];
  const prof = [{ t: 0, s: 0 }]; let s = 0, t = 0;
  for (const [share, kmh] of parts) { const ds = total * share; t += ds / (kmh / 3.6); s += ds; prof.push({ t, s }); }
  prof.push({ t: t + 120, s: total });
  return prof;
}

/* ---------- запись поездки ---------- */
const REC = {
  trip: null, live: null, timer: null, buf: [],
  async resume() {
    const id = store.get('active', 0); if (!id) return;
    const t = await DB.get('trips', id);
    if (!t || t.status !== 'active') { store.set('active', 0); return; }
    if (t.demo && store.get('demo', false)) { clock.fast(8); GPS.planDrive(t.destLat, t.destLon, t.plan && t.plan.line); GPS.drive.t0 = t.startMs; }
    this.begin(t);
    const pts = await DB.byTrip('points', id);
    const lastT = pts.length ? pts[pts.length - 1].t : t.startMs;
    const gap = (clock.now() - lastT) / 1000;
    if (gap > 15) await this.addGap(lastT, gap);
  },
  begin(t) {
    this.trip = t;
    const route = ROUTES.find(r => r.id === t.routeId);
    this.live = { radius: route ? route.radius : 150, moved: null, asked: false, still: null, prevLat: NaN, prevLon: NaN, lastFix: null, distToDest: NaN, initialDist: t.startLat != null ? T.dist(t.startLat, t.startLon, t.destLat, t.destLon) : NaN, remainingS: t.etaS, arriveStreak: 0, arrive: null, lastEta: 0, lastSaved: 0 };
    GPS.subs.add(this.onFix);
    clearInterval(this.timer); this.timer = setInterval(() => this.tick(), 1000);
    wakeLock(true);
  },
  async start(route, yandexMin, plan, yandexSrc) {
    const now = clock.now(), f = GPS.fresh();
    let est = null;
    try { est = await ourEstimate(route, f, now); } catch (e) { est = T.estimate(await routeHistory(route.id), now, f ? T.dist(f.lat, f.lon, route.lat, route.lon) : NaN); }
    const car = carId(), demo = GPS.demo();
    const t = {
      uid: (demo ? 'DEMO' : car) + '-' + now.toString(36).toUpperCase(), carId: demo ? 'DEMO' : car, routeId: route.id, routeName: route.name,
      startMs: now, endMs: null, startLat: f ? f.lat : null, startLon: f ? f.lon : null, endLat: null, endLon: null,
      destLat: route.lat, destLon: route.lon, etaS: est ? est.etaS : null, p90S: est ? est.p90S : null, method: est ? est.method : null, n: est ? est.n : 0,
      yandexMin, status: 'active', endReason: null, distanceM: 0, pointCount: 0, valid: true, intervalS: store.get('interval', 1), timeSource: 'device', gapS: 0, demo,
      // Выбранный вариант дороги (для карты в пути); в экспорт не идёт, формат поездок прежний.
      // Прогноз по участкам на старте: время по карте и условия, чтобы потом учиться на ошибке. В экспорт: day_type, weather.
      model: est && est.rawS ? { rawS: est.rawS, cond: est.cond || [] } : null, weather: est && est.weather || null,
      dayType: T.Learn.dayType(now, extraHolidays()), yandexSource: yandexSrc || (yandexMin != null ? 'manual' : null),
      plan: plan ? { kind: plan.kind, label: plan.label, meters: Math.round(plan.meters), secs: Math.round(plan.secs), line: plan.line.map(x => Math.round(x * 1e5) / 1e5) } : null
    };
    await DB.put('trips', t);
    store.set('active', t.id);
    if (demo) { clock.fast(8); GPS.planDrive(route.lat, route.lon, t.plan && t.plan.line); GPS.startDemo(); }
    this.begin(t);
  },
  onFix: f => {
    const R = REC, t = R.trip, l = R.live; if (!t || !f) return;
    if (f.t < t.startMs - 5000) return;
    const iv = (t.intervalS || 1) * 1000;
    if (l.lastFix && f.t - l.lastFix.t < iv - 250) return;
    R.buf.push({ tripId: t.id, t: f.t, tDev: Date.now(), lat: f.lat, lon: f.lon, acc: f.acc ?? null, speed: f.speed ?? null, heading: f.heading ?? null, alt: f.alt ?? null });
    t.pointCount++;
    if (t.startLat == null) { t.startLat = f.lat; t.startLon = f.lon; }
    if (f.acc == null || f.acc <= 30) {
      if (!l.moved || T.dist(l.moved.lat, l.moved.lon, f.lat, f.lon) > 200) l.moved = { lat: f.lat, lon: f.lon, t: f.t };
      if (isNaN(l.prevLat)) { l.prevLat = f.lat; l.prevLon = f.lon; }
      else { const d = T.dist(l.prevLat, l.prevLon, f.lat, f.lon); if (d >= 3 || (f.speed > 1)) { t.distanceM += d; l.prevLat = f.lat; l.prevLon = f.lon; } }
    }
    l.lastFix = f;
    const dd = T.dist(f.lat, f.lon, t.destLat, t.destLon);
    l.distToDest = dd; if (isNaN(l.initialDist)) l.initialDist = dd;
    // Автостоп: три точки подряд внутри радиуса финиша, не раньше чем через минуту и после реального движения.
    const el = (f.t - t.startMs) / 1000, ok = f.acc == null || f.acc <= 50, moved = t.distanceM >= 300 || l.initialDist > l.radius * 3;
    if (ok && dd <= l.radius && el >= 60 && moved) { if (!l.arriveStreak) l.arrive = f; l.arriveStreak++; } else l.arriveStreak = 0;
    // Припарковались рядом, но не в радиусе (двор, парковка за углом): стоим 3 минуты в пределах 30 м
    // не дальше max(300 м, 2 радиуса) от финиша — тоже финиш, временем остановки.
    if (ok && el >= 60 && moved && dd <= Math.max(300, l.radius * 2)) {
      if (!l.still || T.dist(l.still.lat, l.still.lon, f.lat, f.lon) > 30) l.still = f;
      else if (f.t - l.still.t >= 180000 && l.arriveStreak < 3) { l.arrive = l.still; l.arriveStreak = 3; }
    } else l.still = null;
    if (R.buf.length >= 5) R.flush();
    if (l.arriveStreak >= 3) R.finish('arrived');
    else if (SCREEN === 'trip') updateTrip();
  },
  async flush() { const b = this.buf; this.buf = []; if (b.length) await DB.putMany('points', b); if (this.trip) await DB.put('trips', this.trip); },
  tick() {
    const t = this.trip, l = this.live; if (!t) return;
    const el = (clock.now() - t.startMs) / 1000;
    // 0.10: поездку никто не остановил (22 декабря «Музыкальная школа» шла 13 часов). Далеко за прогнозом спросим,
    // а через 3 часа или через полчаса после вопроса, если машина 30 минут не сдвинулась на 200 м, остановим сами.
    if (!t.demo) {
      const eta = Math.max(t.etaS || 0, (t.yandexMin || 0) * 60, 15 * 60), ask = Math.max(2 * eta, eta + 1800);
      const still = (clock.now() - (l.moved ? l.moved.t : t.startMs)) / 1000;
      if (el >= T.Learn.MAX_S || (el >= ask + 1800 && still >= 1800)) { this.finish('timeout'); return; }
      if (!l.asked && el >= ask) { l.asked = true; toast('Вы ещё в пути? Если уже приехали, закончите поездку'); try { navigator.vibrate && navigator.vibrate([200, 100, 200]); } catch (e) { } }
    }
    if (el - l.lastEta >= 60) {
      l.lastEta = el;
      l.remainingS = T.remaining(t.etaS, el, l.initialDist, l.distToDest);
      DB.put('eta', { tripId: t.id, t: clock.now(), elapsedS: Math.round(el), remainingS: l.remainingS, distM: isNaN(l.distToDest) ? null : Math.round(l.distToDest) });
    }
    if (SCREEN === 'trip') updateTrip();
  },
  async event(type) {
    const t = this.trip; if (!t) return false;
    const f = this.live.lastFix;
    await DB.put('events', { tripId: t.id, t: clock.now(), type, lat: f ? f.lat : null, lon: f ? f.lon : null });
    return true;
  },
  async addGap(fromT, sec) {
    const t = this.trip; if (!t) return;
    t.gapS = (t.gapS || 0) + sec;
    await DB.put('events', { tripId: t.id, t: fromT, type: 'gps_gap', lat: null, lon: null, durS: Math.round(sec) });
    await DB.put('trips', t);
  },
  async finish(reason) {
    const t = this.trip, l = this.live; if (!t) return;
    this.trip = null; clearInterval(this.timer); GPS.subs.delete(this.onFix);
    const end = reason === 'arrived' && l.arrive ? l.arrive : l.lastFix;
    t.endMs = reason === 'arrived' && l.arrive ? l.arrive.t : clock.now();
    t.endLat = end ? end.lat : null; t.endLon = end ? end.lon : null;
    t.status = 'done'; t.endReason = reason; t.valid = reason !== 'cancelled' && reason !== 'timeout';
    this.trip = t; await this.flush(); this.trip = null;
    store.set('active', 0);
    wakeLock(false);
    if (t.demo) { clock.normal(); GPS.drive = null; GPS.startDemo(); }
    go('summary-' + t.id, true);
    setTimeout(() => SYNC.run(), 1500);
    toast(reason === 'arrived' ? 'Вы на финише, поездка записана' : reason === 'cancelled' ? 'Поездка отменена' : reason === 'timeout' ? 'Поездку никто не остановил: закончили сами, в сравнение она не идёт' : 'Поездка закончена');
    try { navigator.vibrate && navigator.vibrate(200); } catch (e) { }
  }
};
document.addEventListener('visibilitychange', () => {
  if (!REC.trip) return;
  if (document.hidden) { REC.hiddenAt = clock.now(); REC.flush(); }
  else if (REC.hiddenAt) {
    const sec = (clock.now() - REC.hiddenAt) / 1000; const from = REC.hiddenAt; REC.hiddenAt = 0;
    if (sec > 15) REC.addGap(from, sec).then(() => toast('Запись стояла ' + F.minSec(sec) + ': экран был выключен'));
    wakeLock(true);
  }
});
let lock = null;
/** Экран не гаснет, пока идёт поездка (Screen Wake Lock: Safari на iOS 16.4+, Chrome на Android).
 *  Браузер снимает блокировку, когда вкладка скрыта; при возврате берём снова (visibilitychange выше). */
async function wakeLock(on) {
  try {
    if (on && 'wakeLock' in navigator && !document.hidden) {
      if (lock && !lock.released) { WAKE = true; return; }
      lock = await navigator.wakeLock.request('screen'); WAKE = true; WAKE_ERR = '';
      lock.addEventListener('release', () => { WAKE = false; if (REC.trip && !document.hidden) setTimeout(() => wakeLock(true), 1000); });
    } else if (!on && lock) { const l = lock; lock = null; WAKE = false; await l.release(); }
    else if (on && !('wakeLock' in navigator)) { WAKE = false; WAKE_ERR = 'none'; }
  } catch (e) { WAKE = false; WAKE_ERR = 'refused'; }
}
let WAKE = false, WAKE_ERR = '';

/* ---------- данные для экранов ---------- */
let ROUTES = [];
async function loadRoutes() {
  ROUTES = (await DB.all('routes')).sort((a, b) => a.id - b.id);
  // 0.5: радиус финиша по умолчанию 150 м вместо 60 (финиш у парковки бывал в 90–110 м). Старое значение 60 поднимаем один раз.
  if (!store.get('radius150', false)) {
    for (const r of ROUTES) if (r.radius === 60) { r.radius = 150; await DB.put('routes', r); }
    store.set('radius150', true);
  }
}
/** Демо-поездки считаются только в демо-режиме: в настоящем счёте, профиле и обучении их нет. */
const counted = t => GPS.demo() || !t.demo;
async function routeHistory(routeId) {
  const trips = (await DB.all('trips')).filter(t => t.routeId === routeId && t.status === 'done' && t.valid !== false && t.endMs && counted(t));
  const ev = await DB.all('events'), stop = new Set(ev.filter(e => e.type === 'stop').map(e => e.tripId));
  return trips.filter(t => !stop.has(t.id)).map(t => ({ startMs: t.startMs, durationS: T.durationS(t) }));
}

/* ---------- интерфейс: общие части ---------- */
const ICON = {
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  chev: '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.01"/></svg>',
  arrow: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  share: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v13M7 8l5-5 5 5M5 14v6h14v-6"/></svg>'
};
function header(title, sub, opts = {}) {
  const left = opts.back ? `<button class="icon" data-act="back" aria-label="Назад">${ICON.back}</button>` : '';
  const right = opts.right || '';
  return `<div class="top"><div class="back">${left}<div class="t"><h1>${esc(title)}</h1>${sub ? `<div class="small muted num">${sub}</div>` : ''}</div></div>${right}</div>`;
}
function toast(msg) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), 3200);
}
function sheet(html, bind) {
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('click', e => { if (e.target === bg) close(); });
  document.body.appendChild(bg);
  bind && bind(bg.firstChild, close);
  const f = bg.querySelector('button, input, textarea'); f && f.focus({ preventScroll: true });
  return close;
}
function confirmSheet(title, text, yes, fn, danger) {
  sheet(`<h2>${esc(title)}</h2><p class="muted">${esc(text)}</p><div class="btns"><button class="btn" data-x="no">Нет</button><button class="btn ${danger ? 'danger' : 'ink'}" data-x="yes">${esc(yes)}</button></div>`,
    (s, close) => { s.querySelector('[data-x=no]').onclick = close; s.querySelector('[data-x=yes]').onclick = () => { close(); fn(); }; });
}
function gpsLine() {
  const f = GPS.fresh();
  if (GPS.status === 'no') return `<span class="dot no"></span><span>${esc(GPS.err)}. <u>Как включить</u></span>`;
  if (!f) return '<span class="dot wait"></span><span>GPS: ищем спутники… (на улице быстрее)</span>';
  return `<span class="dot ok"></span><span>GPS: есть сигнал ±${Math.round(f.acc || 0)} м${GPS.demo() ? ' · демо' : ''}</span>`;
}
function gpsHelp() {
  sheet(`<h2>Как включить геолокацию на iPhone</h2>
    <p>1. «Настройки» → «Конфиденциальность и безопасность» → «Службы геолокации»: включены.</p>
    <p>2. Там же «Сайты Safari» → «При использовании приложения», и «Точная геопозиция» включена.</p>
    <p>3. Вернитесь сюда и нажмите «Попробовать снова». Safari спросит разрешение: «Разрешить».</p>
    <p class="muted small">Если вы открыли приложение внутри окна Claude, GPS там не работает: откройте ссылку в Safari или включите демо в настройках.</p>
    <div class="btns"><button class="btn" data-x="c">Закрыть</button><button class="btn ink" data-x="r">Попробовать снова</button></div>`,
    (s, close) => { s.querySelector('[data-x=c]').onclick = close; s.querySelector('[data-x=r]').onclick = () => { close(); GPS.restart(); }; });
}
function isStandalone() { return window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches; }
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ---------- навигация ---------- */
let SCREEN = '', maps = [];
function go(name, replace) { if (replace) history.replaceState(null, '', '#' + name); else location.hash = name; render(); }
window.addEventListener('hashchange', () => render());
function clearMaps() { for (const m of maps) m.destroy(); maps = []; }
function mountMap(sel, opts) { const m = new CityMapView($(sel), opts); maps.push(m); return m; }

async function render() {
  let h = location.hash.slice(1) || 'main';
  if (!AUTH.decided()) h = h.startsWith('auth') ? h : 'auth';
  else if (!store.get('consent', false)) h = 'consent';
  else if (REC.trip && !h.startsWith('summary')) h = 'trip';
  else if (!REC.trip && h === 'trip') h = 'main';
  clearMaps();
  SCREEN = h.split('-')[0];
  window.scrollTo(0, 0);
  const id = Number(h.split('-')[1]);
  if (SCREEN === 'auth') return screenAuth(h === 'auth-reg' ? 'reg' : 'login');
  if (SCREEN === 'consent') return screenConsent();
  if (SCREEN === 'route') return screenRoute(h === 'route-new' ? null : id);
  if (SCREEN === 'trip') return screenTrip();
  if (SCREEN === 'summary') return screenSummary(id);
  if (SCREEN === 'history') return screenHistory();
  if (SCREEN === 'settings') return screenSettings();
  if (SCREEN === 'score') return screenScore();
  if (SCREEN === 'points') return screenPoints();
  SCREEN = 'main'; return screenMain();
}
app.addEventListener('click', e => {
  const a = e.target.closest('[data-act]'); if (!a) return;
  const act = a.dataset.act;
  if (act === 'back') { history.length > 1 ? history.back() : go('main'); }
  else if (act === 'gps') { if (GPS.status === 'no') gpsHelp(); else if (!GPS.fresh()) toast('Ищем спутники. Выйдите на улицу или подождите'); }
  else if (ACTIONS[act]) ACTIONS[act](a, e);
});

/* ---------- 0.7: общий прогноз (сервер Swerv) ----------
   По коду приглашения телефон получает ключ устройства и после каждой поездки отправляет её на сервер.
   Общая модель (скорости участков по всем машинам) и табло точности скачиваются и без кода. */
/** Адрес сервера по умолчанию; пока пусто, его вписывают в настройках. */
const DEFAULT_SERVER = '';
const CONSENT_V = 'v3';
const SYNC = {
  busy: false, shared: null, sharedRaw: null, score: null, scoreAt: 0, lastError: null,
  url() { return (store.get('srv', '') || DEFAULT_SERVER).replace(/\/+$/, ''); },
  joined() { return !!store.get('srvToken', ''); },
  on() { return this.joined() && store.get('srvOn', true); },
  async call(method, path, body, auth) {
    const u = this.url(); if (!u) throw new Error('Нет адреса сервера');
    const h = { 'Content-Type': 'application/json' };
    if (auth) h.Authorization = 'Bearer ' + store.get('srvToken', '');
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(u + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal, cache: 'no-store' });
      let js = null; try { js = await r.json(); } catch (e) { }
      return { status: r.status, js, etag: r.headers.get('ETag') };
    } finally { clearTimeout(tm); }
  },
  /** Вход по коду приглашения (после согласия). Поездки, законченные раньше входа, остаются только на телефоне. */
  async join(url, invite) {
    store.set('srv', url.trim().replace(/\/+$/, ''));
    const r = await this.call('POST', '/v1/join', { invite, car_id: carId(), platform: 'web', app_version: VERSION, consent: CONSENT_V });
    if (r.status !== 201) throw new Error(r.js && r.js.message || 'Сервер ответил ' + r.status);
    store.set('srvToken', r.js.token); store.set('srvDevice', r.js.device_id); store.set('srvSince', Date.now()); store.set('srvOn', true);
    store.set('srvConsent', CONSENT_V);
    return r.js;
  },
  /** Поездки в очереди: настоящие, законченные после входа, не отменённые и ещё не отправленные. */
  async pending() {
    const since = store.get('srvSince', 0);
    return (await DB.all('trips')).filter(t => t.status === 'done' && !t.demo && t.carId !== 'DEMO' && t.valid !== false && t.endMs >= since && !t.sync && T.durationS(t) >= 60);
  },
  async payload(t) {
    const events = (await DB.byTrip('events', t.id)).sort((a, b) => a.t - b.t);
    const trip = Object.assign(T.tripJson(t, events), { start_ms: t.startMs, end_ms: t.endMs, app_version: VERSION, yandex_eta_s: t.yandexMin != null ? Math.round(t.yandexMin * 60) : null });
    delete trip.route_name; delete trip.route_id; // название маршрута («Дом», «Работа») на сервер не уходит
    // Первые и последние 200 м пути и 200 м вокруг финиша остаются на телефоне: так не видно дома и работы.
    const all = (await DB.byTrip('points', t.id)).sort((a, b) => a.t - b.t), f = all[0], l = all[all.length - 1], far = (p, q) => !q || T.dist(p.lat, p.lon, q.lat, q.lon) >= 200;
    const pts = all.filter(p => far(p, f) && far(p, l) && (t.destLat == null || far(p, { lat: t.destLat, lon: t.destLon }))).map(p => [p.t, p.lat, p.lon, p.speed ?? null, p.acc ?? null]);
    return { app_version: VERSION, trip, points: pts };
  },
  /** Отправить очередь. Ошибка сети — попробуем позже; отказ сервера (демо, мусор) — больше не пробуем. */
  async run() {
    if (this.busy || !this.on() || !navigator.onLine) return;
    this.busy = true;
    try {
      for (const t of await this.pending()) {
        let r;
        try { r = await this.call('POST', '/v1/trips', await this.payload(t), true); } catch (e) { this.lastError = 'нет связи с сервером'; break; }
        if (r.status === 401 || r.status === 403) { this.lastError = r.js && r.js.message || 'сервер не узнал телефон'; if (r.status === 401) AUTH.forget(); break; }
        if (r.status === 429 || r.status >= 500) { this.lastError = r.js && r.js.message || 'сервер занят'; break; }
        t.sync = r.status === 200 || r.status === 201 ? 'sent' : 'rejected:' + (r.js && r.js.error || r.status);
        if (r.js && r.js.points) { t.points = r.js.points; PTS.last = null; }
        t.syncAt = Date.now(); await DB.put('trips', t);
        this.lastError = null;
      }
    } finally { this.busy = false; }
    if (SCREEN === 'settings') showSync();
  },
  /** Общая модель: качается при изменении (ETag), хранится на телефоне, работает и без сети. */
  async loadModel(force) {
    if (!this.sharedRaw) { const c = await DB.kvGet('model'); if (c && c.json) { this.sharedRaw = c; this.shared = T.Learn.fromShared(c.json); } }
    if (!this.url() || !navigator.onLine) return this.shared;
    if (!force && Date.now() - store.get('modelAt', 0) < 3600000) return this.shared;
    try {
      const u = this.url() + '/v1/model', h = {};
      if (this.sharedRaw && this.sharedRaw.etag) h['If-None-Match'] = this.sharedRaw.etag;
      const r = await fetch(u, { headers: h, cache: 'no-store' });
      store.set('modelAt', Date.now());
      if (r.status === 200) {
        const json = await r.json(), m = T.Learn.fromShared(json);
        if (m) { this.sharedRaw = { etag: r.headers.get('ETag'), json }; this.shared = m; await DB.kvSet('model', this.sharedRaw); PLAN.model = null; OUR.key = null; }
      }
    } catch (e) { }
    return this.shared;
  },
  async loadScore() {
    if (!this.url()) return null;
    if (this.score && Date.now() - this.scoreAt < 120000) return this.score;
    try { const r = await this.call('GET', '/v1/score'); if (r.status === 200) { this.score = r.js; this.scoreAt = Date.now(); } } catch (e) { }
    return this.score;
  },
  /** Выйти: сервер удаляет устройство и все его поездки, телефон больше ничего не отправляет. */
  async leave() {
    const r = await this.call('DELETE', '/v1/me', null, true);
    if (r.status !== 200 && r.status !== 401) throw new Error(r.js && r.js.message || 'Сервер ответил ' + r.status);
    store.set('srvToken', ''); store.set('srvOn', false); store.set('account', null);
    for (const t of await DB.all('trips')) if (t.sync === 'sent') { t.sync = 'deleted'; await DB.put('trips', t); }
    return r.js ? r.js.deleted_trips || 0 : 0;
  }
};
window.addEventListener('online', () => { SYNC.run(); SYNC.loadModel(); });

const ACTIONS = {};

/* ---------- 0.8: аккаунт (номер телефона + пароль) ----------
   После входа или регистрации телефон хранит ключ устройства в localStorage и больше не просит входить:
   ключ действует, пока водитель сам не нажмёт «Выйти» (или полгода без связи с сервером).
   Без аккаунта приложение работает как раньше, поездки остаются на телефоне. */
const AUTH = {
  account() { return store.get('account', null); },
  /** Экран входа уже пройден: вошли, подключены кодом (0.7) или выбрали «Без входа». */
  decided() { return !!this.account() || SYNC.joined() || store.get('authSkip', false); },
  save(js) {
    store.set('srvToken', js.token); store.set('srvDevice', js.device_id); store.set('account', js.account);
    if (js.car_id) store.set('car', js.car_id);
    if (!store.get('srvSince', 0)) store.set('srvSince', Date.now());
    store.set('srvOn', true); store.set('srvConsent', CONSENT_V); store.set('authSkip', false);
    if (js.account) store.set('lastPhone', js.account.phone);
  },
  /** Сервер больше не узнаёт телефон (вышли на другом устройстве, удалили аккаунт, полгода без связи): снова покажем вход. */
  forget() { store.set('srvToken', ''); store.set('account', null); store.set('authSkip', false); },
  async post(path, body, auth) {
    const r = await SYNC.call('POST', path, body, auth);
    if (r.status < 200 || r.status >= 300) throw new Error(r.js && r.js.message || 'Сервер ответил ' + r.status);
    return r.js;
  },
  async register(f) {
    const js = await this.post('/v1/register', { name: f.name, phone: f.phone, password: f.password, invite: f.invite, consent: CONSENT_V, car_id: carId(), platform: 'web', app_version: VERSION,
      role: f.role, plate: f.role === 'driver' ? f.plate : undefined, ref_phone: f.ref || undefined }, SYNC.joined());
    this.save(js); return js;
  },
  async login(phone, password) {
    const js = await this.post('/v1/login', { phone, password, platform: 'web', app_version: VERSION }, SYNC.joined());
    this.save(js); return js;
  },
  /** Выйти на этом телефоне: ключ перестаёт действовать, поездки на сервере и на телефоне остаются. */
  async logout() {
    try { await SYNC.call('POST', '/v1/logout', null, true); } catch (e) { }
    store.set('srvToken', ''); store.set('account', null); store.set('authSkip', false);
  },
  async password(oldP, newP) { return this.post('/v1/password', { old_password: oldP, new_password: newP }, true); },
  async remove(password) {
    const js = await this.post('/v1/account/delete', { password }, true);
    store.set('srvToken', ''); store.set('account', null); store.set('srvOn', false);
    for (const t of await DB.all('trips')) if (t.sync === 'sent') { t.sync = 'deleted'; await DB.put('trips', t); }
    return js.deleted_trips || 0;
  },
  /** Обновить имя и номер с сервера (и узнать, не вышли ли мы). */
  async refresh() {
    if (!SYNC.joined() || !SYNC.url() || !navigator.onLine) return;
    try {
      const r = await SYNC.call('GET', '/v1/me', null, true);
      if (r.status === 200 && r.js.account) store.set('account', r.js.account);
      else if (r.status === 401) this.forget();
    } catch (e) { }
  }
};
const validUrl = u => /^(https:\/\/[^\s/]+|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(u);

/* ---------- экран: вход и регистрация ---------- */
function screenAuth(mode) {
  const reg = mode === 'reg', url = SYNC.url();
  app.innerHTML = `${header('Swerv', reg ? 'Регистрация' : 'Вход')}
  <div class="sec"><div class="seg" role="group" aria-label="Вход или регистрация"><button data-act="authmode" data-v="login" aria-pressed="${!reg}">Вход</button><button data-act="authmode" data-v="reg" aria-pressed="${reg}">Регистрация</button></div></div>
  <form id="authf" class="sec" novalidate style="display:flex;flex-direction:column;gap:14px">
    ${DEFAULT_SERVER ? '' : `<div class="field"><label for="asrv">Адрес сервера</label><input id="asrv" name="server" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false" placeholder="https://…" value="${esc(url)}"></div>`}
    ${reg ? `<div class="field"><span class="label" id="arolel">Кто вы</span><div class="seg" role="group" aria-labelledby="arolel" id="arole"><button type="button" data-role="driver" aria-pressed="false">Я таксист</button><button type="button" data-role="client" aria-pressed="false">Я клиент</button></div>
      <p class="small muted" id="arolenote">Таксист получает баллы за каждый км с включённым Swerv. Клиент получает баллы за поездки вместе с таксистом Swerv.</p></div>` : ''}
    ${reg ? `<div class="field"><label for="aname">Имя</label><input id="aname" name="name" autocomplete="name" placeholder="как к вам обращаться" maxlength="60"></div>` : ''}
    <div class="field"><label for="aphone">Номер телефона</label><input id="aphone" name="username" type="tel" inputmode="tel" autocomplete="username tel" placeholder="091 23 45 67" value="${esc(reg ? '' : store.get('lastPhone', ''))}"></div>
    <div class="field"><label for="apass">Пароль${reg ? ', не меньше 6 символов' : ''}</label><input id="apass" name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" minlength="6"></div>
    ${reg ? `<div id="adriver" hidden style="display:none;flex-direction:column;gap:14px"><div class="field"><label for="aplate">Номер машины</label><input id="aplate" name="plate" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="35 OS 123" maxlength="12"></div>
    <div class="field"><label for="aref">Кто вас позвал, если таксист Swerv (его номер телефона, можно пусто)</label><input id="aref" name="ref" type="tel" inputmode="tel" autocomplete="off" placeholder="091 23 45 67"></div></div>
    <div class="field"><label for="ainv">Код приглашения</label><input id="ainv" name="invite" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="например, J2ALTVFN"></div>
    <label class="check"><input type="checkbox" id="aagree"> <span>Согласен(на) отправлять мои поездки в общий прогноз Swerv</span></label>
    <button class="link" type="button" data-act="consentshow" style="align-self:flex-start;padding:0">Что отправляется и как удалить</button>` : ''}
    <p class="small" id="amsg" role="alert" style="color:var(--warn)"></p>
    <button class="go" id="ago" type="submit"><span>${reg ? 'Зарегистрироваться' : 'Войти'}</span>${ICON.arrow}</button>
  </form>
  ${reg ? '' : '<button class="link" data-act="forgot">Забыли пароль?</button>'}
  <div class="card sec"><p class="small muted">Войти нужно один раз: телефон запомнит вас, пока вы сами не нажмёте «Выйти» в Настройках.${navigator.standalone === false ? ' На iPhone открывайте Swerv со значка на экране «Домой», там вход хранится надёжнее, чем во вкладке Safari.' : ''}</p>
  <button class="btn" data-act="authskip" style="flex:none">Продолжить без входа</button>
  <p class="small muted">Без аккаунта приложение работает как раньше: поездки остаются только на этом телефоне. Войти можно позже в Настройках.</p></div>`;
  const msg = $('#amsg'), btn = $('#ago');
  let role = null;
  if (reg) $('#arole').onclick = e => {
    const b = e.target.closest('[data-role]'); if (!b) return;
    role = b.dataset.role;
    for (const x of $('#arole').children) x.setAttribute('aria-pressed', x === b);
    const dr = $('#adriver'); dr.hidden = role !== 'driver'; dr.style.display = role === 'driver' ? 'flex' : 'none';
  };
  $('#authf').onsubmit = async e => {
    e.preventDefault(); msg.textContent = '';
    const srvIn = $('#asrv'), srv = srvIn ? srvIn.value.trim().replace(/\/+$/, '') : url;
    if (!validUrl(srv)) { msg.textContent = 'Впишите адрес сервера, начиная с https://'; return; }
    const phone = $('#aphone').value.trim(), pass = $('#apass').value;
    if (!phone) { msg.textContent = 'Впишите номер телефона'; return; }
    if (pass.length < 6) { msg.textContent = 'Пароль: не меньше 6 символов'; return; }
    let f = null;
    if (reg) {
      f = { name: $('#aname').value.trim(), phone, password: pass, invite: $('#ainv').value.trim(), role, plate: $('#aplate').value.trim(), ref: $('#aref').value.trim() };
      if (f.name.length < 2) { msg.textContent = 'Впишите имя'; return; }
      if (!$('#aagree').checked) { msg.textContent = 'Нужно согласие на отправку поездок'; return; }
      if (!role) { msg.textContent = 'Выберите: таксист или клиент'; return; }
      if (role === 'driver' && f.plate.replace(/[\s-]/g, '').length < 5) { msg.textContent = 'Впишите номер машины, например 35 OS 123'; return; }
    }
    if (srvIn) { store.set('srv', srv); store.set('modelAt', 0); }
    btn.disabled = true;
    try {
      const js = reg ? await AUTH.register(f) : await AUTH.login(phone, pass);
      toast((reg ? 'Готово, ' : 'С возвращением, ') + js.account.name);
      SYNC.loadModel(true); SYNC.run();
      go('main', true);
    } catch (err) { msg.textContent = err.name === 'AbortError' ? 'Сервер не отвечает' : /fetch|network|load/i.test(err.message) ? 'Нет связи с сервером' : err.message; btn.disabled = false; }
  };
}
ACTIONS.authmode = a => go(a.dataset.v === 'reg' ? 'auth-reg' : 'auth', true);
ACTIONS.authskip = () => { store.set('authSkip', true); go('main', true); };
ACTIONS.forgot = () => sheet(`<h2>Забыли пароль?</h2><p class="muted">Напишите тому, кто дал вам код приглашения. Он выдаст временный пароль, а потом его можно сменить в Настройках.</p><button class="btn" data-close>Понятно</button>`, (r, close) => { $('[data-close]', r).onclick = close; });
ACTIONS.authopen = () => { store.set('authSkip', false); go('auth'); };
ACTIONS.logout = () => confirmSheet('Выйти из аккаунта?', 'Телефон перестанет отправлять поездки. Поездки на сервере и на этом телефоне останутся, войти можно снова в любой момент.', 'Выйти', async () => { await AUTH.logout(); toast('Вы вышли'); showSync(); });
ACTIONS.passchange = () => sheet(`<h2>Сменить пароль</h2>
  <form id="pcf" style="display:flex;flex-direction:column;gap:12px"><input type="text" name="username" autocomplete="username" value="${esc((AUTH.account() || {}).phone || '')}" hidden>
  <div class="field"><label for="pco">Старый пароль</label><input id="pco" type="password" autocomplete="current-password"></div>
  <div class="field"><label for="pcn">Новый пароль, не меньше 6 символов</label><input id="pcn" type="password" autocomplete="new-password"></div>
  <p class="small" id="pcm" style="color:var(--warn)"></p>
  <div class="btns"><button class="btn" type="button" data-close>Отмена</button><button class="btn ink" type="submit">Сменить</button></div></form>`, (r, close) => {
  $('[data-close]', r).onclick = close;
  $('#pcf', r).onsubmit = async e => {
    e.preventDefault();
    if ($('#pcn', r).value.length < 6) { $('#pcm', r).textContent = 'Новый пароль: не меньше 6 символов'; return; }
    try { await AUTH.password($('#pco', r).value, $('#pcn', r).value); close(); toast('Пароль сменён'); } catch (err) { $('#pcm', r).textContent = err.message; }
  };
});
ACTIONS.accdelete = () => sheet(`<h2>Удалить аккаунт?</h2><p class="muted">Сервер удалит аккаунт и все поездки со всех ваших телефонов. Из общего прогноза они уйдут в течение нескольких минут. На этом телефоне поездки останутся. Отменить нельзя.</p>
  <form id="adf" style="display:flex;flex-direction:column;gap:12px"><div class="field"><label for="adp">Пароль</label><input id="adp" type="password" autocomplete="current-password"></div>
  <p class="small" id="adm" style="color:var(--warn)"></p>
  <div class="btns"><button class="btn" type="button" data-close>Нет</button><button class="btn danger" type="submit">Удалить</button></div></form>`, (r, close) => {
  $('[data-close]', r).onclick = close;
  $('#adf', r).onsubmit = async e => {
    e.preventDefault();
    try { const n = await AUTH.remove($('#adp', r).value); close(); toast('Аккаунт удалён, поездок с сервера: ' + n); showSync(); } catch (err) { $('#adm', r).textContent = err.message; }
  };
});


/* ---------- экран: согласие ---------- */
function screenConsent() {
  app.innerHTML = `${header('Тест пробок · Ереван', 'Перед первой поездкой')}
  <div class="sec"><div class="label">Что записывает приложение</div>
  <p>Во время поездки, которую вы начали сами, приложение записывает GPS-трек: координаты, скорость, курс, точность и время. Ещё оно сохраняет время в пути по Яндексу, которое вы вводите, и ваши отметки в пути (авария, перекрытие, остановка).</p>
  <p>Вне поездок ничего не записывается. Данные хранятся только на этом телефоне, пока вы сами не выгрузите их кнопкой «Экспорт».</p>
  <p>Поездки уходят в общий прогноз Swerv, только если вы вошли в аккаунт и согласились на это при регистрации. Без входа всё остаётся на телефоне.</p></div>
  <div class="card sec"><div class="label">Номер машины в данных</div><div class="num" style="font-family:var(--display);font-size:22px;font-weight:600">${esc(carId())}</div><p class="small muted">Стоит вместо вашего имени.</p></div>
  <label class="check"><input type="checkbox" id="agree"> Я согласен(на) на запись моих тестовых поездок</label>
  <button class="go" id="cgo" disabled><span>Продолжить</span>${ICON.arrow}</button>`;
  $('#agree').onchange = e => { $('#cgo').disabled = !e.target.checked; };
  $('#cgo').onclick = async () => {
    store.set('consent', true); GPS.start();
    let framed = false; try { framed = window.top !== window; } catch (e) { framed = true; }
    if (framed && !(await DB.all('routes')).length) await waitCity().then(makeSample).catch(() => { });
    go('main', true);
  };
}

/* ---------- варианты дороги, как в навигаторе (router.js) ---------- */
const PLAN = { list: null, sel: 0, routeId: null, key: null, busy: false };
/** Скорости своих поездок в то же время суток (час пик или нет): медленные места на карте и в выборе пути. */
/** Модель участков улиц по всем своим поездкам (learn.js); пересобирается, когда появляются новые поездки. */
async function learnedModel() {
  const trips = (await DB.all('trips')).filter(t => t.status === 'done' && t.valid !== false && t.endMs && counted(t));
  const sh = GPS.demo() ? null : SYNC.shared;
  const key = GPS.demo() + '|' + trips.length + '|' + (trips.length ? Math.max(...trips.map(t => t.endMs)) : 0) + '|' + extraHolidays().join(',') + '|' + (sh ? sh.id : '');
  if (PLAN.model && PLAN.modelKey === key) return PLAN.model;
  const list = [];
  // 0.10: поездки дольше 3 часов не учат и улицы; паузы записи (gapS) не учат поправку.
  for (const t of trips) if (T.durationS(t) <= T.Learn.MAX_S && t.endReason !== 'timeout') list.push({ startMs: t.startMs, durationS: T.durationS(t), destLat: t.destLat, destLon: t.destLon, model: t.model || null, weather: t.weather || null, gapS: t.gapS || 0, endReason: t.endReason, points: await DB.byTrip('points', t.id) });
  // Своя модель, поверх неё общая с сервера (если есть); без общей остаётся своя.
  PLAN.local = T.Learn.build(list, extraHolidays());
  PLAN.model = T.Learn.merge(PLAN.local, sh); PLAN.modelKey = key;
  return PLAN.model;
}
const extraHolidays = () => store.get('holidays', []);
/** Скорости своих поездок на момент ms ложатся на граф улиц (пересчёт только при смене часа, типа дня или модели). */
async function routerAt(ms) {
  const rt = T.Router.build(window.CITY), fn = T.Learn.speedFn(await learnedModel(), ms, extraHolidays());
  if (rt.gridRef !== fn.key) { T.Router.applySpeeds(rt, fn); rt.gridRef = fn.key; }
  return rt;
}
/** Погода на старте (Open-Meteo), не чаще раза в 15 минут. */
const WEATHER = { at: 0, v: null };
async function weatherNow(lat, lon) {
  if (GPS.demo()) return null;
  if (Date.now() - WEATHER.at < 900000) return WEATHER.v;
  WEATHER.at = Date.now(); WEATHER.v = await T.Learn.weather(lat, lon);
  return WEATHER.v;
}
/** Наш прогноз: участки улиц со своими скоростями на это время, поправка на ошибки и условия, вместе с профилем маршрута. */
const OUR = { key: null, v: null };
async function ourEstimate(r, f, ms) {
  const prof = T.estimate(await routeHistory(r.id), ms, f ? T.dist(f.lat, f.lon, r.lat, r.lon) : NaN);
  if (!f || !T.cityCovers(f.lat, f.lon) || !T.cityCovers(r.lat, r.lon)) return prof;
  if (!window.CITY && !window.CITY_ERR) { try { await waitCity(); } catch (e) { } }
  if (!window.CITY) return prof;
  const m = await learnedModel(), w = await weatherNow(f.lat, f.lon);
  const key = r.id + '|' + T.Learn.cell(f.lat, f.lon) + '|' + T.Learn.speedFn(m, ms, extraHolidays()).key + '|' + (w ? w.cls : '') + '|' + (prof ? prof.n + ':' + prof.etaS : '');
  if (OUR.key === key) return OUR.v;
  await routerAt(ms);
  const v = T.Router.variants(window.CITY, f.lat, f.lon, r.lat, r.lon, { only: 'fast' });
  let est = prof;
  if (v && v.length) {
    const seg = T.Learn.estimate(m, v[0], v[0].learned, ms, w, extraHolidays());
    est = T.Learn.blend(seg, prof && prof.n >= 3 ? prof : null);
    est.weather = w;
  }
  OUR.key = key; OUR.v = est;
  return est;
}
async function routeVariants(a, b, c, d) {
  // Улицы Армении грузятся отдельно: дождёмся их, иначе первый расчёт уйдёт в OSRM.
  if (!window.CITY && !window.CITY_ERR && T.cityCovers(a, b) && T.cityCovers(c, d)) { try { await waitCity(); } catch (e) { } }
  if (window.CITY && T.cityCovers(a, b) && T.cityCovers(c, d)) {
    await routerAt(clock.now());
    const list = T.Router.variants(window.CITY, a, b, c, d);
    if (list && list.length) { const v = T.Router.vias(window.CITY, list); list.forEach((x, i) => { x.via = v[i]; }); return list; }
  }
  // Вне Армении (или далеко от дорог) встроенных улиц нет: онлайн-маршрутизатор OSRM с альтернативами.
  try {
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 7000);
    const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${b},${a};${d},${c}?overview=full&geometries=geojson&alternatives=3`, { signal: ctl.signal });
    const js = await res.json(), rs = (js.routes || []).slice(0, 3);
    const list = rs.map((rt, i) => ({ kind: i ? 'alt' : 'fast', label: i ? 'Другой путь' + (rs.length > 2 ? ' ' + i : '') : 'Быстрый',
      meters: rt.distance, secs: rt.duration, line: rt.geometry.coordinates.flatMap(p => [p[1], p[0]]), levels: null, online: true }));
    if (list.length) return list;
  } catch (e) { }
  return null;
}
async function buildPlans(from, tLat, tLon) {
  const want = PLAN.list && PLAN.list[PLAN.sel] ? PLAN.list[PLAN.sel].kind : 'fast';
  PLAN.busy = true;
  let list = null;
  try { list = await new Promise(res => setTimeout(() => routeVariants(from.lat, from.lon, tLat, tLon).then(res, () => res(null)), 30)); }
  finally { PLAN.busy = false; }
  PLAN.list = list; PLAN.from = from; PLAN.to = [tLat, tLon];
  PLAN.sel = list ? Math.max(0, list.findIndex(v => v.kind === want)) : 0;
  drawPlans(true);
}
function drawPlans(fit) {
  const m = PLAN.map, box = PLAN.box, list = PLAN.list; if (!m || !box || !box.isConnected) return;
  if (!list) {
    m.routes = []; box.innerHTML = '';
    if (PLAN.note) PLAN.note.textContent = 'Дорогу не построили: старт или финиш вне Армении или далеко от дорог, а интернета нет.';
    m.draw(); return;
  }
  const an = T.Router.anchors(list);
  m.routes = list.map((v, i) => ({ line: v.line, levels: v.levels, selected: i === PLAN.sel, tag: F.minutes(v.secs), anchor: list.length > 1 ? an[i] : null }));
  m.markers = [{ kind: 'start', lat: PLAN.from.lat, lon: PLAN.from.lon }, { kind: 'finish', lat: PLAN.to[0], lon: PLAN.to[1] }];
  if (fit) m.fit(list.flatMap(v => v.line), 34); else m.draw();
  const fast = Math.min(...list.map(v => v.secs));
  box.innerHTML = list.map((v, i) => `<button class="row" role="radio" aria-checked="${i === PLAN.sel}" data-act="plan" data-i="${i}"><span class="radio"></span><span class="grow"><span class="t1">${esc(v.label)} · <span class="num">${F.minutes(v.secs)}</span></span><span class="t2 num">${F.km(v.meters)}${v.via ? ' · через ' + esc(v.via.replace(/^трасса /, 'трассу ')) : ''}${v.secs - fast >= 60 ? ' · +' + Math.round((v.secs - fast) / 60) + ' мин' : ''}</span></span></button>`).join('');
  const sel = list[PLAN.sel], jams = sel.levels && sel.levels.some(x => x > 0);
  if (PLAN.note) PLAN.note.textContent = (sel.online ? 'Посчитано онлайн-маршрутизатором OSRM, без пробок.'
    : 'Время по карте: скорость улиц, повороты, светофоры' + (jams ? ' и медленные места по вашим поездкам в это время суток (цветом на линии).' : '. С вашими поездками добавятся медленные места.'))
    + (list.length > 1 ? ' Нажмите на линию или строку, чтобы выбрать.' : '');
}
function pickPlan(i) {
  if (!PLAN.list || !PLAN.list[i]) return;
  PLAN.sel = i; drawPlans(false);
}
ACTIONS.plan = a => pickPlan(Number(a.dataset.i));
/** Главный экран: варианты от текущей точки до выбранного финиша; пересчёт, если отъехали на 150 м. */
async function updatePlans(force) {
  if (SCREEN !== 'main' || !PLAN.map || PLAN.busy || !PLAN.box || !PLAN.box.isConnected) return;
  const r = ROUTES.find(x => x.id === MAIN.sel);
  const f = GPS.fresh() || (GPS.demo() ? { lat: DEMO_START[0], lon: DEMO_START[1] } : null);
  if (!r) { PLAN.list = null; PLAN.box.innerHTML = ''; PLAN.note.textContent = 'Выберите маршрут, и здесь появятся варианты дороги.'; PLAN.map.routes = []; PLAN.map.draw(); return; }
  if (!f) { PLAN.note.textContent = 'Варианты дороги появятся, когда будет GPS.'; PLAN.map.markers = [{ kind: 'finish', lat: r.lat, lon: r.lon }]; PLAN.map.setCenter(r.lat, r.lon, 15); return; }
  if (!force && PLAN.routeId === r.id && PLAN.from && T.dist(PLAN.from.lat, PLAN.from.lon, f.lat, f.lon) < 150) return;
  if (T.dist(f.lat, f.lon, r.lat, r.lon) < Math.max(80, r.radius)) { PLAN.list = null; PLAN.routeId = r.id; PLAN.from = f; PLAN.box.innerHTML = ''; PLAN.note.textContent = 'Вы уже у финиша этого маршрута.'; PLAN.map.routes = []; PLAN.map.markers = [{ kind: 'finish', lat: r.lat, lon: r.lon, radius: r.radius }]; PLAN.map.setCenter(r.lat, r.lon, 16); return; }
  if (PLAN.routeId !== r.id) PLAN.list = null;
  PLAN.routeId = r.id;
  if (!PLAN.list) PLAN.note.textContent = 'Строим варианты дороги…';
  await buildPlans({ lat: f.lat, lon: f.lon }, r.lat, r.lon);
}

/* ---------- экран: главный ---------- */
async function screenMain() {
  await loadRoutes();
  let sel = store.get('route', 0);
  if (!ROUTES.some(r => r.id === sel)) sel = ROUTES.length ? ROUTES[0].id : 0;
  const trips = (await DB.all('trips')).filter(t => t.status === 'done' && counted(t));
  const counts = {}; for (const t of trips) counts[t.routeId] = (counts[t.routeId] || 0) + 1;
  const sc = T.score(trips.filter(t => t.valid !== false).map(t => ({ factS: T.durationS(t), ourS: t.etaS, ourP90S: t.p90S, yandexS: t.yandexMin != null ? t.yandexMin * 60 : null })));
  const installHint = isIOS && !isStandalone() && !store.get('hideInstall', false);
  app.innerHTML = `${header('Тест пробок', esc(GPS.demo() ? 'ДЕМО · GPS-имитация' : carId()) + ' · GPS раз в ' + store.get('interval', 1) + ' с', { right: `<button class="icon" data-act="settings" aria-label="Настройки">${ICON.gear}</button>` })}
  <button class="gps" data-act="gps" id="gps">${gpsLine()}</button>
  ${installHint ? `<div class="note">${ICON.share}<div><b>Поставьте на экран «Домой».</b> В Safari нажмите «Поделиться», затем «На экран „Домой“». Так приложение открывается на весь экран и работает без интернета. <button class="link" data-act="hideinstall" style="padding:0;min-height:0">Скрыть</button></div></div>` : ''}
  <div class="sec"><div class="label">1 · Маршрут</div>
    ${ROUTES.length ? `<div class="rows" role="radiogroup" aria-label="Маршрут">${ROUTES.map(r => `<button class="row" role="radio" aria-checked="${r.id === sel}" data-act="pick" data-id="${r.id}"><span class="radio"></span><span class="grow"><span class="t1">${esc(r.name)}</span><span class="t2 num" data-dist="${r.id}">${counts[r.id] ? counts[r.id] + ' ' + plural(counts[r.id], 'поездка', 'поездки', 'поездок') : 'поездок пока нет'}</span></span></button>`).join('')}</div>`
      : '<p class="muted">Добавьте 5–8 тестовых маршрутов. Финиш можно найти по адресу, нажать на карте, взять из текущей точки, стоя на месте, или вставить координаты из Яндекс Карт.</p>'}
    <div class="btns"><button class="btn" data-act="addroute">Добавить</button><button class="btn" data-act="editroute" ${sel ? '' : 'disabled'}>Изменить</button><button class="btn" data-act="exchange">Обмен</button></div>
  </div>
  <div class="sec"><div class="label">Как ехать</div>
    <div class="map" id="pmap" style="height:270px"></div>
    <div class="rows" id="plans" role="radiogroup" aria-label="Вариант дороги"></div>
    <p class="small muted" id="plannote"></p>
  </div>
  <div class="sec"><div class="label">2 · Прогнозы на старте</div>
    <div id="eta"></div>
    <div class="field"><label for="ya">Яндекс Навигатор показывает</label><div class="suffix"><input id="ya" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="например, 14"><span>мин</span></div></div>
    <p class="small muted" id="yanote">${store.get('yaKey', '') ? 'Время Яндекса подставится само, когда будет GPS. Его можно исправить вручную.' : 'Откройте Яндекс Навигатор с тем же финишем и впишите его время прямо перед выездом. Или введите ключ Яндекса в настройках, и время будет подставляться само.'}</p>
  </div>
  <div class="sec"><button class="go" data-act="start" ${sel ? '' : 'disabled'}><span>Начать поездку</span>${ICON.arrow}</button>
  <p class="small muted">Нажмите в момент выезда. Поездка закончится сама в радиусе финиша. Экран должен оставаться включённым, а приложение открытым: так Safari продолжает писать GPS.</p></div>
  <div class="rows">${AUTH.account() ? `<button class="row" data-act="points"><span class="grow"><span class="t1">Баллы${PTS.last ? ': <span class="num">' + nf(PTS.last.balance) + '</span>' : ''}</span><span class="t2">${AUTH.account().role === 'client' ? 'За поездки с таксистами Swerv' : 'За километры с Swerv · рейтинг таксистов'}</span></span>${ICON.chev}</button>` : ''}<button class="row" data-act="score"><span class="grow"><span class="t1">Табло точности</span><span class="t2">Swerv против Яндекса${SYNC.url() ? ': мои поездки и все машины' : ' по моим поездкам'}</span></span>${ICON.chev}</button><button class="row" data-act="history"><span class="grow"><span class="t1">История и экспорт</span><span class="t2 num">${sc ? 'Средняя ошибка: наш ' + F.dec1(sc.maeOur) + ' мин · Яндекс ' + F.dec1(sc.maeYa) + ' мин · ' + sc.n + ' ' + plural(sc.n, 'поездка', 'поездки', 'поездок') : trips.length + ' ' + plural(trips.length, 'поездка', 'поездки', 'поездок') + ' записано'}</span></span>${ICON.chev}</button></div>
  <p class="foot">${SYNC.on() ? 'Поездки отправляются в общий прогноз' : 'Данные хранятся только на этом телефоне'} · версия ${VERSION}</p>`;
  const ya = $('#ya'); ya.value = store.get('ya', '') || '';
  ya.oninput = () => { store.set('ya', ya.value.replace(/\D/g, '')); YA.typed = true; };
  YA.typed = !!ya.value; YA.key = null;
  MAIN.sel = sel; updateMainEta();
  PLAN.map = mountMap('#pmap', { label: 'Варианты дороги до финиша', onRoute: i => pickPlan(i) });
  PLAN.box = $('#plans'); PLAN.note = $('#plannote'); PLAN.key = null;
  updatePlans(true);
}
const MAIN = { sel: 0 };
function plural(n, a, b, c) { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 10 || h >= 20) ? b : c; }
async function updateMainEta() {
  if (SCREEN !== 'main') return;
  const el = $('#eta'); if (!el) return;
  const r = ROUTES.find(x => x.id === MAIN.sel);
  const g = $('#gps'); if (g) g.innerHTML = gpsLine();
  const f = GPS.fresh();
  for (const x of ROUTES) { const d = document.querySelector(`[data-dist="${x.id}"]`); if (d && f) { const base = d.dataset.base || d.textContent; d.dataset.base = base; d.textContent = 'финиш ' + distWords(T.dist(f.lat, f.lon, x.lat, x.lon)) + ' по прямой · ' + base; } }
  if (!r) { el.innerHTML = '<p class="muted">Наш прогноз появится, когда выберете маршрут.</p>'; return; }
  autoYandex(r, f);
  let est = null;
  try { est = await ourEstimate(r, f, clock.now()); } catch (e) { est = T.estimate(await routeHistory(r.id), clock.now(), f ? T.dist(f.lat, f.lon, r.lat, r.lon) : NaN); }
  if (SCREEN !== 'main' || MAIN.sel !== r.id) return;
  if (!est) { el.innerHTML = '<div class="label">Наш прогноз</div><p class="muted">Нужен GPS или хотя бы 3 поездки по маршруту.</p>'; return; }
  const arr = clock.now() + est.etaS * 1000, late = clock.now() + est.p90S * 1000;
  const lo = Math.max(0, est.etaS - (est.p90S - est.etaS)), span = Math.max(1, est.p90S * 1.15);
  el.innerHTML = `<div class="eta"><div><div class="label">Наш прогноз</div><div class="v num">${Math.round(est.etaS / 60)}<small> мин</small></div></div><div class="r"><span class="small muted">не дольше</span><b class="num">${Math.round(est.p90S / 60)} мин</b></div></div>
    <div class="band" aria-hidden="true"><i style="left:${lo / span * 100}%;width:${(est.p90S - lo) / span * 100}%"></i><b style="left:calc(${est.etaS / span * 100}% - 2px)"></b></div>
    <p class="small muted num">Приедете около ${F.clock(arr)}, не позже ${F.clock(late)} · ${esc(est.method)}${est.weather ? ' · погода: ' + esc(T.Learn.WEATHER_LABEL[est.weather.cls]) : ''}</p>`;
}
const distWords = m => m < 1000 ? Math.round(m / 10) * 10 + ' м' : F.km(m);
GPS.subs.add(() => { if (SCREEN === 'main') { updateMainEta(); updatePlans(false); } if (SCREEN === 'route') ROUTE_ED.gps && ROUTE_ED.gps(); });
ACTIONS.pick = a => { MAIN.sel = Number(a.dataset.id); store.set('route', MAIN.sel); document.querySelectorAll('[data-act=pick]').forEach(b => b.setAttribute('aria-checked', b === a)); updateMainEta(); updatePlans(true); };
ACTIONS.settings = () => go('settings');
/** Время Яндекса по API: подставляется в поле, если его не вписали руками; обновляется раз в 2 минуты или при отъезде на 300 м. */
const YA = { at: 0, min: null, routeId: null, from: null, busy: false, typed: false, key: null };
async function autoYandex(r, f, force) {
  const key = store.get('yaKey', ''); const box = $('#ya'), note = $('#yanote');
  if (!box || !note || YA.busy) return;
  if (!key) return;
  if (GPS.demo()) { note.textContent = 'Демо-режим: время Яндекса не спрашиваем. Выключите демо в Настройках, чтобы оно подставлялось само.'; return; }
  if (!f) { note.textContent = 'Время Яндекса подставится само, как только будет GPS (сейчас ' + (GPS.err || 'ищем спутники') + ').'; return; }
  if (!force && YA.typed && box.value && box.value !== String(YA.min)) return;
  if (!force && YA.routeId === r.id && YA.from && Date.now() - YA.at < 120000 && T.dist(YA.from.lat, YA.from.lon, f.lat, f.lon) < 300) return;
  YA.busy = true; note.textContent = 'Спрашиваем время у Яндекса…';
  const res = await T.Learn.yandex(key, f.lat, f.lon, r.lat, r.lon, store.get('yaApi', null));
  YA.busy = false; YA.at = Date.now(); YA.routeId = r.id; YA.from = { lat: f.lat, lon: f.lon };
  if (SCREEN !== 'main' || MAIN.sel !== r.id) return;
  const n = $('#yanote'), b = $('#ya'); if (!n || !b) return;
  if (res.min != null) {
    store.set('yaApi', res.api); YA.min = res.min;
    if (force || !YA.typed || !b.value || b.value === String(YA.min)) { b.value = res.min; YA.typed = false; }
    n.innerHTML = 'Время Яндекса подставлено само в ' + F.clock(Date.now()) + (res.traffic === 'realtime' ? ', с пробками сейчас' : '') + '. Его можно исправить вручную. <button class="link" data-act="yanow" style="padding:0;min-height:0">Обновить</button>';
  } else {
    n.innerHTML = '<span style="color:var(--bad)">Время Яндекса не подставилось: ' + esc(res.error) + '.</span> Впишите его вручную из Навигатора. <button class="link" data-act="yanow" style="padding:0;min-height:0">Спросить ещё раз</button>';
  }
}
ACTIONS.yanow = () => { const r = ROUTES.find(x => x.id === MAIN.sel); if (r) autoYandex(r, GPS.fresh(), true); };
ACTIONS.history = () => go('history');
ACTIONS.addroute = () => go('route-new');
ACTIONS.editroute = () => MAIN.sel && go('route-' + MAIN.sel);
ACTIONS.hideinstall = a => { store.set('hideInstall', true); a.closest('.note').remove(); };
ACTIONS.start = async () => {
  const r = ROUTES.find(x => x.id === MAIN.sel); if (!r) { toast('Сначала выберите маршрут'); return; }
  const yv = ($('#ya').value || '').replace(/\D/g, ''), ya = yv ? Number(yv) : null;
  const plan = PLAN.routeId === r.id && PLAN.list ? PLAN.list[PLAN.sel] : null;
  const auto = YA.min != null && ya === YA.min && YA.routeId === r.id && Date.now() - YA.at < 300000;
  const doStart = async () => { store.set('ya', ''); await REC.start(r, ya, plan, auto ? 'api' : null); go('trip', true); };
  if (ya == null) confirmSheet('Без времени Яндекса?', 'Эта поездка не попадёт в сравнение с Яндексом. Обычно время из Навигатора вписывают перед выездом.', 'Начать без него', doStart);
  else if (ya < 1 || ya > 300) toast('Впишите минуты из Яндекса, от 1 до 300');
  else if (!GPS.fresh() && !GPS.demo()) confirmSheet('GPS ещё ищет спутники', 'Можно начать: старт запишется сейчас, а трек начнётся с первой точки.', 'Начать', doStart);
  else doStart();
};
ACTIONS.exchange = () => {
  sheet(`<h2>Обмен маршрутами</h2><p class="muted">Чтобы на всех машинах были одинаковые маршруты. Формат тот же, что в Android-версии: «название;широта;долгота;радиус».</p>
  <button class="btn ink" data-x="copy">Скопировать мои маршруты</button>
  <div class="field"><label for="imp">Или вставьте сюда текст с маршрутами</label><textarea id="imp" placeholder="Площадь Республики → Каскад;40.1912;44.5154;150"></textarea></div>
  <button class="btn" data-x="add">Добавить из текста</button>`, (s, close) => {
    s.querySelector('[data-x=copy]').onclick = async () => {
      if (!ROUTES.length) { toast('Маршрутов пока нет'); return; }
      const text = ROUTES.map(r => r.name.replace(/;/g, ',') + ';' + r.lat + ';' + r.lon + ';' + r.radius).join('\n');
      try { await navigator.clipboard.writeText(text); toast('Скопировано: ' + ROUTES.length + '. Отправьте текст на другие телефоны.'); }
      catch (e) { s.querySelector('#imp').value = text; toast('Не удалось скопировать: выделите текст в поле и скопируйте'); }
    };
    s.querySelector('[data-x=add]').onclick = async () => {
      const have = new Set(ROUTES.map(r => r.name.toLowerCase())); let added = 0;
      for (const line of s.querySelector('#imp').value.split(/\r?\n/)) {
        const p = line.split(';'); if (p.length < 3) continue;
        const name = p[0].trim(), lat = parseFloat(p[1]), lon = parseFloat(p[2]), rad0 = parseInt(p[3]) || 150, rad = rad0 === 60 ? 150 : rad0;
        if (!name || !isFinite(lat) || !isFinite(lon) || have.has(name.toLowerCase())) continue;
        await DB.put('routes', { name, lat, lon, radius: rad }); have.add(name.toLowerCase()); added++;
      }
      close(); toast(added ? 'Добавлено маршрутов: ' + added : 'Нет новых маршрутов в формате «название;широта;долгота;радиус»'); render();
    };
  });
};

/* ---------- экран: маршрут ---------- */
const ROUTE_ED = {};
async function screenRoute(id) {
  await loadRoutes();
  const r = id ? ROUTES.find(x => x.id === id) : null;
  if (id && !r) return go('main', true);
  app.innerHTML = `${header(r ? 'Маршрут' : 'Новый маршрут', '', { back: true })}
  <div class="field"><label for="rn">Название</label><input id="rn" placeholder="Например: Площадь Республики → Каскад" value="${esc(r ? r.name : '')}"></div>
  <div class="sec"><div class="label">Финиш</div>
    <div class="inrow"><input id="q" placeholder="Улица или место: Абовяна 12" enterkeyhint="search"><button class="btn ink" data-act="search" style="flex:none">Найти</button></div>
    <div class="results" id="res"></div>
    <div class="map" id="rmap" style="height:320px"></div>
    <p class="small muted">Найдите адрес или нажмите на карте в точке финиша.</p>
    <div class="field"><label for="rc">Широта, долгота</label><input id="rc" placeholder="40.17720, 44.51260" inputmode="decimal" value="${r ? r.lat.toFixed(5) + ', ' + r.lon.toFixed(5) : ''}"></div>
    <div class="btns"><button class="btn" data-act="here">Я на финише</button><button class="btn" data-act="road">Показать дорогу отсюда</button></div>
    <button class="gps" data-act="gps" id="rgps">${gpsLine()}</button>
    <p class="small muted" id="roadtxt"></p>
    <div class="rows" id="roadplans" role="radiogroup" aria-label="Вариант дороги"></div>
  </div>
  <div class="field"><label for="rr">Радиус финиша, м</label><input id="rr" inputmode="numeric" value="${r ? r.radius : 150}"></div>
  <p class="small muted">Поездка закончится сама, когда машина 3 раза подряд окажется ближе этого расстояния к финишу или простоит 3 минуты рядом с ним (до двух радиусов, не меньше 300 м).</p>
  <button class="go" data-act="saveroute"><span>Сохранить</span>${ICON.arrow}</button>
  ${r ? '<button class="btn danger" data-act="delroute">Удалить маршрут</button>' : ''}`;
  ROUTE_ED.id = id;
  const map = mountMap('#rmap', { label: 'Карта для выбора финиша', onRoute: i => pickPlan(i), onTap: (la, lo) => { $('#rc').value = la.toFixed(5) + ', ' + lo.toFixed(5); refresh(false); } });
  ROUTE_ED.map = map;
  const refresh = center => {
    const p = T.parseLatLon($('#rc').value);
    map.markers = [];
    const f = GPS.fresh(); if (f) map.markers.push({ kind: 'me', lat: f.lat, lon: f.lon });
    if (p) { map.markers.push({ kind: 'finish', lat: p[0], lon: p[1], radius: parseInt($('#rr').value) || 150 }); if (center) map.setCenter(p[0], p[1], 16); }
    map.draw();
  };
  ROUTE_ED.refresh = refresh;
  ROUTE_ED.gps = () => { const g = $('#rgps'); if (g) g.innerHTML = gpsLine(); refresh(false); };
  $('#rc').oninput = () => refresh(false); $('#rr').oninput = () => refresh(false);
  $('#q').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); ACTIONS.search(); } };
  if (r) refresh(true); else { const f = GPS.fresh(); if (f && T.cityCovers(f.lat, f.lon)) map.setCenter(f.lat, f.lon, 15.5); refresh(false); }
}
/** Откуда считать «ближе»: GPS, иначе центр Еревана. */
function searchCenter() { const f = GPS.fresh(); return f && T.cityCovers(f.lat, f.lon) ? { lat: f.lat, lon: f.lon, gps: true } : { lat: 40.1792, lon: 44.5133, gps: false }; }
ACTIONS.search = async () => {
  const q = $('#q').value.trim(); if (!q) { toast('Введите адрес'); return; }
  const box = $('#res'); box.innerHTML = '<p class="small muted">Ищем…</p>';
  let list = [], online = false;
  try {
    // Вся Армения; ближе к вам (или к Еревану, если GPS нет) — выше в списке.
    const me = searchCenter(), box = [me.lon - 0.25, me.lat + 0.18, me.lon + 0.25, me.lat - 0.18].map(x => x.toFixed(3)).join(',');
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 7000);
    const res = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&accept-language=ru&countrycodes=am&viewbox=' + box + '&bounded=0&q=' + encodeURIComponent(q), { signal: ctl.signal });
    const js = await res.json();
    list = js.map(x => { const parts = x.display_name.split(',').map(z => z.trim()).filter(z => z && z !== 'Армения' && !/^\d{4}$/.test(z));
      return { name: x.name || parts[0], sub: parts.slice(1, 4).join(', ') + ' · ' + distWords(T.dist(me.lat, me.lon, +x.lat, +x.lon)) + (me.gps ? ' от вас' : ' от центра Еревана'), lat: +x.lat, lon: +x.lon }; });
    online = true;
  } catch (e) { }
  if (!list.length && window.CITY) { const me = searchCenter(); list = T.searchStreets(window.CITY, q, me.lat, me.lon).map(r => Object.assign(r, { sub: r.sub + ' · ' + distWords(r.km * 1000) + (me.gps ? ' от вас' : ' от центра Еревана') })); }
  if (!list.length) { box.innerHTML = `<p class="small" style="color:var(--bad)">${online ? 'Ничего не нашли, попробуйте иначе' : 'Без интернета ищутся только названия улиц и трасс Армении. Попробуйте «Абовяна» или нажмите на карте.'}</p>`; return; }
  box.innerHTML = list.map((p, i) => `<button class="row" data-act="place" data-i="${i}"><span class="grow"><span class="t1">${esc(p.name)}</span><span class="t2">${esc(p.sub)}</span></span>${ICON.chev}</button>`).join('');
  ROUTE_ED.places = list;
};
ACTIONS.place = a => {
  const p = ROUTE_ED.places[Number(a.dataset.i)];
  $('#rc').value = p.lat.toFixed(5) + ', ' + p.lon.toFixed(5);
  if (!$('#rn').value.trim()) $('#rn').value = p.name;
  $('#res').innerHTML = ''; ROUTE_ED.refresh(true);
};
ACTIONS.here = () => {
  const f = GPS.fresh(); if (!f) { toast('Нет GPS-сигнала, подождите на улице'); return; }
  if (f.acc > 30) toast('Точность пока ±' + Math.round(f.acc) + ' м, можно подождать');
  $('#rc').value = f.lat.toFixed(5) + ', ' + f.lon.toFixed(5); ROUTE_ED.refresh(true);
};
ACTIONS.road = async () => {
  const p = T.parseLatLon($('#rc').value), f = GPS.fresh() || (GPS.demo() ? { lat: DEMO_START[0], lon: DEMO_START[1] } : null), out = $('#roadtxt');
  if (!p) { toast('Сначала выберите финиш'); return; }
  if (!f) { toast('Нет GPS-сигнала, подождите на улице'); return; }
  out.textContent = 'Строим варианты…';
  Object.assign(PLAN, { map: ROUTE_ED.map, box: $('#roadplans'), note: out, routeId: null, key: null, list: null });
  await buildPlans(f, p[0], p[1]);
};
ACTIONS.saveroute = async () => {
  const name = $('#rn').value.trim(), p = T.parseLatLon($('#rc').value), rad = parseInt($('#rr').value);
  if (!name) { toast('Введите название'); return; }
  if (!p) { toast('Не понял координаты финиша'); return; }
  if (!(rad >= 20 && rad <= 500)) { toast('Радиус от 20 до 500 м'); return; }
  const r = { name, lat: p[0], lon: p[1], radius: rad }; if (ROUTE_ED.id) r.id = ROUTE_ED.id;
  const old = ROUTES.find(x => x.id === ROUTE_ED.id); if (old && old.demo) r.demo = true;
  const id = await DB.put('routes', r); store.set('route', id);
  toast('Сохранено'); go('main', true);
};
ACTIONS.delroute = () => confirmSheet('Удалить маршрут?', 'Уже записанные поездки останутся в истории.', 'Удалить', async () => { await DB.del('routes', ROUTE_ED.id); go('main', true); }, true);

/* ---------- экран: поездка ---------- */
function screenTrip() {
  const t = REC.trip;
  app.innerHTML = `${header(t.routeName, 'Идёт поездка · старт ' + F.clock(t.startMs) + (t.demo ? ' · демо ×8' : ''))}
  <div class="timer num" id="tm" aria-live="off">00:00</div>
  <div class="stats" id="st"></div>
  <div class="map" id="tmap" style="height:300px"></div>
  <div class="legend"><span><i style="background:var(--free)"></i>свободно</span><span><i style="background:var(--dense)"></i>плотно</span><span><i style="background:var(--heavy)"></i>тяжело</span><span><i style="background:var(--jam)"></i>пробка</span></div>
  <p class="small muted" id="fin"></p>
  ${t.plan ? `<p class="small muted num">Дорога: ${esc(t.plan.label)} · ${F.km(t.plan.meters)} · по карте около ${F.minutes(t.plan.secs)}</p>` : ''}
  <div class="note" id="bgnote">${ICON.warn}<span>Не блокируйте экран и не открывайте другие приложения: Safari на iPhone пишет GPS только пока приложение на экране. <span id="wl"></span></span></div>
  <div class="sec"><div class="label">Отметить в пути</div>
  <div class="grid2"><button class="btn" data-act="ev" data-t="accident">Авария</button><button class="btn" data-act="ev" data-t="closure">Перекрытие</button><button class="btn" data-act="ev" data-t="stop">Заправка или остановка</button><button class="btn" data-act="ev" data-t="other">Другое</button></div>
  <p class="small muted">Поездки с отметкой «остановка» не идут в наш профиль времени, чтобы не портить прогноз.</p></div>
  <button class="btn ink" data-act="finish" style="height:56px">Закончить поездку</button>
  <button class="link" data-act="cancel">Отменить, не учитывать</button>`;
  const m = mountMap('#tmap', { label: 'Карта поездки' }); m.follow = true;
  TRIPV.map = m; TRIPV.pts = null; TRIPV.lastBuild = 0;
  DB.byTrip('points', t.id).then(p => { TRIPV.pts = p.concat(REC.buf); updateTrip(true); });
  if (t.plan && t.plan.line) m.routes = [{ line: t.plan.line, selected: true }];
  const dline = [t.destLat, t.destLon]; if (t.startLat != null) dline.push(t.startLat, t.startLon);
  m.fit(dline, 50);
  updateTrip(true);
}
const TRIPV = {};
function updateTrip(force) {
  const t = REC.trip, l = REC.live; if (!t || SCREEN !== 'trip') return;
  const el = (clock.now() - t.startMs) / 1000;
  const tm = $('#tm'); if (tm) tm.textContent = F.timer(el);
  const f = l.lastFix, rem = l.remainingS;
  const st = $('#st');
  if (st) st.innerHTML = `<div><span class="label">Проехали</span><b class="num">${F.km(t.distanceM)}</b><span class="small muted num">${f && f.speed != null && f.speed >= 0 ? Math.round(f.speed * 3.6) + ' км/ч' : '—'}</span></div>
    <div><span class="label">Наш</span><b class="num">${t.etaS != null ? F.minutes(t.etaS) : '—'}</b><span class="small muted num">${t.etaS != null ? 'к ' + F.clock(t.startMs + t.etaS * 1000) + (rem != null ? ' · ещё ~' + Math.round(rem / 60) : '') : 'не было'}</span></div>
    <div><span class="label">Яндекс</span><b class="num">${t.yandexMin != null ? t.yandexMin + ' мин' : '—'}</b><span class="small muted num">${t.yandexMin != null ? 'к ' + F.clock(t.startMs + t.yandexMin * 60000) : 'не введён'}</span></div>`;
  const fin = $('#fin');
  if (fin) fin.textContent = (isNaN(l.distToDest) ? 'До финиша: ждём GPS' : 'До финиша по прямой: ' + distWords(l.distToDest) + ' · автостоп в радиусе ' + l.radius + ' м') + ' · точек: ' + t.pointCount + (f ? ' · GPS ±' + Math.round(f.acc || 0) + ' м' : '');
  const wl = $('#wl'); if (wl) wl.textContent = WAKE ? 'Экран сам не погаснет, пока идёт поездка.' : WAKE_ERR
    ? 'Браузер не даёт держать экран включённым' + (WAKE_ERR === 'refused' ? ' (например, в режиме энергосбережения)' : '') + '. На время поездки поставьте Автоблокировку «Никогда» (Настройки → Экран и яркость) и не закрывайте эту страницу.'
    : '';
  const m = TRIPV.map; if (!m) return;
  if (TRIPV.pts) {
    const seen = TRIPV.pts.length ? TRIPV.pts[TRIPV.pts.length - 1].t : 0;
    for (const p of REC.buf) if (p.t > seen) TRIPV.pts.push(p);
    if (f && (!TRIPV.pts.length || f.t > TRIPV.pts[TRIPV.pts.length - 1].t)) TRIPV.pts.push(f);
    if (force || Date.now() - TRIPV.lastBuild > 2000) { TRIPV.lastBuild = Date.now(); m.track = T.buildTrack(TRIPV.pts, t.destLat, t.destLon, l.radius); }
  }
  m.markers = [{ kind: 'finish', lat: t.destLat, lon: t.destLon, radius: l.radius }];
  if (t.startLat != null) m.markers.unshift({ kind: 'start', lat: t.startLat, lon: t.startLon });
  if (f) { m.markers.push({ kind: 'me', lat: f.lat, lon: f.lon }); if (m.follow) { m.lat = f.lat; m.lon = f.lon; if (m.zoom < 15) m.zoom = 15.5; } }
  m.draw();
}
ACTIONS.ev = async a => { if (await REC.event(a.dataset.t)) toast('Отмечено: ' + T.eventLabel(a.dataset.t)); };
ACTIONS.finish = () => confirmSheet('Закончить поездку?', 'Время остановится сейчас. Обычно поездка заканчивается сама на финише.', 'Закончить', () => REC.finish('manual'));
ACTIONS.cancel = () => confirmSheet('Отменить поездку?', 'Трек сохранится, но поездка не попадёт в сравнение.', 'Отменить поездку', () => REC.finish('cancelled'), true);

/* ---------- экран: итог поездки ---------- */
async function screenSummary(id) {
  const t = await DB.get('trips', id);
  if (!t) { app.innerHTML = header('Итог поездки', '', { back: true }) + '<p>Поездка не найдена</p>'; return; }
  const fact = T.durationS(t);
  if (fact == null) { app.innerHTML = header(t.routeName, '', { back: true }) + '<p>Поездка ещё идёт</p>'; return; }
  const our = t.etaS, ya = t.yandexMin != null ? t.yandexMin * 60 : null;
  const pts = await DB.byTrip('points', id), events = (await DB.byTrip('events', id)).sort((a, b) => a.t - b.t);
  const route = (await DB.all('routes')).find(r => r.id === t.routeId);
  const tr = T.buildTrack(pts, t.destLat, t.destLon, route ? route.radius : 150);
  const mx = Math.max(fact, our || 0, ya || 0) * 1.08;
  const bar = (name, v, color, sub) => `<div class="it"><span class="nm">${name}</span><span class="bar"><i style="width:${v != null ? v / mx * 100 : 0}%;background:${color}"></i></span>${sub ? `<span class="sub num">${sub}</span>` : ''}</div>`;
  let verdict = '';
  if (our != null && ya != null) {
    const eo = Math.abs(our - fact), ey = Math.abs(ya - fact);
    verdict = Math.abs(eo - ey) < 30 ? '<p class="verdict">Ничья: разница меньше 30 секунд</p>'
      : eo < ey ? `<p class="verdict good">Ближе наш прогноз, на ${F.minSec(ey - eo)}</p>` : `<p class="verdict bad">Ближе Яндекс, на ${F.minSec(eo - ey)}</p>`;
  }
  const how = { arrived: 'Закончилась сама на финише', manual: 'Закончена вручную', cancelled: 'Отменена', timeout: 'Остановлена сама: шла слишком долго, в сравнение не идёт' }[t.endReason] || '';
  const jamS = T.jamSeconds(tr.jams);
  app.innerHTML = `${header('Итог поездки', '', { back: true })}
  <div class="sec"><h2>${esc(t.routeName)}${t.demo ? '<span class="badge">демо</span>' : ''}</h2><p class="small muted num">${F.dateTime(t.startMs)} · ${F.km(t.distanceM || 0)} · ${esc(t.carId)}</p></div>
  <div class="fact"><div class="label">Факт</div><div class="v num">${F.minSec(fact)}</div></div>
  <div class="cmp">
    ${bar('Факт', fact, 'var(--ink)', '')}
    ${bar('Наш', our, 'var(--accent)', our == null ? 'прогноза не было' : F.minutes(our) + ', ' + F.errorWords(our, fact))}
    ${bar('Яндекс', ya, 'var(--muted)', ya == null ? 'не введён' : t.yandexMin + ' мин, ' + F.errorWords(ya, fact))}
  </div>
  ${verdict}
  ${our != null && !t.demo ? `<button class="btn" data-act="sharecard" data-id="${t.id}">Поделиться: ${esc(shareText(t))}</button>` : ''}
  ${t.sync === 'sent' ? `<p class="small muted">Отправлена в общий прогноз${t.points ? ' · ' + (t.points.status === 'wait' ? 'баллы, когда придёт поездка таксиста Swerv' : t.points.status === 'hold' ? 'баллы на проверке' : '+' + nf(t.points.amount) + ' ' + plural(t.points.amount, 'балл', 'балла', 'баллов')) : ''}</p>` : ''}
  ${t.p90S != null ? `<p class="small muted">Наш интервал «не дольше ${F.minutes(t.p90S)}»: ${fact <= t.p90S ? 'уложились' : 'не уложились'}</p>` : ''}
  ${t.method ? `<p class="small muted">Основа нашего прогноза: ${esc(t.method)}</p>` : ''}
  <div class="sec"><div class="label">Маршрут и пробки</div>
  <div class="map" id="smap" style="height:340px"></div>
  <div class="legend"><span><i style="background:var(--free)"></i>свободно</span><span><i style="background:var(--dense)"></i>плотно</span><span><i style="background:var(--heavy)"></i>тяжело</span><span><i style="background:var(--jam)"></i>пробка</span></div>
  ${tr.jams.length ? `<p class="verdict bad">Пробок: ${tr.jams.length}, в них ${F.minSec(jamS)}</p><div class="kv">${tr.jams.map((j, i) => `<div><span>${i + 1}. ${F.clock(j.t)}</span><span>${F.minSec(j.durS)}, проехали ${Math.round(j.m)} м</span></div>`).join('')}</div>`
      : '<p class="verdict good">Пробок не было: нигде не стояли дольше минуты</p>'}
  <p class="small muted" id="road"></p>
  <p class="small muted">${how} · GPS-точек: ${t.pointCount || 0}${t.gapS > 15 ? ' · запись стояла ' + F.minutes(t.gapS) + ' (экран был выключен)' : ''}</p></div>
  ${events.length ? `<div class="sec"><div class="label">Отметки в пути</div><div class="kv">${events.map(e => `<div><span class="num">${F.clock(e.t)}</span><span>${esc(T.eventLabel(e.type))}${e.durS ? ', ' + F.minSec(e.durS) : ''}</span></div>`).join('')}</div></div>` : ''}
  <label class="check"><input type="checkbox" id="inv" ${t.valid === false ? 'checked' : ''} ${t.endReason === 'cancelled' ? 'disabled' : ''}> Не учитывать эту поездку в сравнении</label>
  <button class="go" data-act="done"><span>Готово</span>${ICON.arrow}</button>`;
  $('#inv').onchange = async e => { t.valid = !e.target.checked; await DB.put('trips', t); toast(t.valid ? 'Поездка учитывается' : 'Поездка не учитывается'); };
  const m = mountMap('#smap', { label: 'Трек поездки, раскрашенный по скорости' });
  m.track = tr;
  m.markers = [];
  if (tr.line.length >= 2) m.markers.push({ kind: 'start', lat: tr.line[0], lon: tr.line[1] });
  m.markers.push({ kind: 'finish', lat: t.destLat, lon: t.destLon });
  tr.jams.forEach((j, i) => m.markers.push({ kind: 'jam', lat: j.lat, lon: j.lon, text: String(i + 1) }));
  m.fit(tr.line.length >= 4 ? tr.line.concat([t.destLat, t.destLon]) : [t.destLat, t.destLon], 36);
  const showPlan = r => {
    if (!r || SCREEN !== 'summary') return;
    m.plan = r.line; m.draw();
    const rd = $('#road'); if (rd) rd.textContent = (t.plan ? 'Выбранная дорога «' + t.plan.label + '»: ' : 'Быстрая дорога по карте: ') + F.km(r.meters) + ', около ' + F.minutes(r.secs) + '. Проехали ' + F.km(t.distanceM || 0) + ' за ' + F.minutes(fact) + '. Тонкая линия: эта дорога.';
  };
  if (t.plan && t.plan.line) showPlan(t.plan);
  else if (t.startLat != null) routeVariants(t.startLat, t.startLon, t.destLat, t.destLon).then(l => showPlan(l && l[0]), () => { });
}
ACTIONS.done = () => go('main');

/* ---------- 0.7: согласие на общий прогноз, табло точности, карточка поездки ---------- */
/** Что уходит на сервер и зачем: показывается перед входом по коду приглашения. Версия CONSENT_V. */
function serverConsentHtml() {
  return `<h2>Общий прогноз Swerv</h2>
  <p class="small">Участие добровольное. Без него приложение работает как раньше, все поездки остаются только на этом телефоне.</p>
  <div class="label">Что отправляется на сервер</div>
  <p class="small">После каждой поездки, которую вы закончили после подключения: GPS-точки пути (координаты, скорость, точность, время), время начала и конца, наш прогноз и время Яндекса на старте, погода и тип дня, отметки в пути (только вид отметки и время), номер машины ${esc(carId())} вместо имени.</p>
  <div class="label">Аккаунт</div>
  <p class="small">Для входа сервер хранит ваше имя, номер телефона и пароль (только в зашифрованном виде, прочитать его нельзя). Имя и номер видит только владелец сервера: они нужны, чтобы вы могли войти с другого телефона и чтобы начислять баллы. В поездках и в общем прогнозе стоит номер машины, а не имя.</p>
  <div class="label">Что не отправляется</div>
  <p class="small">Первые и последние 200 м пути и 200 м вокруг финиша, чтобы не было видно, где вы живёте и работаете. Названия маршрутов. Контакты. Поездки до входа и демо-поездки. Вне поездок приложение GPS не пишет вообще.</p>
  <div class="label">Зачем</div>
  <p class="small">Чтобы прогноз учился на поездках всех машин сразу: сколько едут по каждому участку улицы в этот час и в такой день. Всем телефонам сервер отдаёт только общие скорости по участкам и общий счёт против Яндекса, без треков и номеров машин.</p>
  <div class="label">Как отказаться и удалить</div>
  <p class="small">Настройки → «Аккаунт и общий прогноз»: выключите «Отправлять поездки», и новые поездки останутся на телефоне. Кнопка «Удалить аккаунт и поездки с сервера» удаляет аккаунт и все ваши поездки со всех телефонов; из общего прогноза они уходят в течение нескольких минут. Ваши поездки хранятся на сервере, пока вы их не удалите.</p>
  <label class="check"><input type="checkbox" id="sagree"> Согласен(на) отправлять мои поездки на сервер Swerv на этих условиях</label>`;
}
function showSync() {
  const el = $('#sync'); if (!el) return;
  const url = SYNC.url();
  if (!SYNC.joined()) {
    el.innerHTML = `<p class="small">Войдите или зарегистрируйтесь, чтобы ваши поездки учили общий прогноз. Без входа приложение работает как раньше.</p>
    <button class="btn ink" data-act="authopen">Войти или зарегистрироваться</button>
    <p class="small muted">${SYNC.shared ? 'Общий прогноз уже работает: ' + SYNC.shared.shared.trips + ' ' + plural(SYNC.shared.shared.trips, 'поездка', 'поездки', 'поездок') + ' ' + SYNC.shared.shared.cars + ' ' + plural(SYNC.shared.shared.cars, 'машины', 'машин', 'машин') + '.' : ''}</p>`;
    return;
  }
  DB.all('trips').then(async all => {
    const sent = all.filter(t => t.sync === 'sent').length, rej = all.filter(t => /^rejected/.test(t.sync || '')).length, q = (await SYNC.pending()).length;
    if (!el.isConnected) return;
    const acc = AUTH.account();
    el.innerHTML = `${acc ? `<div class="card"><div class="t1" style="font-weight:600">${esc(acc.name)}</div><div class="small muted num">${esc(acc.phone)} · ${acc.role === 'client' ? 'клиент' : 'таксист' + (acc.plate ? ' · ' + esc(acc.plate) : '')}</div></div>
    <button class="row" data-act="points"><span class="grow"><span class="t1">Баллы и рейтинг</span><span class="t2">${acc.role === 'client' ? 'за поездки с таксистами Swerv' : 'за километры и бонусы'}</span></span>${ICON.chev}</button>` : '<p class="small muted">Телефон подключён кодом приглашения, без аккаунта. Создайте аккаунт, чтобы входить с другого телефона и получать баллы.</p>'}
    <div class="kv"><div><span>Сервер</span><span>${esc(url.replace(/^https?:\/\//, ''))}</span></div><div><span>Отправлено</span><span class="num">${sent}${rej ? ', не принято ' + rej : ''}</span></div><div><span>Ждут отправки</span><span class="num">${q}</span></div>
      <div><span>Общий прогноз</span><span>${SYNC.shared ? SYNC.shared.shared.trips + ' ' + plural(SYNC.shared.shared.trips, 'поездка', 'поездки', 'поездок') + ', машин: ' + SYNC.shared.shared.cars : 'ещё не скачан'}</span></div></div>
    ${SYNC.lastError ? `<p class="small" style="color:var(--warn)">Последняя попытка: ${esc(SYNC.lastError)}</p>` : ''}
    <label class="check"><input type="checkbox" id="srvon" ${store.get('srvOn', true) ? 'checked' : ''}> Отправлять поездки</label>
    <div class="btns"><button class="btn" data-act="syncnow">Отправить сейчас</button><button class="btn" data-act="consentshow">Что отправляется</button></div>
    ${acc ? `<div class="btns"><button class="btn" data-act="passchange">Сменить пароль</button><button class="btn" data-act="logout">Выйти</button></div>
    <button class="btn danger" data-act="accdelete">Удалить аккаунт и поездки с сервера</button>` : `<button class="btn ink" data-act="authopen">Создать аккаунт или войти</button>
    <button class="btn danger" data-act="leave">Удалить мои данные с сервера</button>`}`;
    $('#srvon', el).onchange = e => { store.set('srvOn', e.target.checked); toast(e.target.checked ? 'Поездки снова отправляются' : 'Новые поездки останутся на телефоне'); if (e.target.checked) SYNC.run(); };
  });
}
ACTIONS.join = () => {
  const url = ($('#srv').value || '').trim(), inv = ($('#inv').value || '').trim(), msg = $('#joinmsg');
  if (!/^(https:\/\/[^\s/]+|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(url)) { msg.textContent = 'Впишите адрес сервера, начиная с https://'; return; }
  if (!inv) { msg.textContent = 'Впишите код приглашения'; return; }
  sheet(serverConsentHtml() + `<button class="go" id="sjoin" disabled><span>Подключиться</span>${ICON.arrow}</button><button class="btn" data-close>Не сейчас</button>`, (root, close) => {
    $('[data-close]', root).onclick = close;
    $('#sagree', root).onchange = e => { $('#sjoin', root).disabled = !e.target.checked; };
    $('#sjoin', root).onclick = async () => {
      $('#sjoin', root).disabled = true;
      try { await SYNC.join(url, inv); close(); toast('Подключено. Поездки после этого момента будут отправляться'); SYNC.loadModel(true); SYNC.run(); showSync(); }
      catch (e) { close(); msg.textContent = 'Не получилось: ' + e.message; }
    };
  });
};
ACTIONS.consentshow = () => sheet(serverConsentHtml().replace(/<label class="check">[\s\S]*<\/label>/, '') + '<button class="btn" data-close>Понятно</button>', (r, close) => { $('[data-close]', r).onclick = close; });
ACTIONS.syncnow = async () => { toast('Отправляем…'); await SYNC.run(); toast(SYNC.lastError ? 'Не получилось: ' + SYNC.lastError : 'Готово'); };
ACTIONS.leave = () => confirmSheet('Удалить мои данные с сервера?', 'Сервер удалит все поездки этого телефона и отключит его. Из общего прогноза они уйдут в течение нескольких минут. На телефоне поездки останутся.', 'Удалить с сервера', async () => {
  try { const n = await SYNC.leave(); toast('С сервера удалено поездок: ' + n); } catch (e) { toast('Не получилось: ' + e.message); }
  showSync();
}, true);

/* ---------- 0.9: баллы и рейтинг ----------
   Баллы считает сервер (документ «Система баллов Swerv»): таксист — за километры с включённым Swerv, клиент — за поездки,
   которые совпали с поездкой таксиста Swerv. Деньгами не выплачиваются и пока ни на что не меняются. */
const nf = n => Math.round(n || 0).toLocaleString('ru-RU');
const PTS = {
  last: store.get('ptsLast', null), tab: 'week',
  async load() {
    const r = await SYNC.call('GET', '/v1/points', null, true);
    if (r.status === 401) AUTH.forget();
    if (r.status !== 200) throw new Error(r.js && r.js.message || 'Сервер ответил ' + r.status);
    this.last = r.js; store.set('ptsLast', { balance: r.js.balance, at: Date.now() }); return r.js;
  },
  async rating(period) { const r = await SYNC.call('GET', '/v1/rating?period=' + period, null, true); if (r.status !== 200) throw new Error(r.js && r.js.message || 'Сервер ответил ' + r.status); return r.js; }
};
const KIND = { trip: 'Поездка', week: 'Активная неделя', pioneer: 'Первый участник', first_ride: 'Первые 100 пассажиров', referral: 'Приведённый таксист', expire: 'Сгорели', adjust: 'Поправка' };
const STATUS = { hold: 'на проверке', wait: 'ждёт таксиста Swerv' };
async function screenPoints() {
  const acc = AUTH.account();
  if (!acc) { go('main', true); return; }
  const driver = acc.role !== 'client';
  app.innerHTML = `${header('Баллы', driver ? 'Таксист' + (acc.plate ? ' · ' + esc(acc.plate) : '') : 'Клиент', { back: true })}<div id="pts"><p class="small muted">Загружаем…</p></div>`;
  let s;
  try { s = await PTS.load(); } catch (e) {
    if (SCREEN !== 'points') return;
    $('#pts').innerHTML = `<div class="card sec"><p class="small muted">${/fetch|network|load|abort/i.test(e.message) ? 'Нет связи с сервером. Баллы появятся, когда телефон будет в сети.' : esc(e.message)}</p></div>`; return;
  }
  if (SCREEN !== 'points') return;
  const r = s.rules;
  $('#pts').innerHTML = `<div class="card sec"><div class="score2"><div><span class="small muted">Баланс</span><b class="num">${nf(s.balance)}</b></div>
    <div><span class="small muted">${driver ? 'Место за неделю' : 'За неделю'}</span><b class="num">${driver ? (s.place_week ? s.place_week + ' из ' + s.drivers : '—') : nf(s.week)}</b></div></div>
    <div class="kv"><div><span>Сегодня</span><span>${nf(s.today)}</span></div><div><span>За неделю</span><span>${nf(s.week)}${driver ? ' · ' + String(s.km_week).replace('.', ',') + ' км' : ''}</span></div>
    ${s.on_hold ? `<div><span>На проверке</span><span>${nf(s.on_hold)}</span></div>` : ''}${s.pioneer ? `<div><span>Первый участник</span><span>+25% до ${new Date(s.pioneer_until).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}</span></div>` : ''}</div></div>
  <div class="note"><div>${esc(s.text)}</div></div>
  <div class="sec"><div class="label">Как начисляются</div>
    ${driver ? `<p class="small">${r.driver_km} баллов за км с включённым Swerv, ${r.driver_peak_km} в час пик (${esc(r.peak)}). Не больше ${nf(r.driver_day_cap)} в день. Поездка от 1 км и 3 минут; повторные круги по тем же улицам за час не считаются.</p>
    <p class="small">Бонусы: +${nf(r.week_bonus)} за неделю, где ${r.week_days}+ дней с поездками и ${r.week_km}+ км; первым 20 таксистам +5 000 после 50 км и +25% на 3 месяца; +3 000, если приведённый вами таксист проедет 300 км.</p>`
    : `<p class="small">${r.client_km} балла за км, если в это время по той же дороге ехал таксист Swerv: включите запись поездки, когда сядете в машину. Не больше ${nf(r.client_day_cap)} в день и 2 поездок в день с одним таксистом. Первым 100 клиентам +1 000 после 3 таких поездок.</p>`}
    <p class="small muted">Баллы сгорают, если 12 месяцев не ездить со Swerv. Подозрительные поездки замораживаются до проверки.</p></div>
  <div class="sec"><div class="label">Последние начисления</div><div class="kv">${s.recent.length ? s.recent.slice(0, 15).map(p => `<div><span>${esc(KIND[p.kind] || p.kind)}${p.km ? ' · ' + String(p.km).replace('.', ',') + ' км' : ''}<br><span class="small muted">${esc(p.day)}${p.status !== 'ok' ? ' · ' + esc(STATUS[p.status] || p.status) : ''}${p.note && p.status === 'ok' && p.kind === 'trip' ? ' · ' + esc(p.note) : ''}</span></span><span>${p.amount > 0 ? '+' : ''}${nf(p.amount)}</span></div>`).join('') : '<div><span class="muted">Пока ничего. Баллы появятся после первой поездки с отправкой на сервер.</span><span></span></div>'}</div></div>
  <div class="sec"><div class="label">Рейтинг таксистов</div>
    <div class="seg" role="group" aria-label="Период"><button data-act="ptstab" data-v="week" aria-pressed="${PTS.tab === 'week'}">Неделя</button><button data-act="ptstab" data-v="all" aria-pressed="${PTS.tab === 'all'}">Всё время</button></div>
    <div id="rating" class="kv"><div><span class="muted">Загружаем…</span><span></span></div></div>
    ${driver ? `<button class="btn" data-act="nick" style="flex:none">В рейтинге: ${esc(acc.nick || String(acc.name).split(' ')[0])} · изменить</button>` : ''}</div>`;
  showRating();
}
async function showRating() {
  const el = $('#rating'); if (!el) return;
  try {
    const rt = await PTS.rating(PTS.tab); if (!el.isConnected) return;
    el.innerHTML = rt.rows.length ? rt.rows.slice(0, 20).map(x => `<div${x.me ? ' style="font-weight:600"' : ''}><span>${x.place}. ${esc(x.name)}${x.pioneer ? '<span class="badge">первый участник</span>' : ''}${x.me ? ' · вы' : ''}</span><span>${nf(x.points)}</span></div>`).join('')
      + (rt.me && rt.me.place > 20 ? `<div style="font-weight:600"><span>${rt.me.place}. ${esc(rt.me.name)} · вы</span><span>${nf(rt.me.points)}</span></div>` : '')
      : '<div><span class="muted">Пока никто не набрал баллов' + (PTS.tab === 'week' ? ' на этой неделе' : '') + '.</span><span></span></div>';
  } catch (e) { if (el.isConnected) el.innerHTML = '<div><span class="muted">Рейтинг сейчас не загрузился.</span><span></span></div>'; }
}
ACTIONS.points = () => go('points');
ACTIONS.ptstab = a => { PTS.tab = a.dataset.v; for (const b of a.parentNode.children) b.setAttribute('aria-pressed', b === a); showRating(); };
ACTIONS.nick = () => {
  const acc = AUTH.account() || {};
  sheet(`<h2>Как показывать вас в рейтинге</h2><p class="muted">Другие видят только это имя и баллы, без номера телефона. Пусто — первое слово вашего имени.</p>
  <form id="nkf" style="display:flex;flex-direction:column;gap:12px"><div class="field"><label for="nkn">Имя или ник</label><input id="nkn" maxlength="24" value="${esc(acc.nick || '')}" placeholder="${esc(String(acc.name || '').split(' ')[0])}"></div>
  <p class="small" id="nkm" style="color:var(--warn)"></p><div class="btns"><button class="btn" type="button" data-close>Отмена</button><button class="btn ink" type="submit">Сохранить</button></div></form>`, (root, close) => {
    $('[data-close]', root).onclick = close;
    $('#nkf', root).onsubmit = async e => {
      e.preventDefault();
      try { const js = await AUTH.post('/v1/account', { nick: $('#nkn', root).value.trim() }, true); store.set('account', js.account); close(); toast('Сохранено'); if (SCREEN === 'points') screenPoints(); }
      catch (err) { $('#nkm', root).textContent = err.message; }
    };
  });
};

/** Табло точности: наш прогноз на старте против Яндекса, по своим поездкам и по всем машинам на сервере. */
async function screenScore() {
  const trips = (await DB.all('trips')).filter(t => t.status === 'done' && counted(t) && t.valid !== false);
  const rows = trips.map(t => ({ factS: T.durationS(t), ourS: t.etaS, ourP90S: t.p90S, yandexS: t.yandexMin != null ? t.yandexMin * 60 : null }));
  const sc = T.score(rows);
  let win = 0, tie = 0;
  for (const r of rows) if (r.ourS != null && r.yandexS != null && r.factS > 0) { const d = Math.abs(r.ourS - r.factS) - Math.abs(r.yandexS - r.factS); if (Math.abs(d) < 30) tie++; else if (d < 0) win++; }
  const block = (title, n, our, ya, closer, ties, extra) => `<div class="card sec"><div class="label">${title}</div>
    ${n ? `<div class="score2"><div><span class="small muted">Swerv ошибается в среднем на</span><b class="num">${F.dec1(our)} мин</b></div><div><span class="small muted">Яндекс</span><b class="num">${F.dec1(ya)} мин</b></div></div>
    <p class="small">${our <= ya ? '<span style="color:var(--good)">Swerv точнее</span>' : '<span style="color:var(--bad)">Яндекс пока точнее</span>'} · ближе был Swerv в ${closer} из ${n} ${plural(n, 'поездки', 'поездок', 'поездок')}${ties ? ', ничьих ' + ties : ''}</p>${extra || ''}`
    : '<p class="small muted">Пока нет поездок, где на старте был и наш прогноз, и время Яндекса.</p>'}</div>`;
  app.innerHTML = `${header('Табло точности', 'Прогноз на старте против факта', { back: true })}
  <p class="small muted">Ошибка: насколько время в пути, обещанное на старте, разошлось с тем, сколько ехали на самом деле. Меньше — лучше.</p>
  ${block('Мои поездки' + (GPS.demo() ? ' · с демо' : ''), sc ? sc.n : 0, sc && sc.maeOur, sc && sc.maeYa, win, tie)}
  <div id="allscore">${SYNC.url() ? '<p class="small muted">Загружаем общий счёт…</p>' : '<div class="card sec"><div class="label">Все машины</div><p class="small muted">Общий счёт появится, когда в Настройках будет адрес сервера Swerv.</p></div>'}</div>`;
  if (!SYNC.url()) return;
  const s = await SYNC.loadScore(); const el = $('#allscore'); if (!el || SCREEN !== 'score') return;
  if (!s) { el.innerHTML = '<div class="card sec"><div class="label">Все машины</div><p class="small muted">Сервер сейчас не отвечает.</p></div>'; return; }
  const a = s.all, w = s.week;
  el.innerHTML = block('Все машины · ' + s.cars + ' ' + plural(s.cars, 'машина', 'машины', 'машин'), a.n, a.our_mae_s / 60, a.ya_mae_s / 60, a.ours_closer || 0, a.ties || 0,
    w && w.n ? `<p class="small muted">За 7 дней: Swerv ${F.dec1(w.our_mae_s / 60)} мин, Яндекс ${F.dec1(w.ya_mae_s / 60)} мин, ${w.n} ${plural(w.n, 'поездка', 'поездки', 'поездок')}</p>` : '');
}
ACTIONS.score = () => go('score');

/** Карточка после поездки для друга или сторис: «Swerv ошибся на N мин, Яндекс на M». 1080×1350. */
function errMin(s) {
  s = Math.abs(s);
  if (s < 59.5) { const x = Math.max(1, Math.round(s)); return x + ' ' + plural(x, 'секунду', 'секунды', 'секунд'); }
  const m = Math.round(s / 60); return m + ' ' + plural(m, 'минуту', 'минуты', 'минут');
}
function shareText(t) {
  const fact = T.durationS(t), ya = t.yandexMin != null ? t.yandexMin * 60 : null;
  const a = 'Swerv ошибся на ' + errMin(t.etaS - fact);
  return ya != null ? a + ', Яндекс на ' + errMin(ya - fact) : a;
}
async function shareCanvas(t) {
  const W = 1080, H = 1350, c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'), fact = T.durationS(t), ya = t.yandexMin != null ? t.yandexMin * 60 : null;
  try { await document.fonts.load('600 80px Unbounded'); await document.fonts.load('500 40px Onest'); } catch (e) { }
  const D = "'Unbounded', system-ui, sans-serif", X = "'Onest', system-ui, sans-serif";
  g.fillStyle = '#14110F'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#E9785A'; g.font = '600 64px ' + D; g.fillText('Swerv', 80, 150);
  g.fillStyle = '#A99F94'; g.font = '500 36px ' + X; g.fillText('прогноз пробок · Ереван', 80, 210);
  g.fillText(new Date(t.startMs).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ' · в пути ' + F.minutes(fact), 80, 330);
  const row = (y, name, err, color, best) => {
    g.fillStyle = best ? '#26201C' : '#1E1A17'; g.beginPath(); g.roundRect ? g.roundRect(60, y, W - 120, 260, 36) : g.rect(60, y, W - 120, 260); g.fill();
    g.fillStyle = '#A99F94'; g.font = '500 40px ' + X; g.fillText(name + ' ошибся на', 110, y + 90);
    let fs = 92; g.font = '600 ' + fs + 'px ' + D;
    while (fs > 48 && g.measureText(err).width > W - 220) { fs -= 4; g.font = '600 ' + fs + 'px ' + D; }
    g.fillStyle = color; g.fillText(err, 110, y + 205);
  };
  const eo = Math.abs(t.etaS - fact), ey = ya != null ? Math.abs(ya - fact) : null;
  row(420, 'Swerv', errMin(eo), '#E9785A', ey == null || eo <= ey);
  if (ey != null) row(720, 'Яндекс', errMin(ey), '#F3EDE4', ey < eo);
  g.fillStyle = '#F3EDE4'; g.font = '600 46px ' + D;
  const verdict = ey == null ? '' : Math.abs(eo - ey) < 30 ? 'Ничья' : eo < ey ? 'Swerv точнее на ' + errMin(ey - eo) : 'В этот раз точнее Яндекс';
  if (verdict) g.fillText(verdict, 80, 1100);
  g.fillStyle = '#A99F94'; g.font = '500 34px ' + X; g.fillText('Время обещано на старте, факт по GPS', 80, 1250);
  return c;
}
ACTIONS.sharecard = async a => {
  const t = await DB.get('trips', Number(a.dataset.id)); if (!t || t.etaS == null) return;
  const text = shareText(t);
  try {
    const c = await shareCanvas(t), blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const file = new File([blob], 'swerv-' + new Date(t.startMs).toISOString().slice(0, 10) + '.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], text }); return; }
    if (navigator.share) { await navigator.share({ text }); return; }
    const u = URL.createObjectURL(blob), l = document.createElement('a'); l.href = u; l.download = file.name; l.click(); setTimeout(() => URL.revokeObjectURL(u), 5000);
    toast('Картинка сохранена');
  } catch (e) { if (e && e.name !== 'AbortError') toast('Не получилось поделиться'); }
};


/* ---------- экран: история и экспорт ---------- */
const HIST = { filter: 0 };
async function screenHistory() {
  const trips = (await DB.all('trips')).sort((a, b) => b.startMs - a.startMs);
  const done = trips.filter(t => t.status === 'done' && t.valid !== false && counted(t));
  const demoN = GPS.demo() ? 0 : trips.filter(t => t.demo).length;
  const rows = done.map(t => ({ startMs: t.startMs, factS: T.durationS(t), ourS: t.etaS, ourP90S: t.p90S, yandexS: t.yandexMin != null ? t.yandexMin * 60 : null }));
  const all = T.score(rows), peak = T.score(rows.filter(r => T.isPeak(r.startMs))), off = T.score(rows.filter(r => !T.isPeak(r.startMs)));
  const n = all ? all.n : 0;
  app.innerHTML = `${header('История и экспорт', esc(carId()), { back: true })}
  <div class="sec"><div class="label">Счёт: мы против Яндекса</div>
  ${all ? `<div class="score"><div><div class="small muted">Наша ошибка</div><div class="v num ${all.maeOur <= all.maeYa ? 'win' : ''}">${F.dec1(all.maeOur)} мин</div><div class="small muted num">в среднем, ${F.pct(all.mapeOur)}</div></div>
    <div><div class="small muted">Ошибка Яндекса</div><div class="v num ${all.maeYa < all.maeOur ? 'win' : ''}">${F.dec1(all.maeYa)} мин</div><div class="small muted num">в среднем, ${F.pct(all.mapeYa)}</div></div></div>
    <div class="kv">
      <div><span>Опоздания больше 2 мин</span><span>наш ${F.pct(all.lateOur)} · Яндекс ${F.pct(all.lateYa)}</span></div>
      ${all.p90 != null ? `<div><span>Наш интервал p90 покрыл факт</span><span>${F.pct(all.p90)}, цель около 90%</span></div>` : ''}
      <div><span>Час пик</span><span>${peak ? 'наш ' + F.dec1(peak.maeOur) + ' · Яндекс ' + F.dec1(peak.maeYa) + ' мин (' + peak.n + ')' : 'поездок нет'}</span></div>
      <div><span>Вне пика</span><span>${off ? 'наш ' + F.dec1(off.maeOur) + ' · Яндекс ' + F.dec1(off.maeYa) + ' мин (' + off.n + ')' : 'поездок нет'}</span></div>
    </div>` : `<p class="muted">Нужны завершённые поездки, где есть и наш прогноз, и время Яндекса. Записано поездок: ${trips.length}.</p>`}
  <div class="prog" aria-hidden="true"><i style="width:${Math.min(100, n / 3)}%"></i></div>
  <p class="small muted">Правило победы из документа: наша ошибка ниже на 10% и больше, в пик и вне пика, на 300 поездках. Сейчас ${n} из 300.${demoN ? ' Демо-поездки (' + demoN + ') в счёт и в обучение не идут; убрать их можно в Настройках.' : ''}</p></div>
  <div class="sec"><div class="label">Карта пробок по нашим поездкам</div>
  <div class="seg" role="group" aria-label="Какие поездки"><button data-act="jf" data-f="0" aria-pressed="${HIST.filter === 0}">Всё время</button><button data-act="jf" data-f="1" aria-pressed="${HIST.filter === 1}">Час пик</button><button data-act="jf" data-f="2" aria-pressed="${HIST.filter === 2}">Вне пика</button></div>
  <div class="map" id="hmap" style="height:340px"></div>
  <p class="small muted" id="jt"></p></div>
  <div class="sec"><div class="label">Экспорт для обучения модели</div>
  <p class="small muted">ZIP: поездки (CSV и JSON), все GPS-точки, отметки, наш ETA по минутам и GPX-треки. Формат как у Android-версии, можно сливать вместе.</p>
  <div class="btns"><button class="btn ink" data-act="share">${ICON.share} Отправить ZIP</button><button class="btn" data-act="save">Сохранить файл</button></div></div>
  <div class="sec"><div class="label">Поездки</div>
  ${trips.length ? `<div class="rows">${trips.map(t => {
    const d = T.durationS(t), bits = [];
    if (t.status !== 'done') bits.push('идёт'); else {
      if (d != null) bits.push('факт ' + F.minutes(d));
      if (t.etaS != null) bits.push('наш ' + F.minutes(t.etaS));
      if (t.yandexMin != null) bits.push('Яндекс ' + t.yandexMin + ' мин');
      if (t.valid === false) bits.push('не учитывается');
    }
    return `<button class="row" data-act="open" data-id="${t.id}"><span class="grow"><span class="t1">${esc(t.routeName)}${t.demo ? '<span class="badge">демо</span>' : ''}</span><span class="t2 num">${F.dateTime(t.startMs)} · ${bits.join(' · ')}</span></span>${ICON.chev}</button>`;
  }).join('')}</div>` : '<p class="muted">Поездок пока нет</p>'}</div>`;
  HIST.map = mountMap('#hmap', { label: 'Карта пробок по нашим поездкам' });
  HIST.trips = trips.filter(t => t.status === 'done');
  renderJams();
}
async function renderJams() {
  const m = HIST.map; if (!m) return;
  const list = HIST.trips.filter(t => HIST.filter === 0 || (HIST.filter === 1) === T.isPeak(t.startMs));
  const routes = await DB.all('routes');
  m.tracks = []; m.markers = []; let jams = 0, jamS = 0; const all = [];
  for (const t of list) {
    const r = routes.find(x => x.id === t.routeId);
    const tr = T.buildTrack(await DB.byTrip('points', t.id), t.destLat, t.destLon, r ? r.radius : 150);
    if (tr.line.length >= 4) { m.tracks.push(tr); all.push(...tr.line); }
    for (const j of tr.jams) { m.markers.push({ kind: 'jam', lat: j.lat, lon: j.lon, text: '!' }); jams++; jamS += j.durS; }
  }
  if (all.length) m.fit(all, 30); else m.draw();
  const which = ['за всё время', 'в час пик', 'вне пика'][HIST.filter];
  const jt = $('#jt');
  if (jt) jt.textContent = !m.tracks.length ? 'Поездок ' + which + ' пока нет' : 'Поездок ' + which + ': ' + m.tracks.length + '. Пробок: ' + jams + (jams ? ', простояли ' + F.minutes(jamS) : '') + '. Красным показаны участки, где машины ехали медленнее 10 км/ч.';
}
ACTIONS.jf = a => { HIST.filter = Number(a.dataset.f); document.querySelectorAll('[data-act=jf]').forEach(b => b.setAttribute('aria-pressed', b === a)); renderJams(); };
ACTIONS.open = a => go('summary-' + a.dataset.id);
async function buildZip() {
  const trips = (await DB.all('trips')).sort((a, b) => a.startMs - b.startMs), routes = await DB.all('routes');
  let tc = T.TRIPS_HEADER, pc = T.POINTS_HEADER, ec = T.EVENTS_HEADER, ac = T.ETA_HEADER, json = [];
  const files = [];
  for (const t of trips) {
    const ev = (await DB.byTrip('events', t.id)).sort((a, b) => a.t - b.t), pts = (await DB.byTrip('points', t.id)).sort((a, b) => a.t - b.t), eta = await DB.byTrip('eta', t.id);
    tc += T.tripRow(t, ev); json.push(T.tripJson(t, ev));
    for (const p of pts) pc += T.csvLine(t.uid, T.iso(p.t), p.t, p.tDev, p.lat, p.lon, p.acc, p.speed, p.heading, p.alt);
    for (const e of ev) ec += T.csvLine(t.uid, T.iso(e.t), e.t, e.type, e.lat, e.lon);
    for (const e of eta) ac += T.csvLine(t.uid, T.iso(e.t), e.t, e.elapsedS, e.remainingS, e.distM);
    if (pts.length) files.push({ name: 'gpx/' + t.uid + '.gpx', data: T.gpx(t.routeName, pts) });
  }
  const rc = T.ROUTES_HEADER + routes.map(r => T.csvLine(r.id, r.name, r.lat, r.lon, r.radius)).join('');
  const now = Date.now();
  const zip = T.zip([{ name: 'README.txt', data: T.readme(carId(), now) }, { name: 'trips.csv', data: tc }, { name: 'trips.json', data: JSON.stringify(json, null, 1) },
    { name: 'points.csv', data: pc }, { name: 'events.csv', data: ec }, { name: 'eta_updates.csv', data: ac }, { name: 'routes.csv', data: rc }, ...files], now);
  const d = new Date(now), stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  return { blob: new Blob([zip], { type: 'application/zip' }), name: 'traffic-' + carId() + '-' + stamp + '.zip', n: trips.length };
}
ACTIONS.share = async () => {
  const z = await buildZip(); if (!z.n) { toast('Пока нечего выгружать'); return; }
  const file = new File([z.blob], z.name, { type: 'application/zip' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: z.name }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  ACTIONS.save(null, null, z);
};
ACTIONS.save = async (a, e, pre) => {
  const z = pre || await buildZip(); if (!z.n) { toast('Пока нечего выгружать'); return; }
  try {
    const url = URL.createObjectURL(z.blob), link = document.createElement('a');
    link.href = url; link.download = z.name; document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast('Файл ' + z.name + ' сохраняется в «Загрузки»');
  } catch (err) { toast('Этот браузер не дал сохранить файл'); }
};

/* ---------- экран: настройки ---------- */
function screenSettings() {
  const iv = store.get('interval', 1), th = store.get('theme', 'auto'), demo = GPS.demo();
  app.innerHTML = `${header('Настройки', '', { back: true })}
  <div class="card sec"><div class="label">Машина в данных</div><div class="num" style="font-family:var(--display);font-size:22px;font-weight:600">${esc(carId())}</div><p class="small muted">Стоит вместо имени водителя во всех выгрузках.</p></div>
  <div class="sec"><div class="label">Точки GPS</div><div class="seg" role="group" aria-label="Как часто записывать GPS">${[1, 2, 5].map(v => `<button data-act="iv" data-v="${v}" aria-pressed="${v === iv}">раз в ${v} с</button>`).join('')}</div>
  <p class="small muted">Раз в секунду точнее всего для пробок. iPhone сам решает, как часто отдавать точки браузеру, обычно около раза в секунду в движении.</p></div>
  <div class="sec"><div class="label">Оформление</div><div class="seg" role="group" aria-label="Тема">${[['auto', 'Как в iPhone'], ['dark', 'Тёмная'], ['light', 'Светлая']].map(([k, n]) => `<button data-act="th" data-v="${k}" aria-pressed="${k === th}">${n}</button>`).join('')}</div></div>
  <div class="sec"><div class="label">Аккаунт и общий прогноз</div><div id="sync"></div></div>
  <div class="sec"><div class="label">Время Яндекса само</div>
  <div class="field"><label for="yakey">Ключ Яндекса</label><input id="yakey" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="ключ из кабинета разработчика Яндекса" value="${esc(store.get('yaKey', ''))}"></div>
  <button class="btn" data-act="yatest">Проверить ключ</button><p class="small" id="yatest"></p>
  <p class="small muted">С ключом время Яндекса на старте подставляется само, с текущими пробками. Подходит ключ Distance Matrix API или Router API из кабинета разработчика Яндекса (developer.tech.yandex.ru). Ключ хранится только на этом телефоне и в выгрузку не попадает.</p></div>
  <div class="sec"><div class="label">Факторы прогноза</div><div id="factors"><p class="small muted">Считаем по поездкам…</p></div>
  <div class="field"><label for="hol">Дополнительные нерабочие дни</label><input id="hol" placeholder="например: 2027-04-26, 2027-05-10" value="${esc(extraHolidays().join(', '))}"></div>
  <p class="small muted">Когда правительство переносит рабочий день или объявляет выходной, впишите дату. Праздники по закону уже в списке.</p></div>
  <div class="sec"><div class="label">Демо</div>
  <label class="check"><input type="checkbox" id="demo" ${demo ? 'checked' : ''}> Демо-GPS: машина едет сама, в 8 раз быстрее</label>
  <p class="small muted">Чтобы посмотреть приложение, не выходя из дома. Демо-поездки помечены и не смешиваются с настоящими в выгрузке: у них номер машины DEMO.</p>
  <div class="btns"><button class="btn" data-act="sample">Добавить пример данных</button><button class="btn" data-act="unsample">Убрать демо-данные</button></div></div>
  <div class="sec"><div class="label">Что iPhone не даёт веб-приложению</div>
  <p class="small">Safari останавливает запись GPS, когда экран заблокирован или открыто другое приложение. Поэтому во время поездки держите приложение на экране, на держателе, с зарядкой. Приложение просит iPhone не гасить экран. Паузы в записи отмечаются в поездке и в выгрузке (gap_s).</p>
  <p class="small">Время берётся из часов телефона, а не из GPS, как в Android-версии. Уведомлений о конце поездки нет, итог появляется на экране.</p></div>
  <button class="btn danger" data-act="wipe">Удалить все поездки и маршруты</button>
  <p class="foot">Тест пробок, веб-версия ${VERSION}. Улицы © участники OpenStreetMap (ODbL).</p>`;
  $('#yakey').onchange = e => { store.set('yaKey', e.target.value.trim()); YA.min = null; toast(e.target.value.trim() ? 'Ключ сохранён на этом телефоне' : 'Ключ удалён'); };
  $('#hol').onchange = e => { const d = (e.target.value.match(/\d{4}-\d{2}-\d{2}/g) || []); store.set('holidays', d); e.target.value = d.join(', '); toast(d.length ? 'Дней добавлено: ' + d.length : 'Список пуст'); showFactors(); };
  showFactors(); showSync();
  $('#demo').onchange = e => { store.set('demo', e.target.checked); GPS.restart(); toast(e.target.checked ? 'Демо-GPS включён: вы на площади Республики' : 'Демо выключено, работает настоящий GPS'); };
}
/** Проверка ключа: маршрут от вас (или от площади Республики) до Каскада. */
ACTIONS.yatest = async () => {
  const k = ($('#yakey').value || '').trim(), out = $('#yatest'); store.set('yaKey', k);
  if (!k) { out.textContent = 'Сначала впишите ключ.'; return; }
  const f = GPS.fresh(), from = f && !GPS.demo() ? f : { lat: 40.17765, lon: 44.51255 };
  out.textContent = 'Спрашиваем Яндекс…';
  const r = await T.Learn.yandex(k, from.lat, from.lon, 40.19111, 44.51556, null);
  if (r.min != null) { store.set('yaApi', r.api); out.innerHTML = '<span style="color:var(--free)">Работает: ' + (r.api === 'matrix' ? 'Distance Matrix API' : 'Router API') + ', до Каскада ' + r.min + ' мин' + (r.traffic === 'realtime' ? ' с пробками' : '') + '.</span>'; }
  else out.innerHTML = '<span style="color:var(--bad)">Не работает: ' + esc(r.error) + '.</span>';
};
/** Что прогноз знает о Ереване: стартовый список и то, чему научился по поездкам. */
async function showFactors() {
  const el = $('#factors'); if (!el) return;
  let m = null; try { m = await learnedModel(); } catch (e) { }
  if (!$('#factors')) return;
  const L = T.Learn, n2 = x => x.toFixed(2).replace('.', ','), fx = c => { const x = m && m.factors[c]; return x ? '×' + n2(x.f) + (x.own ? ' (по ' + x.n + ' своим поездкам)' : ' (стартовое, своих поездок ' + x.n + ' из 3)') : '—'; };
  const today = L.dayType(Date.now(), extraHolidays());
  const rows = [
    ['Сегодня', L.DAY_LABEL[today] + (L.isSchoolRun(Date.now(), extraHolidays()) ? ', школьный час' : '')],
    ['Участки улиц', m ? m.cells.size + ' клеток по ' + m.trips + ' ' + plural(m.trips, 'поездке', 'поездкам', 'поездкам') : 'пока нет поездок'],
    ['Поправка на ошибки', m && m.nFit >= 3 ? '×' + n2(m.k) + ' по ' + m.nFit + ' поездкам, «не дольше» ×' + n2(m.spread) : 'стартовая ×1,15, нужны 3 поездки с новым прогнозом'],
    ['Дождь', fx('rain')], ['Снег', fx('snow')], ['Праздник', fx('holiday')], ['Школьный час 8:00–9:15 и 13:30–15:30', fx('school_run')],
    ['Праздники по закону', '1–2 и 6, 28 января; 8 марта; 24 апреля; 1, 9, 28 мая; 5 июля; 21 сентября; 31 декабря'],
    ['Учебный год', '1 сентября – 31 мая, каникулы примерно 25–31 октября и 25 декабря – 7 января']
  ];
  const seen = new Set(), uniq = (arr, f) => arr.filter(x => { const k = f(x); if (seen.has(k)) return false; seen.add(k); return true; });
  const rec = m ? uniq(m.recurring.slice().sort((a, b) => b.days - a.days || b.ratio - a.ratio), g => g.when + g.h + g.venue).slice(0, 4).map(g => 'медленно по ' + g.when + ' около ' + g.h + ':00' + (g.venue ? ' у места «' + g.venue + '»' : '') + ', ' + g.days + ' ' + plural(g.days, 'раз', 'раза', 'раз') + ' (в ' + g.ratio.toFixed(1).replace('.', ',') + ' раза медленнее обычного)') : [];
  const one = m ? uniq(m.oneOff, o => o.t + o.venue).slice(-3).map(o => o.t.slice(8, 10) + '.' + o.t.slice(5, 7) + ' около ' + o.h + ':00: замедление у места «' + o.venue + '» (матч или концерт?)') : [];
  el.innerHTML = `<div class="rows">${rows.map(([a, b]) => `<div class="row" style="cursor:default"><span class="grow"><span class="t1">${esc(a)}</span><span class="t2">${esc(b)}</span></span></div>`).join('')}</div>
    <p class="small muted">${rec.length ? 'Приложение само нашло: ' + esc(rec.join('; ')) + '.' : 'Повторяющиеся замедления приложение найдёт само, когда одно место будет медленным в тот же день недели и час хотя бы дважды.'}${one.length ? ' Разовые: ' + esc(one.join('; ')) + '.' : ''}</p>`;
}
ACTIONS.iv = a => { store.set('interval', Number(a.dataset.v)); document.querySelectorAll('[data-act=iv]').forEach(b => b.setAttribute('aria-pressed', b === a)); };
ACTIONS.th = a => { store.set('theme', a.dataset.v); applyTheme(); document.querySelectorAll('[data-act=th]').forEach(b => b.setAttribute('aria-pressed', b === a)); };
ACTIONS.wipe = () => confirmSheet('Удалить все данные?', 'Все поездки, точки и маршруты на этом телефоне будут удалены. Сначала сделайте экспорт, если данные нужны.', 'Удалить всё', async () => {
  for (const s of STORES) for (const x of await DB.all(s)) await DB.del(s, x.id);
  toast('Удалено'); go('main', true);
}, true);
ACTIONS.unsample = async () => {
  const trips = (await DB.all('trips')).filter(t => t.demo);
  for (const t of trips) await DB.delTrip(t.id);
  for (const r of (await DB.all('routes')).filter(r => r.demo)) await DB.del('routes', r.id);
  toast('Убрано демо-поездок: ' + trips.length);
};
ACTIONS.sample = async () => {
  if (!window.CITY) { toast('Улицы ещё загружаются, попробуйте через секунду'); return; }
  toast('Строим пример поездок…');
  const n = await makeSample();
  toast('Добавлено: 3 маршрута и ' + n + ' демо-поездок'); go('history');
};
/** Пример данных: три маршрута по Кентрону и поездки за последние две недели, с треками по настоящим улицам. */
async function makeSample() {
  const SR = [
    { name: 'Площадь Республики → Каскад', from: [40.17765, 44.51255], to: [40.19105, 44.51520] },
    { name: 'Оперный театр → Сасунци Давид', from: [40.18620, 44.51480], to: [40.15610, 44.50930] },
    { name: 'Ереван Молл → Площадь Республики', from: [40.16420, 44.48520], to: [40.17765, 44.51255] }
  ];
  let count = 0; const now = Date.now(); let rng = 7;
  const rnd = () => { rng = (rng * 16807) % 2147483647; return rng / 2147483647; };
  for (const s of SR) {
    const rid = await DB.put('routes', { name: s.name, lat: s.to[0], lon: s.to[1], radius: 150, demo: true });
    const road = T.Router.route(window.CITY, s.from[0], s.from[1], s.to[0], s.to[1]); if (!road) continue;
    const line = road.line, cum = cumLen(line), total = cum[cum.length - 1];
    const hist = [];
    for (let k = 0; k < 6; k++) {
      const day = new Date(now - (13 - k * 2) * 86400000), peak = k % 2 === 0;
      day.setHours(peak ? 8 + (k % 3 ? 1 : 0) : 13 + (k % 3), Math.floor(rnd() * 50), 0, 0);
      const startMs = day.getTime();
      const jam = peak || rnd() < 0.3, prof = speedProfile(total, jam).map(p => ({ t: p.t * (0.85 + rnd() * 0.35), s: p.s }));
      prof[prof.length - 1].t = prof[prof.length - 2].t + 40;
      const est = T.estimate(hist, startMs, T.dist(s.from[0], s.from[1], s.to[0], s.to[1]));
      const pts = []; let arriveT = null;
      for (let tt = 0; tt <= prof[prof.length - 1].t; tt += 2) {
        let pos = prof.length - 1; for (let i = 0; i < prof.length; i++) if (prof[i].t > tt) { pos = i; break; }
        const a = prof[Math.max(0, pos - 1)], b = prof[pos], q = b.t > a.t ? Math.min(1, (tt - a.t) / (b.t - a.t)) : 1, ss = a.s + (b.s - a.s) * q;
        const [la, lo] = alongLine(line, cum, ss);
        pts.push({ t: startMs + tt * 1000, tDev: startMs + tt * 1000, lat: la + (rnd() - .5) * 2e-5, lon: lo + (rnd() - .5) * 2e-5, acc: 5 + rnd() * 5, speed: (b.s - a.s) / Math.max(1, b.t - a.t), heading: null, alt: 990 });
        if (arriveT == null && T.dist(la, lo, s.to[0], s.to[1]) < 50 && tt > 60) arriveT = startMs + tt * 1000 + 4000;
      }
      const endMs = arriveT || pts[pts.length - 1].t, dur = (endMs - startMs) / 1000;
      const yaMin = Math.max(1, Math.round(dur / 60 * (peak ? 0.7 + rnd() * 0.45 : 0.8 + rnd() * 0.45)));
      const t = { uid: 'DEMO-' + startMs.toString(36).toUpperCase(), carId: 'DEMO', routeId: rid, routeName: s.name, startMs, endMs, startLat: s.from[0], startLon: s.from[1],
        endLat: s.to[0], endLon: s.to[1], destLat: s.to[0], destLon: s.to[1], etaS: est ? est.etaS : null, p90S: est ? est.p90S : null, method: est ? est.method : null, n: est ? est.n : 0,
        yandexMin: yaMin, status: 'done', endReason: 'arrived', distanceM: total, pointCount: pts.length, valid: true, intervalS: 2, timeSource: 'device', gapS: 0, demo: true };
      const tid = await DB.put('trips', t);
      for (const p of pts) p.tripId = tid;
      await DB.putMany('points', pts);
      if (jam && rnd() < 0.5) await DB.put('events', { tripId: tid, t: startMs + Math.round(prof[3].t * 1000), type: 'closure', lat: null, lon: null });
      hist.push({ startMs, durationS: Math.round(dur) });
      count++;
    }
  }
  return count;
}

function waitCity() { return new Promise((res, rej) => { let n = 0; const t = setInterval(() => { if (window.CITY) { clearInterval(t); res(); } else if (window.CITY_ERR || ++n > 100) { clearInterval(t); rej(); } }, 100); }); }
/* ---------- тема ---------- */
const mq = matchMedia('(prefers-color-scheme: light)');
function applyTheme() {
  const th = store.get('theme', 'auto');
  const t = th === 'auto' ? (mq.matches ? 'light' : 'dark') : th;
  document.documentElement.dataset.theme = t;
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = t === 'light' ? '#ECE4D8' : '#14110F';
  CityMapView.redrawAll();
}
mq.addEventListener && mq.addEventListener('change', applyTheme);

/* ---------- запуск ---------- */
(async () => {
  applyTheme();
  // Внутри окна Claude (предпросмотр) GPS не работает: включаем демо и пример данных.
  let framed = false; try { framed = window.top !== window; } catch (e) { framed = true; }
  if (framed && store.get('demo') == null) store.set('demo', true);
  if (framed && store.get('authSkip') == null && !SYNC.joined()) store.set('authSkip', true);
  await DB.open();
  if (framed && store.get('consent', false) && !(await DB.all('routes')).length) await waitCity().then(makeSample).catch(() => { });
  await loadRoutes();
  if (store.get('consent', false)) { GPS.start(); await REC.resume(); }
  render();
  SYNC.loadModel().then(m => { if (m && SCREEN === 'main') updateMainEta(); });
  SYNC.run(); setInterval(() => SYNC.run(), 300000);
  AUTH.refresh();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
  setInterval(() => { if (SCREEN === 'main') { const g = $('#gps'); if (g) g.innerHTML = gpsLine(); } }, 5000);
  document.fonts && document.fonts.ready.then(() => CityMapView.redrawAll());
})();
window.TT = { DB, REC, GPS, store, makeSample, go, clock, PLAN, SYNC };
}
