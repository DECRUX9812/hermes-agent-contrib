// world3d.js — the bot world as a real three.js scene.
//
// Not a shader trick: MeshPhysicalMaterial bodies displaced on the GPU, an image-based
// environment (RoomEnvironment through PMREM), soft shadow maps, a reflective gallery
// floor, UnrealBloom over an ACES tone-mapped frame, and OrbitControls so you can walk
// around the room. Each bot's colour, breath rate and glow come from its aura.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Aura } from './aura.js';

const MAX_BOTS = 8;

function hslToColor(h, s, l) {
  const c = new THREE.Color();
  c.setHSL(h, s, l);
  return c;
}

/* Displacement injected into MeshPhysicalMaterial: keeps IBL, shadows and tone mapping,
   adds an organic breathing surface with normals estimated from the same field. */
function organicMaterial(color, seed) {
  const mat = new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.28,
    metalness: 0.0,
    clearcoat: 0.9,
    clearcoatRoughness: 0.18,
    sheen: 0.6,
    sheenColor: color.clone().lerp(new THREE.Color('#ffffff'), 0.4),
    envMapIntensity: 1.15,
    iridescence: 0.35,
    iridescenceIOR: 1.3,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPhase = { value: Math.random() * 10 };
    shader.uniforms.uAmp = { value: 0.045 };
    shader.uniforms.uSeed = { value: seed };
    mat.userData.shader = shader;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform float uPhase; uniform float uAmp; uniform float uSeed;
        // cheap smooth field: three octaves of sines on the unit sphere direction
        float field(vec3 p) {
          float f = sin(p.x * 3.1 + uPhase + uSeed) * 0.55
                  + sin(p.y * 4.3 - uPhase * 1.3 + uSeed * 2.0) * 0.30
                  + sin(p.z * 5.7 + uPhase * 0.7 + uSeed * 3.0) * 0.18;
          return f;
        }
      `)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 dir = normalize(position);
        float d = field(dir);
        transformed += normal * d * uAmp;
      `)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
        {
          // estimate the perturbed normal by sampling the field tangentially
          vec3 dir = normalize(position);
          vec3 t1 = normalize(cross(dir, vec3(0.0, 1.0, 0.0) + vec3(0.001)));
          vec3 t2 = cross(dir, t1);
          float h = 0.02;
          float dc = field(dir);
          float d1 = field(normalize(dir + t1 * h));
          float d2 = field(normalize(dir + t2 * h));
          float a = (d1 - dc) / h, b = (d2 - dc) / h;
          vec3 grad = t1 * a + t2 * b;
          objectNormal = normalize(objectNormal - grad * uAmp * 1.6);
        }
      `);
  };
  return mat;
}

export async function mountWorld(root, gateway, opts = {}) {
  root.replaceChildren();
  const canvas = document.createElement('canvas');
  canvas.className = 'worldcanvas';
  root.append(canvas);

  const cap = document.createElement('div');
  cap.className = 'worldcap';
  cap.textContent = 'building the room…';
  root.append(cap);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.74;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#07080b');
  scene.fog = new THREE.Fog('#07080b', 9, 22);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
  camera.position.set(0, 2.35, 7.4);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.target.set(0, 0.80, 0);
  controls.minDistance = 3.2;
  controls.maxDistance = 11;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.35;

  /* ── image-based lighting ───────────────────────────────────────────── */
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;

  /* ── the room ───────────────────────────────────────────────────────── */
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(16, 96),
    new THREE.MeshStandardMaterial({ color: '#151a22', roughness: 0.5, metalness: 0.25, envMapIntensity: 0.6 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const ringGeo = new THREE.RingGeometry(3.2, 9.5, 96);
  const ring = new THREE.Mesh(ringGeo, new THREE.MeshStandardMaterial({
    color: '#141821', roughness: 0.5, metalness: 0.3, side: THREE.DoubleSide, envMapIntensity: 0.4,
  }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.002;
  ring.receiveShadow = true;
  scene.add(ring);

  const key = new THREE.DirectionalLight('#fff3e2', 3.1);
  key.position.set(4.5, 7.5, 4.0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.near = 1;
  key.shadow.camera.far = 26;
  key.shadow.camera.left = -8;
  key.shadow.camera.right = 8;
  key.shadow.camera.top = 8;
  key.shadow.camera.bottom = -8;
  key.shadow.bias = -0.0008;
  key.shadow.radius = 3;
  scene.add(key);

  const rim = new THREE.DirectionalLight('#7aa2ff', 2.4);
  rim.position.set(-5, 3.2, -5.5);
  scene.add(rim);

  const fill = new THREE.HemisphereLight('#1b2436', '#05060a', 0.9);
  scene.add(fill);

  /* ── the bots ───────────────────────────────────────────────────────── */
  let bots = [];
  try {
    const data = await gateway.get('/api/profiles');
    const names = (data.profiles || []).map((p) => p.name).filter(Boolean).slice(0, MAX_BOTS);
    const n = names.length;
    const radius = Math.max(2.0, Math.min(2.9, 0.42 * n));
    // one camera for the whole ring: closer for two bots, further for eight
    const d = radius * 2.75;
    camera.position.set(0, 3.05 + radius * 0.34, d);
    camera.updateProjectionMatrix();
    const geo = new THREE.IcosahedronGeometry(0.46, 6);   // ~40k tris: smooth enough to displace

    bots = names.map((name, i) => {
      const aura = new Aura(name);
      const e = aura.expression;
      const hue = ((i * 47) % 360) / 360;
      const color = hslToColor((hue + (e.valence - 0.5) * 0.06 + 1) % 1, 0.62, 0.52);
      const mat = organicMaterial(color.clone(), i * 3.7);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      mesh.position.set(Math.cos(a) * radius, 0.72, Math.sin(a) * radius);

      // pedestal
      const ped = new THREE.Mesh(
        new THREE.CylinderGeometry(0.30, 0.36, 0.16, 40),
        new THREE.MeshStandardMaterial({ color: '#1b212b', roughness: 0.38, metalness: 0.5, envMapIntensity: 0.8 }),
      );
      ped.position.set(mesh.position.x, 0.08, mesh.position.z);
      ped.castShadow = true; ped.receiveShadow = true;
      scene.add(ped);

      const contact = new THREE.Mesh(
        new THREE.CircleGeometry(0.46, 40),
        new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.42, depthWrite: false }),
      );
      contact.rotation.x = -Math.PI / 2;
      contact.position.set(mesh.position.x, 0.004, mesh.position.z);
      scene.add(contact);

      // the aura as light: a soft point light under each mass
      const glow = new THREE.PointLight(color.clone(), 0.45, 2.6, 2);
      glow.position.set(mesh.position.x, 0.55, mesh.position.z);
      scene.add(glow);

      scene.add(mesh);
      return { name, aura, mesh, mat, glow, color, base: mesh.position.clone(), phase: i * 1.7 };
    });

    cap.textContent = `${bots.length} bots · drag to orbit · each mass is PBR + IBL + bloom`;
  } catch (e) {
    cap.textContent = `could not read the bot roster: ${e.message}`;
    cap.style.color = '#e0a08a';
  }

  /* ── post: bloom over an ACES frame ─────────────────────────────────── */
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.11, 0.5, 1.15);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  function resize() {
    const w = root.clientWidth || 1, h = root.clientHeight || 1;
    renderer.setSize(w, h, false);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    composer.setSize(w, h);
    bloom.resolution.set(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(root);
  let tries = 0;
  const settle = () => {
    if (root.clientWidth && Math.abs(camera.aspect - root.clientWidth / root.clientHeight) > 0.001) resize();
    if (root.clientWidth || tries++ > 40) return;
    setTimeout(settle, 50);
  };
  setTimeout(settle, 40);

  /* picking: one raycast against the masses, opens that bot's chat */
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let onPick = null;
  canvas.addEventListener('pointerdown', (ev) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -(((ev.clientY - r.top) / r.height) * 2 - 1));
    ray.setFromCamera(ndc, camera);
    const hits = ray.intersectObjects(bots.map((b) => b.mesh), false);
    if (hits.length && onPick) onPick(bots.find((b) => b.mesh === hits[0].object).name);
  });

  const t0 = performance.now();
  let last = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (now - last < 20) return;                 // ~50fps
    last = now;
    const t = (now - t0) / 1000;

    for (const b of bots) {
      const e = b.aura.expression;
      const sh = b.mat.userData.shader;
      if (sh) {
        sh.uniforms.uPhase.value = t * (0.5 + e.arousal * 1.1) + b.phase;
        sh.uniforms.uAmp.value = 0.035 + 0.05 * e.arousal;
      }
      b.mesh.rotation.y = t * (0.06 + e.arousal * 0.12);
      b.mesh.rotation.x = Math.sin(t * 0.21 + b.phase) * 0.08;
      b.mesh.position.y = b.base.y + Math.sin(t * (0.6 + e.arousal) + b.phase) * 0.035;
      // a tired bot dims; a bright one pushes its own light
      b.glow.intensity = 0.18 + 0.45 * e.energy;
      b.mat.emissive = b.color.clone();
      b.mat.emissiveIntensity = 0.02 + 0.07 * e.energy;
    }

    controls.update();
    composer.render();
  }
  requestAnimationFrame(frame);

  const api = {
    bots,
    scene, camera, renderer, controls,
    setPick(fn) { onPick = fn; },
    moods() { return bots.map((b) => ({ bot: b.name, face: b.aura.expression.face, energy: +b.aura.expression.energy.toFixed(2) })); },
    dispose() { ro.disconnect(); controls.dispose(); renderer.dispose(); },
  };
  root.__world = api;
  return api;
}
