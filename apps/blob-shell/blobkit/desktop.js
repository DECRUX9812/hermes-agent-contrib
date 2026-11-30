// desktop.js — a window manager where every surface is a blob.
//
// A window is a blob node plus an HTML document floated onto it. Dragging a window
// near another merges the two silhouettes; dragging it onto the dock necks it into
// the dock and it can pinch back out. Nothing here is a bordered rectangle: the
// visible edges are the boundary between merged masses and the ground.

import { BlobScene, node } from './blobkit.js';

const GROUND_TONES = { deep: ['#0f1218', '#0b0d11'] };

export class Desktop {
  constructor({ scene, labels, ui, gateway = null, model = {}, pad = 22, dockH = 62 }) {
    this.scene = scene;
    this.gateway = gateway;
    this.model = model;
    this.ui = ui;
    this.pad = pad;
    this.dockH = dockH;
    this.windows = new Map();
    this.z = 1;
    this.snapDist = 14;
    this.onFocus = null;
    this._installDock();
    window.addEventListener('resize', () => this.layout());
  }

  /* ── the dock: one mass of icons at the bottom centre ──────────────── */
  _installDock() {
    this.dockApps = [
      { id: 'chat', glyph: '◆', label: 'Hermes' },
      { id: 'terminal', glyph: '❯', label: 'Terminal' },
      { id: 'files', glyph: '▤', label: 'Files' },
      { id: 'world', glyph: '◍', label: 'World' },
      { id: 'security', glyph: '⛨', label: 'Security' },
      { id: 'board', glyph: '▦', label: 'Board' },
    ];
    this.dockEl = document.createElement('div');
    this.dockEl.id = 'dock';
    for (const app of this.dockApps) {
      const b = document.createElement('button');
      b.className = 'dockicon';
      b.dataset.app = app.id;
      const glyph = document.createElement('span');
      glyph.className = 'dockglyph';
      glyph.textContent = app.glyph;
      const name = document.createElement('span');
      name.className = 'docklabel';
      name.textContent = app.label;
      b.append(glyph, name);
      b.title = app.label;
      b.addEventListener('click', () => this.open(app.id));
      this.dockEl.appendChild(b);
    }
    this.ui.appendChild(this.dockEl);
  }

  layout() {
    const W = innerWidth, H = innerHeight;
    const n = [];
    const dockY = H - this.pad - this.dockH / 2;
    this.dockY = dockY;
    this.dockW = this.dockApps.length * 66 + 28;

    // desktop shelf: the ground itself is a very dark slab with a soft edge
    n.push(node({ id: 'ground', x: W / 2, y: H / 2, w: W - this.pad * 2, h: H - this.pad * 2, r: 26, tone: 'deep', lift: 0 }));

    // dock mass
    n.push(node({ id: 'dock', x: W / 2, y: dockY, w: this.dockW, h: this.dockH, r: 20, tone: 'raised', lift: 0 }));
    this.dockApps.forEach((app, i) => {
      const x = W / 2 - this.dockW / 2 + 33 + i * 66;
      n.push(node({ id: `d-${app.id}`, kind: 'circle', x, y: dockY, r: 19, tone: 'bright', text: app.glyph, ink: '#dbe3f2', lift: 0 }));
    });

    // the open windows
    for (const w of this.windows.values()) {
      if (w.min) continue;
      n.push(w.node);
    }
    this.scene.setNodes(n);
    this.dockEl.style.cssText = `position:absolute;left:${W / 2 - this.dockW / 2 + 14}px;top:${dockY - 30}px;
      width:${this.dockW - 28}px;height:60px;display:flex;gap:0;align-items:center;justify-content:space-between;z-index:50`;
    for (const w of this.windows.values()) this._place(w);
    for (const b of this.dockEl.querySelectorAll('.dockicon')) {
      const app = this.windows.get(b.dataset.app);
      b.classList.toggle('running', !!app);
      b.title = app ? `${app.spec ? b.dataset.app : ''}${app.min ? ' · minimised' : ''}`.trim() : b.dataset.app;
    }
  }

  _place(w) {
    if (!w.el) return;
    w.el.style.cssText = `position:absolute;left:${w.node.x - w.node.w / 2 + 18}px;top:${w.node.y - w.node.h / 2 + 16}px;
      width:${w.node.w - 36}px;height:${w.node.h - 32}px;z-index:${w.z};display:${w.min ? 'none' : 'flex'}`;
  }

