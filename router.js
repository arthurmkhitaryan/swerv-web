/* Маршруты по улицам Армении, как в навигаторе: до трёх вариантов (быстрый, короткий, другой путь).
   Граф из armenia.bin: улица режется на куски между перекрёстками, поиск идёт по направленным кускам (A*),
   поэтому учитываются односторонние улицы, развороты и цена поворотов. Кольца без пометки «одностороннее»
   считаются односторонними по ходу рисования (так в OpenStreetMap рисуют круговое движение).
   Своих поездок достаточно — их скорости в то же время суток (час пик или нет) замедляют медленные места.
   Тот же алгоритм в Android-версии: Router.kt. */
(function (G) {
'use strict';
const T = G.T;
const R = T.Router = {};

const RES = 4, SERVICE = 5;
/** Какая доля скорости по знаку реально получается в городе без пробок (по классу дороги). */
const FLOW = [0.85, 0.75, 0.72, 0.7, 0.62, 0.5];
/** Насколько не хочется ехать по классу дороги при выборе быстрого пути (дворы и проезды — в крайнем случае). */
const PREF = [1, 1, 1, 1.03, 1.15, 2.2];
const CELL_LAT = 0.0006, CELL_LON = 0.0008;

R.LABELS = { fast: 'Быстрый', short: 'Короткий', fastshort: 'Быстрый и короткий', alt: 'Другой путь' };

/** Курс в градусах; точки в целых (широта × 1e5), поэтому косинус берём от широты / 1e5. */
function bearing(la1, lo1, la2, lo2) {
  const dy = la2 - la1, dx = (lo2 - lo1) * Math.cos(la1 / 1e5 * Math.PI / 180);
  return Math.atan2(dx, dy) * 180 / Math.PI;
}

/** Цена поворота в секундах: правостороннее движение, налево дольше, разворот почти запрещён. */
function turnSecs(rt, e, f) {
  const node = rt.eTo[e];
  if (rt.deg[node] <= 2) return 0;
  let d = rt.eH0[f] - rt.eH1[e];
  while (d > 180) d -= 360; while (d < -180) d += 360;
  const best = rt.bestCls[node], fromMinor = rt.eCls[e] > best, intoMajor = rt.eCls[f] <= 2 && rt.eCls[e] >= 3;
  // Улица изгибается на перекрёстке — это всё ещё «прямо»: самый прямой из возможных выездов
  // или та же улица дальше.
  let straight = Math.abs(d) < 35;
  if (!straight && Math.abs(d) < 100) {
    const nf = rt.c.nameIdx[rt.eWay[f]];
    if (nf >= 0 && nf === rt.c.nameIdx[rt.eWay[e]]) straight = true;
    else {
      let min = 999;
      for (let i = rt.first[node]; i < rt.first[node + 1]; i++) {
        const o = rt.out[i]; if (rt.eTo[o] === rt.eFrom[e] || rt.eCls[o] > RES) continue;
        let x = rt.eH0[o] - rt.eH1[e]; while (x > 180) x -= 360; while (x < -180) x += 360;
        min = Math.min(min, Math.abs(x));
      }
      straight = Math.abs(d) <= min + 1;
    }
  }
  let s;
  if (straight) s = rt.nMain[node] <= 2 ? 0 : fromMinor && best <= 2 ? 10 : 3; // прямо; съезды во дворы не считаем
  else if (Math.abs(d) <= 135) s = d > 0 ? 5 : (best <= 2 ? 22 : 12);         // направо / налево (через встречку большой дороги дольше)
  else s = 35;                                                                // крутой поворот почти назад
  if (intoMajor) s += 6;
  return s;
}

/** Граф строится один раз на город (≈0,2–0,5 с на телефоне). */
R.build = function (c) {
  if (c.router) return c.router;
  const P = c.lat.length;
  const key = new Map(), nodeOf = new Int32Array(P);
  let nodes = 0;
  for (let k = 0; k < P; k++) {
    const kk = c.lat[k] * 100000000 + c.lon[k];
    let id = key.get(kk); if (id === undefined) { id = nodes++; key.set(kk, id); }
    nodeOf[k] = id;
  }
  const drivable = w => c.cls[w] <= SERVICE;
  const deg = new Uint8Array(nodes), nMain = new Uint8Array(nodes), bestCls = new Uint8Array(nodes).fill(9);
  for (let w = 0; w < c.ways; w++) {
    if (!drivable(w)) continue;
    for (let k = c.start[w]; k < c.start[w + 1]; k++) {
      const n = nodeOf[k], ends = (k > c.start[w] ? 1 : 0) + (k < c.start[w + 1] - 1 ? 1 : 0);
      deg[n] = Math.min(250, deg[n] + ends);
      if (c.cls[w] <= RES) nMain[n] = Math.min(250, nMain[n] + ends);
      if (c.cls[w] < bestCls[n]) bestCls[n] = c.cls[w];
    }
  }
  // Метры от начала улицы до каждой точки.
  const cum = new Float32Array(P);
  for (let w = 0; w < c.ways; w++) for (let k = c.start[w] + 1; k < c.start[w + 1]; k++)
    cum[k] = cum[k - 1] + T.dist(c.lat[k - 1] / 1e5, c.lon[k - 1] / 1e5, c.lat[k] / 1e5, c.lon[k] / 1e5);
  // Кольцо: замкнутая улица до ~200 м поперёк без пометки — круговое движение по ходу рисования.
  const oneway = new Uint8Array(c.ways);
  for (let w = 0; w < c.ways; w++) {
    oneway[w] = c.oneway[w];
    const a = c.start[w], b = c.start[w + 1] - 1;
    if (!oneway[w] && drivable(w) && c.cls[w] <= RES && b - a >= 4 && nodeOf[a] === nodeOf[b]) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let k = a; k <= b; k++) { x0 = Math.min(x0, c.px[k]); x1 = Math.max(x1, c.px[k]); y0 = Math.min(y0, c.py[k]); y1 = Math.max(y1, c.py[k]); }
      const m = cum[b] / Math.PI; // диаметр по длине кольца
      if (m < 200 && Math.abs((x1 - x0) - (y1 - y0)) < Math.max(x1 - x0, y1 - y0) * 0.5) oneway[w] = 1;
    }
  }
  // Точки разреза: концы улицы и перекрёстки.
  const splitBase = new Int32Array(c.ways + 1), splits = [];
  for (let w = 0; w < c.ways; w++) {
    splitBase[w] = splits.length;
    if (!drivable(w)) continue;
    const a = c.start[w], b = c.start[w + 1] - 1;
    for (let k = a; k <= b; k++) if (k === a || k === b || deg[nodeOf[k]] >= 3) splits.push(k);
  }
  splitBase[c.ways] = splits.length;
  const S = Int32Array.from(splits);
  // Направленные куски: вперёд всегда, назад если не одностороннее.
  const segBase = new Int32Array(c.ways + 1);
  let segs = 0;
  for (let w = 0; w < c.ways; w++) { segBase[w] = segs; const n = splitBase[w + 1] - splitBase[w]; if (n > 1) segs += n - 1; }
  segBase[c.ways] = segs;
  const segFwd = new Int32Array(segs), segBwd = new Int32Array(segs).fill(-1);
  const E = segs * 2;
  const eFrom = new Int32Array(E), eTo = new Int32Array(E), eWay = new Int32Array(E), eK0 = new Int32Array(E), eK1 = new Int32Array(E);
  const eM = new Float32Array(E), eFree = new Float32Array(E), eCls = new Uint8Array(E), eH0 = new Float32Array(E), eH1 = new Float32Array(E);
  let ne = 0;
  const add = (w, k0, k1) => {
    const st = k1 > k0 ? 1 : -1;
    eFrom[ne] = nodeOf[k0]; eTo[ne] = nodeOf[k1]; eWay[ne] = w; eK0[ne] = k0; eK1[ne] = k1;
    eM[ne] = Math.abs(cum[k1] - cum[k0]); eCls[ne] = c.cls[w];
    eFree[ne] = eM[ne] / (Math.max(5, c.speed[w]) * FLOW[c.cls[w]] / 3.6);
    eH0[ne] = bearing(c.lat[k0], c.lon[k0], c.lat[k0 + st], c.lon[k0 + st]);
    eH1[ne] = bearing(c.lat[k1 - st], c.lon[k1 - st], c.lat[k1], c.lon[k1]);
    return ne++;
  };
  for (let w = 0; w < c.ways; w++) {
    for (let i = splitBase[w], j = 0; i < splitBase[w + 1] - 1; i++, j++) {
      const sg = segBase[w] + j;
      segFwd[sg] = add(w, S[i], S[i + 1]);
      if (!oneway[w]) segBwd[sg] = add(w, S[i + 1], S[i]);
    }
  }
  const outDeg = new Int32Array(nodes + 1), hasIn = new Uint8Array(nodes);
  for (let e = 0; e < ne; e++) { outDeg[eFrom[e]]++; hasIn[eTo[e]] = 1; }
  const first = new Int32Array(nodes + 1);
  for (let i = 0; i < nodes; i++) first[i + 1] = first[i] + outDeg[i];
  const fill = first.slice(0, nodes), out = new Int32Array(ne);
  for (let e = 0; e < ne; e++) out[fill[eFrom[e]]++] = e;
  let vmax = 1;
  for (let e = 0; e < ne; e++) if (eFree[e] > 0) vmax = Math.max(vmax, eM[e] / eFree[e]);
  const nLat = new Float64Array(nodes), nLon = new Float64Array(nodes);
  for (let k = 0; k < P; k++) { nLat[nodeOf[k]] = c.lat[k] / 1e5; nLon[nodeOf[k]] = c.lon[k] / 1e5; }
  c.router = { c, P, nodes, nodeOf, deg, nMain, bestCls, cum, oneway, splitBase, S, segBase, segFwd, segBwd, E: ne,
    eFrom, eTo, eWay, eK0, eK1, eM, eFree, eCls, eH0, eH1, first, out, hasIn, vmax, nLat, nLon,
    eTime: eFree, eLevel: null };
  return c.router;
};

