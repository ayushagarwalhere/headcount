// This week's firing: three glazed pieces on a kiln shelf, lit like product photography.
// Merchandise, not instrumentation. Loaded by public/scene/boot.mjs only on the shop view, never
// under test automation and never on checkout; it reads nothing from Flagsmith.

import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, BufferGeometry, BufferAttribute, LatheGeometry,
  TubeGeometry, CatmullRomCurve3, BoxGeometry, PlaneGeometry, MeshPhysicalMaterial, MeshStandardMaterial,
  MeshBasicMaterial, DirectionalLight, HemisphereLight, PMREMGenerator, CanvasTexture, SRGBColorSpace,
  AgXToneMapping, Vector2, Vector3, Color, DoubleSide,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { FORMS, radiusAt } from '/lib/forms.mjs';

const SEG = 64;
const POS = { mug: -235, bowl: 0, jug: 240 };
const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return ((h >>> 0) % 997) / 997; };
const easeOutCubic = (x) => 1 - Math.pow(1 - x, 3);
const easeInOutSine = (x) => -(Math.cos(Math.PI * x) - 1) / 2;

const NOISE = /* glsl */ `
float kHash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float kNoise(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.0-2.0*f);
  return mix(mix(mix(kHash(i), kHash(i+vec3(1,0,0)), f.x), mix(kHash(i+vec3(0,1,0)), kHash(i+vec3(1,1,0)), f.x), f.y),
             mix(mix(kHash(i+vec3(0,0,1)), kHash(i+vec3(1,0,1)), f.x), mix(kHash(i+vec3(0,1,1)), kHash(i+vec3(1,1,1)), f.x), f.y), f.z); }
`;

/** Lathe outline: outside wall up, rolled rim, inside wall down to the floor. */
function potGeometry(form, seg) {
  const t = form.wall;
  const out = form.profile.map(([r, y]) => new Vector2(r, y));
  const top = form.height;
  const rimR = form.rim;
  const pts = [new Vector2(0.01, 0), ...out];
  // rim round-over
  for (let i = 1; i <= 5; i++) {
    const a = (i / 6) * Math.PI;
    pts.push(new Vector2(rimR - t / 2 + (Math.cos(a) * t) / 2, top + Math.sin(a) * (t * 0.45)));
  }
  // inside wall, top to floor
  const inner = [];
  for (let k = 0; k <= 24; k++) {
    const y = top - ((top - form.floor) * k) / 24;
    inner.push(new Vector2(Math.max(0.5, radiusAt(form.profile, y) - t), y));
  }
  pts.push(...inner, new Vector2(0.01, form.floor));
  const g = new LatheGeometry(pts, seg);
  // spout: push rim vertices within ±halfAngle of θ = 0 outward and up, cosine falloff
  if (form.spout) {
    const p = g.attributes.position;
    const half = (form.spout.halfAngleDeg * Math.PI) / 180;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (y < top - 22) continue;
      const th = Math.atan2(z, x);
      if (Math.abs(th) > half) continue;
      const fall = (Math.cos((th / half) * Math.PI) + 1) / 2;
      const lift = Math.pow((y - (top - 22)) / 22, 2) * fall;
      const r = Math.hypot(x, z) + form.spout.out * lift;
      p.setXYZ(i, r * Math.cos(th), y + form.spout.up * lift, r * Math.sin(th));
    }
    g.computeVertexNormals();
  }
  return g;
}

function handleGeometry(form) {
  if (!form.handle) return null;
  // handle on the far side from the spout (θ = π, i.e. -x)
  const pts = form.handle.points.map(([r, y]) => new Vector3(-r, y, 0));
  const curve = new CatmullRomCurve3(pts, false, 'centripetal');
  return new TubeGeometry(curve, 40, form.handle.radius, 10, false);
}

