// Rootcite — root cause, with citations. App controller.
import "./style.css";
import { InferenceMode } from "firebase/ai";
import { DEFAULT_ROUTING, ensureUser, loadRoutingConfig, type RoutingConfig } from "./firebase";
import type { Recording } from "./core/types";
import { rankOnsets, type Onset } from "./core/onsets";
import { pathStats, type PathName } from "./core/pathStats";
import type { Verification } from "./core/verifier";
import { parseInWorker } from "./data/ingest";
import { detectNano, describeNano, type NanoState } from "./ai/capability";
import { chooseMode, initOnDevice, type RoutingDecision } from "./ai/hybrid";
import { buildEgress, type EgressPreview } from "./ai/egress";
import { orderChannels, triageWindow } from "./ai/evidence";
import { prepareTriage, runInvestigation, runTriage, type RunOutcome, type WindowRequest } from "./ai/run";
import { listFindings, saveFinding } from "./store/findings";
import { needsRepair, onDeviceRate, recallExample, recordPerf, rememberConfirmed, repairFeedback, verifiedRate } from "./ai/learn";
import { buildEvidencePack, type EvidenceFinding } from "./ui/report";
import { drawTimeline, TL_LEFT, TL_RIGHT } from "./ui/timeline";
import { clear, fmtBytes, fmtNum, h } from "./ui/dom";

// Injected faults of the synthetic samples: lets the app show "correct", not just "verified".
const GROUND_TRUTH: Record<string, { root: string; fault: string }> = {
  "sample:battery_brownout": { root: "battery/voltage", fault: "power_sag" },
  "sample:wheel_stall": { root: "motor/fl/current", fault: "mechanical_stall" },
};

// ---------- state ----------
let cfg: RoutingConfig = DEFAULT_ROUTING;
let nano: NanoState = "no_api";
let rec: Recording | null = null;
let onsets: Onset[] = [];
let win: [number, number] | null = null;
let forceCloud = false;
const history: { source: PathName; verification: Verification }[] = [];
const findings: EvidenceFinding[] = [];

