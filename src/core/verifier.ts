// Deterministic verifier: every number the user sees is computed here from RAW samples.
// The model's claims only point at (channel, window, stat, direction); they are VERIFIED or REJECTED.
import type { Claim, ModelAnswer } from "./claims";
import type { Onset } from "./onsets";
import type { Channel, Recording } from "./types";

export type VerifiedClaim = Claim & {
  status: "VERIFIED" | "REJECTED";
  value?: number;
  baseline?: number;
  unit?: string;
  reason?: string;
  /** How the verifier interpreted the citation, when it had to (e.g. a point citation). */
  note?: string;
};

export interface Verification {
  claims: VerifiedClaim[];
  addressedEarliest: boolean;
  rootChannelExists: boolean;
  summaryHasNumbers: boolean;
  verifiedCount: number;
  rejectedCount: number;
}

const BASELINE_S = 5;
const MIN_BASELINE_SAMPLES = 5;

function mean(xs: number[]): number {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

function std(xs: number[], m = mean(xs)): number {
  const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / Math.max(1, xs.length - 1);
  return Math.sqrt(v);
}

/** Raw samples with a <= t <= b (closed) or a <= t < b (half-open). Assumes t is sorted. */
function slice(ch: Channel, a: number, b: number, closed: boolean): { t: number[]; v: number[] } {
  const t: number[] = [];
  const v: number[] = [];
  for (let i = 0; i < ch.t.length; i++) {
    const x = ch.t[i];
    if (x < a) continue;
    if (closed ? x > b : x >= b) break;
    t.push(x);
    v.push(ch.v[i]);
  }
  return { t, v };
}

function reject(c: Claim, reason: string): VerifiedClaim {
  return { ...c, status: "REJECTED", reason };
}

export function verifyClaim(c: Claim, rec: Recording): VerifiedClaim {
  const ch = rec.channels.find((x) => x.name === c.channel); // exact match only, never fuzzy
  if (!ch) return reject(c, "unknown channel");
  if (!(Number.isFinite(c.t0) && Number.isFinite(c.t1))) return reject(c, "window is not a number");
  if (c.t1 < c.t0) return reject(c, "window ends before it starts");
  let note: string | undefined;
  if (c.t1 === c.t0) {
    // A point citation ("at 42 s") is read as the 1-second window starting there — stated, not hidden.
    c = { ...c, t1: Math.min(rec.durationS, c.t0 + 1) };
    note = "point citation read as a 1 s window";
  }
  if (!(c.t0 >= 0 && c.t0 < c.t1 && c.t1 <= rec.durationS)) return reject(c, "window out of range");
  const win = slice(ch, c.t0, c.t1, true);
  if (win.v.length < 2) return reject(c, "window has too few samples");
  const base = slice(ch, Math.max(0, c.t0 - BASELINE_S), c.t0, false);
  if (base.v.length < MIN_BASELINE_SAMPLES) return reject(c, "no baseline before window");

  const mu = mean(base.v);
  const sigma = Math.max(std(base.v, mu), 1e-9);
  const wMin = Math.min(...win.v);
  const wMax = Math.max(...win.v);
  const wMean = mean(win.v);

  let observed: boolean;
  switch (c.direction) {
    case "drop":
      observed = wMin < mu - 5 * sigma;
      break;
    case "rise":
      observed = wMax > mu + 5 * sigma;
      break;
    case "spike":
      observed = wMax > mu + 7 * sigma || wMin < mu - 7 * sigma;
      break;
    case "flatline":
      observed = std(win.v, wMean) < 0.05 * sigma;
      break;
  }
  if (!observed) return reject(c, `direction not observed (${c.direction})`);

  let value: number;
  let unit = ch.unit;
  switch (c.stat) {
    case "min":
      value = wMin;
      break;
    case "max":
      value = wMax;
      break;
    case "mean":
      value = wMean;
      break;
    case "delta":
      value = wMean - mu;
      break;
    case "onset": {
      const k = win.v.findIndex((x) => Math.abs(x - mu) > 5 * sigma);
      if (k < 0) return reject(c, "no onset in window");
      value = win.t[k];
      unit = "s";
      break;
    }
  }
  return { ...c, status: "VERIFIED", value, baseline: mu, unit, ...(note ? { note } : {}) };
}

// A bare "%" has no word boundary after it, so it is matched outside the \b group.
const UNIT_NUMBER = /\d+(\.\d+)?\s*(?:%|(?:v|a|rpm|m\/s|volts?|amps?)\b)/i;
const DECIMAL = /\d+\.\d+/;

export function summaryHasNumbers(summary: string): boolean {
  return UNIT_NUMBER.test(summary) || DECIMAL.test(summary);
}

export function verifyAnswer(a: ModelAnswer, rec: Recording, onsets: Onset[]): Verification {
  const claims = a.claims.map((c) => verifyClaim(c, rec));
  const first = onsets[0];
  const addressedEarliest =
    !first ||
    a.root_cause_channel === first.channel ||
    claims.some((c) => c.status === "VERIFIED" && c.role === "root_cause" && c.channel === first.channel);
  const verifiedCount = claims.filter((c) => c.status === "VERIFIED").length;
  return {
    claims,
    addressedEarliest,
    rootChannelExists: rec.channels.some((c) => c.name === a.root_cause_channel),
    summaryHasNumbers: summaryHasNumbers(a.summary),
    verifiedCount,
    rejectedCount: claims.length - verifiedCount,
  };
}
