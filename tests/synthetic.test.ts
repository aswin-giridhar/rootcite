import { describe, it, expect } from "vitest";
import { generateIncident, generateNominal } from "../src/data/synthetic";
import { channelByName } from "../src/core/types";

function statIn(v: Float64Array, t: Float64Array, a: number, b: number, f: (xs: number[]) => number) {
  const xs: number[] = [];
  for (let i = 0; i < t.length; i++) if (t[i] >= a && t[i] < b) xs.push(v[i]);
  return f(xs);
}
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const min = (xs: number[]) => Math.min(...xs);

describe("synthetic incidents", () => {
  it("battery_brownout has the expected channels, duration and ground truth", () => {
    const inc = generateIncident("battery_brownout", 1);
    const names = inc.recording.channels.map((c) => c.name);
    expect(names).toHaveLength(12);
    for (const n of ["battery/voltage", "battery/current", "motor/fl/rpm", "motor/rr/current", "imu/accel_x", "odom/speed"])
      expect(names).toContain(n);
    expect(inc.recording.durationS).toBe(90);
    expect(inc.recording.channels[0].t.length).toBe(90 * 50);
    expect(inc.groundTruth).toEqual({ rootChannel: "battery/voltage", onsetS: 42, faultClass: "power_sag" });
  });

  it("voltage visibly sags at the injected onset and an E-STOP follows", () => {
    const rec = generateIncident("battery_brownout", 1).recording;
    const v = channelByName(rec, "battery/voltage")!;
    expect(statIn(v.v, v.t, 40, 41, mean)).toBeGreaterThan(statIn(v.v, v.t, 42, 44, min) + 2);
    expect(rec.events.some((e) => e.text.includes("E-STOP") && e.t >= 43)).toBe(true);
  });

  it("wheel_stall ground truth", () => {
    expect(generateIncident("wheel_stall", 1).groundTruth).toEqual({
      rootChannel: "motor/fl/current", onsetS: 31, faultClass: "mechanical_stall",
    });
  });

  it("is deterministic per seed", () => {
    const a = generateIncident("battery_brownout", 7).recording.channels[0].v;
    const b = generateIncident("battery_brownout", 7).recording.channels[0].v;
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(generateNominal(3).channels).toHaveLength(12);
  });
});