/* ---------- скорости из своих поездок ---------- */
/** Сетка медианных скоростей по своим поездкам: [{startMs, destLat, destLon, points:[{t,lat,lon,speed}]}]. */
R.speedGrid = function (trips, peak) {
  const cells = new Map();
  for (const t of trips) {
    if (peak != null && T.isPeak(t.startMs) !== peak) continue;
    const p = t.points; if (!p || p.length < 3) continue;
    const s0 = p[0];
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i];
      if (T.dist(s0.lat, s0.lon, b.lat, b.lon) < 100 || (t.destLat != null && T.dist(b.lat, b.lon, t.destLat, t.destLon) < 100)) continue;
      let v = b.speed;
      if (v == null || v < 0) { const dt = (b.t - a.t) / 1000; if (dt <= 0 || dt > 30) continue; v = T.dist(a.lat, a.lon, b.lat, b.lon) / dt; }
      const k = Math.floor(b.lat / CELL_LAT) * 1000000 + Math.floor(b.lon / CELL_LON);
      let arr = cells.get(k); if (!arr) cells.set(k, arr = []);
      arr.push(v);
    }
  }
  const grid = new Map();
  for (const [k, arr] of cells) { if (arr.length < 4) continue; arr.sort((x, y) => x - y); grid.set(k, arr[arr.length >> 1]); }
  return grid;
};

