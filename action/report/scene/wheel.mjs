// The banding wheel: a turned porcelain platter on a cast-iron wheel head. Each arm is two
// rings. Incised ticks are what Headcount sent; one glaze stroke is what Flagsmith counted.
// The scene never judges: pins, flags and hatches read the status of the verdict row.

import {
  WebGLRenderer, Scene, OrthographicCamera, Group, Mesh, InstancedMesh, BufferGeometry, BufferAttribute,
  CylinderGeometry, LatheGeometry, BoxGeometry, TorusGeometry, PlaneGeometry, ExtrudeGeometry, Shape,
  MeshStandardMaterial, MeshPhysicalMaterial, MeshBasicMaterial, ShaderMaterial, Color, Vector2, Vector3,
  Matrix4, Object3D, DirectionalLight, HemisphereLight, PMREMGenerator, CanvasTexture, SRGBColorSpace,
  AgXToneMapping, DoubleSide, Raycaster, Plane, Quaternion,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { layout, tickAngles, TAU, turnAngle, easeOutCubic, easeInCubic, easeInOutSine } from './geometry.mjs';

const COL = {
  iron: 0x2b2825, biscuit: 0xe9e1d2, tick: 0x766d60, tickFocus: 0x1c1a17, glaze: 0x2b1f18, pool: 0x160f0b,
  brass: 0x8a6a2e, pass: 0x3f7a5c, red: 0xb3361f, chip: 0x8e2e1a, wood: 0x3a2a1e,
};
const ELEV = (62 * Math.PI) / 180;
const PLAN = Math.PI / 2;
const MAXS = 8;

function hashSeed(s) {
  let h = 2166136261;
  for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

// ---- geometry builders --------------------------------------------------------

/** A flat ring band from angle a to b (clockwise from 12), with per-vertex theta. */
function bandGeometry(rIn, rOut, a, b, y, segments, extra = {}) {
  const span = Math.max(0, b - a);
  const n = Math.max(2, Math.ceil((segments * span) / TAU));
  const pos = new Float32Array((n + 1) * 2 * 3);
  const th = new Float32Array((n + 1) * 2);
  const rad = new Float32Array((n + 1) * 2);
  const idx = [];
  for (let i = 0; i <= n; i++) {
    const t = a + (span * i) / n;
    const s = Math.sin(t);
    const c = Math.cos(t);
    pos.set([rIn * s, y, -rIn * c, rOut * s, y, -rOut * c], i * 6);
    th.set([t, t], i * 2);
    rad.set([rIn, rOut], i * 2);
    if (i < n) {
      const k = i * 2;
      idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  const nor = new Float32Array(pos.length);
  for (let i = 1; i < nor.length; i += 3) nor[i] = 1;
  g.setAttribute('normal', new BufferAttribute(nor, 3));
  g.setAttribute('aTheta', new BufferAttribute(th, 1));
  g.setAttribute('aRadius', new BufferAttribute(rad, 1));
  const count = (n + 1) * 2;
  for (const [name, v] of Object.entries(extra)) g.setAttribute(name, new BufferAttribute(new Float32Array(count).fill(v), 1));
  g.setIndex(idx);
  return g;
}

function radialShadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(128, 128, 10, 128, 128, 128);
  g.addColorStop(0, 'rgba(28,22,16,0.36)');
  g.addColorStop(0.55, 'rgba(28,22,16,0.16)');
  g.addColorStop(1, 'rgba(28,22,16,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 256, 256);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

const NOISE_GLSL = /* glsl */ `
float hcHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float hcNoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(hcHash(i), hcHash(i+vec2(1,0)), f.x), mix(hcHash(i+vec2(0,1)), hcHash(i+vec2(1,1)), f.x), f.y); }
`;

// ---- the scene ----------------------------------------------------------------

export class BandingWheel {
  constructor(canvas, { dark = false, low = false, onFrame } = {}) {
    this.canvas = canvas;
    this.dark = dark;
    this.low = low;
    this.onFrame = onFrame;
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'low-power' });
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = AgXToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.scene = new Scene();
    this.camera = new OrthographicCamera(-110, 110, 110, -110, 1, 2000);
    this.elev = ELEV;
    this.wheel = new Group();
    this.scene.add(this.wheel);
    this.uni = {
      uSweep: { value: new Array(MAXS).fill(0) },
      uDim: { value: new Array(MAXS).fill(0) },
      uRaise: { value: new Array(MAXS).fill(0) },
      uHatch: { value: 0 },
      uBiscuit: { value: new Color(COL.biscuit) },
      uPool: { value: new Color(COL.pool) },
    };
    this.frames = 0;
    this._lights();
    this._static();
  }

  _lights() {
    this.key = new DirectionalLight(0xfff4e6, this.dark ? 1.6 : 2.2);
    this.key.position.set(-0.6, 1.0, 0.4).multiplyScalar(300);
    this.hemi = new HemisphereLight(0xf6f1e8, this.dark ? 0x0e0c0a : 0x3a332c, 0.6);
    this.scene.add(this.key, this.hemi);
    if (!this.low) this._env();
  }

  _env() {
    const pm = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.envRT = pm.fromScene(room, 0.04);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.35;
    room.dispose?.();
    pm.dispose();
  }

  dropEnvironment() {
    this.scene.environment = null;
    this.envRT?.dispose();
    this.envRT = null;
  }

  setTheme(dark, paper) {
    this.dark = dark;
    this.key.intensity = dark ? 1.6 : 2.2;
    this.hemi.groundColor.set(dark ? 0x0e0c0a : 0x3a332c);
    this.renderer.setClearColor(new Color(paper));
  }

  _static() {
    // 1. wheel head, column and foot: one merged cast-iron mesh with a knurled rim
    const head = new CylinderGeometry(100, 100, 4, 128, 1);
    head.translate(0, -3, 0);
    const prof = [[0, -30], [60, -30], [62, -27], [18, -22], [14, -6], [22, -4], [100, -4]].map(([r, y]) => new Vector2(r, y));
    const col = new LatheGeometry(prof, 96);
    col.deleteAttribute('uv');
    head.deleteAttribute('uv');
    const iron = mergeGeometries([head.toNonIndexed(), col.toNonIndexed()]);
    iron.computeVertexNormals();
    const ironMat = new MeshStandardMaterial({ color: COL.iron, metalness: 0.5, roughness: 0.6 });
    ironMat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vObj;\nvarying vec3 vTanV;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;\nfloat thv = atan(position.x, -position.z);\nvTanV = normalize(normalMatrix * vec3(cos(thv), 0.0, sin(thv)));');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vObj;\nvarying vec3 vTanV;')
        .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nif (abs(vObj.y + 3.0) < 2.0 && length(vObj.xz) > 99.0) { float th = atan(vObj.x, -vObj.z); normal = normalize(normal + vTanV * 0.15 * sin(th * 240.0)); }');
    };
    this.wheel.add(new Mesh(iron, ironMat));

    // 2. platter: flat well, rolled rim, with a little underside so it reads as a thrown piece
    const pprof = [[0, -1.2], [95, -1.2], [95.2, 3.2], [94, 4], [93, 4.6], [91, 4], [86, 1.5], [78, 0], [0, 0]].map(([r, y]) => new Vector2(r, y));
    const platterGeo = new LatheGeometry(pprof, 128);
    const platterMat = new MeshStandardMaterial({ color: 0xf3e0c2, roughness: 0.9, metalness: 0 });
    platterMat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vObj;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vObj;\n${NOISE_GLSL}`)
        .replace('#include <color_fragment>', '#include <color_fragment>\nfloat gr = hcNoise(vObj.xz * 0.9) * 0.6 + hcNoise(vObj.xz * 3.1) * 0.4;\ndiffuseColor.rgb *= 0.97 + 0.06 * gr;\nfloat ring = sin(length(vObj.xz) * 2.2) * 0.008;\ndiffuseColor.rgb *= 1.0 + ring;');
    };
    this.platter = new Mesh(platterGeo, platterMat);
    this.wheel.add(this.platter);

    // 13. contact shadow under the foot
    const sh = new Mesh(new PlaneGeometry(210, 210), new MeshBasicMaterial({ map: radialShadowTexture(), transparent: true, depthWrite: false, toneMapped: false }));
    sh.rotation.x = -Math.PI / 2;
    sh.position.y = -30.4;
    this.scene.add(sh);

    // 12. index brush at 12 o'clock: tip over the inner ring, handle out past the rim
    const bprof = [];
    const L = 100;
    const pts = [[0, 0.2], [3, 0.9], [62, 1.35], [66, 1.55], [67, 1.75], [79, 1.75], [80, 1.5], [83, 1.4], [L - 4, 2.1], [L - 1, 1.6], [L, 0]];
    for (const [y, r] of pts) bprof.push(new Vector2(r, y));
    const brush = new LatheGeometry(bprof, 20);
    const colors = new Float32Array(brush.attributes.position.count * 3);
    const cB = new Color(COL.glaze), cF = new Color(COL.brass), cW = new Color(COL.wood);
    for (let i = 0; i < brush.attributes.position.count; i++) {
      const y = brush.attributes.position.getY(i);
      const c = y < 66 ? cB : y < 79.5 ? cF : cW;
      colors.set([c.r, c.g, c.b], i * 3);
    }
    brush.setAttribute('color', new BufferAttribute(colors, 3));
    brush.rotateX(-Math.PI / 2); // axis now points to -z (12 o'clock)
    brush.translate(0, 0, -16);
    this.brush = new Mesh(brush, new MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.15 }));
    this.brush.position.y = 2.2;
    this.scene.add(this.brush);
  }

  /** Build every data-bound object from the hc-data object. */
  setData(data, metric) {
    this.data = data;
    this._clearData();
    const lay = layout(data, metric);
    this.lay = lay;
    const g = new Group();
    this.dataGroup = g;
    this.wheel.add(g);
    const seed = hashSeed(data.run ?? 'hc');

    // 3. incised ticks: one instanced mesh for every stripe
    const ticks = [];
    for (const s of lay.stripes) for (const t of tickAngles(s)) ticks.push({ s, ...t });
    this.tickList = ticks;
    if (ticks.length) {
      const tm = new InstancedMesh(new BoxGeometry(0.45, 0.5, 1), new MeshStandardMaterial({ color: 0x9c9c9c, roughness: 1 }), ticks.length);
      const o = new Object3D();
      const cTick = new Color(COL.tick);
      ticks.forEach((t, i) => {
        const len = Math.min(t.s.rOut - t.s.rIn, t.major ? 3.2 : 2.0);
        const r = t.s.rOut - len / 2;
        o.position.set(r * Math.sin(t.theta), -0.13, -r * Math.cos(t.theta));
        o.rotation.set(0, -t.theta, 0);
        o.scale.set(1, 1, len);
        o.updateMatrix();
        tm.setMatrixAt(i, o.matrix);
        tm.setColorAt(i, cTick);
        t.matrix = o.matrix.clone();
      });
      tm.instanceMatrix.needsUpdate = true;
      this.ticks = tm;
      g.add(tm);
    }
    // continuous incised line for Sum metrics
    const lines = lay.stripes.filter((s) => s.continuous && !s.noReading);
    if (lines.length) {
      const geo = mergeGeometries(lines.map((s) => { const b = bandGeometry(s.rOut - 1.0, s.rOut - 0.55, 0, TAU, -0.02, 256); b.deleteAttribute('aTheta'); b.deleteAttribute('aRadius'); return b; }));
      g.add(new Mesh(geo, new MeshStandardMaterial({ color: COL.tick, roughness: 0.95 })));
    }

    // 4. glaze: one merged geometry, a sweep uniform per stripe; second lap 0.3 higher
    const glazeParts = [];
    for (const s of lay.stripes) {
      if (s.cold || s.noReading || s.unkeyed || s.zeroSent) continue;
      const w = s.rOut - s.rIn;
      const out = s.rOut - Math.min(2, w * 0.42);
      glazeParts.push(bandGeometry(s.rIn, out, 0, TAU, 0.12, 512, { aStripe: s.index, aLap: 0 }));
      if (s.lap > 0) glazeParts.push(bandGeometry(s.rIn + w * 0.12, out - w * 0.08, 0, s.lap, 0.42, 512, { aStripe: s.index, aLap: 1 }));
    }
    if (glazeParts.length) {
      const mat = new MeshPhysicalMaterial({ color: COL.glaze, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12, envMapIntensity: 0.35, metalness: 0 });
      const uni = this.uni;
      mat.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, { uSweep: uni.uSweep, uDim: uni.uDim, uBiscuit: uni.uBiscuit, uPool: uni.uPool, uSeed: { value: seed } });
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nattribute float aTheta;\nattribute float aStripe;\nattribute float aLap;\nattribute float aRadius;\nvarying float vTheta;\nvarying float vStripe;\nvarying float vLap;\nvarying float vRad;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTheta = aTheta; vStripe = aStripe; vLap = aLap; vRad = aRadius;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>\nuniform float uSweep[${MAXS}];\nuniform float uDim[${MAXS}];\nuniform vec3 uBiscuit;\nuniform vec3 uPool;\nuniform float uSeed;\nvarying float vTheta;\nvarying float vStripe;\nvarying float vLap;\nvarying float vRad;\n${NOISE_GLSL}`)
          .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nint si = int(vStripe + 0.5);\nfloat sw = uSweep[si];\nfloat at = vTheta + vLap * 6.2831853;\nif (at > sw + 1e-4) discard;')
          .replace('#include <color_fragment>', '#include <color_fragment>\nfloat nz = hcNoise(vec2(vTheta * 38.0 + uSeed * 91.0, vStripe * 7.0 + vRad * 0.6));\ndiffuseColor.rgb *= 0.92 + 0.16 * nz;\nfloat pool = smoothstep(0.0436, 0.0, sw - at);\nif (sw < 6.2831) diffuseColor.rgb = mix(diffuseColor.rgb, uPool, pool * 0.85);\ndiffuseColor.rgb = mix(diffuseColor.rgb, uBiscuit, uDim[si] * 0.45);');
      };
      this.glaze = new Mesh(mergeGeometries(glazeParts), mat);
      g.add(this.glaze);
    }

    // cold platter (no run yet, or stopped before a verdict): a dashed outline per arm's rings
    const cold = lay.stripes.filter((s) => s.cold);
    if (cold.length) {
      const parts = [];
      for (const s of cold) for (const r of [s.rIn, s.rOut]) parts.push(bandGeometry(r - 0.2, r + 0.2, 0, TAU, 0.05, 512, { aStripe: s.index, aKind: 0, aLap: 0 }));
      const mat = new ShaderMaterial({
        transparent: true,
        depthWrite: false,
        vertexShader: 'attribute float aTheta; attribute float aRadius; varying float vT; varying float vR; void main(){ vT=aTheta; vR=aRadius; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: 'varying float vT; varying float vR; void main(){ if (fract(vT * vR / 3.0) > 0.55) discard; gl_FragColor = vec4(0.1812, 0.1559, 0.1170, 0.75);\n#include <colorspace_fragment>\n}',
      });
      g.add(new Mesh(mergeGeometries(parts), mat));
    }

    // 5. hatches: shortfall red, tolerance grey, no-reading grey, over-count red
    const hp = [];
    const kindIx = { short: 0, tol: 1, none: 2, over: 3 };
    for (const s of lay.stripes) for (const h of s.hatches) hp.push(bandGeometry(s.rIn, s.rOut, h.from, h.to, h.lap ? 0.6 : 0.22, 512, { aStripe: s.index, aKind: kindIx[h.kind], aLap: 0 }));
    if (hp.length) {
      const mat = new ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: { uHatch: this.uni.uHatch, uDim: this.uni.uDim },
        vertexShader: 'attribute float aTheta; attribute float aRadius; attribute float aStripe; attribute float aKind; varying float vT; varying float vR; varying float vS; varying float vK; void main(){ vT=aTheta; vR=aRadius; vS=aStripe; vK=aKind; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: `uniform float uHatch; uniform float uDim[${MAXS}]; varying float vT; varying float vR; varying float vS; varying float vK;
          void main(){ float arc = vT * vR; float d = fract((arc + vR) / 1.6);
            float line = step(d, 0.42);
            bool red = vK < 0.5 || vK > 2.5;
            vec3 col = red ? vec3(0.4508, 0.0368, 0.0137) : vec3(0.1812, 0.1559, 0.1170);
            float a = (red ? 0.85 : (vK > 1.5 ? 0.55 : 0.5)) * line * (vK > 0.5 && vK < 2.5 ? 1.0 : uHatch);
            a *= 1.0 - uDim[int(vS + 0.5)] * 0.4;
            if (a < 0.01) discard;
            gl_FragColor = vec4(col, a);
            #include <colorspace_fragment>
          }`,
      });
      this.hatch = new Mesh(mergeGeometries(hp), mat);
      this.hatch.renderOrder = 2;
      g.add(this.hatch);
    }

    // 6-9. pins, caps, unkeyed rings, flags
    const pins = lay.stripes.filter((s) => s.pin != null && !s.noReading && !s.unkeyed && !s.cold);
    const rings = lay.stripes.filter((s) => s.unkeyed && !s.cold);
    const fails = pins.filter((s) => s.status === 'fail');
    const o = new Object3D();
    const at = (s, y) => o.position.set(s.rMid * Math.sin(s.pin), y, -s.rMid * Math.cos(s.pin));
    if (pins.length) {
      const pm = new InstancedMesh(new CylinderGeometry(1.5, 1.5, 2.2, 20), new MeshStandardMaterial({ color: COL.brass, metalness: 1, roughness: 0.35 }), pins.length);
      const cm = new InstancedMesh(new CylinderGeometry(1.6, 1.6, 0.4, 20), new MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.2 }), pins.length);
      pins.forEach((s, i) => {
        o.rotation.set(0, 0, 0); o.scale.set(1, 1, 1);
        at(s, 1.1); o.updateMatrix(); pm.setMatrixAt(i, o.matrix);
        at(s, 2.35); o.updateMatrix(); cm.setMatrixAt(i, o.matrix);
        cm.setColorAt(i, new Color(s.status === 'pass' ? COL.pass : COL.brass));
      });
      g.add(pm, cm);
    }
    if (rings.length) {
      const rm = new InstancedMesh(new TorusGeometry(1.2, 0.25, 8, 24), new MeshStandardMaterial({ color: COL.brass, metalness: 1, roughness: 0.35 }), rings.length);
      rings.forEach((s, i) => { o.rotation.set(-Math.PI / 2, 0, 0); o.scale.set(1, 1, 1); at({ ...s, pin: s.pin ?? 0 }, 0.4); o.updateMatrix(); rm.setMatrixAt(i, o.matrix); });
      g.add(rm);
    }
    this.flagList = fails;
    if (fails.length) {
      const tri = new Shape();
      tri.moveTo(0, 0); tri.lineTo(3, -1.2); tri.lineTo(0, -2.4); tri.closePath();
      const flagGeo = new ExtrudeGeometry(tri, { depth: 0.3, bevelEnabled: false });
      flagGeo.translate(0.15, 7.2, -0.15);
      const mast = new BoxGeometry(0.3, 7.2, 0.3);
      mast.translate(0, 3.6, 0);
      flagGeo.deleteAttribute('uv'); mast.deleteAttribute('uv');
      const geo = mergeGeometries([flagGeo.toNonIndexed(), mast.toNonIndexed()]);
      this.flags = new InstancedMesh(geo, new MeshStandardMaterial({ color: COL.red, roughness: 0.5 }), fails.length);
      g.add(this.flags);
      this.setFlags(0);
    }

    // 10-11. quarantine tray and chips at 3 o'clock (removed when exposures are null)
    this.hasTray = !data.exposuresNull && !lay.cold;
    if (this.hasTray) {
      const sh = new Shape();
      const W = 34, H = 18, R = 2;
      sh.moveTo(-W / 2 + R, -H / 2); sh.lineTo(W / 2 - R, -H / 2); sh.quadraticCurveTo(W / 2, -H / 2, W / 2, -H / 2 + R); sh.lineTo(W / 2, H / 2 - R); sh.quadraticCurveTo(W / 2, H / 2, W / 2 - R, H / 2); sh.lineTo(-W / 2 + R, H / 2); sh.quadraticCurveTo(-W / 2, H / 2, -W / 2, H / 2 - R); sh.lineTo(-W / 2, -H / 2 + R); sh.quadraticCurveTo(-W / 2, -H / 2, -W / 2 + R, -H / 2);
      const tg = new ExtrudeGeometry(sh, { depth: 2, bevelEnabled: true, bevelSize: 0.6, bevelThickness: 0.6, bevelSegments: 2, curveSegments: 6 });
      tg.rotateX(-Math.PI / 2);
      const tray = new Mesh(tg, this.platter.material);
      tray.position.set(126, -4, 0);
      this.tray = tray;
      this.scene.add(tray);
      const n = Math.min(20, data.quarantined ?? 0);
      if (n) {
        const cm = new InstancedMesh(new CylinderGeometry(2.4, 2.4, 1.4, 20), new MeshPhysicalMaterial({ color: COL.chip, clearcoat: 0.6, roughness: 0.5 }), n);
        for (let i = 0; i < n; i++) { o.rotation.set(0, 0, 0); o.position.set(126 - 13 + (i % 5) * 6.5, -1.2, -5 + Math.floor(i / 5) * 3.4); o.updateMatrix(); cm.setMatrixAt(i, o.matrix); }
        this.chips = cm;
        this.scene.add(cm);
      }
    }
    this.uni.uSweep.value.fill(0);
    this.uni.uDim.value.fill(0);
    this.fit();
    return lay;
  }

  _clearData() {
    const dispose = (obj) => obj?.traverse?.((x) => { x.geometry?.dispose(); if (x.material && x.material !== this.platter.material) x.material.dispose?.(); });
    if (this.dataGroup) { this.wheel.remove(this.dataGroup); dispose(this.dataGroup); }
    if (this.tray) { this.scene.remove(this.tray); this.tray.geometry.dispose(); }
    if (this.chips) { this.scene.remove(this.chips); dispose(this.chips); }
    this.dataGroup = this.tray = this.chips = this.ticks = this.glaze = this.hatch = this.flags = null;
  }

  setFlags(p, stagger = 0.06 / 0.18) {
    if (!this.flags) return;
    const o = new Object3D();
    this.flagList.forEach((s, i) => {
      const k = easeOutCubic(Math.min(1, Math.max(0, p * (1 + stagger * (this.flagList.length - 1)) - stagger * i)));
      o.position.set(s.rMid * Math.sin(s.pin), 1.9, -s.rMid * Math.cos(s.pin));
      // hinged at the pin: lies along the ring, then stands up
      o.rotation.set(0, -s.pin - Math.PI / 2, 0);
      o.rotateX(0);
      o.rotateZ((1 - k) * (Math.PI / 2));
      o.scale.setScalar(k < 0.02 ? 0.0001 : 1);
      o.updateMatrix();
      this.flags.setMatrixAt(i, o.matrix);
    });
    this.flags.instanceMatrix.needsUpdate = true;
  }

  /** Sweep every stripe to its share of `phi` (glaze laid under the fixed brush). */
  setSweep(phi, only) {
    for (const s of this.lay.stripes) {
      if (only && !only.includes(s.index)) continue;
      const target = s.sweep + (s.lap ?? 0);
      this.uni.uSweep.value[s.index] = Math.min(phi, target);
    }
  }

  setDim(levels) {
    for (let i = 0; i < MAXS; i++) this.uni.uDim.value[i] = levels[i] ?? 0;
  }

  focusTick(i) {
    if (!this.ticks) return;
    const cT = new Color(COL.tick);
    const cF = new Color(COL.tickFocus);
    if (this._ft != null && this.tickList[this._ft]) {
      this.ticks.setMatrixAt(this._ft, this.tickList[this._ft].matrix);
      this.ticks.setColorAt(this._ft, cT);
    }
    this._ft = i;
    if (i != null && this.tickList[i]) {
      const m = this.tickList[i].matrix.clone();
      m.premultiply(new Matrix4().makeTranslation(0, 0.6, 0));
      this.ticks.setMatrixAt(i, m);
      this.ticks.setColorAt(i, cF);
    }
    this.ticks.instanceMatrix.needsUpdate = true;
    if (this.ticks.instanceColor) this.ticks.instanceColor.needsUpdate = true;
  }

  tickIndex(stripe, k) {
    return this.tickList.findIndex((t) => t.s.index === stripe && t.k === k);
  }

  setElevation(e) {
    this.elev = e;
    this.fit();
  }

  fit() {
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const e = this.elev;
    const tray = this.hasTray;
    const xMin = -110, xMax = tray ? 148 : 110;
    const cx = (xMin + xMax) / 2;
    const halfW = ((xMax - xMin) / 2) * 1.04;
    // vertical extent of the wheel in view: platter disc foreshortened plus the column below
    const top = 100 * Math.sin(e) + 6 * Math.cos(e) + 4;
    const bottom = -(100 * Math.sin(e) + 30 * Math.cos(e) + 4);
    const cy = (top + bottom) / 2;
    const halfH = ((top - bottom) / 2) * 1.04;
    const aspect = w / h;
    let hw = Math.max(halfW, halfH * aspect);
    let hh = hw / aspect;
    this.camera.left = -hw; this.camera.right = hw; this.camera.top = hh; this.camera.bottom = -hh;
    const dir = new Vector3(0, Math.sin(e), Math.cos(e));
    const right = new Vector3(1, 0, 0);
    const up = new Vector3(0, Math.cos(e), -Math.sin(e));
    const target = new Vector3().addScaledVector(right, cx).addScaledVector(up, cy);
    this.camera.position.copy(target).addScaledVector(dir, 600);
    this.camera.up.copy(up);
    this.camera.lookAt(target);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  resize(dprCap = 1.5) {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    if (w * h > 1.2e6 || this.low) dpr = 1;
    this.dpr = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.fit();
  }

  /** Project a wheel-space point to CSS pixels inside the canvas. */
  project(r, theta, y = 0) {
    const v = new Vector3(r * Math.sin(theta), y, -r * Math.cos(theta)).applyMatrix4(this.wheel.matrixWorld).project(this.camera);
    return [((v.x + 1) / 2) * this.canvas.clientWidth, ((1 - v.y) / 2) * this.canvas.clientHeight];
  }

  projectWorld(x, y, z) {
    const v = new Vector3(x, y, z).project(this.camera);
    return [((v.x + 1) / 2) * this.canvas.clientWidth, ((1 - v.y) / 2) * this.canvas.clientHeight];
  }

  /** Pointer (CSS px in canvas) to wheel-space (r, θ) on the plane y = 0. */
  unproject(px, py) {
    const ndc = new Vector2((px / this.canvas.clientWidth) * 2 - 1, -(py / this.canvas.clientHeight) * 2 + 1);
    const ray = new Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const hitPt = new Vector3();
    if (!ray.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), 0), hitPt)) return null;
    hitPt.applyQuaternion(new Quaternion().copy(this.wheel.quaternion).invert());
    let th = Math.atan2(hitPt.x, -hitPt.z);
    if (th < 0) th += TAU;
    return { r: Math.hypot(hitPt.x, hitPt.z), theta: th };
  }

  render() {
    this.renderer.render(this.scene, this.camera);
    this.frames += 1;
    this.onFrame?.();
  }

  stats() {
    const r = this.renderer.info.render;
    return { calls: r.calls, triangles: r.triangles, dpr: this.dpr, frames: this.frames };
  }

  dispose() {
    this._clearData();
    this.envRT?.dispose();
    this.renderer.dispose();
  }
}

export { ELEV, PLAN, turnAngle, easeOutCubic, easeInCubic, easeInOutSine };
