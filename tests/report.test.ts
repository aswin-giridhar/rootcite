import { describe, it, expect } from "vitest";
import { generateIncident } from "../src/data/synthetic";
import { rankOnsets } from "../src/core/onsets";
import { verifyAnswer } from "../src/core/verifier";
import { buildEvidencePack } from "../src/ui/report";

const rec = generateIncident("battery_brownout", 1).recording;
const onsets = rankOnsets(rec, { zThreshold: 8, baselineS: 10 });
const v = verifyAnswer(
  {
    summary: "Pack voltage sagged, then | motors browned out",
    root_cause_channel: "battery/voltage",
    fault_class: "power_sag",
    claims: [
      { channel: "battery/voltage", t0: 42, t1: 44, stat: "min", direction: "drop", role: "root_cause" },
      { channel: "Battery/Voltage", t0: 42, t1: 44, stat: "min", direction: "drop", role: "root_cause" },
    ],
  },
  rec,
  onsets,
);

function pack(source: string): string {
  return buildEvidencePack({
    source,
    durationS: rec.durationS,
    onsets,
    findings: [
      {
        summary: "Pack voltage sagged, then motors browned out",
        faultClass: "power_sag",
        claims: v.claims,
        record: { requestedMode: "auto", inferenceSource: "on_device", reason: "local model ready", egressBytes: 0, latencyMs: 812.4 },
        verdict: "confirmed",
        at: "2026-11-30T10:00:00Z",
      },
    ],
  });
}

describe("evidence pack", () => {
  it("labels sample data as synthetic", () => {
    const md = pack(rec.source);
    expect(md).toContain("Rootcite evidence pack");
    expect(md).toContain("Synthetic incident — generated test data, not a real robot.");
    expect(pack("file:run42.mcap")).not.toContain("Synthetic incident");
  });

  it("contains onsets, verifier values, routing record, verdict and footer", () => {
    const md = pack(rec.source);
    expect(md).toContain("| 1 | battery/voltage |");
    expect(md).toContain(`${v.claims[0].value!.toFixed(3)} V`);
    expect(md).toContain("VERIFIED");
    expect(md).toContain("unknown channel");
    expect(md).toContain("Bytes sent to cloud: 0");
    expect(md).toContain("Latency: 812 ms");
    expect(md).toContain("on_device");
    expect(md).toContain("**Verdict:** confirmed");
    expect(md).toContain(
      "Values in this pack are computed from the raw log by a deterministic verifier; the AI model only cites where to look.",
    );
  });

  it("never claims compliance or certification", () => {
    expect(pack(rec.source)).not.toMatch(/complian|certified/i);
    expect(pack("file:x.mcap")).not.toMatch(/complian|certified/i);
  });
});
