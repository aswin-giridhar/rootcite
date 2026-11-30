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

function panelColor(container: HTMLElement): THREE.Color {
  const c = new THREE.Color(0xf7f9fa);
  try {
    const css = getComputedStyle(container).getPropertyValue("--panel").trim();
    if (css) c.setStyle(css);
  } catch {
    /* keep fallback */
  }
  return c;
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
  scene.background = panelColor(container);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb8c2c8, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(3, 6, 4);
  scene.add(sun);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40),
    new THREE.MeshStandardMaterial({ color: 0xeef1f3, roughness: 1 }),
  );
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const grid = new THREE.GridHelper(40, 40, 0xc5ccd2, 0xdde2e6);
  grid.position.y = 0.002;
  scene.add(grid);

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
    desiredTarget.set(x, 0.35, 0);

    for (const { w, g, mat } of wheelNodes) {
      g.rotation.z = -lookupTable(w.angle, tc);
      const c = Math.abs(sample(w.cur, tc, w.curMean));
      const off = w.curMean > 0 && (c > 3 * w.curMean || c < w.curMean / 3);
      mat.color.copy(off ? ORANGE : WHEEL_GREY);
    }
    if (voltage && vMax > vMin) {
      const v = sample(voltage, tc);
      battery.scale.z = Math.max(0.04, (v - vMin) / (vMax - vMin));
      batteryMat.color.copy(v < vLow ? ORANGE : TEAL);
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
