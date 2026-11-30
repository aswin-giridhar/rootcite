import { describe, it, expect, vi } from "vitest";
vi.mock("../src/firebase", () => ({ ai: {} }));
vi.mock("firebase/ai", () => ({
  InferenceMode: { PREFER_ON_DEVICE: "prefer_on_device", ONLY_ON_DEVICE: "only_on_device", ONLY_IN_CLOUD: "only_in_cloud", PREFER_IN_CLOUD: "prefer_in_cloud" },
  getGenerativeModel: vi.fn(),
}));
import { chooseMode, type RouteInput } from "../src/ai/hybrid";
import { buildEgress } from "../src/ai/egress";
import { buildStatsTable } from "../src/ai/evidence";
import { generateIncident } from "../src/data/synthetic";
import { rankOnsets } from "../src/core/onsets";

const cfg = { maxOnDeviceTokens: 6000, cloudEgressAllowed: true, cloudModel: "m", maxToolRounds: 4, onsetZThreshold: 8 };
const base: RouteInput = { kind: "triage", estTokens: 3000, nano: "available", forceCloud: false };

describe("router (spec §7.3)", () => {
  it("fits on-device → ONLY_ON_DEVICE", () => expect(chooseMode(base, cfg)).toMatchObject({ action: "on_device", mode: "only_on_device" }));
  it("too big → reduce, then consent", () => {
    expect(chooseMode({ ...base, estTokens: 9000 }, cfg).action).toBe("reduce");
    expect(chooseMode({ ...base, estTokens: 9000, reduced: true }, cfg)).toMatchObject({ action: "needs_consent", mode: "only_in_cloud" });
  });
  it("downloadable never routes to cloud", () => expect(chooseMode({ ...base, nano: "downloadable" }, cfg).action).toBe("needs_download"));
  it("no Nano → consent", () => expect(chooseMode({ ...base, nano: "unavailable" }, cfg)).toMatchObject({ action: "needs_consent", mode: "only_in_cloud" }));
  it("investigate / forceCloud → consent", () => {
    expect(chooseMode({ ...base, kind: "investigate" }, cfg).action).toBe("needs_consent");
    expect(chooseMode({ ...base, forceCloud: true }, cfg).action).toBe("needs_consent");
  });
  it("egress disabled + no Nano → blocked", () => expect(chooseMode({ ...base, nano: "no_api" }, { ...cfg, cloudEgressAllowed: false }).action).toBe("blocked"));
  it("never uses PREFER_* modes", () => {
    const all: RouteInput[] = [];
    for (const nano of ["available", "downloadable", "downloading", "unavailable", "no_api"] as const)
      for (const kind of ["triage", "investigate"] as const)
        for (const forceCloud of [true, false]) for (const estTokens of [100, 9000]) all.push({ kind, nano, forceCloud, estTokens });
    for (const i of all) for (const c of [cfg, { ...cfg, cloudEgressAllowed: false }]) expect(String(chooseMode(i, c).mode ?? "")).not.toMatch(/prefer/);
  });
});

describe("egress preview", () => {
  const rec = generateIncident("battery_brownout", 1).recording;
  const onsets = rankOnsets(rec, { zThreshold: 8, baselineS: 10 });
  it("sends only envelopes, far fewer values than raw, exact byte count, no raw log", () => {
    const p = buildEgress(rec, onsets, { bucketS: 1, channels: ["battery/voltage", "motor/fl/rpm"] });
    expect(p.rawLogBytes).toBe(0);
    expect(p.sampleCountSent).toBeLessThan(p.rawSampleCount / 10);
    expect(p.bytes).toBe(new TextEncoder().encode(p.json).length);
    expect(p.payload.excluded).toHaveLength(10);
    expect(p.json).not.toMatch(/jpeg|Float64Array/);
  });
});

describe("evidence table", () => {
  it("lists the earliest-onset channel first and fits the on-device budget", () => {
    const rec = generateIncident("battery_brownout", 1).recording;
    const onsets = rankOnsets(rec, { zThreshold: 8, baselineS: 10 });
    const table = buildStatsTable(rec, onsets, [37, 50], 8);
    const rows = table.split("\n").filter((l) => l.includes(" | ") && !l.startsWith("channel"));
    expect(rows[0].startsWith("battery/voltage")).toBe(true);
    expect(Math.ceil(table.length / 4)).toBeLessThan(1500);
  });
});
