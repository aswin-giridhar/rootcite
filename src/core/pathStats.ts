// Per-path (on-device vs in-cloud) tally of how many model claims survived verification.
import type { Verification } from "./verifier";

export type PathName = "on_device" | "in_cloud";

export interface PathStat {
  answers: number;
  claims: number;
  verified: number;
  rejected: number;
  rate: number;
}

export function pathStats(items: { source: PathName; verification: Verification }[]): Record<PathName, PathStat> {
  const empty = (): PathStat => ({ answers: 0, claims: 0, verified: 0, rejected: 0, rate: 0 });
  const out: Record<PathName, PathStat> = { on_device: empty(), in_cloud: empty() };
  for (const { source, verification } of items) {
    const s = out[source];
    s.answers++;
    s.claims += verification.claims.length;
    s.verified += verification.verifiedCount;
    s.rejected += verification.rejectedCount;
  }
  for (const s of Object.values(out)) s.rate = s.claims > 0 ? s.verified / s.claims : 0;
  return out;
}