// ---------- layout ----------
const app = document.querySelector<HTMLDivElement>("#app")!;
const bannerText = h("span", { class: "banner-text" }, "Checking for on-device AI…");
const bannerBtn = h("button", { class: "btn small", hidden: true }, "Download Gemini Nano");
const forceToggle = h("input", { type: "checkbox", id: "force" });
const policyChip = h("span", { class: "policy muted tiny", title: "Set centrally in Firebase Remote Config" }, "");
const sourceLabel = h("p", { class: "muted" }, "No log loaded.");
const onsetList = h("ol", { class: "onsets" });
const canvas = h("canvas", { class: "timeline", "aria-label": "Telemetry timeline with anomaly onsets" });
const replayBox = h("div", { class: "replay", "aria-label": "3D replay of the incident from telemetry" });
const playhead = h("div", { class: "playhead", hidden: true, "aria-hidden": "true" });
const tlWrap = h("div", { class: "tlwrap" }, canvas, playhead);
/** One clock for both views: the timeline playhead and the 3D replay always show the same t. */
function showTime(t: number) {
  if (!rec) return;
  const W = canvas.clientWidth - TL_LEFT - TL_RIGHT;
  playhead.style.left = `${TL_LEFT + (t / rec.durationS) * W}px`;
  playhead.hidden = false;
  replay?.setTime(t);
  replayTime.textContent = `t = ${t.toFixed(1)} s`;
}
let playRaf = 0;
function playWindow(from: number, to: number) {
  cancelAnimationFrame(playRaf);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) { showTime(to); return; }
  const span = to - from, realS = Math.min(span, 12), t0 = performance.now();
  const step = (now: number) => {
    const k = Math.min(1, (now - t0) / 1000 / realS);
    showTime(from + k * span);
    if (k < 1) playRaf = requestAnimationFrame(step);
  };
  playRaf = requestAnimationFrame(step);
}
const replayBtn = h("button", { class: "btn small", disabled: true }, "Play highlighted window");
const replayTime = h("span", { class: "muted tiny" }, "");
let replay: { setTime(t: number): void; play(from: number, to: number): void; dispose(): void } | null = null;
async function mountReplay(r: Recording) {
  replay?.dispose();
  replay = null;
  try {
    const { mountRobotReplay } = await import("./ui/robot3d"); // lazy: keeps three.js out of the first load
    replay = mountRobotReplay(replayBox, r, { rootChannel: onsets[0]?.channel });
    showTime(win ? win[0] : 0);
    replayBtn.disabled = false;
  } catch (e) {
    replayBox.textContent = `3D replay unavailable: ${(e as Error).message}`;
  }
}
replayBtn.addEventListener("click", () => {
  if (!replay || !win) return;
  playWindow(win[0], win[1]);
});
const explainBtn = h("button", { class: "btn primary", disabled: true, title: "Explain the highlighted window: on this device with Gemini Nano when available" }, "Find root cause");
const investigateBtn = h("button", { class: "btn", disabled: true, title: "Asks for your approval before sending summaries of the whole log to cloud Gemini" }, "Investigate full log (cloud)…");
const exportBtn = h("button", { class: "btn ghost", disabled: true, title: "Markdown file with verified claims and routing records" }, "Download evidence pack");
const winLabel = h("span", { class: "muted" }, "");
const answerBox = h("div", { class: "answers", "aria-live": "polite" });
const emptyState = h("div", { class: "empty" },
  h("img", { class: "empty-art", src: "/brand/hero.webp", alt: "A delivery robot stopped in a corridor beside an orange flight-recorder box", width: "1440", height: "800", loading: "lazy" }),
  h("p", { class: "empty-lead" }, "Ask why the robot stopped."),
  h("p", {}, "Rootcite sends the highlighted seconds of the timeline to Gemini Nano on this device. The model points at channels and times; Rootcite computes every value from the raw log and marks each claim verified or rejected."),
  h("p", { class: "muted tiny" }, "If on-device AI isn't available, you'll see exactly what would be sent to the cloud before anything leaves."));
answerBox.append(emptyState);
const pathStrip = h("div", { class: "pathstrip" });
const savedList = h("ul", { class: "saved" }, h("li", { class: "muted tiny" }, "Nothing saved yet."));
async function refreshSaved() {
  try {
    const items = await listFindings(8);
    clear(savedList);
    if (!items.length) { savedList.append(h("li", { class: "muted tiny" }, "Nothing saved yet.")); return; }
    for (const f of items)
      savedList.append(h("li", {},
        h("span", { class: `verdict ${f.verdict}` }, f.verdict),
        h("span", { class: "mono" }, f.rootChannel),
        h("span", { class: "muted tiny" }, ` ${f.faultClass.replace("_", " ")}, ${f.record.inferenceSource === "on_device" ? "on device" : "in cloud"}, ${f.claims.filter((c) => c.status === "VERIFIED").length}/${f.claims.length} verified`)));
  } catch (e) {
    clear(savedList);
    savedList.append(h("li", { class: "warn" }, `Could not load saved findings: ${(e as Error).message}`));
  }
}
const dialog = h("dialog", { class: "egress" });
const fileInput = h("input", { type: "file", accept: ".mcap", hidden: true });

