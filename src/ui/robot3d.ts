// WebGL "incident replay": a primitive-built delivery robot driven by the recording's telemetry.
// Renders on demand only (while playing, while orbit damping settles, or while the camera catches up).
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { Channel, Recording } from "../core/types";

export interface RobotReplay {
  setTime(t: number): void;
  play(from: number, to: number): void;
  dispose(): void;
}

const WHEELS = ["fl", "fr", "rl", "rr"] as const;

const BODY = 0xdfe4e8;
const TRIM = 0x18232c;
const ORANGE = new THREE.Color(0xf2600c);
const AMBER = new THREE.Color(0xd9a400); // reading outside its normal range
const TEAL = new THREE.Color(0x1e7f5c);
const WHEEL_GREY = new THREE.Color(0x2a3640);
const TABLE_HZ = 10;
const WHEEL_R = 0.16;
const MAX_PLAY_S = 15;

/** Index of the sample nearest to t (ch.t ascending). */
function nearestIndex(ts: Float64Array, t: number): number {
  const n = ts.length;
  if (n === 0) return -1;
  if (t <= ts[0]) return 0;
  if (t >= ts[n - 1]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid;
    else hi = mid;
  }
  return t - ts[lo] <= ts[hi] - t ? lo : hi;
}

function sample(ch: Channel | undefined, t: number, fallback = 0): number {
  if (!ch) return fallback;
  const i = nearestIndex(ch.t, t);
  return i < 0 ? fallback : ch.v[i];
}

function meanBefore(ch: Channel | undefined, until: number): number {
  if (!ch || ch.v.length === 0) return 0;
  let s = 0;
  let k = 0;
  for (let i = 0; i < ch.v.length && ch.t[i] <= until; i++) {
    s += ch.v[i];
    k++;
  }
  return k > 0 ? s / k : ch.v[0];
}

/** Cumulative integral of rate(t) sampled at TABLE_HZ; scale converts units. */
function integrateTable(ch: Channel | undefined, duration: number, scale: number): Float64Array {
  const n = Math.max(2, Math.ceil(duration * TABLE_HZ) + 1);
  const out = new Float64Array(n);
  const dt = 1 / TABLE_HZ;
  for (let k = 1; k < n; k++) {
    const rate = sample(ch, (k - 0.5) * dt, 0);
    out[k] = out[k - 1] + rate * scale * dt;
  }
  return out;
}

function lookupTable(table: Float64Array, t: number): number {
  const x = Math.max(0, t * TABLE_HZ);
  const i = Math.floor(x);
  if (i >= table.length - 1) return table[table.length - 1];
  const f = x - i;
  return table[i] * (1 - f) + table[i + 1] * f;
}

function noop(): void {
  /* intentionally empty */
}

function fallback(container: HTMLElement): RobotReplay {
  const msg = document.createElement("div");
  msg.textContent = "3D replay needs WebGL";
  msg.style.cssText = "padding:12px;font-size:12px;opacity:.7";
  container.appendChild(msg);
  return { setTime: noop, play: noop, dispose: () => msg.remove() };
}

function cssColor(container: HTMLElement, name: string, fallbackHex: number): THREE.Color {
  const c = new THREE.Color(fallbackHex);
  try {
    const css = getComputedStyle(container).getPropertyValue(name).trim();
    if (css) c.setStyle(css);
  } catch {
    /* keep fallback */
  }
  return c;
}

interface Theme {
  dark: boolean;
  bg: THREE.Color;
  ground: THREE.Color;
  path: THREE.Color;
  mark: THREE.Color;
  kerb: THREE.Color;
  wall: THREE.Color;
  seam: THREE.Color;
  window: THREE.Color;
  gridMajor: THREE.Color;
  gridMinor: THREE.Color;
}

