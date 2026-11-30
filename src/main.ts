// Hybrid smoke test: proves the Firebase AI Logic pipeline end-to-end and shows which path ran.
// Replaced by the product UI once the core flow is built.
import "./style.css";
import { loadRoutingConfig, type RoutingConfig } from "./firebase";
import { initOnDevice, runHybrid, estimateTokens } from "./ai/hybrid";

const root = document.querySelector<HTMLDivElement>("#app")!;
root.innerHTML = `
  <main class="probe">
    <h1>Hybrid inference probe</h1>
    <p class="muted" id="cfg">Loading routing config…</p>
    <section>
      <button id="init">1 · Prepare on-device model</button>
      <span id="initStatus" class="muted"></span>
      <p class="muted" id="nano"></p>
    </section>
    <section>
      <textarea id="prompt" rows="5">Explain in two sentences why a robot might stop when its battery voltage sags.</textarea>
      <label><input type="checkbox" id="sensitive" /> Sensitive — must not leave this device</label>
      <button id="run">2 · Run</button>
    </section>
    <section id="out" aria-live="polite"></section>
  </main>`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let cfg: RoutingConfig | null = null;

async function boot() {
  try {
    cfg = await loadRoutingConfig();
    $("cfg").textContent =
      `on-device budget ≈ ${cfg.maxOnDeviceTokens} tokens · cloud egress ${cfg.cloudEgressAllowed ? "allowed" : "DISABLED"} · cloud model ${cfg.cloudModel}`;
  } catch (err) {
    $("cfg").textContent = `Config error: ${(err as Error).message}`;
  }
  // Direct Prompt API availability check — independent of the SDK, so we can tell
  // "Nano unavailable on this machine" apart from "SDK chose cloud".
  const LM = (globalThis as unknown as { LanguageModel?: { availability: () => Promise<string> } }).LanguageModel;
  $("nano").textContent = LM
    ? `Chrome Prompt API: ${await LM.availability().catch((e: Error) => "error: " + e.message)}`
    : "Chrome Prompt API not exposed in this browser (on-device path unavailable).";
}

$("init").addEventListener("click", async () => {
  if (!cfg) return;
  $("initStatus").textContent = "initialising…";
  try {
    await initOnDevice(cfg, (p) => ($("initStatus").textContent = `downloading ${Math.round(p * 100)}%`));
    $("initStatus").textContent = "ready";
  } catch (err) {
    $("initStatus").textContent = `failed: ${(err as Error).message}`;
  }
});

$("run").addEventListener("click", async () => {
  if (!cfg) return;
  const prompt = $<HTMLTextAreaElement>("prompt").value;
  const sensitive = $<HTMLInputElement>("sensitive").checked;
  const out = $("out");
  out.innerHTML = `<p class="muted">running (~${estimateTokens(prompt)} tokens)…</p>`;
  try {
    const r = await runHybrid({ prompt, sensitive }, cfg);
    out.innerHTML = `
      <p><span class="badge ${r.source}">${r.source.replace("_", " ")}</span>
         <span class="muted">${r.latencyMs} ms · requested ${r.decision.mode} · ${r.decision.reason}</span></p>
      <pre></pre>`;
    out.querySelector("pre")!.textContent = r.text;
  } catch (err) {
    out.innerHTML = `<p class="error"></p>`;
    out.querySelector(".error")!.textContent = (err as Error).message;
  }
});

boot();