/** Время каждого куска с учётом своих поездок. grid — Map клетка → скорость (старый вариант: берём, только если медленнее)
 *  или функция (широта, долгота, курс) → скорость из learn.js: тогда скорость своих поездок берётся и когда она выше
 *  (до 1,4 скорости по знаку), а eLearn хранит долю куска, где были свои данные. */
R.applySpeeds = function (rt, grid) {
  const c = rt.c, fn = typeof grid === 'function' ? grid : null;
  if (!grid || (!fn && !grid.size) || (fn && !fn.cells.size)) { rt.eTime = rt.eFree; rt.eLevel = null; rt.eLearn = null; return 0; }
  const eTime = new Float32Array(rt.E), eLevel = new Uint8Array(rt.E), eLearn = fn ? new Float32Array(rt.E) : null;
  let used = 0;
  for (let e = 0; e < rt.E; e++) {
    const k0 = rt.eK0[e], k1 = rt.eK1[e], st = k1 > k0 ? 1 : -1, w = rt.eWay[e];
    const vFree = Math.max(5, c.speed[w]) * FLOW[c.cls[w]] / 3.6;
    let secs = 0, hit = false, lm = 0;
    for (let k = k0; k !== k1; k += st) {
      const d = Math.abs(rt.cum[k + st] - rt.cum[k]);
      const la = (c.lat[k] + c.lat[k + st]) / 2e5, lo = (c.lon[k] + c.lon[k + st]) / 2e5, key = Math.floor(la / CELL_LAT) * 1000000 + Math.floor(lo / CELL_LON);
      if (fn) {
        let v = fn.cells.has(key) ? fn(la, lo, bearing(c.lat[k], c.lon[k], c.lat[k + st], c.lon[k + st])) : undefined;
        if (v != null) { v = Math.max(1, Math.min(v, vFree * 1.4)); secs += d / v; lm += d; if (v < vFree * 0.95) hit = true; } else secs += d / vFree;
      } else {
        const v = grid.get(key);
        if (v != null && v < vFree) { secs += d / Math.max(1, v); hit = true; } else secs += d / vFree;
      }
    }
    eTime[e] = Math.min(secs, rt.eFree[e] * 8);
    if (eLearn) eLearn[e] = rt.eM[e] > 0 ? Math.min(1, lm / rt.eM[e]) : 0;
    if (hit) { used++; const r = eTime[e] / Math.max(0.1, rt.eFree[e]); eLevel[e] = r > 3 ? 3 : r > 1.9 ? 2 : r > 1.3 ? 1 : 0; }
  }
  rt.eTime = eTime; rt.eLevel = eLevel; rt.eLearn = eLearn;
  return used;
};

