import { describe, it, expect, beforeEach } from "vitest";
import { needsRepair, repairFeedback, similarity, rememberConfirmed, recallExample, recordPerf, onDeviceRate } from "../src/ai/learn";
import type { Verification } from "../src/core/verifier";
import type { Onset } from "../src/core/onsets";

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k), clear: () => store.clear(), key: () => null, length: 0,
} as Storage;

const onsets: Onset[] = [
  { channel: "battery/voltage", tS: 42, score: 40, direction: "drop" },
  { channel: "motor/fl/rpm", tS: 43, score: 60, direction: "drop" },
];
const bad: Verification = {
  claims: [{ channel: "motor/fl/rpm", t0: 10, t1: 12, stat: "min", direction: "drop", role: "root_cause", status: "REJECTED", reason: "direction not observed (drop)" }],
  addressedEarliest: false, rootChannelExists: true, summaryHasNumbers: false, verifiedCount: 0, rejectedCount: 1,
};

describe("self-improvement", () => {
  beforeEach(() => store.clear());
  it("repair feedback quotes the verifier's exact reasons and the missed earliest onset", () => {
    expect(needsRepair(bad)).toBe(true);
    const fb = repairFeedback(bad, onsets);
    expect(fb).toContain("REJECTED: direction not observed (drop)");
    expect(fb).toContain("battery/voltage drop at 42s");
  });
  it("similarity is order-aware", () => {
    const a = [{ channel: "x", direction: "drop" }, { channel: "y", direction: "rise" }];
    expect(similarity(a, a)).toBe(4);
    expect(similarity(a, [a[1], a[0]])).toBe(2);
    expect(similarity(a, [{ channel: "z", direction: "drop" }])).toBe(0);
  });
  it("recalls a confirmed diagnosis only for a similar onset pattern", () => {
    expect(recallExample(onsets)).toBeNull();
    rememberConfirmed(onsets, { summary: "s", root_cause_channel: "battery/voltage", fault_class: "power_sag", claims: [] }, { ...bad, claims: [] });
    expect(recallExample(onsets)?.match.root).toBe("battery/voltage");
    expect(recallExample([{ channel: "imu/accel_x", tS: 5, score: 9, direction: "spike" }])).toBeNull();
  });
  it("on-device rate needs a minimum history before it influences routing", () => {
    recordPerf("on_device", { ...bad, claims: [bad.claims[0], bad.claims[0]], verifiedCount: 1 });
    expect(onDeviceRate(3)).toBeNull();
    recordPerf("on_device", bad); recordPerf("on_device", bad);
    expect(onDeviceRate(3)?.rate).toBeCloseTo(1 / 4);
  });
});
