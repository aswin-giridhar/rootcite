// Extrema-preserving downsampling: per-bucket min/max/mean/count, so a 1-sample spike survives.
import type { Channel } from "./types";

export interface Envelope {
  channel: string;
  unit: string;
  bucketS: number;
  t0: number[];
  min: number[];
  max: number[];
  mean: number[];
  count: number[];
}

export function buildEnvelope(ch: Channel, bucketS: number, range?: [number, number]): Envelope {
  const env: Envelope = { channel: ch.name, unit: ch.unit, bucketS, t0: [], min: [], max: [], mean: [], count: [] };
  const [a, b] = range ?? [0, ch.t.length ? ch.t[ch.t.length - 1] + 1e-9 : 0];
  const start = Math.floor(a / bucketS) * bucketS;
  const nb = Math.max(0, Math.ceil((b - start) / bucketS));
  const mn = new Array(nb).fill(Infinity);
  const mx = new Array(nb).fill(-Infinity);
  const sum = new Array(nb).fill(0);
  const cnt = new Array(nb).fill(0);
  for (let i = 0; i < ch.t.length; i++) {
    const t = ch.t[i];
    if (t < a || t >= b) continue;
    const k = Math.floor((t - start) / bucketS);
    if (k < 0 || k >= nb) continue;
    const x = ch.v[i];
    if (x < mn[k]) mn[k] = x;
    if (x > mx[k]) mx[k] = x;
    sum[k] += x;
    cnt[k]++;
  }
  for (let k = 0; k < nb; k++) {
    if (!cnt[k]) continue;
    env.t0.push(+(start + k * bucketS).toFixed(6));
    env.min.push(mn[k]);
    env.max.push(mx[k]);
    env.mean.push(sum[k] / cnt[k]);
    env.count.push(cnt[k]);
  }
  return env;
}