app.append(
  h("header", { class: "top" },
    h("div", { class: "brand" }, h("strong", {}, "Rootcite"), h("span", { class: "muted" }, "Root cause, with citations. The raw log never leaves this browser.")),
    h("div", { class: "banner", id: "banner" }, bannerText, bannerBtn),
    h("div", { class: "rightbar" },
      h("label", { class: "force", for: "force" }, forceToggle, " Simulate no on-device AI (demo)"),
      policyChip),
  ),
  h("main", { class: "grid" },
    h("aside", { class: "panel" },
      h("h2", {}, "Log"),
      h("div", { class: "stack" },
        h("button", { class: "btn", onclick: () => loadSample("battery_brownout") }, "Load synthetic incident: battery brownout"),
        h("button", { class: "btn", onclick: () => loadSample("wheel_stall") }, "Load synthetic incident: wheel stall"),
        h("button", { class: "btn ghost", onclick: () => fileInput.click() }, "Open your own .mcap (parsed locally)"),
        fileInput,
      ),
      sourceLabel,
      h("h2", {}, "Anomaly onsets"),
      h("p", { class: "muted tiny" }, "Ranked by time across all channels, with no AI involved. Click one to focus the window."),
      onsetList,
    ),
    h("section", { class: "panel center" },
      h("div", { class: "row" }, h("h2", {}, "Timeline"), winLabel),
      tlWrap,
      h("div", { class: "row actions" }, explainBtn, investigateBtn, exportBtn),
      h("div", { class: "row replay-head" }, h("h2", {}, "3D replay"), replayBtn, replayTime),
      h("p", { class: "muted tiny" }, "Wheels spin at the logged RPM, the battery bar follows voltage, and the robot moves by its odometry. Orange glow marks the earliest-onset channel; amber marks a reading outside its normal range."),
      replayBox,
    ),
    h("section", { class: "panel" }, h("h2", {}, "Findings"), answerBox,
      h("h2", { class: "saved-h" }, "Saved findings"),
      h("p", { class: "muted tiny" }, "Stored in your Firebase account: summaries, verified values and routing only."),
      savedList),
  ),
  h("footer", { class: "foot" }, pathStrip),
  dialog,
);

// ---------- capability banner ----------
async function refreshNano() {
  nano = await detectNano();
  bannerText.textContent = describeNano(nano);
  document.getElementById("banner")!.dataset.state = nano;
  bannerBtn.hidden = !(nano === "downloadable" || nano === "downloading");
}
bannerBtn.addEventListener("click", () => downloadNano());
async function downloadNano(): Promise<boolean> {
  bannerBtn.disabled = true;
  try {
    await initOnDevice((p) => (bannerText.textContent = `Downloading Gemini Nano… ${Math.round(p * 100)}%`));
    await refreshNano();
    return nano === "available";
  } catch (e) {
    bannerText.textContent = `Gemini Nano could not be prepared: ${(e as Error).message}`;
    return false;
  } finally {
    bannerBtn.disabled = false;
  }
}
forceToggle.addEventListener("change", () => {
  forceCloud = forceToggle.checked;
  const banner = document.getElementById("banner")!;
  if (forceCloud) {
    bannerText.textContent = "On-device AI is off for this demo. Explanations will ask before using the cloud.";
    banner.dataset.state = "unavailable";
  } else void refreshNano();
});

// ---------- loading ----------
async function loadBytes(bytes: Uint8Array, source: string) {
  sourceLabel.textContent = "Parsing locally in a Web Worker…";
  try {
    const { recording, skipped } = await parseInWorker(bytes);
    recording.source = source;
    setRecording(recording, skipped.map((s) => `${s.topic}: ${s.reason}`));
  } catch (e) {
    sourceLabel.textContent = `Could not read this log: ${(e as Error).message}`;
  }
}
async function loadSample(kind: string) {
  const res = await fetch(`/samples/${kind}.mcap`);
  if (!res.ok) { sourceLabel.textContent = `Sample not found (${res.status}).`; return; }
  await loadBytes(new Uint8Array(await res.arrayBuffer()), `sample:${kind}`);
}
fileInput.addEventListener("change", async () => {
  const f = fileInput.files?.[0];
  if (f) await loadBytes(new Uint8Array(await f.arrayBuffer()), `file:${f.name}`);
});