/** Scene palette derived from the page's CSS vars, so dark mode renders dark. */
function readTheme(container: HTMLElement): Theme {
  const panel = cssColor(container, "--panel", 0xf7f9fa);
  const bg = cssColor(container, "--bg", 0xe9edf0);
  const line = cssColor(container, "--line", 0xc9d1d7);
  const fg = cssColor(container, "--fg", 0x18232c);
  const lum = 0.2126 * panel.r + 0.7152 * panel.g + 0.0722 * panel.b;
  const dark = lum < 0.35;
  const ground = panel.clone().lerp(bg, 0.5);
  const path = ground.clone().offsetHSL(0, 0, dark ? -0.025 : -0.07);
  return {
    dark,
    bg: panel.clone(),
    ground,
    path,
    mark: dark ? fg.clone().lerp(path, 0.35) : new THREE.Color(0xffffff),
    kerb: dark ? line.clone().lerp(fg, 0.15) : line.clone().lerp(panel, 0.3),
    wall: ground.clone().lerp(line, dark ? 0.7 : 0.45),
    seam: line.clone().lerp(fg, dark ? 0.1 : 0.25),
    window: dark ? new THREE.Color(0x0b1116) : fg.clone().lerp(line, 0.25),
    gridMajor: line.clone().lerp(fg, dark ? 0.1 : 0.05),
    gridMinor: line.clone().lerp(ground, 0.5),
  };
}

const ENV_PERIOD = 12; // metres; the environment pattern repeats with this period
const ENV_HALF = 36; // +-ENV_HALF around the snapped origin; >= 30 m ahead always, past fog far (24)