/* ---------- привязка точки к улице ---------- */
function snap(rt, la, lo) {
  const c = rt.c, a = la * 1e5, b = lo * 1e5, cs = Math.cos(la * Math.PI / 180);
  let best = -1, bd = Infinity, bw = -1;
  for (let w = 0; w < c.ways; w++) {
    if (c.cls[w] > SERVICE || rt.splitBase[w + 1] - rt.splitBase[w] < 2) continue;
    const pen = c.cls[w] === SERVICE ? 4 : 1;
    for (let k = c.start[w]; k < c.start[w + 1]; k++) {
      const dy = c.lat[k] - a, dx = (c.lon[k] - b) * cs, d = (dx * dx + dy * dy) * pen;
      if (d < bd) { bd = d; best = k; bw = w; }
    }
  }
  // Дальше 3 км от любой дороги (соседняя страна, горы) — встроенных улиц там нет.
  if (best < 0 || Math.sqrt(bd / (c.cls[bw] === SERVICE ? 4 : 1)) > 3000) return null;
  // Кусок улицы, где лежит точка, и его направленные куски.
  const i0 = rt.splitBase[bw], i1 = rt.splitBase[bw + 1];
  let j = i0; while (j < i1 - 2 && rt.S[j + 1] <= best) j++;
  const sg = rt.segBase[bw] + (j - i0);
  const edges = [rt.segFwd[sg]]; if (rt.segBwd[sg] >= 0) edges.push(rt.segBwd[sg]);
  // Если точка ровно на перекрёстке, подходят и куски соседних улиц.
  const n = rt.nodeOf[best];
  return { k: best, way: bw, node: n, edges, atNode: rt.deg[n] >= 3 || best === rt.c.start[bw] || best === rt.c.start[bw + 1] - 1,
    lat: c.lat[best] / 1e5, lon: c.lon[best] / 1e5 };
}
/** Доля куска e от его начала до точки k (точка лежит на этом куске). */
function shareTo(rt, e, k) { return rt.eM[e] > 0 ? Math.min(1, Math.abs(rt.cum[k] - rt.cum[rt.eK0[e]]) / rt.eM[e]) : 0; }