function setRecording(r: Recording, skipped: string[]) {
  rec = r;
  findings.length = 0;
  clear(answerBox);
  answerBox.append(emptyState);
  exportBtn.disabled = true;
  replayTime.textContent = "";
  onsets = rankOnsets(r, { zThreshold: cfg.onsetZThreshold, baselineS: 10 });
  win = triageWindow(r, onsets);
  const synthetic = r.source.startsWith("sample:");
  sourceLabel.textContent =
    `${synthetic ? "Synthetic incident (generated test data, not a real robot)." : r.source.replace(/^file:/, "") + "."} ` +
    `${r.channels.length} channels over ${r.durationS.toFixed(0)} s, parsed in this browser. 0 bytes uploaded.` +
    (skipped.length ? ` Skipped: ${skipped.join("; ")}.` : "");
  clear(onsetList);
  if (!onsets.length) onsetList.append(h("li", { class: "muted" }, "No anomaly onsets above threshold."));
  onsets.slice(0, 10).forEach((o, i) =>
    onsetList.append(
      h("li", { class: i === 0 ? "earliest" : "" },
        h("button", { class: "linkish", onclick: () => focusOnset(o) },
          h("span", { class: "mono" }, o.channel), ` ${o.direction} at ${o.tS.toFixed(1)} s`, i === 0 ? h("span", { class: "tag" }, "earliest") : null)),
    ),
  );
  explainBtn.disabled = investigateBtn.disabled = false;
  redraw();
  void mountReplay(r);
}
function focusOnset(o: Onset) {
  if (!rec) return;
  win = [Math.max(0, o.tS - 5), Math.min(rec.durationS, o.tS + 8)];
  redraw();
  showTime(o.tS);
}
function redraw() {
  if (!rec) return;
  winLabel.textContent = win ? `window ${win[0].toFixed(1)}–${win[1].toFixed(1)} s` : "";
  drawTimeline(canvas, rec, orderChannels(rec, onsets, 8), onsets, win);
}
window.addEventListener("resize", redraw);

// ---------- consent dialog ----------
function askConsent(title: string, preview: EgressPreview | null, detail: string): Promise<boolean> {
  return new Promise((resolve) => {
    clear(dialog);
    const close = (ok: boolean) => { dialog.close(); resolve(ok); };
    const facts = preview
      ? h("dl", { class: "facts" },
          h("dt", {}, "Leaving this device"), h("dd", {}, fmtBytes(preview.bytes), " of derived summaries"),
          h("dt", {}, "Raw log sent"), h("dd", { class: "zero" }, "0 bytes"),
          h("dt", {}, "Values sent / raw samples"), h("dd", {}, `${preview.sampleCountSent.toLocaleString()} / ${preview.rawSampleCount.toLocaleString()}`),
          h("dt", {}, "Channels withheld"), h("dd", {}, preview.payload.excluded.length ? preview.payload.excluded.join(", ") : "none"))
      : null;
    dialog.append(
      h("div", {},
        h("h3", {}, title),
        h("p", {}, detail),
        facts,
        preview ? h("details", {}, h("summary", {}, "Show the exact payload"), h("pre", { class: "payload" }, preview.json.length > 6000 ? preview.json.slice(0, 6000) + "\n… (truncated for display)" : preview.json)) : null),
      h("div", { class: "row actions" },
        h("button", { class: "btn primary", onclick: () => close(true) }, "Approve and send"),
        h("button", { class: "btn", onclick: () => close(false) }, "Decline — keep everything local")),
    );
    dialog.addEventListener("cancel", () => resolve(false), { once: true });
    dialog.showModal();
    (dialog.querySelector(".row.actions .btn:not(.primary)") as HTMLButtonElement | null)?.focus();
  });
}