/** Repeating street strip: path, lane dashes, kerbs, far-side wall, props. Pattern repeats every ENV_PERIOD. */
function buildEnvironment(theme: Theme): THREE.Group {
  const env = new THREE.Group();
  const len = ENV_HALF * 2;
  const std = (color: THREE.Color | number, roughness = 0.9): THREE.MeshStandardMaterial =>
    new THREE.MeshStandardMaterial({ color, roughness });

  // path strip
  const pathMesh = new THREE.Mesh(new THREE.PlaneGeometry(len, 2.2), std(theme.path, 1));
  pathMesh.rotation.x = -Math.PI / 2;
  pathMesh.position.y = 0.004;
  env.add(pathMesh);

  // dashed lane markings every metre (0.5 m dash)
  const dashGeo = new THREE.BoxGeometry(0.5, 0.006, 0.05);
  const markMat = std(theme.mark, 0.6);
  for (let x = -ENV_HALF; x < ENV_HALF; x++) {
    const d = new THREE.Mesh(dashGeo, markMat);
    d.position.set(x + 0.25, 0.008, 0);
    env.add(d);
  }

  // raised kerbs
  const kerbGeo = new THREE.BoxGeometry(len, 0.08, 0.12);
  const kerbMat = std(theme.kerb, 0.8);
  for (const z of [-1.16, 1.16]) {
    const k = new THREE.Mesh(kerbGeo, kerbMat);
    k.position.set(0, 0.04, z);
    env.add(k);
  }

  // far-side wall (z negative): 2 m panels with seams, recessed dark windows on some panels
  const WALL_Z = -2.6;
  const WALL_H = 1.4;
  const wall = new THREE.Mesh(new THREE.BoxGeometry(len, WALL_H, 0.2), std(theme.wall, 0.95));
  wall.position.set(0, WALL_H / 2, WALL_Z);
  env.add(wall);
  const capMat = std(theme.seam, 0.8);
  const cap = new THREE.Mesh(new THREE.BoxGeometry(len, 0.06, 0.26), capMat);
  cap.position.set(0, WALL_H + 0.03, WALL_Z);
  env.add(cap);
  const seamGeo = new THREE.BoxGeometry(0.03, WALL_H, 0.01);
  const winGeo = new THREE.BoxGeometry(1.0, 0.45, 0.01);
  const frameGeo = new THREE.BoxGeometry(1.08, 0.53, 0.008);
  const winMat = std(theme.window, 0.4);
  for (let x = -ENV_HALF; x < ENV_HALF; x += 2) {
    const s = new THREE.Mesh(seamGeo, capMat);
    s.position.set(x, WALL_H / 2, WALL_Z + 0.105);
    env.add(s);
    // deterministic pattern within the period: windows on panels 0, 2, 3 of 6
    const panelIdx = ((x + ENV_HALF) / 2) % 6;
    if (panelIdx === 0 || panelIdx === 2 || panelIdx === 3) {
      const f = new THREE.Mesh(frameGeo, capMat);
      f.position.set(x + 1, WALL_H * 0.6, WALL_Z + 0.102);
      const w = new THREE.Mesh(winGeo, winMat);
      w.position.set(x + 1, WALL_H * 0.6, WALL_Z + 0.106);
      env.add(f, w);
    }
  }

  // props: one slot every 3 m, kind chosen by slot index within the period (no randomness)
  const coneMat = std(0xf2600c, 0.6);
  const coneBandMat = std(0xffffff, 0.5);
  const coneGeo = new THREE.ConeGeometry(0.11, 0.38, 16);
  const coneBaseGeo = new THREE.BoxGeometry(0.28, 0.03, 0.28);
  const coneBandGeo = new THREE.CylinderGeometry(0.062, 0.078, 0.06, 16);
  const bollardMat = std(theme.dark ? 0x4a5866 : 0x56636e, 0.6);
  const bollardGeo = new THREE.CylinderGeometry(0.07, 0.07, 0.6, 14);
  const bollardCapGeo = new THREE.SphereGeometry(0.07, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2);
  const crateMat = std(theme.dark ? 0x7a5c3a : 0xb08a5a, 0.9);
  const crateGeo = new THREE.BoxGeometry(0.45, 0.4, 0.45);
  const KINDS = ["cone", "bollard", "crate", "bollard"] as const;
  for (let x = -ENV_HALF; x < ENV_HALF; x += 3) {
    const kind = KINDS[((x + ENV_HALF) / 3) % 4];
    const g = new THREE.Group();
    if (kind === "cone") {
      const base = new THREE.Mesh(coneBaseGeo, coneMat);
      base.position.y = 0.015;
      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.y = 0.03 + 0.19;
      const band = new THREE.Mesh(coneBandGeo, coneBandMat);
      band.position.y = 0.25;
      g.add(base, cone, band);
      g.position.set(x + 1.5, 0, 1.45); // low prop just past the near kerb keeps the view open
    } else if (kind === "bollard") {
      const post = new THREE.Mesh(bollardGeo, bollardMat);
      post.position.y = 0.3;
      const top = new THREE.Mesh(bollardCapGeo, bollardMat);
      top.position.y = 0.6;
      g.add(post, top);
      g.position.set(x + 1.5, 0, -1.5);
    } else {
      const c1 = new THREE.Mesh(crateGeo, crateMat);
      c1.position.y = 0.2;
      const c2 = new THREE.Mesh(crateGeo, crateMat);
      c2.position.set(0.05, 0.6, 0.02);
      c2.rotation.y = 0.35;
      g.add(c1, c2);
      g.position.set(x + 1.5, 0, -2.1);
    }
    env.add(g);
  }
  return env;
}

export function mountRobotReplay(
  container: HTMLElement,
  rec: Recording,
  opts?: { rootChannel?: string },
): RobotReplay {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  } catch {
    return fallback(container);
  }
  try {
    return build(container, rec, renderer, opts?.rootChannel ?? "");
  } catch {
    renderer.dispose();
    renderer.domElement.remove();
    return fallback(container);
  }
}