/* ---------- поиск ---------- */
function edgeCost(rt, e, mode, pen) {
  const base = mode === 'dist' ? rt.eM[e] * (rt.eCls[e] === SERVICE ? 1.6 : rt.eCls[e] === RES ? 1.05 : 1)
    : rt.eTime[e] * PREF[rt.eCls[e]];
  return pen ? base * pen[e] : base;
}
function turnCost(rt, e, f, mode) { const s = turnSecs(rt, e, f); return mode === 'dist' ? s * 1.5 : s; }

/** A* по направленным кускам. Возвращает {edges, startK, endK} или null. */
function search(rt, from, to, mode, pen) {
  const E = rt.E, g = new Float32Array(E).fill(Infinity), prev = new Int32Array(E).fill(-1), done = new Uint8Array(E);
  const tLat = to.lat, tLon = to.lon, hk = mode === 'dist' ? 1 : 1 / rt.vmax;
  const h = e => { const n = rt.eTo[e]; return T.dist(rt.nLat[n], rt.nLon[n], tLat, tLon) * hk * 0.95; };
  // Цели: куски, на которых лежит финиш (или все въезды в перекрёсток финиша).
  const goal = new Map();
  for (const e of to.edges) goal.set(e, shareTo(rt, e, to.k));
  if (to.atNode) for (let e = 0; e < E; e++) if (rt.eTo[e] === to.node && !goal.has(e)) goal.set(e, 1);
  let hkA = new Float32Array(1024), hvA = new Int32Array(1024), hs = 0;
  const push = (k, v) => {
    if (hs === hkA.length) { const a = new Float32Array(hs * 2); a.set(hkA); hkA = a; const b = new Int32Array(hs * 2); b.set(hvA); hvA = b; }
    let i = hs++; while (i > 0) { const p = (i - 1) >> 1; if (hkA[p] <= k) break; hkA[i] = hkA[p]; hvA[i] = hvA[p]; i = p; }
    hkA[i] = k; hvA[i] = v;
  };
  const popKey = () => hkA[0];
  const pop = () => {
    const v = hvA[0], k = hkA[--hs], x = hvA[hs]; let i = 0;
    while (true) { let ch = 2 * i + 1; if (ch >= hs) break; if (ch + 1 < hs && hkA[ch + 1] < hkA[ch]) ch++; if (hkA[ch] >= k) break; hkA[i] = hkA[ch]; hvA[i] = hvA[ch]; i = ch; }
    if (hs > 0) { hkA[i] = k; hvA[i] = x; }
    return v;
  };
  let best = Infinity, bestPrev = -1, bestEdge = -1, direct = false;
  // Старт: с середины своего куска в обе разрешённые стороны (или со всех выездов перекрёстка).
  const starts = new Map();
  for (const e of from.edges) starts.set(e, 1 - shareTo(rt, e, from.k));
  if (from.atNode) for (let i = rt.first[from.node]; i < rt.first[from.node + 1]; i++) { const e = rt.out[i]; if (!starts.has(e)) starts.set(e, 1); }
  for (const [e, rem] of starts) {
    const cost = edgeCost(rt, e, mode, pen) * rem;
    if (goal.has(e)) {
      const pos = 1 - rem, gs = goal.get(e);
      if (gs >= pos - 1e-6) { const d = edgeCost(rt, e, mode, pen) * (gs - pos); if (d < best) { best = d; bestPrev = -1; bestEdge = e; direct = true; } }
    }
    if (cost < g[e]) { g[e] = cost; prev[e] = -2; push(cost + h(e), e); }
  }
  while (hs > 0) {
    if (popKey() >= best) break;
    const e = pop(); if (done[e]) continue; done[e] = 1;
    const u = rt.eTo[e], back = rt.eFrom[e];
    for (let i = rt.first[u]; i < rt.first[u + 1]; i++) {
      const f = rt.out[i];
      if (rt.eTo[f] === back && rt.eWay[f] === rt.eWay[e] && rt.eK0[f] === rt.eK1[e] && rt.deg[u] > 1) continue; // разворот
      const base = g[e] + turnCost(rt, e, f, mode);
      const gs = goal.get(f);
      if (gs !== undefined) { const d = base + edgeCost(rt, f, mode, pen) * gs; if (d < best) { best = d; bestPrev = e; bestEdge = f; direct = false; } }
      const nd = base + edgeCost(rt, f, mode, pen);
      if (nd < g[f]) { g[f] = nd; prev[f] = e; push(nd + h(f), f); }
    }
  }
  if (bestEdge < 0) return null;
  const edges = [bestEdge];
  if (!direct) for (let e = bestPrev; e >= 0; e = prev[e]) edges.push(e);
  edges.reverse();
  return { edges, startK: from.k, endK: to.k, direct };
}
function segOf(rt, e) {
  const w = rt.eWay[e], lo = Math.min(rt.eK0[e], rt.eK1[e]);
  const i0 = rt.splitBase[w];
  let j = i0; while (rt.S[j] !== lo) j++;
  return rt.segBase[w] + (j - i0);
}

