import { describe, it, expect } from "vitest";
import { pathStats } from "../src/core/pathStats";
import type { Verification, VerifiedClaim } from "../src/core/verifier";

function ver(verified: number, rejected: number): Verification {
  const mk = (status: "VERIFIED" | "REJECTED"): VerifiedClaim => ({
    channel: "x",
    t0: 0,
    t1: 1,
    stat: "min",
    direction: "drop",
    role: "effect",
    status,
  });
  const claims = [...Array.from({ length: verified }, () => mk("VERIFIED")), ...Array.from({ length: rejected }, () => mk("REJECTED"))];
  return { claims, addressedEarliest: true, rootChannelExists: true, summaryHasNumbers: false, verifiedCount: verified, rejectedCount: rejected };
}

describe("pathStats", () => {
  it("zero items gives zero rates, never NaN", () => {
    const s = pathStats([]);
    expect(s.on_device).toEqual({ answers: 0, claims: 0, verified: 0, rejected: 0, rate: 0 });
    expect(s.in_cloud.rate).toBe(0);
  });

  it("answers with no claims keep rate 0", () => {
    expect(pathStats([{ source: "in_cloud", verification: ver(0, 0) }]).in_cloud).toEqual({
      answers: 1,
      claims: 0,
      verified: 0,
      rejected: 0,
      rate: 0,
    });
  });

  it("aggregates per path", () => {
    const s = pathStats([
      { source: "on_device", verification: ver(3, 1) },
      { source: "on_device", verification: ver(1, 3) },
      { source: "in_cloud", verification: ver(4, 1) },
    ]);
    expect(s.on_device).toEqual({ answers: 2, claims: 8, verified: 4, rejected: 4, rate: 0.5 });
    expect(s.in_cloud).toEqual({ answers: 1, claims: 5, verified: 4, rejected: 1, rate: 0.8 });
  });
});
