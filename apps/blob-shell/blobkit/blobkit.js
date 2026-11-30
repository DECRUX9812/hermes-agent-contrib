// blobkit — surfaces as signed-distance blobs that merge, neck and pinch off.
//
// Rendering is layered so blobs read as physics, not as grey soup:
//   1. shadow  — the same shapes, blurred and offset, under everything
//   2. fill    — flat shapes in per-node vertical gradients, composited through a
//                gaussian-blur + alpha-threshold SVG filter; that blur IS the merge
//                radius, so shapes fuse only where they are genuinely close
//   3. rim     — a stroked pass clipped to the merged mask, so light catches the
//                inside edge like a wet surface
//   4. labels  — optional short text masked to the blob (counts, chips)
//
// 'sdf' engine stays available for stills: per-pixel smooth-min, exact, slow.

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export const sdCircle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;

export const sdRoundBox = (px, py, cx, cy, hw, hh, r) => {
  const qx = Math.abs(px - cx) - Math.max(0, hw - r);
  const qy = Math.abs(py - cy) - Math.max(0, hh - r);
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
};

export const sdCapsule = (px, py, ax, ay, bx, by, r) => {
  const vx = bx - ax, vy = by - ay;
  const wx = px - ax, wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = clamp((wx * vx + wy * vy) / len2, 0, 1);
  return Math.hypot(wx - vx * t, wy - vy * t) - r;
};

export const smin = (a, b, k) => {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};

let uid = 0;
export function node(spec) {
  const h = spec.h ?? 22;
  return {
    id: spec.id || `n${++uid}`,
    kind: spec.kind || 'box',          // 'box' | 'circle'
    x: spec.x, y: spec.y,
    ax: spec.x, ay: spec.y,
    w: spec.w ?? 80, h,
    r: spec.r ?? h / 2,
    text: spec.text || '',
    meta: spec.meta || {},
    tone: spec.tone || 'surface',      // surface | raised | bright | accent | pet | deep
    lift: spec.lift ?? 1,              // 0 = never peels off; >1 = easier to peel
    spring: spec.spring ?? 0.24,
    ink: spec.ink || null,
    grab: spec.grab || null,
    wobble: spec.wobble || null,       // { amp, speed, freq, beadScale }
    pull: 0, vx: 0, vy: 0,
  };
}

export const TONES = {
  deep:    ['#141821', '#0b0d12'],
  surface: ['#1c222c', '#12151b'],
  raised:  ['#262e3a', '#191d25'],
  bright:  ['#313b4a', '#1f242d'],
  accent:  ['#30496f', '#1b2942'],
  pet:     ['#4f83f5', '#284a9b'],
};