// ---------- explain (triage) ----------
explainBtn.addEventListener("click", () => explain());
async function explain() {
  if (!rec || !win) return;
  const r = rec, w = win;
  explainBtn.disabled = true;
  const card = pendingCard("Explaining this window…");
  try {
    let input = { rec: r, onsets, window: w, maxChannels: 6, withImage: true };
    let prepared = await prepareTriage(input);
    const nanoRate = onDeviceRate(3);
    let d: RoutingDecision = chooseMode({ kind: "triage", estTokens: prepared.estTokens, nano, forceCloud, nanoRate }, cfg);
    if (d.action === "reduce") {
      input = { ...input, maxChannels: 4, withImage: false };
      prepared = await prepareTriage(input);
      d = chooseMode({ kind: "triage", estTokens: prepared.estTokens, nano, forceCloud, reduced: true, nanoRate }, cfg);
    }
    if (d.action === "needs_download") {
      card.update(d.reason);
      if (!(await downloadNano())) return card.fail("Gemini Nano is not ready. Nothing was sent to the cloud.");
      d = chooseMode({ kind: "triage", estTokens: prepared.estTokens, nano, forceCloud }, cfg);
    }
    if (d.action === "blocked") return card.fail(d.reason + ". The onset ranking on the left still applies.");
    let egressBytes = 0;
    if (d.action === "needs_consent") {
      // The cloud gets exactly the stats table (derived), never raw samples or the chart image.
      // Every number in the dialog describes that table.
      const sentChannels = orderChannels(r, onsets, input.maxChannels);
      const payloadBytes = new TextEncoder().encode(prepared.text).length;
      const preview = buildEgress(r, onsets, { bucketS: 1, channels: sentChannels, window: w });
      const ok = await askConsent("Send derived summaries to the cloud?", {
        ...preview, json: prepared.text, bytes: payloadBytes, sampleCountSent: sentChannels.length * 4,
      },
        `${d.reason}. To get an AI explanation, Rootcite would send this window's summary table to cloud Gemini.`);
      if (!ok) return card.fail("Declined. Nothing left this device; the onset ranking on the left still applies.");
      prepared = { ...prepared, image: undefined };
      egressBytes = payloadBytes;
    }
    const notes: string[] = [];
    const onDevice = d.mode === InferenceMode.ONLY_ON_DEVICE;
    if (onDevice) {
      // Experience library: a similar confirmed diagnosis becomes a worked example (local only).
      const ex = recallExample(onsets);
      if (ex) { prepared = { ...prepared, text: prepared.text + "\n\n" + ex.text }; notes.push(`Used a past confirmed diagnosis as an example (root cause ${ex.match.root}).`); }
    }
    card.update(onDevice ? "Gemini Nano is reasoning on this device…" : "Cloud Gemini is reasoning…");
    let out = await runTriage(input, prepared, d.mode!, cfg, d.reason, egressBytes);
    // Verify-and-repair: the verifier's rejections become feedback for one on-device retry.
    if (onDevice && out.verification && needsRepair(out.verification)) {
      const first = out.verification;
      card.update(`Self-repair: the verifier rejected ${first.rejectedCount} of ${first.claims.length} claims. Gemini Nano is correcting them on this device…`);
      const retry = await runTriage(input, { ...prepared, text: prepared.text + "\n\n" + repairFeedback(first, onsets) }, d.mode!, cfg, d.reason + "; self-repair attempt 2", 0);
      if (retry.verification && verifiedRate(retry.verification) >= verifiedRate(first)) {
        notes.push(`Self-repair: attempt 1 verified ${first.verifiedCount} of ${first.claims.length}; attempt 2 verified ${retry.verification.verifiedCount} of ${retry.verification.claims.length}.`);
        out = retry;
      } else notes.push(`Self-repair tried a second attempt; it did not beat attempt 1 (${first.verifiedCount} of ${first.claims.length} verified), so attempt 1 is shown.`);
    }
    if (out.verification && (out.record.inferenceSource === "on_device" || out.record.inferenceSource === "in_cloud")) recordPerf(out.record.inferenceSource, out.verification);
    // Escalate when the small model still fails verification: with consent, never silently.
    if (onDevice && out.verification && verifiedRate(out.verification) < 0.5 && cfg.cloudEgressAllowed) {
      const bytes = new TextEncoder().encode(prepared.text).length;
      const v1 = out.verification;
      const ok = await askConsent("Escalate to cloud Gemini?", null,
        `Gemini Nano verified ${v1.verifiedCount} of ${v1.claims.length} claims after self-repair. Escalating sends this window's summary table (${fmtBytes(bytes)}) to cloud Gemini. The raw log stays here.`);
      if (ok) {
        card.update("Escalated: cloud Gemini is reasoning…");
        const esc = await runTriage(input, { ...prepared, image: undefined }, InferenceMode.ONLY_IN_CLOUD, cfg, "escalated after Gemini Nano failed verification", bytes);
        if (esc.verification) { recordPerf("in_cloud", esc.verification); notes.push(`Escalated after Nano verified ${v1.verifiedCount} of ${v1.claims.length}; cloud verified ${esc.verification.verifiedCount} of ${esc.verification.claims.length}.`); }
        out = esc;
      } else notes.push("Escalation declined: nothing left this device.");
    }
    card.done(out, "triage", notes);
  } finally {
    explainBtn.disabled = false;
  }
}