  open(appId) {
    const existing = this.windows.get(appId);
    if (existing) {
      if (existing.min) { existing.min = false; existing.z = ++this.z; this.layout(); }
      else this.focus(appId);
      return existing;
    }
    const spec = WINDOW_SPECS[appId];
    if (!spec) return null;
    const W = innerWidth, H = innerHeight;
    const availTop = 40;
    const availH = H - availTop - this.pad - this.dockH - 26;
    const availW = W - this.pad * 2 - 16;
    // the first window is the stage; later ones tile beside it
    const solo = this.windows.size === 0;
    // solo: the window IS the stage, so take the room. Later windows tile beside it.
    const w = solo ? Math.round(availW * 0.96) : Math.min(spec.w, Math.round(availW * 0.485));
    const h = solo ? Math.round(availH * 0.97) : Math.min(spec.h, Math.round(availH * 0.94));
    const spot = this._slotFor(w, h);
    const nodeW = node({
      id: `win-${appId}`, x: spot.x, y: spot.y,
      w, h, r: 18, tone: 'raised', lift: 0,
    });
    const el = document.createElement('div');
    el.className = 'win';
    el.innerHTML = spec.render();
    this.ui.appendChild(el);
    if (spec.mount) {
      try { spec.mount(el.querySelector('.winbody') || el, { gateway: this.gateway, desktop: this, model: this.model }); }
      catch (e) { console.error('mount failed', e); }
    }
    const win = { id: appId, node: nodeW, el, z: ++this.z, min: false, spec };
    this.windows.set(appId, win);
    this._wire(win);
    this.layout();
    return win;
  }

  focus(appId) {
    const w = this.windows.get(appId);
    if (!w) return;
    w.z = ++this.z;
    this._place(w);
    if (this.onFocus) this.onFocus(appId);
  }

  close(appId) {
    const w = this.windows.get(appId);
    if (!w) return;
    w.el.remove();
    this.windows.delete(appId);
    this.layout();
  }

  minimize(appId) {
    const w = this.windows.get(appId);
    if (!w) return;
    w.min = true;
    this.layout();
  }

  /* first free slot in a two-column tile grid, then a cascade for the rest */
  _slotFor(w, h) {
    const W = innerWidth, H = innerHeight;
    const top = 40 + (H - 40 - this.pad - this.dockH - 26) / 2;
    const left = this.pad + w / 2 + 4;
    const right = W - this.pad - w / 2 - 4;
    const slots = [
      { x: left, y: top }, { x: right, y: top },
      { x: left, y: top + 26 }, { x: right, y: top + 26 },
    ];
    const taken = (p) => [...this.windows.values()].some((o) => !o.min && Math.abs(o.node.ax - p.x) < 40 && Math.abs(o.node.ay - p.y) < 40);
    return slots.find((p) => !taken(p)) || { x: W / 2, y: top + 30 };
  }

  _wire(w) {
    const el = w.el;
    el.addEventListener('pointerdown', () => this.focus(w.id), true);
    const bar = el.querySelector('[data-drag]');
    if (bar) {
      bar.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const start = { x: e.clientX, y: e.clientY, nx: w.node.ax, ny: w.node.ay };
        bar.setPointerCapture(e.pointerId);
        const move = (ev) => {
          const nx = start.nx + (ev.clientX - start.x);
          const ny = start.ny + (ev.clientY - start.y);
          const clamped = this._snap(w, nx, ny);
          w.node.ax = clamped.x;
          w.node.ay = clamped.y;
          w.node.x = clamped.x;
          w.node.y = clamped.y;
          this._place(w);
          this.scene._dirty = true;
        };
        const up = () => {
          bar.removeEventListener('pointermove', move);
          bar.removeEventListener('pointerup', up);
        };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('pointerup', up);
      });
    }
    el.querySelector('[data-close]')?.addEventListener('click', () => this.close(w.id));
    el.querySelector('[data-min]')?.addEventListener('click', () => this.minimize(w.id));
  }

  /* edges stick: windows that come close share a silhouette instead of overlap */
  _snap(w, x, y) {
    const W = innerWidth, H = innerHeight;
    const halfW = w.node.w / 2, halfH = w.node.h / 2;
    x = Math.max(this.pad + halfW, Math.min(W - this.pad - halfW, x));
    y = Math.max(this.pad + halfH, Math.min(H - this.pad - this.dockH - 12 - halfH, y));
    for (const other of this.windows.values()) {
      if (other === w || other.min) continue;
      const gapX = Math.abs(x - other.node.x) - (halfW + other.node.w / 2);
      if (Math.abs(gapX) < this.snapDist) {
        if (x > other.node.x) x = other.node.x + other.node.w / 2 + halfW - 4;
        else x = other.node.x - other.node.w / 2 - halfW + 4;
        y = Math.max(y, other.node.y - Math.min(halfH, other.node.h / 2) + 8);
      }
    }
    return { x, y };
  }
}

