// Egress preview: the EXACT payload that would leave the device, with byte counts.
// Only derived envelopes, onsets and text events — never raw samples, never images.
import type { Recording, TextEvent } from "../core/types";
import { buildEnvelope, type Envelope } from "../core/envelope";
import type { Onset } from "../core/onsets";

export interface EgressPayload {
  envelopes: Envelope[];
  onsets: Onset[];
  events: TextEvent[];
  excluded: string[];
}

export interface EgressPreview {
  payload: EgressPayload;
  json: string;
  bytes: number;
  rawLogBytes: 0;
  sampleCountSent: number;
  rawSampleCount: number;
  rawSizeBytes: number;
}

const round = (x: number) => Number(x.toPrecision(5));

export function buildEgress(
  rec: Recording,
  onsets: Onset[],
  opts: { bucketS: number; channels?: string[]; window?: [number, number] },
): EgressPreview {
  const allowed = opts.channels ? new Set(opts.channels) : null;
  const envelopes: Envelope[] = [];
  const excluded: string[] = [];
  let rawSampleCount = 0;
  for (const ch of rec.channels) {
    rawSampleCount += ch.v.length;
    if (allowed && !allowed.has(ch.name)) { excluded.push(ch.name); continue; }
    const e = buildEnvelope(ch, opts.bucketS, opts.window);
    envelopes.push({ ...e, min: e.min.map(round), max: e.max.map(round), mean: e.mean.map(round) });
  }
  const payload: EgressPayload = {
    envelopes,
    onsets: onsets.filter((o) => !allowed || allowed.has(o.channel)),
    events: rec.events.filter((e) => !opts.window || (e.t >= opts.window[0] && e.t <= opts.window[1])),
    excluded,
  };
  const json = JSON.stringify(payload);
  return {
    payload,
    json,
    bytes: new TextEncoder().encode(json).length,
    rawLogBytes: 0,
    sampleCountSent: envelopes.reduce((s, e) => s + e.t0.length * 3, 0),
    rawSampleCount,
    rawSizeBytes: rawSampleCount * 16, // t + v as float64
  };
}