// ---------- investigate (cloud, consented) ----------
investigateBtn.addEventListener("click", () => investigate());
async function investigate() {
  if (!rec) return;
  const r = rec;
  const d = chooseMode({ kind: "investigate", estTokens: 0, nano, forceCloud }, cfg);
  if (d.action === "blocked") { pendingCard("").fail(d.reason); return; }
  const preview = buildEgress(r, onsets, { bucketS: 1, channels: orderChannels(r, onsets, 8) });
  const ok = await askConsent("Start a cloud investigation?", preview,
    "Cloud Gemini gets 1-second min/max/mean summaries of the top channels and may ask for finer windows. You approve each finer request.");
  if (!ok) { pendingCard("").fail("Declined. Nothing left this device."); return; }
  investigateBtn.disabled = true;
  const card = pendingCard("Cloud investigation running…");
  try {
    const approvedChannels = new Set(preview.payload.envelopes.map((e) => e.channel));
    const gate = async (q: WindowRequest) => {
      if (!cfg.cloudEgressAllowed) return false;
      const valid = typeof q.channel === "string" && [q.t0, q.t1, q.resolution].every(Number.isFinite) && q.t0 < q.t1 && q.t0 >= 0 && q.t1 <= r.durationS;
      if (!valid) return false;
      // Auto-approve only what the engineer already approved: same channels, no finer than 1 s.
      if (approvedChannels.has(q.channel) && q.resolution >= 1) return true;
      return askConsent("Finer data requested", null,
        `Cloud Gemini asks for ${q.channel} from ${q.t0}s to ${q.t1}s at ${q.resolution}s buckets (min/max/mean only).`);
    };
    const out = await runInvestigation(r, onsets, preview, cfg, gate, (b) => card.update(`Cloud investigation running… (+${fmtBytes(b)} approved)`));
    card.done(out, "investigation");
  } finally {
    investigateBtn.disabled = false;
  }
}

// ---------- answer cards ----------
function pendingCard(msg: string) {
  const text = h("p", {}, msg);
  const clock = h("p", { class: "muted tiny elapsed" }, "");
  const el = h("article", { class: "card pending" }, text, clock);
  emptyState.remove();
  answerBox.prepend(el);
  const t0 = performance.now();
  const timer = setInterval(() => (clock.textContent = `${Math.round((performance.now() - t0) / 1000)} s elapsed`), 1000);
  const stop = () => clearInterval(timer);
  return {
    update: (m: string) => { text.textContent = m; },
    fail: (m: string) => { stop(); el.className = "card fail"; clear(el); el.append(h("p", {}, m)); },
    done: (out: RunOutcome, kind: string, notes: string[] = []) => { stop(); renderOutcome(el, out, kind, notes); },
  };
}