function build(container: HTMLElement, rec: Recording, renderer: THREE.WebGLRenderer, root: string): RobotReplay {
  const ch = (name: string): Channel | undefined => rec.channels.find((c) => c.name === name);
  const duration = Math.max(rec.durationS, 0.1);

  // ---- precomputed telemetry ----
  const voltage = ch("battery/voltage");
  let vMin = Infinity;
  let vMax = -Infinity;
  if (voltage) for (const v of voltage.v) { vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
  const vLow = meanBefore(voltage, 10) * 0.9;
  const distTable = integrateTable(ch("odom/speed"), duration, 1);
  const wheels = WHEELS.map((id) => {
    const cur = ch(`motor/${id}/current`);
    return {
      id,
      angle: integrateTable(ch(`motor/${id}/rpm`), duration, (2 * Math.PI) / 60),
      cur,
      curMean: Math.abs(meanBefore(cur, 10)),
    };
  });
  const estop = rec.events.find((e) => e.text.includes("E-STOP"));
  const estopT = estop ? estop.t : Infinity;

  // ---- scene ----
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.domElement.style.display = "block";
  container.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const theme = readTheme(container);
  scene.background = theme.bg;
  scene.fog = new THREE.Fog(theme.bg, 10, 24);
  scene.add(new THREE.HemisphereLight(0xffffff, theme.ground.getHex(), theme.dark ? 1.2 : 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, theme.dark ? 1.6 : 1.4);
  sun.position.set(3, 6, 4);
  scene.add(sun);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 60),
    new THREE.MeshStandardMaterial({ color: theme.ground, roughness: 1 }),
  );
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const grid = new THREE.GridHelper(60, 60, theme.gridMajor, theme.gridMinor);
  grid.position.y = 0.002;
  scene.add(grid);
  // street environment: same snapping trick as the ground, but by whole pattern periods
  const env = buildEnvironment(theme);
  scene.add(env);

  const robot = new THREE.Group();
  scene.add(robot);
  const bodyMat = new THREE.MeshStandardMaterial({ color: BODY, roughness: 0.55 });
  const trimMat = new THREE.MeshStandardMaterial({ color: TRIM, roughness: 0.7 });
  const body = new THREE.Mesh(new RoundedBoxGeometry(0.9, 0.5, 0.6, 4, 0.08), bodyMat);
  body.position.y = WHEEL_R + 0.3;
  robot.add(body);
  const trim = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.06, 0.62), trimMat);
  trim.position.y = WHEEL_R + 0.08;
  robot.add(trim);
  const lid = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.02, 0.44), trimMat);
  lid.position.y = WHEEL_R + 0.56;
  robot.add(lid);
  const eye = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.08, 0.34), trimMat);
  eye.position.set(0.455, WHEEL_R + 0.38, 0);
  robot.add(eye);

  const batteryMat = new THREE.MeshStandardMaterial({ color: TEAL, roughness: 0.4 });
  const battery = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.06, 0.44), batteryMat);
  battery.geometry.translate(0, 0, 0.22); // grow from one end
  battery.position.set(-0.47, WHEEL_R + 0.4, -0.22);
  robot.add(battery);
  if (root.startsWith("battery")) {
    batteryMat.emissive.copy(ORANGE);
    batteryMat.emissiveIntensity = 0.9;
  }

  const tyreGeo = new THREE.CylinderGeometry(WHEEL_R, WHEEL_R, 0.1, 24);
  tyreGeo.rotateX(Math.PI / 2);
  const hubGeo = new THREE.BoxGeometry(WHEEL_R * 1.6, 0.04, 0.11);
  const wheelNodes = wheels.map((w) => {
    const mat = new THREE.MeshStandardMaterial({ color: WHEEL_GREY, roughness: 0.8 });
    const g = new THREE.Group();
    g.add(new THREE.Mesh(tyreGeo, mat));
    g.add(new THREE.Mesh(hubGeo, bodyMat));
    const front = w.id[0] === "f";
    const left = w.id[1] === "l";
    g.position.set(front ? 0.3 : -0.3, WHEEL_R, left ? -0.33 : 0.33);
    if (root.startsWith(`motor/${w.id}`)) {
      mat.emissive.copy(ORANGE);
      mat.emissiveIntensity = 0.7;
    }
    robot.add(g);
    return { w, g, mat };
  });

  const ringMat = new THREE.MeshBasicMaterial({ color: ORANGE, transparent: true, opacity: 0.8, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.62, 0.7, 48), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.01;
  ring.visible = false;
  robot.add(ring);

  // ---- camera + controls ----
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const camOffset = new THREE.Vector3(3.2, 2.6, 3.6);
  camera.position.copy(camOffset);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.minDistance = 2.5;
  controls.maxDistance = 9;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.target.set(0, 0.35, 0);
  controls.update();

  // ---- state + loop ----
  let raf = 0;
  let disposed = false;
  let playing: { from: number; to: number; speed: number; start: number } | null = null;
  const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const desiredTarget = new THREE.Vector3(0, 0.35, 0);
  const step = new THREE.Vector3();

  function applyTime(t: number): void {
    const tc = Math.min(Math.max(t, 0), duration);
    const x = lookupTable(distTable, tc);
    robot.position.x = x;
    // infinite-ground illusion: snap ground + grid to whole cells under the robot
    const snap = Math.round(x);
    ground.position.x = snap;
    grid.position.x = snap;
    env.position.x = Math.round(x / ENV_PERIOD) * ENV_PERIOD;
    desiredTarget.set(x, 0.35, 0);

    for (const { w, g, mat } of wheelNodes) {
      g.rotation.z = -lookupTable(w.angle, tc);
      const c = Math.abs(sample(w.cur, tc, w.curMean));
      const off = w.curMean > 0 && (c > 3 * w.curMean || c < w.curMean / 3);
      mat.color.copy(off ? AMBER : WHEEL_GREY);
    }
    if (voltage && vMax > vMin) {
      const v = sample(voltage, tc);
      battery.scale.z = Math.max(0.04, (v - vMin) / (vMax - vMin));
      batteryMat.color.copy(v < vLow ? AMBER : TEAL);
    }
    ring.visible = tc >= estopT;
  }

  function frame(now: number): void {
    raf = 0;
    if (disposed) return;
    let active = false;
    if (playing) {
      const t = playing.from + ((now - playing.start) / 1000) * playing.speed;
      applyTime(Math.min(t, playing.to));
      if (t >= playing.to) playing = null;
      else active = true;
    }
    // smooth camera follow: shift target and camera together
    step.subVectors(desiredTarget, controls.target);
    if (step.lengthSq() > 1e-6) {
      step.multiplyScalar(playing ? 0.2 : 0.12);
      controls.target.add(step);
      camera.position.add(step);
      active = true;
    }
    if (ring.visible) {
      const p = (now / 900) % 1;
      ring.scale.setScalar(1 + p * 0.5);
      ringMat.opacity = 0.85 * (1 - p);
      if (playing) active = true;
    }
    if (controls.update()) active = true;
    renderer.render(scene, camera);
    if (active) kick();
  }

  function kick(): void {
    if (!raf && !disposed) raf = requestAnimationFrame(frame);
  }

  controls.addEventListener("change", kick);
  controls.addEventListener("start", kick);

  const ro = new ResizeObserver(() => {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight || Math.round(w * 0.6));
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = `${h}px`;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    kick();
  });
  ro.observe(container);

  applyTime(0);
  kick();

  return {
    setTime(t: number): void {
      if (disposed) return;
      playing = null;
      applyTime(t);
      kick();
    },
    play(from: number, to: number): void {
      if (disposed) return;
      if (reduceMotion || !(to > from)) {
        playing = null;
        applyTime(to);
        kick();
        return;
      }
      const span = to - from;
      playing = { from, to, speed: Math.max(1, span / MAX_PLAY_S), start: performance.now() };
      applyTime(from);
      kick();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      controls.removeEventListener("change", kick);
      controls.removeEventListener("start", kick);
      controls.dispose();
      const geos = new Set<THREE.BufferGeometry>();
      const mats = new Set<THREE.Material>();
      scene.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) {
          geos.add(o.geometry as THREE.BufferGeometry);
          const m = o.material as THREE.Material | THREE.Material[];
          (Array.isArray(m) ? m : [m]).forEach((x) => mats.add(x));
        }
      });
      geos.forEach((g) => g.dispose());
      mats.forEach((m) => m.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
