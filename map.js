/* Карта: улицы и трассы Армении из встроенного файла, без тайлов и без интернета. Рисуется на canvas. */
(function (G) {
'use strict';
const T = G.T;
const BZ = T.CITY.BASE_Z;
// Ширина линии в пикселях на зуме 15 для классов: магистраль, главная, вторичная, третичная, жилая, служебная, пешеходная.
const WIDTH = [8, 7, 6, 5, 3.4, 1.6, 2.2];
const maxClass = z => z < 9.5 ? 0 : z < 12.5 ? 1 : z < 13.5 ? 3 : z < 16.3 ? 4 : z < 17 ? 5 : 6;

function palette() {
  const s = getComputedStyle(document.documentElement);
  const v = n => s.getPropertyValue(n).trim();
  return {
    bg: v('--map-bg'), fill: [v('--rd-0'), v('--rd-1'), v('--rd-2'), v('--rd-3'), v('--rd-4'), v('--rd-5'), v('--rd-6')],
    casing: v('--rd-case'), label: v('--map-label'), halo: v('--map-bg'), ink: v('--ink'), card: v('--card'), accent: v('--accent'),
    speed: [v('--jam'), v('--heavy'), v('--dense'), v('--free')], me: v('--me'), plan: v('--plan'), route: v('--route'), alt: v('--route-alt')
  };
}

class CityMapView {
  constructor(el, opts = {}) {
    this.el = el; this.opts = opts;
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', opts.label || 'Карта');
    el.appendChild(this.canvas);
    this.zoom = 14.6; this.lat = 40.1792; this.lon = 44.5133;
    this.plan = null; this.track = null; this.markers = []; this.tracks = []; this.routes = []; this.bubbles = [];
    this.pointers = new Map(); this.follow = false;
    const zb = document.createElement('div'); zb.className = 'zoom';
    zb.innerHTML = '<button type="button" aria-label="Приблизить">+</button><button type="button" aria-label="Отдалить">−</button>';
    zb.children[0].onclick = e => { e.stopPropagation(); this.zoomBy(1); };
    zb.children[1].onclick = e => { e.stopPropagation(); this.zoomBy(-1); };
    el.appendChild(zb);
    const att = document.createElement('div'); att.className = 'attr'; att.textContent = '© участники OpenStreetMap';
    el.appendChild(att);
    this.bind();
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(el);
    this.resize();
    CityMapView.all.add(this);
  }
  destroy() { this.ro.disconnect(); CityMapView.all.delete(this); }
  resize() {
    const r = this.el.getBoundingClientRect(), dpr = Math.min(3, G.devicePixelRatio || 1);
    this.w = Math.max(1, r.width); this.h = Math.max(1, r.height); this.dpr = dpr;
    this.canvas.width = Math.round(this.w * dpr); this.canvas.height = Math.round(this.h * dpr);
    this.canvas.style.width = this.w + 'px'; this.canvas.style.height = this.h + 'px';
    if (this.pendingFit) { const f = this.pendingFit; this.pendingFit = null; this.fit(f.line, f.pad); }
    this.draw();
  }
  setCenter(lat, lon, z) { this.lat = lat; this.lon = lon; if (z != null) this.zoom = z; this.draw(); }
  zoomBy(d, cx, cy) {
    const nz = Math.max(7, Math.min(18.5, this.zoom + d));
    if (cx != null) {
      const [la, lo] = this.toLatLon(cx, cy);
      this.zoom = nz;
      const [x, y] = this.toScreen(la, lo);
      this.pan(x - cx, y - cy);
    } else { this.zoom = nz; }
    this.draw();
  }
  pan(dx, dy) {
    const x = T.lonToX(this.lon, this.zoom) + dx, y = T.latToY(this.lat, this.zoom) + dy;
    this.lon = T.xToLon(x, this.zoom); this.lat = T.yToLat(y, this.zoom);
  }
  left() { return T.lonToX(this.lon, this.zoom) - this.w / 2; }
  top() { return T.latToY(this.lat, this.zoom) - this.h / 2; }
  toScreen(lat, lon) { return [T.lonToX(lon, this.zoom) - this.left(), T.latToY(lat, this.zoom) - this.top()]; }
  toLatLon(x, y) { return [T.yToLat(y + this.top(), this.zoom), T.xToLon(x + this.left(), this.zoom)]; }
  /** Подогнать карту под линию [lat, lon, lat, lon, ...]. */
  fit(line, pad = 40) {
    if (!line || line.length < 2) return;
    if (this.w < 10) { this.pendingFit = { line, pad }; return; }
    let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
    for (let i = 0; i < line.length; i += 2) { a = Math.min(a, line[i]); b = Math.max(b, line[i]); c = Math.min(c, line[i + 1]); d = Math.max(d, line[i + 1]); }
    this.lat = (a + b) / 2; this.lon = (c + d) / 2;
    let z = 17.5;
    while (z > 7) {
      const w = T.lonToX(d, z) - T.lonToX(c, z), h = T.latToY(a, z) - T.latToY(b, z);
      if (w <= this.w - pad * 2 && h <= this.h - pad * 2) break;
      z -= 0.25;
    }
    this.zoom = z;
    this.lat = T.yToLat((T.latToY(a, z) + T.latToY(b, z)) / 2, z);
    this.draw();
  }
  bind() {
    const c = this.canvas;
    c.style.touchAction = 'none';
    c.addEventListener('pointerdown', e => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY, x0: e.offsetX, y0: e.offsetY, t: Date.now() });
      if (this.pointers.size === 2) this.pinch = this.pinchState();
    });
    c.addEventListener('pointermove', e => {
      const p = this.pointers.get(e.pointerId); if (!p) return;
      if (this.pointers.size === 1) { this.pan(p.x - e.offsetX, p.y - e.offsetY); this.follow = false; this.draw(); }
      p.x = e.offsetX; p.y = e.offsetY;
      if (this.pointers.size === 2 && this.pinch) {
        const s = this.pinchState();
        if (this.pinch.d > 0 && s.d > 0) this.zoomBy(Math.log2(s.d / this.pinch.d), s.x, s.y);
        this.pan(this.pinch.x - s.x, this.pinch.y - s.y); this.draw();
        this.pinch = s; this.follow = false;
      }
    });
    const up = e => {
      const p = this.pointers.get(e.pointerId); if (!p) return;
      this.pointers.delete(e.pointerId); this.pinch = null;
      const moved = Math.hypot(e.offsetX - p.x0, e.offsetY - p.y0);
      if (moved < 8 && Date.now() - p.t < 500 && this.pointers.size === 0 && this.opts.onRoute && this.routes.length) {
        const i = this.routeAt(e.offsetX, e.offsetY);
        if (i >= 0) { this.opts.onRoute(i); return; }
      }
      if (moved < 8 && Date.now() - p.t < 500 && this.pointers.size === 0 && this.opts.onTap) {
        const [la, lo] = this.toLatLon(e.offsetX, e.offsetY); this.opts.onTap(la, lo);
      }
    };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', e => { e.preventDefault(); this.zoomBy(-e.deltaY / 300, e.offsetX, e.offsetY); }, { passive: false });
    c.addEventListener('dblclick', e => this.zoomBy(1, e.offsetX, e.offsetY));
  }
  /** Какой вариант маршрута под пальцем: сначала подпись со временем, потом линия ближе 22 px. */
  routeAt(x, y) {
    for (const b of this.bubbles) if (x >= b.x - 6 && x <= b.x + b.w + 6 && y >= b.y - 6 && y <= b.y + b.h + 6) return b.i;
    let best = -1, bd = 22;
    this.routes.forEach((r, i) => {
      const L = r.line;
      for (let k = 2; k < L.length; k += 2) {
        const [x0, y0] = this.toScreen(L[k - 2], L[k - 1]), [x1, y1] = this.toScreen(L[k], L[k + 1]);
        const dx = x1 - x0, dy = y1 - y0, q = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / Math.max(1e-6, dx * dx + dy * dy)));
        const d = Math.hypot(x - x0 - q * dx, y - y0 - q * dy);
        if (d < bd || (d === bd && r.selected)) { bd = d; best = i; }
      }
    });
    return best;
  }
  pinchState() {
    const [a, b] = [...this.pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  }
  draw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }
  render() {
    const ctx = this.canvas.getContext('2d'), P = palette();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = P.bg; ctx.fillRect(0, 0, this.w, this.h);
    const c = G.CITY;
    if (c) this.drawCity(ctx, c, P);
    else { ctx.fillStyle = P.label; ctx.font = '500 14px Onest, system-ui'; ctx.textAlign = 'center'; ctx.fillText('Загружаем улицы…', this.w / 2, this.h / 2); }
    this.drawOverlays(ctx, P);
  }
  drawCity(ctx, c, P) {
    const z = this.zoom, s = 2 ** (z - BZ);
    const ox = this.left() - T.lonToX(T.CITY.LON0, z), oy = this.top() - T.latToY(T.CITY.LAT1, z);
    const vx0 = (ox - 20) / s, vy0 = (oy - 20) / s, vx1 = (ox + this.w + 20) / s, vy1 = (oy + this.h + 20) / s;
    const mc = maxClass(z), paths = [], any = [];
    for (let k = 0; k < 7; k++) paths.push(new Path2D());
    for (let w = 0; w < c.ways; w++) {
      const cl = c.cls[w]; if (cl > mc) continue;
      const b = c.bbox; if (b[w * 4 + 2] < vx0 || b[w * 4] > vx1 || b[w * 4 + 3] < vy0 || b[w * 4 + 1] > vy1) continue;
      const p = paths[cl], a = c.start[w];
      p.moveTo(c.px[a] * s - ox, c.py[a] * s - oy);
      for (let k = a + 1; k < c.start[w + 1]; k++) p.lineTo(c.px[k] * s - ox, c.py[k] * s - oy);
      any[cl] = true;
    }
    const f = Math.min(4, Math.max(0.3, 2 ** ((z - 15) * 0.75)));
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (P.casing) for (let k = 6; k >= 0; k--) {
      if (!any[k] || k > 3) continue;
      ctx.strokeStyle = P.casing; ctx.lineWidth = WIDTH[k] * f + 1.6; ctx.stroke(paths[k]);
    }
    for (let k = 6; k >= 0; k--) { if (!any[k]) continue; ctx.strokeStyle = P.fill[k]; ctx.lineWidth = WIDTH[k] * f; ctx.stroke(paths[k]); }
    if (z >= 13) this.drawLabels(ctx, c, P, s, ox, oy, vx0, vy0, vx1, vy1, z < 14 ? Math.min(mc, 1) : mc);
  }
  drawLabels(ctx, c, P, s, ox, oy, vx0, vy0, vx1, vy1, mc) {
    const size = this.zoom >= 16.5 ? 12.5 : this.zoom >= 14 ? 11.5 : 10.5;
    ctx.font = '500 ' + size + 'px Onest, "Noto Sans Armenian", system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3.2; ctx.strokeStyle = P.halo; ctx.fillStyle = P.label;
    const taken = [], used = new Map(); let count = 0;
    const W = this.w, H = this.h;
    for (let cl = 0; cl <= Math.min(mc, 4); cl++) {
      for (let w = 0; w < c.lcls.length; w++) {
        if (count >= 40) return;
        if (c.lcls[w] !== cl || c.lname[w] < 0) continue;
        const b = c.lbbox; if (b[w * 4 + 2] < vx0 || b[w * 4] > vx1 || b[w * 4 + 3] < vy0 || b[w * 4 + 1] > vy1) continue;
        const name = c.names[c.lname[w]], tw = ctx.measureText(name).width;
        const a0 = c.lstart[w], a1 = c.lstart[w + 1];
        let rs = -1, bs = -1, be = -1, bl = 0, len = 0;
        for (let k = a0; k < a1; k++) {
          const x = c.lpx[k] * s - ox, y = c.lpy[k] * s - oy;
          if (!(x > 24 && x < W - 24 && y > 16 && y < H - 16)) { rs = -1; continue; }
          if (rs < 0) { rs = k; len = 0; continue; }
          len += Math.hypot(x - (c.lpx[k - 1] * s - ox), y - (c.lpy[k - 1] * s - oy));
          if (len > bl) { bl = len; bs = rs; be = k; }
        }
        if (bs < 0 || bl < tw + 16) continue;
        const at = target => {
          let acc = 0;
          for (let k = bs + 1; k <= be; k++) {
            const xa = c.lpx[k - 1] * s - ox, ya = c.lpy[k - 1] * s - oy, xb = c.lpx[k] * s - ox, yb = c.lpy[k] * s - oy, d = Math.hypot(xb - xa, yb - ya);
            if (acc + d >= target && d > 0) { const q = (target - acc) / d; return [xa + (xb - xa) * q, ya + (yb - ya) * q]; }
            acc += d;
          }
          return [c.lpx[be] * s - ox, c.lpy[be] * s - oy];
        };
        const p0 = at(bl / 2 - tw / 2), p1 = at(bl / 2 + tw / 2), pm = at(bl / 2);
        if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < tw * 0.85) continue;
        const seen = used.get(c.lname[w]) || [];
        if (seen.some(q => Math.hypot(q[0] - pm[0], q[1] - pm[1]) < 220)) continue;
        const half = tw / 2 + 4, r = [pm[0] - half, pm[1] - half, pm[0] + half, pm[1] + half];
        if (taken.some(q => q[0] < r[2] && q[2] > r[0] && q[1] < r[3] && q[3] > r[1])) continue;
        taken.push(r); seen.push(pm); used.set(c.lname[w], seen);
        let ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
        if (ang > Math.PI / 2) ang -= Math.PI; if (ang < -Math.PI / 2) ang += Math.PI;
        ctx.save(); ctx.translate(pm[0], pm[1]); ctx.rotate(ang);
        ctx.strokeText(name, 0, 0); ctx.fillText(name, 0, 0); ctx.restore();
        count++;
      }
    }
  }
  line(ctx, line, width, color) {
    ctx.beginPath();
    for (let i = 0; i < line.length; i += 2) { const [x, y] = this.toScreen(line[i], line[i + 1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.lineWidth = width; ctx.strokeStyle = color; ctx.stroke();
  }
  drawTrack(ctx, tr, P, width) {
    if (!tr || tr.line.length < 4) return;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    this.line(ctx, tr.line, width + 4, P.bg);
    for (let i = 0; i < tr.cls.length; i++) {
      const [x0, y0] = this.toScreen(tr.line[i * 2], tr.line[i * 2 + 1]), [x1, y1] = this.toScreen(tr.line[i * 2 + 2], tr.line[i * 2 + 3]);
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineWidth = width; ctx.strokeStyle = P.speed[tr.cls[i]]; ctx.stroke();
    }
  }
  drawOverlays(ctx, P) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (this.plan && this.plan.length >= 4) {
      this.line(ctx, this.plan, 9, P.bg);
      this.line(ctx, this.plan, 5, P.plan);
    }
    this.drawRoutes(ctx, P);
    for (const t of this.tracks) this.drawTrack(ctx, t, P, 4.5);
    this.drawTrack(ctx, this.track, P, 6);
    for (const m of this.markers) this.drawMarker(ctx, m, P);
    this.drawBubbles(ctx, P);
  }
  /** Варианты маршрута, как в навигаторе: другие серым под выбранным, выбранный цветом, пробки по своим поездкам поверх. */
  drawRoutes(ctx, P) {
    const rs = this.routes; if (!rs.length) return;
    const order = rs.map((r, i) => i).sort((a, b) => (rs[a].selected ? 1 : 0) - (rs[b].selected ? 1 : 0));
    for (const i of order) {
      const r = rs[i]; if (!r.line || r.line.length < 4) continue;
      if (r.selected) {
        this.line(ctx, r.line, 11, P.bg); this.line(ctx, r.line, 7, P.route);
        if (r.levels) for (let k = 1; k < r.levels.length; k++) {
          const lv = r.levels[k]; if (!lv) continue;
          const [x0, y0] = this.toScreen(r.line[k * 2 - 2], r.line[k * 2 - 1]), [x1, y1] = this.toScreen(r.line[k * 2], r.line[k * 2 + 1]);
          ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineWidth = 7; ctx.strokeStyle = P.speed[3 - lv]; ctx.stroke();
        }
      } else { this.line(ctx, r.line, 9, P.bg); this.line(ctx, r.line, 5.5, P.alt); }
    }
  }
  drawBubbles(ctx, P) {
    this.bubbles = [];
    this.routes.forEach((r, i) => {
      if (!r.tag || r.anchor == null) return;
      const [x, y] = this.toScreen(r.anchor[0], r.anchor[1]);
      ctx.font = '600 13px Onest, system-ui';
      const w = ctx.measureText(r.tag).width + 16, h = 24, bx = Math.max(4, Math.min(this.w - w - 4, x - w / 2)), by = Math.max(4, Math.min(this.h - h - 4, y - h - 8));
      ctx.beginPath(); ctx.roundRect ? ctx.roundRect(bx, by, w, h, 8) : ctx.rect(bx, by, w, h);
      ctx.fillStyle = r.selected ? P.route : P.card; ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = r.selected ? P.route : P.alt; ctx.stroke();
      ctx.fillStyle = r.selected ? '#fff' : P.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(r.tag, bx + w / 2, by + h / 2 + 0.5);
      this.bubbles.push({ i, x: bx, y: by, w, h });
    });
  }
  drawMarker(ctx, m, P) {
    const [x, y] = this.toScreen(m.lat, m.lon);
    if (x < -30 || y < -30 || x > this.w + 30 || y > this.h + 30) return;
    if (m.kind === 'start') {
      ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.fillStyle = P.card; ctx.fill(); ctx.lineWidth = 4; ctx.strokeStyle = P.ink; ctx.stroke();
    } else if (m.kind === 'finish') {
      ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4);
      ctx.fillStyle = P.bg; ctx.fillRect(-11, -11, 22, 22);
      ctx.fillStyle = P.accent; ctx.fillRect(-8, -8, 16, 16); ctx.restore();
      if (m.radius) {
        const s = 2 ** this.zoom * 256 / (40075016 * Math.cos(m.lat * Math.PI / 180));
        ctx.beginPath(); ctx.arc(x, y, Math.max(12, m.radius * s), 0, Math.PI * 2); ctx.setLineDash([3, 5]); ctx.lineWidth = 1.5; ctx.strokeStyle = P.accent; ctx.stroke(); ctx.setLineDash([]);
      }
    } else if (m.kind === 'me') {
      ctx.beginPath(); ctx.arc(x, y, 16, 0, Math.PI * 2); ctx.fillStyle = P.me; ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(x, y, 7.5, 0, Math.PI * 2); ctx.fillStyle = P.me; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = P.card; ctx.stroke();
    } else {
      // jam (номер или «!») и отметка водителя
      const r = 11;
      ctx.beginPath(); ctx.arc(x, y, r + 2, 0, Math.PI * 2); ctx.fillStyle = P.bg; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = m.kind === 'jam' ? P.speed[0] : P.ink; ctx.fill();
      ctx.fillStyle = m.kind === 'jam' ? '#fff' : P.card; ctx.font = '700 12px Onest, system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(m.text || '!', x, y + 0.5);
    }
  }
}
CityMapView.all = new Set();
CityMapView.redrawAll = () => { for (const m of CityMapView.all) m.draw(); };
G.CityMapView = CityMapView;
})(window);
