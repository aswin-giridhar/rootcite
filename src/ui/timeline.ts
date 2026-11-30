// Small-multiples timeline of the whole log, with onset markers and the selected window.
export const TL_LEFT = 150;
export const TL_RIGHT = 8;
import type { Recording } from "../core/types";
import type { Onset } from "../core/onsets";
import { buildEnvelope } from "../core/envelope";

export function drawTimeline(
  canvas: HTMLCanvasElement,
  rec: Recording,
  channels: string[],
  onsets: Onset[],
  window: [number, number] | null,
): void {
  const dpr = window_dpr();
  const cssW = canvas.clientWidth || 800;
  const rowH = 46;
  const cssH = rowH * channels.length + 22;
  canvas.style.height = `${cssH}px`;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const g = canvas.getContext("2d")!;
  g.scale(dpr, dpr);
  const css = getComputedStyle(canvas);
  const fg = css.getPropertyValue("--fg").trim() || "#111";
  const muted = css.getPropertyValue("--muted").trim() || "#777";
  const line = css.getPropertyValue("--line").trim() || "#ddd";
  const accent = css.getPropertyValue("--accent").trim() || "#2f5fb3";
  const alert = css.getPropertyValue("--alert").trim() || "#c4372d";
  const left = TL_LEFT, right = TL_RIGHT, W = cssW - left - right;
  const x = (t: number) => left + (t / rec.durationS) * W;

  if (window) {
    g.fillStyle = css.getPropertyValue("--window").trim() || "rgba(47,95,179,.10)";
    g.fillRect(x(window[0]), 0, x(window[1]) - x(window[0]), rowH * channels.length);
  }
  channels.forEach((name, row) => {
    const ch = rec.channels.find((c) => c.name === name);
    if (!ch) return;
    const top = row * rowH;
    const env = buildEnvelope(ch, Math.max(0.1, rec.durationS / W));
    let mn = Infinity, mx = -Infinity;
    for (let k = 0; k < env.t0.length; k++) { mn = Math.min(mn, env.min[k]); mx = Math.max(mx, env.max[k]); }
    const span = mx - mn || 1;
    const y = (v: number) => top + rowH - 6 - ((v - mn) / span) * (rowH - 14);
    g.strokeStyle = line; g.lineWidth = 1;
    g.beginPath(); g.moveTo(left, top + rowH - 0.5); g.lineTo(left + W, top + rowH - 0.5); g.stroke();
    g.fillStyle = muted; g.globalAlpha = 0.35;
    g.beginPath();
    for (let k = 0; k < env.t0.length; k++) g.lineTo(x(env.t0[k]), y(env.max[k]));
    for (let k = env.t0.length - 1; k >= 0; k--) g.lineTo(x(env.t0[k]), y(env.min[k]));
    g.fill(); g.globalAlpha = 1;
    const isEarliest = onsets[0]?.channel === name;
    g.strokeStyle = isEarliest ? alert : accent; g.lineWidth = isEarliest ? 2 : 1.3; g.beginPath();
    for (let k = 0; k < env.t0.length; k++) (k ? g.lineTo : g.moveTo).call(g, x(env.t0[k]), y(env.mean[k]));
    g.stroke();
    const o = onsets.find((q) => q.channel === name);
    if (o) {
      g.strokeStyle = alert; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x(o.tS), top + 2); g.lineTo(x(o.tS), top + rowH - 2); g.stroke();
    }
    g.fillStyle = isEarliest ? alert : fg; g.font = `${isEarliest ? "600 " : ""}12px "JetBrains Mono", ui-monospace, monospace`;
    g.fillText(name, 8, top + rowH / 2 + 4);
  });
  g.fillStyle = muted; g.font = "11px system-ui, sans-serif";
  for (let t = 0; t <= rec.durationS; t += 10) g.fillText(`${t}s`, x(t) - 8, rowH * channels.length + 15);
}

function window_dpr(): number {
  return Math.min(2, globalThis.devicePixelRatio || 1);
}
