// Evidence for the on-device model: a compact stats table (exact anchors) + a chart image
// (where to look). Research: VLMs spot anomalies better from plots than from number dumps,
// but can't read exact values off a plot — so values come from the table and the verifier.
import type { Recording } from "../core/types";
import type { Onset } from "../core/onsets";

const sig = (x: number) => (Number.isFinite(x) ? Number(x.toPrecision(3)).toString() : "n/a");

interface Row { name: string; unit: string; baseMean: number; wMin: number; wMax: number; onset?: number }

function windowStats(rec: Recording, name: string, w: [number, number]): Row | null {
  const ch = rec.channels.find((c) => c.name === name);
  if (!ch) return null;
  let bs = 0, bn = 0, mn = Infinity, mx = -Infinity;
  for (let i = 0; i < ch.t.length; i++) {
    const t = ch.t[i];
    if (t >= w[0] - 5 && t < w[0]) { bs += ch.v[i]; bn++; }
    if (t >= w[0] && t <= w[1]) { if (ch.v[i] < mn) mn = ch.v[i]; if (ch.v[i] > mx) mx = ch.v[i]; }
  }
  return { name, unit: ch.unit, baseMean: bn ? bs / bn : NaN, wMin: mn, wMax: mx };
}

/** Channels ordered: onset channels by onset time first, then the rest. */
export function orderChannels(rec: Recording, onsets: Onset[], maxChannels: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of onsets) if (!seen.has(o.channel)) { seen.add(o.channel); out.push(o.channel); }
  for (const c of rec.channels) if (!seen.has(c.name)) { seen.add(c.name); out.push(c.name); }
  return out.slice(0, maxChannels);
}

export function triageWindow(rec: Recording, onsets: Onset[]): [number, number] {
  const t = onsets[0]?.tS ?? rec.durationS / 2;
  return [Math.max(0, t - 5), Math.min(rec.durationS, t + 8)];
}

export function buildStatsTable(rec: Recording, allOnsets: Onset[], window: [number, number], maxChannels: number): string {
  // Only mention channels that are actually in this table, so a "withheld" channel never appears.
  const sent = new Set(orderChannels(rec, allOnsets, maxChannels));
  const onsets = allOnsets.filter((o) => sent.has(o.channel));
  const onsetAt = new Map(onsets.map((o) => [o.channel, o]));
  const lines = [
    `Window: ${window[0]}s to ${window[1]}s (log length ${rec.durationS}s).`,
    "Ranked onsets (earliest first): " +
      (onsets.length ? onsets.slice(0, 8).map((o, i) => `#${i + 1} ${o.channel} ${o.direction} at ${o.tS}s`).join("; ") : "none detected"),
    "channel | unit | baseline_mean(5s before) | window_min | window_max | onset_s",
  ];
  for (const name of orderChannels(rec, onsets, maxChannels)) {
    const r = windowStats(rec, name, window);
    if (!r) continue;
    const o = onsetAt.get(name);
    lines.push(`${r.name} | ${r.unit} | ${sig(r.baseMean)} | ${sig(r.wMin)} | ${sig(r.wMax)} | ${o ? o.tS : "-"}`);
  }
  const ev = rec.events.filter((e) => e.t >= window[0] - 5 && e.t <= window[1]);
  if (ev.length) lines.push("Log messages: " + ev.map((e) => `[${e.t}s ${e.topic}] ${e.text}`).join(" | "));
  return lines.join("\n");
}

/** Small-multiples chart (one row per channel) of the window, as PNG. Browser only. */
export async function renderSmallMultiples(rec: Recording, window: [number, number], channels: string[], onsets: Onset[] = []): Promise<Blob> {
  const W = 768, rowH = 64, H = rowH * channels.length;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff"; g.fillRect(0, 0, W, H);
  const x = (t: number) => ((t - window[0]) / (window[1] - window[0])) * (W - 8) + 4;
  channels.forEach((name, row) => {
    const ch = rec.channels.find((c) => c.name === name);
    if (!ch) return;
    const top = row * rowH;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < ch.t.length; i++) if (ch.t[i] >= window[0] && ch.t[i] <= window[1]) { mn = Math.min(mn, ch.v[i]); mx = Math.max(mx, ch.v[i]); }
    const span = mx - mn || 1;
    const y = (v: number) => top + rowH - 6 - ((v - mn) / span) * (rowH - 20);
    g.strokeStyle = "#ddd"; g.beginPath(); g.moveTo(0, top + rowH - 0.5); g.lineTo(W, top + rowH - 0.5); g.stroke();
    const o = onsets.find((q) => q.channel === name);
    if (o && o.tS >= window[0] && o.tS <= window[1]) { g.strokeStyle = "#d33"; g.beginPath(); g.moveTo(x(o.tS), top); g.lineTo(x(o.tS), top + rowH); g.stroke(); }
    g.strokeStyle = "#1b4fa0"; g.lineWidth = 1.2; g.beginPath();
    let first = true;
    for (let i = 0; i < ch.t.length; i++) {
      const t = ch.t[i];
      if (t < window[0] || t > window[1]) continue;
      if (first) { g.moveTo(x(t), y(ch.v[i])); first = false; } else g.lineTo(x(t), y(ch.v[i]));
    }
    g.stroke();
    g.fillStyle = "#111"; g.font = "12px sans-serif"; g.fillText(`${name} (${ch.unit})`, 6, top + 13);
  });
  return await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("chart render failed"))), "image/png"));
}

export async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}