function renderOutcome(el: HTMLElement, out: RunOutcome, kind: string, notes: string[] = []) {
  clear(el);
  el.className = "card";
  const rr = out.record;
  const src = rr.inferenceSource;
  el.append(
    h("div", { class: "row" },
      h("span", { class: `badge ${src}` }, src === "on_device" ? "on device" : src === "in_cloud" ? "in cloud" : "no answer"),
      h("span", { class: "muted tiny" }, `${kind}, ${rr.latencyMs} ms, ${fmtBytes(rr.egressBytes)} left this device`)),
  );
  if (out.error || !out.answer || !out.verification) {
    el.classList.add("fail");
    el.append(h("p", {}, out.error ?? "No answer."));
    el.append(routingDetails(out));
    return;
  }
  const a = out.answer, v = out.verification;
  for (const n of notes) el.append(h("p", { class: "learn" }, n));
  el.append(
    h("p", { class: "summary" }, a.summary),
    h("p", { class: "muted tiny" }, `Root cause: `, h("span", { class: "mono" }, a.root_cause_channel), `, ${a.fault_class.replace("_", " ")}`),
  );
  const truth = rec ? GROUND_TRUTH[rec.source] : undefined;
  if (truth) {
    const rootOk = a.root_cause_channel === truth.root, faultOk = a.fault_class === truth.fault;
    el.append(h("p", { class: `truth ${rootOk && faultOk ? "ok" : "bad"}` },
      rootOk && faultOk ? "Matches the injected fault" : "Does not match the injected fault",
      h("span", { class: "muted tiny" }, ` (synthetic ground truth: ${truth.root}, ${truth.fault.replace("_", " ")})`)));
  }
  const warn: string[] = [];
  if (!v.addressedEarliest) warn.push("did not address the earliest onset");
  if (!v.rootChannelExists) warn.push("root-cause channel does not exist in this log");
  if (v.summaryHasNumbers) warn.push("summary contains numbers the verifier did not compute; ignore them");
  if (warn.length) el.append(h("p", { class: "warn" }, "Check: model " + warn.join("; ") + "."));
  const list = h("ul", { class: "claims" });
  const seen = new Set<string>();
  const unitOf = (name: string) => rec?.channels.find((x) => x.name === name)?.unit ?? "";
  for (const c of v.claims.filter((x) => { const k = `${x.channel}|${x.t0}|${x.t1}|${x.stat}`; if (seen.has(k)) return false; seen.add(k); return true; }))
    list.append(
      h("li", { class: c.status === "VERIFIED" ? "ok" : "bad" },
        h("span", { class: "status" }, c.status === "VERIFIED" ? "✓ verified" : "✗ rejected"),
        h("span", { class: "mono" }, c.channel), ` ${c.stat} ${c.direction} ${c.t0}–${c.t1} s`,
        c.status === "VERIFIED"
          ? h("span", { class: "val" }, c.stat === "onset"
              ? `: starts at ${fmtNum(c.value, "s")} (baseline level ${fmtNum(c.baseline, unitOf(c.channel))})`
              : `: ${fmtNum(c.value, c.unit)} (baseline ${fmtNum(c.baseline, unitOf(c.channel))})`)
          : h("span", { class: "why" }, ` — ${c.reason}`),
        c.note ? h("span", { class: "muted tiny" }, ` (${c.note})`) : null,
        h("span", { class: "role" }, c.role.replace("_", " "))));
  el.append(h("p", { class: "muted tiny" }, `${v.verifiedCount} of ${v.claims.length} claims verified against the raw log. Values are computed by the verifier, not the model.`), list, routingDetails(out));
  if (src === "on_device" || src === "in_cloud") {
    history.push({ source: src, verification: v });
    renderPathStrip();
  }
  const finding: EvidenceFinding = { summary: a.summary, faultClass: a.fault_class, claims: v.claims, record: rr, at: new Date().toISOString() };
  findings.push(finding);
  exportBtn.disabled = false;
  const verdict = (vd: "confirmed" | "rejected") => async () => {
    const doc = { summary: a.summary, faultClass: a.fault_class, rootChannel: a.root_cause_channel, claims: v.claims, record: rr, verdict: vd, source: rec?.source ?? "" };
    const bytes = new TextEncoder().encode(JSON.stringify(doc)).length;
    const ok = await askConsent(`Save this finding as ${vd}?`, null,
      `This stores ${fmtBytes(bytes)} in your Firebase account: the summary, verified claim values, channel names and the routing record. No raw samples are stored.`);
    if (!ok) return;
    finding.verdict = vd;
    if (vd === "confirmed") rememberConfirmed(onsets, a, v); // local experience library
    try {
      await saveFinding({ summary: a.summary, faultClass: a.fault_class, rootChannel: a.root_cause_channel, claims: v.claims, record: rr, verdict: vd, source: rec?.source ?? "" });
      actions.replaceChildren(h("span", { class: "muted tiny" }, `Saved as ${vd} to your findings (verified claims and routing only, no raw data).`));
      void refreshSaved();
    } catch (e) {
      actions.replaceChildren(h("span", { class: "warn" }, `Could not save: ${(e as Error).message}`));
    }
  };
  const actions = h("div", { class: "row actions" },
    h("button", { class: "btn small", onclick: verdict("confirmed") }, "Confirm root cause"),
    h("button", { class: "btn small ghost", onclick: verdict("rejected") }, "Reject"));
  el.append(actions);
}

