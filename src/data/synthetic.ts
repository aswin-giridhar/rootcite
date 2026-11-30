// Synthetic incident generator. Every sample incident shown in the app is generated here and is
// always labelled "synthetic" in the UI. Known injected faults give ground truth.
import type { Channel, Incident, Recording, TextEvent } from "../core/types";

const HZ = 50;
const DURATION_S = 90;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

type Shape = (t: number) => number;

interface Spec {
  name: string;
  unit: string;
  base: Shape;
  noise: number;
}

function smoothstep(t: number, t0: number, width: number): number {
  const x = Math.min(1, Math.max(0, (t - t0) / width));
  return x * x * (3 - 2 * x);
}

const MOTORS = ["fl", "fr", "rl", "rr"] as const;

function nominalSpecs(): Spec[] {
  const cruiseRpm = (t: number) => 1200 + 60 * Math.sin(t / 7);
  const specs: Spec[] = [
    { name: "battery/voltage", unit: "V", base: (t) => 25.2 - 0.004 * t, noise: 0.03 },
    { name: "battery/current", unit: "A", base: (t) => 18 + 1.5 * Math.sin(t / 5), noise: 0.4 },
  ];
  for (const m of MOTORS) {
    specs.push({ name: `motor/${m}/rpm`, unit: "rpm", base: cruiseRpm, noise: 8 });
    specs.push({ name: `motor/${m}/current`, unit: "A", base: (t) => 4.2 + 0.3 * Math.sin(t / 5), noise: 0.08 });
  }
  specs.push({ name: "imu/accel_x", unit: "m/s²", base: (t) => 0.05 * Math.sin(t / 3), noise: 0.04 });
  specs.push({ name: "odom/speed", unit: "m/s", base: (t) => 1.4 + 0.07 * Math.sin(t / 7), noise: 0.01 });
  return specs;
}

function build(specs: Spec[], seed: number, events: TextEvent[], source: string): Recording {
  const rand = mulberry32(seed);
  const n = DURATION_S * HZ;
  const channels: Channel[] = specs.map((s) => {
    const t = new Float64Array(n);
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / HZ;
      v[i] = s.base(t[i]) + s.noise * gaussian(rand);
    }
    return { name: s.name, unit: s.unit, t, v };
  });
  return { channels, events, images: [], durationS: DURATION_S, source };
}

function override(specs: Spec[], name: string, f: (prev: Shape) => Shape): void {
  const s = specs.find((x) => x.name === name);
  if (!s) throw new Error(`no spec ${name}`);
  s.base = f(s.base);
}

export function generateNominal(seed: number): Recording {
  return build(nominalSpecs(), seed, [{ t: 0.5, topic: "diagnostics", text: "INFO mission start" }], "sample:nominal");
}

export type IncidentKind = "battery_brownout" | "wheel_stall";

export function generateIncident(kind: IncidentKind, seed: number): Incident {
  const specs = nominalSpecs();
  const events: TextEvent[] = [{ t: 0.5, topic: "diagnostics", text: "INFO mission start" }];

  if (kind === "battery_brownout") {
    // Root cause: pack voltage sags at 42 s (aged cell under load).
    // Propagation: motor controllers brown out ~0.8 s later → rpm and current collapse.
    // Effect: robot stops; safety layer issues E-STOP.
    override(specs, "battery/voltage", (p) => (t) => p(t) - 5.2 * smoothstep(t, 42, 0.6));
    override(specs, "battery/current", (p) => (t) => p(t) * (1 - 0.85 * smoothstep(t, 42.8, 0.4)));
    for (const m of MOTORS) {
      override(specs, `motor/${m}/rpm`, (p) => (t) => p(t) * (1 - smoothstep(t, 42.8, 0.5)));
      override(specs, `motor/${m}/current`, (p) => (t) => p(t) * (1 - 0.95 * smoothstep(t, 42.8, 0.4)));
    }
    override(specs, "odom/speed", (p) => (t) => p(t) * (1 - smoothstep(t, 43.2, 0.8)));
    override(specs, "imu/accel_x", (p) => (t) => p(t) - 1.8 * Math.exp(-(((t - 43.6) / 0.35) ** 2)));
    events.push({ t: 42.9, topic: "diagnostics", text: "WARN motor_controller: undervoltage lockout" });
    events.push({ t: 43.4, topic: "diagnostics", text: "ERROR safety: E-STOP triggered (wheel speed lost)" });
    return {
      recording: build(specs, seed, events, "sample:battery_brownout"),
      groundTruth: { rootChannel: "battery/voltage", onsetS: 42, faultClass: "power_sag" },
    };
  }

  // wheel_stall — Root cause: front-left wheel jams on debris at 31 s → current spikes.
  override(specs, "motor/fl/current", (p) => (t) => p(t) + 9.5 * smoothstep(t, 31, 0.4));
  override(specs, "motor/fl/rpm", (p) => (t) => p(t) * (1 - 0.9 * smoothstep(t, 31.3, 0.5)));
  override(specs, "battery/current", (p) => (t) => p(t) + 8 * smoothstep(t, 31.1, 0.4));
  override(specs, "odom/speed", (p) => (t) => p(t) * (1 - 0.7 * smoothstep(t, 31.6, 1.0)));
  events.push({ t: 32.0, topic: "diagnostics", text: "WARN motor_fl: overcurrent" });
  events.push({ t: 33.1, topic: "diagnostics", text: "ERROR nav: progress stalled, aborting goal" });
  return {
    recording: build(specs, seed, events, "sample:wheel_stall"),
    groundTruth: { rootChannel: "motor/fl/current", onsetS: 31, faultClass: "mechanical_stall" },
  };
}
