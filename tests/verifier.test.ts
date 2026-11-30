import { describe, it, expect } from "vitest";
import { generateIncident } from "../src/data/synthetic";
import { rankOnsets } from "../src/core/onsets";
import { channelByName } from "../src/core/types";
import { parseModelAnswer, type Claim, type ModelAnswer } from "../src/core/claims";
import { verifyAnswer, summaryHasNumbers } from "../src/core/verifier";

const rec = generateIncident("battery_brownout", 1).recording;
const onsets = rankOnsets(rec, { zThreshold: 8, baselineS: 10 });

function answer(claims: Claim[], extra: Partial<ModelAnswer> = {}): ModelAnswer {
  return { summary: "pack voltage sagged", root_cause_channel: "battery/voltage", fault_class: "power_sag", claims, ...extra };
}

function rawIn(name: string, a: number, b: number, closed: boolean): number[] {
  const ch = channelByName(rec, name)!;
  const out: number[] = [];
  for (let i = 0; i < ch.t.length; i++) {
    if (ch.t[i] >= a && (closed ? ch.t[i] <= b : ch.t[i] < b)) out.push(ch.v[i]);
  }
  return out;
}

const voltDrop: Claim = { channel: "battery/voltage", t0: 42, t1: 44, stat: "min", direction: "drop", role: "root_cause" };

describe("verifier", () => {
  it("onsets: earliest is battery/voltage", () => {
    expect(onsets[0].channel).toBe("battery/voltage");
  });

  it("verifies the voltage drop with values computed from raw samples", () => {
    const v = verifyAnswer(answer([voltDrop]), rec, onsets);
    const c = v.claims[0];
    expect(c.status).toBe("VERIFIED");
    expect(c.value).toBeCloseTo(Math.min(...rawIn("battery/voltage", 42, 44, true)), 9);
    const base = rawIn("battery/voltage", 37, 42, false);
    expect(c.baseline).toBeCloseTo(base.reduce((s, x) => s + x, 0) / base.length, 9);
    expect(c.unit).toBe("V");
    expect(v.verifiedCount).toBe(1);
    expect(v.rejectedCount).toBe(0);
    expect(v.addressedEarliest).toBe(true);
    expect(v.rootChannelExists).toBe(true);
  });

  it("rejects a drop that is not in the data", () => {
    const c = verifyAnswer(answer([{ ...voltDrop, t0: 10, t1: 12 }]), rec, onsets).claims[0];
    expect(c.status).toBe("REJECTED");
    expect(c.reason).toBe("direction not observed (drop)");
    expect(c.value).toBeUndefined();
  });

  it("rejects channel names that do not match exactly", () => {
    const c = verifyAnswer(answer([{ ...voltDrop, channel: "Battery/Voltage" }]), rec, onsets).claims[0];
    expect(c.status).toBe("REJECTED");
    expect(c.reason).toBe("unknown channel");
  });

  it("rejects out-of-range windows", () => {
    const c = verifyAnswer(answer([{ ...voltDrop, t1: 95 }]), rec, onsets).claims[0];
    expect(c.status).toBe("REJECTED");
    expect(c.reason).toBe("window out of range");
  });

  it("rejects windows with no baseline", () => {
    const c = verifyAnswer(answer([{ ...voltDrop, t0: 0, t1: 2 }]), rec, onsets).claims[0];
    expect(c.reason).toBe("no baseline before window");
  });

  it("verifies motor rpm propagation", () => {
    const claim: Claim = { channel: "motor/fl/rpm", t0: 42.5, t1: 45, stat: "mean", direction: "drop", role: "propagation" };
    const c = verifyAnswer(answer([voltDrop, claim]), rec, onsets).claims[1];
    expect(c.status).toBe("VERIFIED");
    const raw = rawIn("motor/fl/rpm", 42.5, 45, true);
    expect(c.value).toBeCloseTo(raw.reduce((s, x) => s + x, 0) / raw.length, 9);
    expect(c.unit).toBe("rpm");
  });

  it("onset stat returns a time inside the window", () => {
    const c = verifyAnswer(answer([{ ...voltDrop, t0: 41, t1: 44, stat: "onset" }]), rec, onsets).claims[0];
    expect(c.status).toBe("VERIFIED");
    expect(c.unit).toBe("s");
    expect(c.value!).toBeGreaterThanOrEqual(41);
    expect(c.value!).toBeLessThan(43);
  });

  it("flags answers that skip the earliest onset", () => {
    const claim: Claim = { channel: "motor/fl/rpm", t0: 42.5, t1: 45, stat: "mean", direction: "drop", role: "root_cause" };
    const v = verifyAnswer(answer([claim], { root_cause_channel: "motor/fl/rpm", fault_class: "motor_desync" }), rec, onsets);
    expect(v.addressedEarliest).toBe(false);
    expect(verifyAnswer(answer([]), rec, []).addressedEarliest).toBe(true);
  });

  it("rootChannelExists is exact", () => {
    expect(verifyAnswer(answer([], { root_cause_channel: "battery" }), rec, onsets).rootChannelExists).toBe(false);
  });

  it("detects numbers in the summary", () => {
    expect(summaryHasNumbers("voltage fell to 20.1V")).toBe(true);
    expect(summaryHasNumbers("pack voltage sagged, then motors browned out")).toBe(false);
    expect(summaryHasNumbers("front-left motor 1 stalled")).toBe(false);
    expect(summaryHasNumbers("rpm fell by 40%")).toBe(true);
    expect(summaryHasNumbers("dropped 5 volts")).toBe(true);
    expect(verifyAnswer(answer([], { summary: "voltage fell to 20.1V" }), rec, onsets).summaryHasNumbers).toBe(true);
  });
});