function glazeMaterial(id, tone, stoneware, height, rough) {
  const m = new MeshPhysicalMaterial({ color: new Color(tone), roughness: rough ?? 0.42, clearcoat: 0.6, clearcoatRoughness: 0.15, metalness: 0 });
  const seed = hash(id) * 50;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uSeed = { value: seed };
    sh.uniforms.uTop = { value: height };
    sh.uniforms.uSpeck = { value: stoneware ? 1 : 0 };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vObj;\nvarying vec3 vObjN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;\nvObjN = normal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uSeed;\nuniform float uTop;\nuniform float uSpeck;\nvarying vec3 vObj;\nvarying vec3 vObjN;\n${NOISE}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float wav = sin(atan(vObj.z, vObj.x) * 7.0 + uSeed) * 0.9 + kNoise(vObj * 0.35 + uSeed) * 1.4;
        float footLine = 6.0 + wav;
        float rimBreak = smoothstep(uTop - 6.0, uTop, vObj.y);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.886, 0.807, 0.690), rimBreak * 0.35);
        float flatN = smoothstep(0.75, 0.98, abs(vObjN.y));
        float inside = step(vObj.y, uTop * 0.35) * flatN;
        diffuseColor.rgb *= 1.0 - 0.18 * inside;
        diffuseColor.rgb *= 0.95 + 0.1 * kNoise(vObj * 0.12 + uSeed);
        float speck = step(0.988, kHash(floor(vObj * 2.4) + uSeed)) * uSpeck;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.044, 0.024, 0.013), speck * 0.85);
        float bisque = 1.0 - step(footLine, vObj.y);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.693, 0.597, 0.461), bisque);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        float bq = 1.0 - step(6.0 + sin(atan(vObj.z, vObj.x) * 7.0 + uSeed) * 0.9 + kNoise(vObj * 0.35 + uSeed) * 1.4, vObj.y);
        roughnessFactor = mix(roughnessFactor, 0.9, bq);`)
      .replace('#include <clearcoat_normal_fragment_begin>', `#include <clearcoat_normal_fragment_begin>`)
      .replace('material.clearcoat = clearcoat;', 'material.clearcoat = clearcoat * (step(6.0 + sin(atan(vObj.z, vObj.x) * 7.0 + uSeed) * 0.9 + kNoise(vObj * 0.35 + uSeed) * 1.4, vObj.y));');
  };
  return m;
}

function shadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(128, 128, 6, 128, 128, 128);
  g.addColorStop(0, 'rgba(40,28,18,0.55)');
  g.addColorStop(0.45, 'rgba(40,28,18,0.22)');
  g.addColorStop(1, 'rgba(40,28,18,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 256, 256);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

function boardGeometry() {
  const g = new BoxGeometry(1500, 30, 400, 30, 2, 8);
  // one chipped corner: front-right top vertices pulled in
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const dx = 750 - x, dz = 200 - z;
    if (y > 0 && dx < 60 && dz < 40) {
      const k = Math.max(0, 1 - Math.hypot(dx / 60, dz / 40));
      p.setY(i, y - 14 * k);
      p.setX(i, x - 6 * k);
    }
  }
  g.computeVertexNormals();
  return g;
}