/** Линия, длина и время найденного пути (время без «нежеланий», только дорога и повороты). */
function describe(rt, p) {
  const c = rt.c, line = [], levels = [];
  let meters = 0, secs = 0, learned = 0;
  const E = p.edges;
  for (let i = 0; i < E.length; i++) {
    const e = E[i], k0 = rt.eK0[e], k1 = rt.eK1[e], st = k1 > k0 ? 1 : -1;
    let a = i === 0 ? p.startK : k0, b = i === E.length - 1 ? p.endK : k1;
    if (i === 0 && !onEdge(rt, e, a)) a = k0;
    if (i === E.length - 1 && !onEdge(rt, e, b)) b = k1;
    const part = rt.eM[e] > 0 ? Math.abs(rt.cum[b] - rt.cum[a]) / rt.eM[e] : 0;
    meters += rt.eM[e] * part; secs += rt.eTime[e] * part; if (rt.eLearn) learned += rt.eLearn[e] * rt.eM[e] * part;
    if (i > 0) secs += turnSecs(rt, E[i - 1], e);
    const lvl = rt.eLevel ? rt.eLevel[e] : 0;
    for (let k = a; ; k += st) {
      if (!(line.length && i > 0 && k === a)) { line.push(c.lat[k] / 1e5, c.lon[k] / 1e5); levels.push(lvl); }
      if (k === b) break;
      if ((st > 0 && k > b) || (st < 0 && k < b)) break;
    }
  }
  return { line, levels, meters, secs, edges: E, learned: meters > 0 ? learned / meters : 0 };
}
function onEdge(rt, e, k) {
  if (rt.eWay[e] < 0) return false;
  const w = rt.eWay[e], lo = Math.min(rt.eK0[e], rt.eK1[e]), hi = Math.max(rt.eK0[e], rt.eK1[e]);
  return k >= lo && k <= hi && k >= rt.c.start[w] && k < rt.c.start[w + 1];
}

/** Доля длины пути a, проходящая по тем же кускам, что путь b (в любую сторону). */
function overlap(rt, a, b) {
  const set = new Set();
  for (const e of b.edges) set.add(segOf(rt, e));
  let m = 0;
  for (const e of a.edges) if (set.has(segOf(rt, e))) m += rt.eM[e];
  let tot = 0; for (const e of a.edges) tot += rt.eM[e];
  return tot > 0 ? m / tot : 1;
}

/** Один путь (для демо и примера данных): быстрый. */
R.route = function (c, fLat, fLon, tLat, tLon) {
  const v = R.variants(c, fLat, fLon, tLat, tLon, { only: 'fast' });
  return v && v.length ? v[0] : null;
};

