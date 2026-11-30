import { describe, it, expect } from "vitest";
import { generateIncident, generateNominal } from "../src/data/synthetic";
import { buildEnvelope } from "../src/core/envelope";
import { rankOnsets } from "../src/core/onsets";
import type { Channel } from "../src/core/types";

describe("envelope", () => {
  it("1 s buckets over 90 s, counts sum, spike preserved, range crops", () => {
    const ch = generateIncident("battery_brownout", 1).recording.channels[0];
    const env = buildEnvelope(ch, 1);
    expect(env.t0).toHaveLength(90);
    expect(env.count.reduce((s, x) => s + x, 0)).toBe(ch.t.length);
    const spike: Channel = { name: "s", unit: "", t: Float64Array.from([0, 0.1, 0.2, 0.3]), v: Float64Array.from([0, 0, 99, 0]) };
    expect(buildEnvelope(spike, 1).max[0]).toBe(99);
    expect(buildEnvelope(ch, 1, [10, 20]).t0).toHaveLength(10);
  });
});

describe("onset ranking", () => {
  const opts = { zThreshold: 8, baselineS: 10 };
  it("brownout: earliest onset is battery voltage drop at ~42 s", () => {
    const o = rankOnsets(generateIncident("battery_brownout", 1).recording, opts);
    expect(o[0].channel).toBe("battery/voltage");
    expect(Math.abs(o[0].tS - 42)).toBeLessThanOrEqual(1);
    expect(o[0].direction).toBe("drop");
  });
  it("wheel stall: earliest onset is front-left motor current at ~31 s", () => {
    const o = rankOnsets(generateIncident("wheel_stall", 1).recording, opts);
    expect(o[0].channel).toBe("motor/fl/current");
    expect(Math.abs(o[0].tS - 31)).toBeLessThanOrEqual(1);
  });
  it("separates: nominal logs produce no onsets", () => {
    for (let s = 1; s <= 5; s++) expect(rankOnsets(generateNominal(s), opts)).toEqual([]);
  });
  it("threshold sweep: correct across a neighbourhood (6-12), not just at the default 8", () => {
    for (const z of [6, 8, 10, 12]) {
      const o = { zThreshold: z, baselineS: 10 };
      expect(rankOnsets(generateIncident("battery_brownout", 2).recording, o)[0]?.channel).toBe("battery/voltage");
      expect(rankOnsets(generateIncident("wheel_stall", 2).recording, o)[0]?.channel).toBe("motor/fl/current");
      for (let s = 1; s <= 3; s++) expect(rankOnsets(generateNominal(s), o)).toEqual([]);
    }
  });
});