function routingDetails(out: RunOutcome) {
  const r = out.record;
  return h("details", { class: "routing" },
    h("summary", {}, "Routing record"),
    h("dl", { class: "facts" },
      h("dt", {}, "Requested mode"), h("dd", { class: "mono" }, r.requestedMode),
      h("dt", {}, "Actually ran"), h("dd", { class: "mono" }, `${r.inferenceSource} (response.inferenceSource)`),
      h("dt", {}, "Why"), h("dd", {}, r.reason),
      h("dt", {}, "Prompt size"), h("dd", {}, `~${r.estTokens} tokens`),
      h("dt", {}, "Left device"), h("dd", {}, fmtBytes(r.egressBytes)),
      h("dt", {}, "Tool rounds"), h("dd", {}, `${r.toolRounds} (${r.toolCallsDenied} denied)`)));
}

function renderPathStrip() {
  const s = pathStats(history);
  clear(pathStrip);
  for (const [name, label] of [["on_device", "On device (Gemini Nano)"], ["in_cloud", "In cloud (Gemini)"]] as const) {
    const p = s[name];
    pathStrip.append(h("div", { class: `pathstat ${name}` },
      h("strong", {}, label),
      h("span", {}, p.answers ? `${p.answers} answers, ${p.verified} of ${p.claims} claims verified (${Math.round(p.rate * 100)}%)` : "no answers yet")));
  }
}

exportBtn.addEventListener("click", () => {
  if (!rec) return;
  const md = buildEvidencePack({ source: rec.source, durationS: rec.durationS, onsets, findings });
  const a = h("a", { href: URL.createObjectURL(new Blob([md], { type: "text/markdown" })), download: "rootcite-evidence-pack.md" });
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------- boot ----------
(async () => {
  renderPathStrip();
  void refreshNano();
  try {
    cfg = await loadRoutingConfig();
  } catch (e) {
    console.warn("[config] using defaults:", e);
  }
  policyChip.textContent = `Org policy (Remote Config): cloud ${cfg.cloudEgressAllowed ? "allowed with consent" : "disabled"}, on-device budget ${cfg.maxOnDeviceTokens} tokens`;
  ensureUser().then(() => refreshSaved()).catch((e) => console.warn("[auth] anonymous sign-in failed:", e));
  await loadSample("battery_brownout");
})();