/* ── the apps. real markup, honest placeholder data ─────────────────── */
const WINDOW_SPECS = {
  chat: {
    w: 780, h: 580,
    mount: (body, ctx) => {
      if (!ctx.gateway) { body.textContent = 'no gateway'; return; }
      import('./chat.js').then(({ mountChat }) =>
        mountChat(body, ctx.gateway, { newSession: ctx.model }));
    },
    render: () => `
      <div class="winbar" data-drag><span class="grip"></span><b>Hermes</b>
        <span class="sp"></span>
        <button data-min title="minimise">–</button><button data-close title="close">×</button></div>
      <div class="winbody chatbody"></div>`,
  },
  world: {
    w: 820, h: 560,
    mount: (body, ctx) => {
      if (!ctx.gateway) { body.textContent = 'no gateway'; return; }
      import('./world3d.js').then(({ mountWorld }) => mountWorld(body, ctx.gateway).then((world) => {
        if (!world) return;
        world.setPick((bot) => {
          // clicking a blob opens that bot in the chat window
          const chat = ctx.desktop.windows.get('chat') || ctx.desktop.open('chat');
          const inst = (ctx.desktop.windows.get('chat')?.el.querySelector('.chatbody') || {}).__chat;
          if (inst) inst.setBotName?.(bot);
        });
      }));
    },
    render: () => `
      <div class="winbar" data-drag><b>World</b><span class="meta">every bot as an aura blob</span>
        <span class="sp"></span>
        <button data-min title="minimise">–</button><button data-close title="close">×</button></div>
      <div class="winbody worldbody"></div>`,
  },
  terminal: {
    w: 680, h: 420,
    render: () => `
      <div class="winbar" data-drag><b>Terminal</b><span class="meta">~/Code/hermes-blob</span>
        <span class="sp"></span><button data-min>–</button><button data-close>×</button></div>
      <pre class="term">$ node --version
v26.12.1
$ git status -sb
## main...origin/main
$ python3 -m http.server 9131
Serving HTTP on 127.0.0.1 port 9131 …
<span class="cursor">▍</span></pre>`,
  },
  files: {
    w: 620, h: 460,
    render: () => `
      <div class="winbar" data-drag><b>Files</b><span class="meta">~/Code/hermes-blob</span>
        <span class="sp"></span><button data-min>–</button><button data-close>×</button></div>
      <div class="winbody tree">
        <div class="node dir">blobkit</div>
        <div class="node file">blobkit.js <i>13.8 kB</i></div>
        <div class="node dir">shell</div>
        <div class="node file">app.html <i>12.1 kB</i></div>
        <div class="node file">desktop.html <i>this window</i></div>
        <div class="node file">README.md</div>
      </div>`,
  },
  security: {
    w: 700, h: 480,
    render: () => `
      <div class="winbar" data-drag><b>Security posture</b><span class="meta">SOC 2 · evidence view</span>
        <span class="sp"></span><button data-min>–</button><button data-close>×</button></div>
      <div class="winbody posture">
        <div class="kpi"><b>0</b><span>open criticals</span></div>
        <div class="kpi"><b>12</b><span>controls mapped</span></div>
        <div class="kpi"><b>3</b><span>reviews due</span></div>
        <table>
          <tr><th>control</th><th>owner</th><th>state</th></tr>
          <tr><td>CC6.1 access review</td><td>you</td><td class="ok">current</td></tr>
          <tr><td>CC7.2 monitoring</td><td>ops-bot</td><td class="warn">2 gaps</td></tr>
          <tr><td>CC8.1 change mgmt</td><td>you</td><td class="ok">current</td></tr>
        </table>
        <p class="foot">Placeholder rows — this window is the surface, the evidence pipeline is the next build.</p>
      </div>`,
  },
  board: {
    w: 700, h: 420,
    render: () => `
      <div class="winbar" data-drag><b>Board</b><span class="meta">this week</span>
        <span class="sp"></span><button data-min>–</button><button data-close>×</button></div>
      <div class="winbody cols">
        <div class="kcol"><h4>planned</h4><div class="k">Wire gateway</div><div class="k">Dock semantics</div></div>
        <div class="kcol"><h4>doing</h4><div class="k">Window merge</div><div class="k">Pet blob</div></div>
        <div class="kcol"><h4>shipped</h4><div class="k">Blob engine</div></div>
      </div>`,
  },
};