export function mountShelf(canvas, { products, motion = true, low = false, onReady } = {}) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setClearColor(0x000000, 0);
  const scene = new Scene();
  const pm = new PMREMGenerator(renderer);
  const envRT = pm.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.5;
  pm.dispose();
  const key = new DirectionalLight(0xffe9cc, 2.0);
  key.position.set(-500, 600, 350);
  scene.add(key, new HemisphereLight(0xfbf3e6, 0x6b5a48, 0.4));

  const board = new Mesh(boardGeometry(), new MeshStandardMaterial({ color: 0xcbbfae, roughness: 1 }));
  board.material.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vObj;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vObj;\n${NOISE}`)
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= 0.93 + 0.1 * kNoise(vObj * 0.05) + 0.03 * kNoise(vObj * 0.6);\nfloat wash = step(0.985, kHash(floor(vObj * 0.9)));\ndiffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.90, 0.85), wash * 0.6);');
  };
  board.position.y = -15;
  scene.add(board);

  const shadowTex = shadowTexture();
  const pieces = {};
  const shadows = {};
  const seg = low ? 32 : SEG;
  for (const p of products) {
    const form = FORMS[p.id];
    if (!form) continue;
    const g = new Group();
    const stoneware = form.material === 'stoneware';
    const mat = glazeMaterial(p.id, p.tone, stoneware, form.height + (form.spout?.up ?? 0));
    const parts = [potGeometry(form, seg)];
    const h = handleGeometry(form);
    if (h) { h.deleteAttribute('uv'); parts[0].deleteAttribute('uv'); }
    const geo = h ? mergeGeometries([parts[0].toNonIndexed(), h.toNonIndexed()]) : parts[0];
    const mesh = new Mesh(geo, mat);
    mat.side = DoubleSide;
    g.add(mesh);
    const span = Math.max(form.rim, ...form.profile.map(([r]) => r)) * 2.9;
    const sh = new Mesh(new PlaneGeometry(span, span * 0.7), new MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false, toneMapped: false }));
    sh.rotation.x = -Math.PI / 2;
    sh.position.set(POS[p.id] + 14, 0.3, 10);
    scene.add(sh);
    shadows[p.id] = sh;
    g.position.x = POS[p.id];
    g.rotation.y = p.id === 'jug' ? -0.5 : p.id === 'mug' ? 0.45 : 0;
    g.userData = { base: g.rotation.y, height: form.height, radius: span / 2.9 };
    scene.add(g);
    pieces[p.id] = g;
  }

  const camera = new PerspectiveCamera(22, 1, 10, 6000);
  const REST = { elev: (12 * Math.PI) / 180, dist: 1 };
  const look = new Vector3(0, 52, 0);
  let cam = { elev: REST.elev, k: 1 };
  function place() {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    camera.aspect = w / h;
    // distance so the three pieces (about 640 mm wide, 140 mm tall) fit with 8% margins
    const narrow = camera.aspect < 1.6;
    const spread = narrow ? 0.78 : 1;
    for (const [id, g] of Object.entries(pieces)) g.position.x = POS[id] * spread;
    for (const [id, sh] of Object.entries(shadows)) sh.position.x = POS[id] * spread + 14;
    const halfW = (narrow ? 250 : 318) / 0.92;
    const halfH = 80 / 0.92;
    const vf = Math.tan((camera.fov * Math.PI) / 360);
    const dist = Math.max(halfH / vf, halfW / (vf * camera.aspect)) * cam.k;
    camera.position.set(0, look.y + Math.sin(cam.elev) * dist, Math.cos(cam.elev) * dist);
    camera.lookAt(look);
    camera.updateProjectionMatrix();
  }
  let raf = 0;
  const tweens = [];
  let visible = true;
  let frames = 0;
  function render() { renderer.render(scene, camera); frames += 1; }
  function loop(now) {
    raf = 0;
    for (let i = tweens.length - 1; i >= 0; i--) {
      const t = tweens[i];
      const p = Math.min(1, (now - t.start) / t.dur);
      t.step(p);
      if (p >= 1) tweens.splice(i, 1);
    }
    render();
    if (tweens.length) raf = requestAnimationFrame(loop);
  }
  function tween(dur, step) {
    if (!motion || !visible) { step(1); render(); return; }
    tweens.push({ start: performance.now(), dur, step });
    if (!raf) raf = requestAnimationFrame(loop);
  }
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(low ? 1 : dpr);
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    place();
    render();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  const io = new IntersectionObserver((e) => {
    visible = e.some((x) => x.isIntersecting);
    if (!visible && tweens.length) { cancelAnimationFrame(raf); raf = 0; for (const t of tweens.splice(0)) t.step(1); render(); }
  });
  io.observe(canvas);
  const onVis = () => { if (document.hidden && tweens.length) { cancelAnimationFrame(raf); raf = 0; for (const t of tweens.splice(0)) t.step(1); render(); } };
  document.addEventListener('visibilitychange', onVis);

  resize();
  onReady?.();
  return {
    settle() {
      // the load move: from 15% closer and 6° lower to rest
      cam = { elev: REST.elev - (6 * Math.PI) / 180, k: 0.85 };
      place();
      tween(1600, (p) => { const k = easeOutCubic(p); cam = { elev: REST.elev - (1 - k) * (6 * Math.PI) / 180, k: 0.85 + 0.15 * k }; place(); });
    },
    turn(id) {
      const g = pieces[id];
      if (!g) return;
      const from = g.rotation.y;
      const to = g.userData.base + (g.userData.turned ? 0 : Math.PI / 2);
      g.userData.turned = !g.userData.turned;
      tween(600, (p) => { g.rotation.y = from + (to - from) * easeInOutSine(p); });
    },
    anchor(id) {
      const g = pieces[id];
      if (!g) return null;
      const v = new Vector3(g.position.x + g.userData.radius + 10, g.userData.height * 0.55, 0).project(camera);
      const b = new Vector3(g.position.x, 0, 0).project(camera);
      const t = new Vector3(g.position.x, g.userData.height, 0).project(camera);
      const W = canvas.clientWidth, H = canvas.clientHeight;
      return { tag: [((v.x + 1) / 2) * W, ((1 - v.y) / 2) * H], base: [((b.x + 1) / 2) * W, ((1 - b.y) / 2) * H], top: [((t.x + 1) / 2) * W, ((1 - t.y) / 2) * H] };
    },
    hit(px) {
      // nearest piece by projected x
      let best = null, bd = Infinity;
      for (const id of Object.keys(pieces)) {
        const a = this.anchor(id);
        const d = Math.abs(a.base[0] - px);
        if (d < bd) { bd = d; best = id; }
      }
      return best;
    },
    stats() { const r = renderer.info.render; return { calls: r.calls, triangles: r.triangles, frames }; },
    render,
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      scene.traverse((o) => { o.geometry?.dispose(); o.material?.dispose?.(); });
      envRT.dispose();
      shadowTex.dispose();
      renderer.dispose();
      renderer.forceContextLoss?.();
    },
  };
}