export class BlobScene {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.labels = opts.labels || null;
    this.lctx = this.labels ? this.labels.getContext('2d') : null;
    this.scratch = document.createElement('canvas');
    this.sctx = this.scratch.getContext('2d');
    this.sheenCanvas = document.createElement('canvas');
    this.hctx = this.sheenCanvas.getContext('2d');
    // rim work happens on white masks of the *union*, never on per-shape outlines:
    // stroking each shape draws a seam wherever two merged blobs overlap.
    this.maskCanvas = document.createElement('canvas');
    this.mctx = this.maskCanvas.getContext('2d');
    this.rimCanvas = document.createElement('canvas');
    this.rctx = this.rimCanvas.getContext('2d');
    this.nodes = [];
    this.k = opts.k ?? 20;
    this.blur = opts.blur ?? Math.max(4, Math.round(this.k * 0.46));
    this.ink = opts.ink || '#eef1f6';
    this.engine = opts.engine || 'goo';
    this.dprCap = opts.dprCap ?? 1.5;
    this.rim = opts.rim !== false;
    this.shadow = opts.shadow !== false;
    this.drag = null;
    this.onPinch = opts.onPinch || null;
    this.onGrab = opts.onGrab || null;
    this._filterId = `goo-${Math.random().toString(36).slice(2, 8)}`;
    this._installFilter();
    this._bind();
    this.resize();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  _installFilter() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.cssText = 'position:absolute;pointer-events:none';
    const f = document.createElementNS(ns, 'filter');
    f.setAttribute('id', this._filterId);
    f.setAttribute('x', '-15%');
    f.setAttribute('y', '-15%');
    f.setAttribute('width', '130%');
    f.setAttribute('height', '130%');
    f.setAttribute('color-interpolation-filters', 'sRGB');
    const blur = document.createElementNS(ns, 'feGaussianBlur');
    blur.setAttribute('stdDeviation', String(this.blur));
    const m = document.createElementNS(ns, 'feColorMatrix');
    m.setAttribute('type', 'matrix');
    const slope = 240 / Math.max(1, this.blur);
    m.setAttribute('values', `1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 ${slope} ${-(slope * 0.45)}`);
    f.append(blur, m);
    svg.appendChild(f);
    document.body.appendChild(svg);
  }

  setNodes(nodes) { this.nodes = nodes; this._dirty = true; return this; }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, this.dprCap);
    this.dpr = dpr;
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.w = w; this.h = h;
    for (const c of [this.canvas, this.labels, this.scratch, this.sheenCanvas, this.maskCanvas, this.rimCanvas]) {
      if (!c) continue;
      c.width = Math.max(1, Math.round(w * dpr));
      c.height = Math.max(1, Math.round(h * dpr));
    }
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    if (this.labels) {
      this.labels.style.width = `${w}px`;
      this.labels.style.height = `${h}px`;
    }
    this._dirty = true;
  }

  _bind() {
    const c = this.canvas;
    c.style.touchAction = 'none';
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    c.addEventListener('pointerdown', (e) => {
      const p = pos(e);
      const hit = this.hit(p.x, p.y);
      if (!hit) return;
      if (hit.grab) hit.grab(hit, p);
      if (this.onGrab) this.onGrab(hit, p);
      if (!hit.lift) return;
      c.setPointerCapture(e.pointerId);
      c.style.cursor = 'grabbing';
      this.drag = { n: hit, x: p.x, y: p.y };
      hit.pull = 1;
    });
    c.addEventListener('pointermove', (e) => {
      const p = pos(e);
      if (!this.drag) {
        const over = this.hit(p.x, p.y);
        c.style.cursor = over && over.lift ? 'grab' : 'default';
        return;
      }
      const n = this.drag.n;
      this.drag.x = p.x;
      this.drag.y = p.y;
      n.x += (p.x - n.x) * 0.55;
      n.y += (p.y - n.y) * 0.55;
      n.pull = clamp(Math.hypot(p.x - n.ax, p.y - n.ay) / 100, 0, 1);
    });
    const end = () => {
      if (!this.drag) return;
      const n = this.drag.n;
      const dist = Math.hypot(n.x - n.ax, n.y - n.ay) / Math.max(0.4, n.lift);
      this.drag = null;
      c.style.cursor = 'default';
      n.pull = 0;
      if (dist > 46 && this.onPinch) {
        const at = { x: n.x, y: n.y };
        n.x = n.ax;
        n.y = n.ay;
        this.onPinch(n, at);
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => this.resize());
  }

  hit(x, y) {
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      if (n.kind === 'circle') {
        if (Math.hypot(x - n.x, y - n.y) <= n.r + 6) return n;
      } else if (Math.abs(x - n.x) <= n.w / 2 + 6 && Math.abs(y - n.y) <= n.h / 2 + 6) return n;
    }
    return null;
  }

  sdfAt(x, y) {
    let d = 1e9;
    for (const n of this.nodes) {
      const s = n.kind === 'circle'
        ? sdCircle(x, y, n.x, n.y, n.r)
        : sdRoundBox(x, y, n.x, n.y, n.w / 2, n.h / 2, Math.min(n.r, n.h / 2));
      d = smin(d, s, this.k);
    }
    if (this.drag) {
      const n = this.drag.n;
      d = smin(d, sdCapsule(x, y, n.x, n.y, this.drag.x, this.drag.y, Math.max(3, n.h * 0.34)), this.k * 0.55);
      d = smin(d, sdCircle(x, y, this.drag.x, this.drag.y, Math.max(4, n.h * 0.42)), this.k * 0.55);
    }
    return d;
  }

  _loop(now) {
    const dt = Math.min(32, now - (this._t || now)) / 16.7;
    this._t = now;
    let moving = this._dirty;
    for (const n of this.nodes) {
      if (this.drag && this.drag.n === n) { moving = true; continue; }
      const dx = n.ax - n.x;
      const dy = n.ay - n.y;
      if (Math.abs(dx) > 0.12 || Math.abs(dy) > 0.12 || Math.abs(n.vx) > 0.04 || Math.abs(n.vy) > 0.04) moving = true;
      n.vx += dx * n.spring * dt;
      n.vy += dy * n.spring * dt;
      n.vx *= 0.74;
      n.vy *= 0.74;
      n.x += n.vx * dt;
      n.y += n.vy * dt;
      if (n.pull > 0) { n.pull = Math.max(0, n.pull - 0.06 * dt); moving = true; }
      if (n.wobble) moving = true;   // a pet is never perfectly still
    }
    // only the wobble is continuous: cap ambient repaints at ~24fps
    if (moving) {
      const ambient = this._ambient !== false && this.drag === null;
      if (!ambient || now - (this._lastAmbient || 0) > 41 || this._dirty) {
        this._lastAmbient = now;
        this._paint();
      }
    }
    requestAnimationFrame(this._loop);
  }

  _path(ctx, n) {
    ctx.beginPath();
    if (n.kind === 'circle') ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    else if (ctx.roundRect) ctx.roundRect(n.x - n.w / 2, n.y - n.h / 2, n.w, n.h, Math.min(n.r, n.h / 2));
    else ctx.rect(n.x - n.w / 2, n.y - n.h / 2, n.w, n.h);
  }

  _bumps(ctx, t) {
    for (const n of this.nodes) {
      if (!n.wobble) continue;
      const { amp = 2, speed = 0.8, freq = 2.6, beadScale = 0.16 } = n.wobble;
      const hw = n.kind === 'circle' ? n.r : n.w / 2;
      const hh = n.kind === 'circle' ? n.r : n.h / 2;
      const per = 2 * (hw + hh);
      const step = Math.max(11, per / 72);
      const bead = Math.max(4, Math.min(hh, 120) * beadScale);
      for (let d = 0; d < per; d += step) {
        let px, py, nx, ny;
        if (d < 2 * hw) { px = n.x - hw + d; py = n.y - hh; nx = 0; ny = -1; }
        else if (d < 2 * hw + 2 * hh) { px = n.x + hw; py = n.y - hh + (d - 2 * hw); nx = 1; ny = 0; }
        else if (d < 4 * hw + 2 * hh) { px = n.x + hw - (d - 2 * hw - 2 * hh); py = n.y + hh; nx = 0; ny = 1; }
        else { px = n.x - hw; py = n.y + hh - (d - 4 * hw - 2 * hh); nx = -1; ny = 0; }
        const off = Math.sin(d * freq / 60 + t * speed) * amp + Math.sin(d * freq / 26 - t * speed * 1.6) * amp * 0.45;
        ctx.beginPath();
        ctx.arc(px + nx * off, py + ny * off, bead, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  _paint() {
    this._dirty = false;
    const { ctx, w, h, dpr } = this;
    if (!w || !h) return;
    if (this.engine === 'sdf') return this._paintSdf();

    const s = this.sctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const t = performance.now() / 1000;

    s.setTransform(1, 0, 0, 1, 0, 0);
    s.clearRect(0, 0, cw, ch);
    s.setTransform(dpr, 0, 0, dpr, 0, 0);

    // fills: one vertical gradient per surface gives volume without a light rig
    for (const n of this.nodes) {
      const [top, bottom] = TONES[n.tone] || TONES.surface;
      const g = s.createLinearGradient(0, n.y - (n.h ?? 0) / 2, 0, n.y + (n.h ?? 0) / 2);
      g.addColorStop(0, top);
      g.addColorStop(1, bottom);
      s.fillStyle = g;
      this._path(s, n);
      s.fill();
    }
    s.fillStyle = TONES.raised[0];
    this._bumps(s, t);

    if (this.drag) {
      const n = this.drag.n;
      s.strokeStyle = TONES[n.tone]?.[0] || TONES.raised[0];
      s.lineWidth = Math.max(6, n.h * 0.66);
      s.lineCap = 'round';
      s.beginPath();
      s.moveTo(n.x, n.y);
      s.lineTo(this.drag.x, this.drag.y);
      s.stroke();
      s.beginPath();
      s.arc(this.drag.x, this.drag.y, Math.max(4, n.h * 0.42), 0, Math.PI * 2);
      s.fillStyle = TONES[n.tone]?.[0] || TONES.raised[0];
      s.fill();
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    // 1. the mass floats
    if (this.shadow) {
      ctx.save();
      ctx.filter = `blur(${Math.round(26 * dpr)}px)`;
      ctx.globalAlpha = 0.62;
      ctx.drawImage(this.scratch, 0, Math.round(14 * dpr));
      ctx.restore();
    }

    // 2. the merge
    ctx.filter = `url(#${this._filterId})`;
    ctx.drawImage(this.scratch, 0, 0);
    ctx.filter = 'none';

    // 2b. sheen: a soft highlight where the room's key light would land
    if (this.sheen !== false) {
      const sh = this.hctx;
      sh.setTransform(1, 0, 0, 1, 0, 0);
      sh.clearRect(0, 0, cw, ch);
      sh.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const n of this.nodes) {
        const g = sh.createLinearGradient(0, n.y - (n.h ?? 0) / 2, 0, n.y + (n.h ?? 0) / 4);
        g.addColorStop(0, 'rgba(255,255,255,0.085)');
        g.addColorStop(0.55, 'rgba(255,255,255,0.02)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        sh.fillStyle = g;
        this._path(sh, n);
        sh.fill();
      }
      ctx.save();
      ctx.globalCompositeOperation = 'source-atop';
      ctx.filter = `url(#${this._filterId})`;
      ctx.drawImage(this.sheenCanvas, 0, 0);
      ctx.filter = 'none';
      ctx.restore();
    }

    // 3. wet inside edge, computed against the union so merged blobs share one rim
    if (this.rim) {
      const m = this.mctx;
      m.setTransform(1, 0, 0, 1, 0, 0);
      m.clearRect(0, 0, cw, ch);
      m.filter = `url(#${this._filterId})`;
      m.drawImage(this.scratch, 0, 0);
      m.filter = 'none';
      m.globalCompositeOperation = 'source-in';
      m.fillStyle = '#ffffff';
      m.fillRect(0, 0, cw, ch);
      m.globalCompositeOperation = 'source-over';

      const r = this.rctx;
      r.setTransform(1, 0, 0, 1, 0, 0);
      r.clearRect(0, 0, cw, ch);
      r.drawImage(this.maskCanvas, 0, 0);
      r.globalCompositeOperation = 'destination-out';
      r.drawImage(this.maskCanvas, 0, Math.round(2 * dpr));
      r.globalCompositeOperation = 'source-over';

      ctx.save();
      ctx.globalCompositeOperation = 'source-atop';
      ctx.globalAlpha = 0.13;
      ctx.drawImage(this.rimCanvas, 0, 0);
      ctx.restore();
    }

    this._paintLabels();
  }

  _paintSdf() {
    const { ctx, canvas, dpr } = this;
    const img = ctx.createImageData(canvas.width, canvas.height);
    const data = img.data;
    const px = 1 / dpr;
    const edge = 0.9;
    const base = hexToRgb(TONES.surface[0]);
    for (let j = 0; j < canvas.height; j++) {
      const y = (j + 0.5) * px;
      for (let i = 0; i < canvas.width; i++) {
        const x = (i + 0.5) * px;
        const d = this.sdfAt(x, y);
        const a = 1 - clamp((d + edge) / (2 * edge), 0, 1);
        if (a <= 0) continue;
        const idx = (j * canvas.width + i) * 4;
        data[idx] = base[0];
        data[idx + 1] = base[1];
        data[idx + 2] = base[2];
        data[idx + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    this._paintLabels();
  }

  _paintLabels() {
    const l = this.lctx;
    if (!l) return;
    const { w, h } = this;
    l.clearRect(0, 0, w, h);
    l.font = '600 11px ui-sans-serif,-apple-system,Inter,"Segoe UI",sans-serif';
    l.textAlign = 'center';
    l.textBaseline = 'middle';
    for (const n of this.nodes) {
      if (!n.text) continue;
      l.fillStyle = n.ink || this.ink;
      l.fillText(n.text, n.x, n.y + 0.5);
    }
    l.globalCompositeOperation = 'destination-in';
    l.drawImage(this.canvas, 0, 0, w, h);
    l.globalCompositeOperation = 'source-over';
  }
}

function hexToRgb(hex) {
  const v = hex.replace('#', '');
  const s = v.length === 3 ? v.split('').map((c) => c + c).join('') : v;
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}
