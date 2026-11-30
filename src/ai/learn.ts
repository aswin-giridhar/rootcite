// Self-improvement, all local by default:
//  - repair prompt: the deterministic verifier's rejections become feedback for one on-device retry
//  - experience library: confirmed diagnoses (onset signature → root cause) become worked examples
//  - path performance: per-path verified rates feed back into routing
// Everything here lives in this browser's localStorage. Nothing leaves the device.
import type { Onset } from "../core/onsets";
import type { Verification } from "../core/verifier";
import type { ModelAnswer } from "../core/claims";

const EXP_KEY = "rootcite.experience.v1";
const PERF_KEY = "rootcite.pathperf.v1";

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable: learning is best-effort */ }
}

// ---------- 1. verify-and-repair ----------
export function needsRepair(v: Verification): boolean {
  return v.rejectedCount > 0 || !v.addressedEarliest || !v.rootChannelExists || v.summaryHasNumbers;
}

/** Turns verifier output into precise, deterministic feedback for a retry. */
export function repairFeedback(v: Verification, onsets: Onset[]): string {
  const lines = ["Your previous answer was checked against the raw log. Fix these problems:"];
  for (const c of v.claims.filter((x) => x.status === "REJECTED"))
    lines.push(`- Claim ${c.channel} ${c.stat} ${c.direction} ${c.t0}-${c.t1}s was REJECTED: ${c.reason}. Remove it or cite a window where it is true.`);
  if (!v.addressedEarliest && onsets[0]) lines.push(`- You did not address the earliest onset (${onsets[0].channel} ${onsets[0].direction} at ${onsets[0].tS}s). Address it.`);
  if (!v.rootChannelExists) lines.push("- root_cause_channel is not a channel in this log.");
  if (v.summaryHasNumbers) lines.push("- The summary contains measured numbers. Remove all numbers from the summary.");
  lines.push("Keep the claims that were verified. Respond with the corrected JSON only.");
  return lines.join("\n");
}

export function verifiedRate(v: Verification): number {
  return v.claims.length ? v.verifiedCount / v.claims.length : 0;
}

// ---------- 3. experience library ----------
export interface Experience {
  signature: { channel: string; direction: string }[];
  root: string;
  fault: string;
  chain: string[];
  at: string;
}

export function signatureOf(onsets: Onset[]): Experience["signature"] {
  return onsets.slice(0, 3).map((o) => ({ channel: o.channel, direction: o.direction }));
}

/** Order-aware overlap: same channel+direction scores 1, same position adds 1. */
export function similarity(a: Experience["signature"], b: Experience["signature"]): number {
  let s = 0;
  a.forEach((x, i) => {
    const j = b.findIndex((y) => y.channel === x.channel && y.direction === x.direction);
    if (j >= 0) s += 1 + (i === j ? 1 : 0);
  });
  return s;
}

export function rememberConfirmed(onsets: Onset[], a: ModelAnswer, v: Verification): void {
  const lib = load<Experience[]>(EXP_KEY, []);
  lib.unshift({
    signature: signatureOf(onsets),
    root: a.root_cause_channel,
    fault: a.fault_class,
    chain: v.claims.filter((c) => c.status === "VERIFIED").map((c) => `${c.role}: ${c.channel} ${c.direction}`),
    at: new Date().toISOString(),
  });
  save(EXP_KEY, lib.slice(0, 50));
}

export function experienceCount(): number {
  return load<Experience[]>(EXP_KEY, []).length;
}

/** The most similar confirmed diagnosis (score ≥ 2), formatted as a worked example for the prompt. */
export function recallExample(onsets: Onset[]): { text: string; match: Experience } | null {
  const sig = signatureOf(onsets);
  let best: Experience | null = null, bestScore = 1;
  for (const e of load<Experience[]>(EXP_KEY, [])) {
    const sc = similarity(sig, e.signature);
    if (sc > bestScore) { best = e; bestScore = sc; }
  }
  if (!best) return null;
  return {
    match: best,
    text:
      `A past incident with a similar onset pattern (${best.signature.map((s) => `${s.channel} ${s.direction}`).join(", ")}) ` +
      `was confirmed by an engineer as: root cause ${best.root}, fault ${best.fault}; chain: ${best.chain.join("; ")}. ` +
      `Use it only if this log's evidence supports it.`,
  };
}

// ---------- 4. path performance ----------
export interface PathPerf { answers: number; claims: number; verified: number }
type PerfStore = Record<"on_device" | "in_cloud", PathPerf>;

export function recordPerf(path: "on_device" | "in_cloud", v: Verification): void {
  const p = load<PerfStore>(PERF_KEY, { on_device: { answers: 0, claims: 0, verified: 0 }, in_cloud: { answers: 0, claims: 0, verified: 0 } });
  p[path].answers++;
  p[path].claims += v.claims.length;
  p[path].verified += v.verifiedCount;
  save(PERF_KEY, p);
}

/** Historical on-device verified rate, or null until there are at least `minAnswers` answers. */
export function onDeviceRate(minAnswers = 3): { rate: number; answers: number } | null {
  const p = load<PerfStore | null>(PERF_KEY, null)?.on_device;
  if (!p || p.answers < minAnswers || !p.claims) return null;
  return { rate: p.verified / p.claims, answers: p.answers };
}
