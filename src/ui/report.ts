// Markdown evidence pack. Every value in it comes from the deterministic verifier.
import type { Onset } from "../core/onsets";
import type { VerifiedClaim } from "../core/verifier";

export interface EvidenceFinding {
  summary: string;
  faultClass: string;
  claims: VerifiedClaim[];
  record: { requestedMode: string; inferenceSource: string; reason: string; egressBytes: number; latencyMs: number };
  verdict?: "confirmed" | "rejected";
  at: string;
}

export interface EvidencePackInput {
  source: string;
  durationS: number;
  onsets: Onset[];
  findings: EvidenceFinding[];
}

/** Escape text for a Markdown table cell. */
function cell(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function fmt(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  const a = Math.abs(x);
  if (a !== 0 && (a < 0.01 || a >= 1e5)) return x.toExponential(3);
  return x.toFixed(a >= 100 ? 1 : 3);
}

export function buildEvidencePack(input: EvidencePackInput): string {
  const out: string[] = [];
  out.push("# Rootcite evidence pack", "");
  if (input.source.startsWith("sample:")) {
    out.push("> Synthetic incident — generated test data, not a real robot.", "");
  }
  out.push(`- Source: \`${input.source}\``, `- Duration: ${fmt(input.durationS)} s`, "");

  out.push("## Ranked onsets", "");
  if (input.onsets.length === 0) {
    out.push("No onsets detected.", "");
  } else {
    out.push("| # | Channel | Onset (s) | Direction | Score |", "|---|---|---|---|---|");
    input.onsets.forEach((o, i) =>
      out.push(`| ${i + 1} | ${cell(o.channel)} | ${o.tS.toFixed(2)} | ${o.direction} | ${o.score.toFixed(1)} |`),
    );
    out.push("");
  }

  out.push("## Findings", "");
  if (input.findings.length === 0) out.push("No findings recorded.", "");
  input.findings.forEach((f, i) => {
    const verified = f.claims.filter((c) => c.status === "VERIFIED").length;
    out.push(`### Finding ${i + 1} (${cell(f.at)})`, "");
    out.push(`**Summary:** ${f.summary}`, "", `**Fault class:** ${f.faultClass}`, "");
    out.push(`**Claims:** ${verified} verified, ${f.claims.length - verified} rejected`, "");
    if (f.claims.length) {
      out.push(
        "| Channel | Window (s) | Role | Stat | Direction | Value | Baseline | Status | Reason |",
        "|---|---|---|---|---|---|---|---|---|",
      );
      for (const c of f.claims) {
        const unit = c.unit ? ` ${c.unit}` : "";
        const value = c.value !== undefined ? `${fmt(c.value)}${unit}` : "—";
        // An onset's value is a time, but its baseline is in the channel's own unit (not carried).
        const baseline = c.baseline !== undefined ? `${fmt(c.baseline)}${c.stat === "onset" ? "" : unit}` : "—";
        out.push(
          `| ${cell(c.channel)} | ${fmt(c.t0)}–${fmt(c.t1)} | ${c.role} | ${c.stat} | ${c.direction} | ${value} | ${baseline} | ${c.status} | ${cell(c.reason ?? "")} |`,
        );
      }
      out.push("");
    }
    const r = f.record;
    out.push(
      "**Routing record**",
      "",
      `- Requested mode: ${cell(r.requestedMode)}`,
      `- Path that ran: ${cell(r.inferenceSource)}`,
      `- Routing reason: ${cell(r.reason)}`,
      `- Bytes sent to cloud: ${r.egressBytes}`,
      `- Latency: ${Math.round(r.latencyMs)} ms`,
      "",
      `**Verdict:** ${f.verdict ?? "pending human review"}`,
      "",
    );
  });

  out.push(
    "---",
    "",
    "Values in this pack are computed from the raw log by a deterministic verifier; the AI model only cites where to look.",
    "",
  );
  return out.join("\n");
}
