// world.js — the bot world as a window inside the desktop.
//
// One blob per bot. The blob's colour, size, motion and glow come from that bot's
// aura, so a tired bot sits still and grey while a curious one drifts and brightens.
// Positions and colours are real state; nothing here is a decorative random walk.

import { Aura } from './aura.js';

const MAX_BOTS = 8;   // the shader evaluates every form per pixel: eight is the honest ceiling

function hslToRgb(h, sat, light) {
  const a = sat * Math.min(light, 1 - light);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return light - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

export async function mountWorld(root, gateway) {
  root.replaceChildren();
  const canvas = document.createElement('canvas');
  canvas.className = 'worldcanvas';
  root.append(canvas);

  const cap = document.createElement('div');
  cap.className = 'worldcap';
  cap.textContent = 'loading bots…';
  root.append(cap);

  let THREE;
  try {
    THREE = await import('three');
  } catch (e) {
    cap.textContent = `three.js did not load: ${e.message}`;
    return null;
  }

  // surface shader-compile failures in the caption instead of a silent black void
  const shaderErrors = [];
  const realError = console.error.bind(console);
  console.error = (...args) => {
    const text = args.map(String).join(' ');
    if (/shader|GLSL|compile|program/i.test(text)) shaderErrors.push(text.slice(0, 400));
    realError(...args);
  };

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.25));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const uniforms = {
    uTime: { value: 0 },
    uCamZ: { value: 5.0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uCount: { value: 0 },
    uPos: { value: Array.from({ length: MAX_BOTS }, () => new THREE.Vector3()) },
    uRad: { value: new Array(MAX_BOTS).fill(0.4) },
    uCol: { value: Array.from({ length: MAX_BOTS }, () => new THREE.Vector3(0.5, 0.6, 1)) },
    uExcite: { value: new Array(MAX_BOTS).fill(0.5) },
  };

  const frag = /* glsl */`
    precision highp float;
    uniform float uTime; uniform vec2 uRes; uniform int uCount; uniform float uCamZ;
    uniform vec3 uPos[${MAX_BOTS}]; uniform float uRad[${MAX_BOTS}];
    uniform vec3 uCol[${MAX_BOTS}]; uniform float uExcite[${MAX_BOTS}];

    /* ── sculptural forms ────────────────────────────────────────────────
       Each bot is an abstract terra-forming mass. Two forms per bot, blended
       over time, so a sculpture visibly transforms rather than just spinning. */

    float sdSphere(vec3 p, float r) { return length(p) - r; }

    float sdBox(vec3 p, vec3 b) {
      vec3 q = abs(p) - b;
      return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
    }

    mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

    float sdTorus(vec3 p, vec2 t) {
      vec2 q = vec2(length(p.xz) - t.x, p.y);
      return length(q) - t.y;
    }

    float smin(float a, float b, float k) {
      float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
      return mix(b, a, h) - k * h * (1.0 - h);
    }

    /* A — a fused blob cluster: the original creature */
    float formBlob(vec3 p, float e) {
      float d = sdSphere(p - vec3(0.0, 0.02 * sin(uTime), 0.0), 0.42);
      d = smin(d, sdSphere(p - vec3(0.30, 0.16, 0.10), 0.26), 0.24);
      d = smin(d, sdSphere(p - vec3(-0.24, -0.12, -0.08), 0.22), 0.24);
      return d;
    }

    /* B — a twisted terrace: stacked slabs, each turned against the last */
    float formTerrace(vec3 p, float e) {
      float d = 1e5;
      float y = -0.34;
      for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float h = 0.085 + 0.012 * sin(uTime * 0.3 + fi);
        vec3 q = p - vec3(0.0, y + fi * 0.17, 0.0);
        q.xz = rot(fi * 0.34 + uTime * 0.06) * q.xz;
        float w = 0.42 - fi * 0.075;
        d = smin(d, sdBox(q, vec3(w, h, w * 0.82)), 0.10);
      }
      return d;
    }

    /* C — a shell: capsules wound along a helix */
    float formShell(vec3 p, float e) {
      float d = 1e5;
      for (int i = 0; i < 5; i++) {
        float fi = float(i);
        float a = uTime * 0.25 + fi * 0.9;
        vec3 c = vec3(cos(a) * (0.09 + fi * 0.045), -0.30 + fi * 0.15, sin(a) * (0.09 + fi * 0.045));
        float r = 0.075 + fi * 0.055;
        d = smin(d, sdSphere(p - c, r), 0.12);
      }
      return d;
    }

    /* D — a ring, tilted and slowly turning */
    float formRing(vec3 p, float e) {
      vec3 q = p;
      q.yz = rot(0.55 + uTime * 0.12) * q.yz;
      q.xy = rot(uTime * 0.18) * q.xy;
      float d = sdTorus(q, vec2(0.34, 0.135 + 0.02 * sin(uTime * 0.7)));
      return smin(d, sdSphere(p - vec3(0.0, 0.0, 0.0), 0.16), 0.16);
    }

    /* E — crystalline: three crossed slabs */
    float formCrystal(vec3 p, float e) {
      vec3 q = p;
      q.xy = rot(0.4 + uTime * 0.05) * q.xy;
      float d = sdBox(q, vec3(0.40, 0.10, 0.16));
      vec3 q2 = p; q2.yz = rot(1.05 + uTime * 0.04) * q2.yz;
      d = min(d, sdBox(q2, vec3(0.13, 0.38, 0.13)));
      vec3 q3 = p; q3.xz = rot(0.7 - uTime * 0.03) * q3.xz;
      d = min(d, sdBox(q3, vec3(0.18, 0.18, 0.42)));
      return d;
    }

    float formAt(int idx, vec3 p, float e) {
      if (idx == 0) return formBlob(p, e);
      if (idx == 1) return formTerrace(p, e);
      if (idx == 2) return formShell(p, e);
      if (idx == 3) return formRing(p, e);
      return formCrystal(p, e);
    }

    /* the mass for bot i at world point p: two forms, blended, breathing */
    float botSDF(int i, vec3 p, vec3 c, float rad, float exc) {
      vec3 q = (p - c) / rad;
      q.y += 0.05 * sin(uTime * (0.4 + exc) + float(i) * 1.7);
      float blend = 0.5 + 0.5 * sin(uTime * 0.11 + float(i) * 2.1);   // the transformation
      int a = i % 5;
      int b = (i + 2) % 5;
      float da = formAt(a, q, exc) * rad;
      float db = formAt(b, q, exc) * rad;
      return mix(da, db, blend * 0.85);
    }

    float map(vec3 p) {
      float best = 1e5;
      for (int i = 0; i < ${MAX_BOTS}; i++) {
        if (i >= uCount) break;
        vec3 c = uPos[i];
        float bound = uRad[i] * 2.0;
        float dc = length(p - c) - bound;            // still a valid lower bound outside
        if (dc < 0.0) {
          float di = botSDF(i, p, c, uRad[i], uExcite[i]);
          best = (best > 1e4) ? di : smin(best, di, 0.16);
        } else if (dc < best) {
          best = dc;
        }
      }
      return best;
    }
    
    vec3 normalAt(vec3 p) {
      const float e = 0.0028;
      vec2 h = vec2(e, 0.0);
      return normalize(vec3(
        map(p + h.xyy) - map(p - h.xyy),
        map(p + h.yxy) - map(p - h.yxy),
        map(p + h.yyx) - map(p - h.yyx)));
    }

    float ao(vec3 p, vec3 n) {
      float occ = 0.0, sca = 1.0;
      for (int i = 0; i < 4; i++) {
        float h = 0.03 + 0.16 * float(i);
        occ += (h - map(p + n * h)) * sca; sca *= 0.85;
      }
      return clamp(1.0 - 1.7 * occ, 0.0, 1.0);
    }

    vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

    void main() {
      vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
      // thin lens: rd = (uv, 1), so the visible half-height at the origin plane is uCamZ/2
      // and JS can fit the garden to the window instead of guessing a zoom.
      vec3 ro = vec3(0.0, 0.25, uCamZ);
      vec3 rd = normalize(vec3(uv.x, uv.y, -1.0));   // look at the origin, not away from it

      vec3 col = vec3(0.026, 0.030, 0.040) * (1.0 - 0.55 * length(uv));

      float t = 0.0, tPrev = 0.0, lastD = 1e5;
      bool hit = false;
      for (int i = 0; i < 72; i++) {
        float d = map(ro + rd * t);
        lastD = d;
        if (d < 0.002) { hit = true; break; }
        tPrev = t; t += max(d * 0.85, 0.002);
        if (t > 18.0) break;
      }
      if (hit) {
        for (int k = 0; k < 2; k++) {
          float mid = 0.5 * (tPrev + t);
          if (map(ro + rd * mid) < 0.0) t = mid; else tPrev = mid;
        }
        vec3 p = ro + rd * t;
        vec3 n = normalAt(p);
        vec3 v = -rd;

        vec3 tint = vec3(0.0); float wsum = 0.0;
        for (int i = 0; i < ${MAX_BOTS}; i++) {
          if (i >= uCount) break;
          float w = 1.0 / (0.10 + length(p - uPos[i]));
          tint += uCol[i] * w; wsum += w;
        }
        tint /= max(wsum, 0.0001);

        vec3 keyDir = normalize(vec3(0.45, 0.85, 0.35));
        vec3 fillDir = normalize(vec3(-0.75, 0.15, 0.45));
        float occ = ao(p, n);
        float nk = max(dot(n, keyDir), 0.0), nf = max(dot(n, fillDir), 0.0);
        float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0);

        // the material: opaque stone-clay, colour bleeding from the bot's aura
        vec3 stone = tint * 1.65 + 0.04;
        vec3 lit = stone * (vec3(1.0, 0.93, 0.85) * 1.35 * nk + vec3(0.42, 0.55, 1.0) * 0.42 * nf);
        lit *= mix(0.35, 1.0, occ);
        lit += tint * 0.34 * occ;

        vec3 h = normalize(keyDir + v);
        float ndh = max(dot(n, h), 0.0);
        float rough = 0.34;
        float a2 = rough * rough * rough * rough;
        float dgg = a2 / (3.14159 * pow(ndh * ndh * (a2 - 1.0) + 1.0, 2.0));
        vec3 spec = vec3(1.0, 0.96, 0.9) * dgg * 0.20;

        col = lit + spec + tint * fres * 0.4;
        col = mix(vec3(dot(col, vec3(0.33))), col, 1.28) + tint * 0.14;
      }

      col = aces(col * 1.2);
      col = pow(col, vec3(1.0 / 2.2));
      gl_FragColor = vec4(col, hit ? 1.0 : 0.0);
    }
  `;

  scene.add(new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: frag, uniforms, transparent: true,
    }),
  ));
  scene.add(camera);
  try { renderer.compile(scene, camera); } catch (e) { shaderErrors.push(String(e)); }
  if (shaderErrors.length) {
    cap.style.color = '#e0a08a';
    cap.style.whiteSpace = 'pre-wrap';
    cap.textContent = `shader: ${shaderErrors[0].slice(0, 300)}`;
    console.error = realError;
    return null;
  }
  console.error = realError;

  /* ── the bots: real roster, real auras ─────────────────────────────── */
  let bots = [];
  try {
    const data = await gateway.get('/api/profiles');
    const names = (data.profiles || []).map((p) => p.name).filter(Boolean).slice(0, MAX_BOTS);
    bots = names.map((name, i) => {
      const aura = new Aura(name);
      const e = aura.expression;
      // a hue per bot (stable), warmed by valence, brightened by energy — they must be
      // distinguishable at a glance or the world is just fog
      const hue = ((i * 47) % 360) / 360;
      const warmHue = (hue + (e.valence - 0.5) * 0.08 + 1) % 1;
      const rgb = hslToRgb(warmHue, 0.72, 0.42 + 0.16 * e.energy);
      const col = new THREE.Vector3(rgb[0], rgb[1], rgb[2]);
      const ring = botsRing(i, names.length);
      return { name, aura, col, ring, phase: i * 1.7 };
    });
    uniforms.uCount.value = bots.length;
    bots.forEach((b, i) => {
      uniforms.uPos.value[i].set(b.ring.x, b.ring.y, b.ring.z);
      uniforms.uRad.value[i] = 0.62 + 0.14 * b.aura.expression.energy;
      uniforms.uCol.value[i].copy(b.col);
      uniforms.uExcite.value[i] = b.aura.expression.arousal;
    });
    cap.textContent = `${bots.length} bots · colour and motion from their auras · click one to open its chat`;
  } catch (e) {
    cap.textContent = `could not read the bot roster: ${e.message}`;
  }

  function botsRing(i, n, aspect = 1.6) {
    // cols chosen so cells are roughly square on screen; 8 bots in a landscape window
    // read as 4x2, in a portrait one as 3x3
    const cols = Math.max(1, Math.round(Math.sqrt(Math.max(1, n) * aspect)));
    const rows = Math.ceil(n / cols);
    const col = i % cols, row = Math.floor(i / cols);
    const cellX = 1.62, cellY = 1.85;
    return {
      x: (col - (cols - 1) / 2) * cellX,
      y: ((rows - 1) / 2 - row) * cellY,
      z: 0.0,
    };
  }

  /* fit the frame to the garden: the widest of x/aspect and y decides the distance */
  function fitCamera() {
    if (!bots.length) return;
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (let i = 0; i < bots.length; i++) {
      const p = uniforms.uPos.value[i], r = uniforms.uRad.value[i];
      minX = Math.min(minX, p.x - r); maxX = Math.max(maxX, p.x + r);
      minY = Math.min(minY, p.y - r); maxY = Math.max(maxY, p.y + r);
    }
    const w = root.clientWidth || 1, h = root.clientHeight || 1;
    const aspect = w / h;
    const spanX = Math.max(1.2, maxX - minX) * 1.08;
    const spanY = Math.max(1.2, maxY - minY) * 1.10;
    uniforms.uCamZ.value = Math.max(2.4, Math.max(spanX / aspect, spanY) * 2.0);
  }

  function resize() {
    const w = root.clientWidth || 1, h = root.clientHeight || 1;
    renderer.setSize(w, h, false);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const pr = renderer.getPixelRatio();
    uniforms.uRes.value.set(w * pr, h * pr);
    fitCamera();
  }
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(root);
  // a pane mounts at 0×0 and gets its rect a frame later: re-measure until it sticks
  let tries = 0;
  const settle = () => {
    const w = root.clientWidth || 0;
    if (w && Math.abs(w - canvas.clientWidth) > 1) resize();
    if (w && renderer.domElement.width > 2) return;
    if (tries++ < 40) setTimeout(settle, 50);
  };
  setTimeout(settle, 30);

  // picking: project each blob to screen space and open its chat
  const raycaster = new THREE.Vector3();
  canvas.addEventListener('click', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const nx = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -(((ev.clientY - rect.top) / rect.height) * 2 - 1);
    let best = null, bestD = 1e9;
    for (const b of bots) {
      raycaster.set(b.ring.x, b.ring.y + 0.55, b.ring.z * 0.2).project(camera);
      const d = Math.hypot(nx - raycaster.x, ny - raycaster.y);
      const radius = (uniforms.uRad.value[bots.indexOf(b)] / Math.max(1, rect.height / 400)) * 1.6;
      if (d < radius && d < bestD) { best = b; bestD = d; }
    }
    if (best && onPick) onPick(best.name);
  });

  let onPick = null;
  const t0 = performance.now();
  let lastFrame = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (now - lastFrame < 24) return;        // ~40fps: enough for slow drift, lighter on the GPU
    lastFrame = now;
    const t = (performance.now() - t0) / 1000;
    uniforms.uTime.value = t;
    for (let i = 0; i < bots.length; i++) {
      const b = bots[i], e = b.aura.expression;
      // slow drift, amplitude from needs: restless bots wander further
      const wander = 0.05 + 0.16 * e.arousal;
      uniforms.uPos.value[i].set(
        b.ring.x + Math.sin(t * 0.35 + b.phase) * wander,
        b.ring.y + Math.cos(t * 0.29 + b.phase * 1.3) * wander * 0.6,
        b.ring.z + Math.sin(t * 0.23 + b.phase * 0.7) * wander * 0.5,
      );
      uniforms.uRad.value[i] = 0.62 + 0.14 * e.energy;
      uniforms.uExcite.value[i] = e.arousal;
    }
    renderer.render(scene, camera);
  }
  requestAnimationFrame(frame);

  const api = {
    bots,
    renderer,
    setPick(fn) { onPick = fn; },
    moods() { return bots.map((b) => ({ bot: b.name, face: b.aura.expression.face, energy: +b.aura.expression.energy.toFixed(2) })); },
    dispose() { ro.disconnect(); renderer.dispose(); },
  };
  root.__world = api;
  return api;
}