/**
 * До трёх вариантов: быстрый (по нашему времени), короткий (по метрам) и другой путь —
 * быстрый при «штрафе» за куски, уже занятые первыми двумя (×1,7 и ×1,4); берём его, если он
 * совпадает с каждым из них меньше чем на 70% длины и дольше быстрого не больше чем в 1,6 раза.
 * Если быстрый и короткий совпали, ищем два других пути.
 */
R.variants = function (c, fLat, fLon, tLat, tLon, opt = {}) {
  if (!T.cityCovers(fLat, fLon) || !T.cityCovers(tLat, tLon)) return null;
  const rt = R.build(c);
  const from = snap(rt, fLat, fLon), to = snap(rt, tLat, tLon);
  if (!from || !to) return null;
  const mk = (kind, p) => { const d = describe(rt, p); return Object.assign(d, { kind, label: R.LABELS[kind], offline: true }); };
  const fp = search(rt, from, to, 'time');
  if (!fp) return null;
  const F = mk('fast', fp), list = [F];
  if (opt.only === 'fast') return list;
  const sp = search(rt, from, to, 'dist');
  if (sp) {
    const Sh = mk('short', sp);
    const same = overlap(rt, Sh, F) > 0.85 && overlap(rt, F, Sh) > 0.85 || Sh.meters > F.meters * 0.98;
    if (same) { F.kind = 'fastshort'; F.label = R.LABELS.fastshort; } else list.push(Sh);
  }
  const pen = new Float32Array(rt.E).fill(1);
  const mark = (v, k) => { for (const e of v.edges) { pen[e] *= k; const sg = segOf(rt, e), o = rt.segFwd[sg] === e ? rt.segBwd[sg] : rt.segFwd[sg]; if (o >= 0) pen[o] *= k; } };
  mark(F, 1.7); if (list.length > 1) mark(list[1], 1.4);
  for (let tries = 0; tries < 5 && list.length < 3; tries++) {
    const ap = search(rt, from, to, 'time', pen);
    if (!ap) break;
    const A = mk('alt', ap);
    const ok = list.every(v => overlap(rt, A, v) < 0.7) && A.secs <= F.secs * 1.6 + 60 && A.meters <= Math.min(...list.map(v => v.meters)) * 1.9 + 300;
    if (ok) list.push(A);
    mark(A, ok ? 1.5 : 1.35);
  }
  // Если быстрый совпал с коротким, второй «другой путь» получает номер.
  const alts = list.filter(v => v.kind === 'alt');
  if (alts.length > 1) alts.forEach((v, i) => { v.label = R.LABELS.alt + ' ' + (i + 1); });
  return list;
};

/** Точка для подписи со временем: на средней части пути, подальше от других вариантов. */
R.anchors = function (list) {
  return list.map((v, i) => {
    const L = v.line, n = L.length / 2; let best = null, bd = -1;
    for (let k = Math.floor(n * 0.25); k <= Math.floor(n * 0.75); k++) {
      let md = Infinity;
      list.forEach((o, j) => { if (j !== i) for (let q = 0; q < o.line.length; q += 4) md = Math.min(md, T.dist(L[k * 2], L[k * 2 + 1], o.line[q], o.line[q + 1])); });
      if (md > bd) { bd = md; best = [L[k * 2], L[k * 2 + 1]]; }
    }
    return best || [L[0], L[1]];
  });
};

/** «Через …»: улица, по которой вариант идёт дольше всего и которой нет в подписях других вариантов. */
R.vias = function (c, list) {
  const rt = c.router, used = new Set();
  return list.map(v => {
    if (!v.edges || !rt) return '';
    const m = new Map();
    for (const e of v.edges) { const ni = c.nameIdx[rt.eWay[e]]; if (ni >= 0) m.set(ni, (m.get(ni) || 0) + rt.eM[e]); }
    const names = [...m.entries()].sort((a, b) => b[1] - a[1]).map(x => c.names[x[0]]);
    const pick = names.find(n => !used.has(n)) || names[0] || '';
    used.add(pick);
    return pick;
  });
};
})(typeof window !== 'undefined' ? window : globalThis);