describe("parseModelAnswer", () => {
  const good = {
    summary: "pack voltage sagged",
    root_cause_channel: "battery/voltage",
    fault_class: "power_sag",
    claims: [voltDrop],
  };

  it("rejects non-JSON", () => {
    const r = parseModelAnswer("not json");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("invalid JSON");
  });

  it("rejects missing claims", () => {
    const { claims: _c, ...rest } = good;
    const r = parseModelAnswer(JSON.stringify(rest));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing field: claims");
  });

  it("accepts a fenced json block", () => {
    const r = parseModelAnswer("Here you go:\n```json\n" + JSON.stringify(good) + "\n```\n");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.answer.claims[0]).toEqual(voltDrop);
  });

  it("rejects invalid enums", () => {
    const r = parseModelAnswer(JSON.stringify({ ...good, fault_class: "gremlins" }));
    expect(r.ok).toBe(false);
    const s = parseModelAnswer(JSON.stringify({ ...good, claims: [{ ...voltDrop, stat: "foo" }] }));
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.reason).toBe("invalid stat: foo");
    const t = parseModelAnswer(JSON.stringify({ ...good, claims: [{ ...voltDrop, t0: "42" }] }));
    expect(t.ok).toBe(false);
  });
});

describe("point citations and noise (measured fixes)", () => {
  it("reads t0 === t1 as a 1 s window, says so, and still verifies a real drop", async () => {
    const { generateIncident } = await import("../src/data/synthetic");
    const { verifyClaim } = await import("../src/core/verifier");
    const rec = generateIncident("battery_brownout", 1).recording;
    const v = verifyClaim({ channel: "battery/voltage", t0: 42, t1: 42, stat: "min", direction: "drop", role: "root_cause" }, rec);
    expect(v.status).toBe("VERIFIED");
    expect(v.t1).toBe(43);
    expect(v.note).toMatch(/point citation/);
  });
  it("rejects a 'drop' on quiet data for seeds 1-5 (5σ threshold separates noise)", async () => {
    const { generateIncident } = await import("../src/data/synthetic");
    const { verifyClaim } = await import("../src/core/verifier");
    for (let s = 1; s <= 5; s++) {
      const rec = generateIncident("battery_brownout", s).recording;
      expect(verifyClaim({ channel: "battery/voltage", t0: 10, t1: 12, stat: "min", direction: "drop", role: "root_cause" }, rec).status).toBe("REJECTED");
    }
  });
});
