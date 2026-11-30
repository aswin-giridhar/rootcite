// Deterministic onset ranking across ALL channels, sorted by time. The model is required to
// explain the earliest onset — LLM agents are documented to fixate on the first anomaly they see.
import type { Recording } from "./types";
import { buildEnvelope } from "./envelope";

export type Direction = "rise" | "drop" | "spike" | "flatline";

export interface Onset {
  channel: string;
  tS: number;
  score: number;
  direction: Direction;
}

export interface OnsetOptions {
  zThreshold: number;
  baselineS: number;
  bucketS?: number;
}

function meanStd(xs: number[]): [number, number] {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / Math.max(1, xs.length - 1);
  return [m, Math.sqrt(v)];
}

export function rankOnsets(rec: Recording, opts: OnsetOptions): Onset[] {
  const bucketS = opts.bucketS ?? 0.5;
  const nBase = Math.max(4, Math.round(opts.baselineS / bucketS));
  const out: Onset[] = [];
  for (const ch of rec.channels) {
    const env = buildEnvelope(ch, bucketS);
    const m = env.mean;
    for (let k = nBase; k < m.length - 1; k++) {
      const base = m.slice(k - nBase, k);
      const [bm, bs] = meanStd(base);
      // Noise floor: slow natural drift (load changes, speed oscillation) inflates z against a
      // trailing window, so the baseline's own range also counts as "normal variation".
      const range = Math.max(...base) - Math.min(...base);
      const sd = Math.max(bs, range / 4, 1e-6, Math.abs(bm) * 0.002);
      const z = (m[k] - bm) / sd;
      const z2 = (m[k + 1] - bm) / sd;
      const sustained = Math.abs(z) >= opts.zThreshold && Math.abs(z2) >= opts.zThreshold && Math.sign(z) === Math.sign(z2);
      if (!sustained) continue;
      const spiky = env.max[k] - bm > 5 * sd && Math.abs(z2) < Math.abs(z) / 3;
      out.push({ channel: ch.name, tS: env.t0[k], score: Math.abs(z), direction: spiky ? "spike" : z > 0 ? "rise" : "drop" });
      break; // first onset per channel
    }
  }
  return out.sort((a, b) => a.tS - b.tS || b.score - a.score);
}
