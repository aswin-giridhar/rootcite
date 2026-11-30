# Rootcite

**Root cause, with citations.** Find out why a robot failed without the log ever leaving your laptop.

Rootcite is a browser app for robotics, drone and autonomous-vehicle engineers. It ranks the anomalies in a telemetry log and explains the incident with Gemini. The model runs on-device with Gemini Nano by default. Cloud Gemini runs only after the engineer has approved an exact preview of what will leave the machine. The model never states a number. It points at data, and deterministic code computes and checks every value.

---

## The problem

When a robot stops in the field, someone has to work out *why*. That usually means scrubbing dozens of telemetry channels by hand to find which one moved first. Field debugging is still largely ad hoc ([ROS Discourse: debugging robots in the wild](https://discourse.openrobotics.org/t/whats-your-stack-for-debugging-robots-in-the-wild/50451)), and "why did the robot do that?" often has no good answer ([ROS Discourse: the accountability gap in ROS 2](https://discourse.openrobotics.org/t/the-accountability-gap-in-ros2-where-does-why-did-the-robot-do-that-get-answered/54841)).

Cloud AI could help. Foxglove and Roboto both shipped AI root-cause agents in 2026 ([Foxglove goes agentic](https://foxglove.dev/blog/foxglove-goes-agentic), [Roboto Agents](https://discourse.openrobotics.org/t/roboto-agents-agentic-triage-root-cause-analysis-and-data-curation-for-rosbags-and-mcap/57438)). Both work on data that has been uploaded. Many of the logs that matter most **cannot leave the building**:

- **Export-controlled telemetry.** Drone flight data can fall under export controls ([University of Montana: drones and export control](https://umt.edu/research/compliance/exportcontrol/drones.php)). Putting controlled data in the cloud raises its own export questions ([Kelley Drye: exporting into the cloud](https://www.kelleydrye.com/viewpoints/articles/exporting-into-the-cloud-export-compliance-issues-associated-with-cloud-computing.md)).
- **Customer-site data.** Logs recorded in a customer's warehouse, plant or hospital are often contractually theirs.
- **Incident-reporting regimes.** AV crashes fall under [NHTSA's Standing General Order](https://www.nhtsa.gov/SGOCrashReporting). Safety cases are argued under [UL 4600](https://users.ece.cmu.edu/~koopman/pubs/Koopman2023_UL4600_Safety_Case.pdf). The EU Machinery Regulation applies from January 2027 (see the accountability-gap thread above). Under all of these, the incident log is evidence, and where its copies go matters.

Rootcite does not make anyone compliant with anything. What it does is **minimise egress**: by default nothing derived from the log leaves the device, and when something does, the engineer has seen the exact bytes and approved them.

## What Rootcite does

1. **The raw log is parsed in the browser and is never uploaded.** Parsing, bucketing and statistics run client-side in a Web Worker. No raw sample is sent to any server, AI or Firestore.
2. **Deterministic onset ranking.** Every channel is reduced to per-second envelopes and checked for change points. The channels are then ranked by *when* they first deviated. This works with no AI at all.
3. **Gemini Nano explains the incident on-device.** It receives a chart image of the top channels plus a compact statistics table, and returns structured claims.
4. **Cloud only after an egress preview.** For a deeper investigation across several windows, or when Nano is unavailable, Rootcite shows the exact JSON payload that would be sent, its size in bytes, which channels are excluded, and *raw-log bytes: 0*. Nothing is sent until the engineer approves.
5. **The model never states a number.** Both paths return claims of the form `(channel, t0, t1, stat, direction, role)`. A verifier computes each statistic from the raw samples and marks the claim **VERIFIED** or **REJECTED**. Every value the user sees comes from the verifier.
6. **Per-path verified-claim rate.** For on-device and for cloud, Rootcite counts claims made, verified and rejected, so the two paths can be compared on evidence rather than impressions. Measured so far (one laptop, RTX 3060 6 GB, Chrome 158, synthetic battery-brownout incident): an on-device run named the injected root cause (`battery/voltage`, power sag) with **7 of 7 claims verified** and **0 bytes** leaving the device. That is a single run, not a benchmark.

**In the UI:**

- **Ground-truth match line.** For the synthetic samples, the answer card says whether the model's root-cause channel and fault class match the injected cause, and shows that ground truth next to it.
- **Remote Config policy chip.** The header shows the organisation policy currently in force: whether cloud is allowed (with consent) or disabled, and the on-device token budget.
- **Saved findings list.** The most recent saved findings for this anonymous user are listed with their verdict, root-cause channel, fault class, where the answer ran, and how many claims were verified.

## Self-improving loop (all evidence-driven)

Every step below is driven by the deterministic verifier's output, not by the model's own opinion of its answer. See [`src/ai/learn.ts`](src/ai/learn.ts).

- **Verify-and-repair.** When an on-device answer has rejected claims, skips the earliest onset, names a channel that isn't in the log, or puts numbers in its summary, the verifier's findings are turned into exact feedback (which claim, which window, why it was rejected) and Gemini Nano gets one retry on the device. The answer card shows attempt 1 and attempt 2 verified counts; the retry is kept only if it verifies at least as well. Nothing leaves the device.
- **Consented escalation.** If Gemini Nano still verifies fewer than 50% of its claims after repair, and cloud egress is allowed, Rootcite offers to escalate to cloud Gemini. The consent dialog states the byte count of the summary table that would be sent; the raw log stays on the device. Declining keeps the on-device answer.
- **Experience library.** When the engineer confirms a diagnosis, its onset signature (the first three onset channels and directions) and the confirmed root cause, fault class and verified causal chain are stored in this browser's `localStorage`. For a later incident with a similar onset pattern, the closest confirmed diagnosis is added to the on-device prompt as a worked example, with an instruction to use it only if this log's evidence supports it. The library is local only.
- **Adaptive routing.** Rootcite records, per browser, how many on-device claims were verified. Once there are at least 3 on-device answers, if the historical on-device verified rate is below the Remote Config value `min_on_device_verified_rate` (default 0.5), `chooseMode()` recommends cloud up front, with the measured rate as the reason. That route still goes through the consent dialog.

**Roadmap (not built):** a fleet-level prompt tournament, using Remote Config conditions to serve prompt variants and comparing them on aggregate verified-claim counts only.

## How hybrid inference is used

Rootcite uses [Firebase AI Logic](https://firebase.google.com/docs/ai-logic) hybrid inference: one `getGenerativeModel()` API, with an on-device path (Gemini Nano in Chrome) and an in-cloud path (Gemini). The router `chooseMode()` picks the `InferenceMode` for each request:

| Situation | `InferenceMode` | Why |
|---|---|---|
| Single-window triage, Nano available, request fits the on-device budget (`max_on_device_tokens`) | `ONLY_ON_DEVICE` | This is the default path. The log never leaves the device, and the request can't silently move to the cloud. |
| Single window too big for Nano | Auto-reduce (fewer channels, coarser buckets), then `ONLY_ON_DEVICE` if it now fits. If not, egress preview, then `ONLY_IN_CLOUD` after consent | Shrinking the request is tried before anything leaves the device, and the reduction is shown to the user. |
| Nano unavailable (unsupported browser or hardware, model not downloaded) | Egress preview, then `ONLY_IN_CLOUD` after consent | The app still works without Nano, but the move to the cloud is the user's decision. |
| Multi-window investigation | Egress preview, then `ONLY_IN_CLOUD` after consent. The cloud tool `fetch_window(channel, t0, t1, resolution)` is gated per call, and requests finer than the approved scope ask again | On-device Nano has no function calling and no multi-turn context, so this needs the cloud. Each extra window is a separate egress decision. |
| Nano available, but its historical verified rate on this device (after at least 3 answers) is below `min_on_device_verified_rate` | Egress preview, then `ONLY_IN_CLOUD` after consent | Measured evidence that the on-device path is underperforming here; the recommendation is shown with its reason and is still the user's decision. |
| Remote Config `cloud_egress_allowed = false` | `ONLY_ON_DEVICE`, or deterministic results only if Nano is unavailable | An organisation can switch off egress without a redeploy. |
| Engineer declines the egress preview | No AI call | The deterministic onset ranking stays available. |

**Why Rootcite doesn't use the SDK's `PREFER_ON_DEVICE` / `PREFER_IN_CLOUD` modes for log data.** The `PREFER_*` modes fall back to the other path automatically: if Nano isn't ready, or a feature isn't supported on-device, the request quietly goes to the cloud. For general content that is a sensible default. For a log that may be export-controlled or belong to a customer, a silent fallback is the exact failure Rootcite exists to prevent. Rootcite therefore uses only the `ONLY_*` modes and makes the fallback itself a **consented** user action: the router chooses the path, and the egress preview is the only route to the cloud.

**Every answer shows where it actually ran.** The answer card displays the SDK's `response.inferenceSource` (`on_device` or `in_cloud`), not the mode that was requested. It also shows a routing record: requested mode, reason, estimated tokens, bytes egressed and latency. AI Monitoring in the Firebase console doesn't see on-device calls, so Rootcite records its own.

## Why this design

- **The verifier computes every value, not the model.** Language models make arithmetic and numeric-citation errors over tables and documents ([VeNRA](https://arxiv.org/html/2603.04663), [ASTRA](https://arxiv.org/pdf/2604.08999), [TrustTable](https://aclanthology.org/2026.acl-long.1612.pdf)). Citation hallucination rates of 11–57% have been reported ([arXiv 2605.06635](https://arxiv.org/html/2605.06635)). Rootcite therefore asks the model only *where* to look, and a deterministic verifier supplies the numbers ([deterministic verification over LLM judges](https://aclanthology.org/2026.tacl-1.66.pdf)).
- **Nano gets a chart image plus a stats table, not raw series.** Vision-language models detect time-series anomalies better from plots than from serialised numbers ([TAMA](https://arxiv.org/pdf/2411.02465), [VLM4TS](https://arxiv.org/html/2506.06836v2), [arXiv 2502.17812](https://arxiv.org/pdf/2502.17812), [arXiv 2410.05440](https://arxiv.org/html/2410.05440v3)). The image shows where the problem is, the table gives exact values, and a chart costs far fewer tokens than the raw samples, which matters with a small on-device context window.
- **Deterministic onset ranking comes first.** LLM agents tend to fixate on the first anomaly they see rather than the earliest cause ([arXiv 2607.13548](https://arxiv.org/pdf/2607.13548)). Rootcite ranks every channel by onset time before any model is involved. The model receives that ranking and is flagged if it skips the earliest onset.
- **A small model on a fixed checklist.** A fixed schema and checklist help small models stay on task ([arXiv 2611.02416](https://arxiv.org/pdf/2611.02416)). Small models are credible at system diagnosis ([SysDiagBench](https://arxiv.org/html/2410.09084v1)). Nano's output is constrained to a closed claim schema with enumerated fault classes.
- **The edge device acts as gatekeeper.** Rootcite follows the edge-gatekeeper pattern, where the local model decides what (if anything) escalates to the cloud ([PRISM](https://arxiv.org/html/2511.22788v1), [edge–cloud survey](https://arxiv.org/html/2510.13890v1)). Here the gate also includes a human approval step.

## Firebase products

| Product | What Rootcite uses it for |
|---|---|
| **AI Logic** | Both inference paths: Gemini Nano on-device and Gemini in the cloud. Structured output on both (`responseConstraint` on-device, `responseSchema` in the cloud). Function calling (`fetch_window`) in the cloud. |
| **App Check** | Required for AI Logic. reCAPTCHA Enterprise in production and a registered debug token on localhost. |
| **Authentication** | Anonymous sign-in, so judges and new users can use the app with no setup. |
| **Firestore** | Findings the engineer chose to save: summary, verified claims and routing records under `users/{uid}/findings`. Each save needs explicit consent in a dialog that states the byte count being stored. Owner-only security rules accept only an allow-list of fields (`hasOnly`: `summary`, `faultClass`, `rootChannel`, `claims`, `record`, `verdict`, `source`, `createdAt`), so raw-sample fields cannot be written, and cap `claims` at 10. See [`firestore.rules`](firestore.rules). |
| **Remote Config** | Egress policy and thresholds, changeable without a redeploy: `cloud_egress_allowed`, `max_on_device_tokens`, `max_tool_rounds`, `cloud_model` (default `gemini-3.5-flash-lite`), `onset_z_threshold`, `min_on_device_verified_rate` (default 0.5). See [`remoteconfig.template.json`](remoteconfig.template.json). |
| **Hosting** | The public demo. |

## Try it

**Hosted demo:** https://rootcite-hybrid.web.app

1. Open the link. You are signed in anonymously.
2. Click **Load synthetic incident**. The ranked onsets and charts appear with no AI involved.
3. Click **Find root cause in highlighted window** for the on-device explanation, or **Investigate whole log in the cloud** to see the egress preview.

**Enabling Gemini Nano in Chrome (for the on-device path):**

- Chrome desktop 139 or later.
- Enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input` and restart Chrome.
- Hardware: more than 4 GB of VRAM, **or** 16 GB RAM and 4 CPU cores. You also need 22 GB of free disk space for the model download.
- The first on-device request starts the model download. Chrome requires a click to start it, so it only runs after you press a button.

**Without Nano** the app still works. The deterministic onset ranking runs in any modern browser, and AI explanations go through the consented cloud path: you see the egress preview and decide.

## Run locally

> These steps were written alongside development; they have not yet been re-run from a fresh clone on a second machine.

Requires Node.js and npm, plus a Firebase project with AI Logic, App Check (reCAPTCHA Enterprise), Anonymous Auth, Firestore and Remote Config enabled.

```bash
npm install
cp .env.example .env.local
```

Fill `.env.local` with your Firebase web app config (Firebase console → Project settings → Your apps → Web) and your reCAPTCHA Enterprise site key. `.env.local` is gitignored, so never commit real values.

**App Check on localhost:** the dev build uses the App Check debug provider. On first run, the browser console prints a debug token. Register it in Firebase console → App Check → Apps → Manage debug tokens. Alternatively, put an already-registered token in `VITE_APPCHECK_DEBUG_TOKEN`. Never commit it.

```bash
npm run dev     # Vite dev server
npm test        # unit tests (Vitest)
npm run build   # type-check and production build to dist/
```

Deploying uses the Firebase CLI. `firebase deploy --only hosting,firestore,remoteconfig` publishes the app, the security rules and the Remote Config template.

## Demo data

The sample incidents are **synthetic** and are labelled as synthetic in the UI. They are generated by [`src/data/synthetic.ts`](src/data/synthetic.ts) with a seeded random generator and known injected root causes:

- **Battery brownout:** battery voltage sags, the motor controllers brown out, and the robot stops.
- **Wheel stall:** a single wheel motor stalls mechanically, and the other channels respond.

Because the root cause is injected, "the verifier confirmed it" and "it is the right answer" can be checked against ground truth. The second incident has a different cause so the pipeline can be seen not to be hard-coded to one story. Public fault datasets such as [ALFA](https://kilthub.cmu.edu/articles/dataset/ALFA_A_Dataset_for_UAV_Fault_and_Anomaly_Detection/12707963/1) and [RflyMAD](https://rfly-openha.github.io/documents/4_resources/dataset.html) were considered, but no explicit licence was found for redistributing them.

## Architecture

```mermaid
flowchart TD
    A[MCAP log or synthetic incident] --> B[Parse in Web Worker<br/>raw samples stay in browser memory]
    B --> C[Envelopes<br/>per-channel 1 s min / max / mean / count]
    C --> D[Onset ranking<br/>deterministic change detection]
    D --> E[Evidence builder<br/>chart PNG + stats table]
    E --> F{Router chooseMode}
    F -->|fits, Nano available| G[Gemini Nano<br/>ONLY_ON_DEVICE]
    F -->|too big, Nano unavailable,<br/>or multi-window| H[Egress preview<br/>exact payload, bytes, raw bytes = 0]
    H -->|approved| I[Gemini in cloud<br/>ONLY_IN_CLOUD + fetch_window tool]
    H -->|declined| D
    I -. each fetch_window call .-> H
    G --> J[Verifier<br/>computes every cited value from raw data]
    I --> J
    J --> K[Answer card<br/>verified values, inferenceSource, routing record]
    K -->|confirm / reject,<br/>save with consent| L[(Firestore findings<br/>no raw data)]
    K -->|confirmed| M[(Experience library<br/>localStorage, this browser)]
    M -. similar onset pattern .-> G
```

## Limitations

- **JSON-encoded MCAP only.** Messages must use JSON encoding. Other encodings (ROS 1 / ROS 2 CDR, Protobuf) aren't decoded yet.
- **The demo data is synthetic.** The included incidents are generated, not recorded from real robots. Results on real field logs have not been measured.
- **The on-device path needs Chrome desktop** with Gemini Nano enabled and capable hardware (see [Try it](#try-it)). Other browsers use the deterministic results and the consented cloud path.
- **Small on-device context.** Firebase documents an on-device limit of about 9k tokens (9216). Rootcite budgets below that (`max_on_device_tokens`) and auto-reduces large requests. Single-turn only, with no tool calling on-device.
- **Browser memory bounds log size.** The whole log is parsed in the browser, so very large logs are limited by the memory available to the tab.
- **Not a compliance tool.** Rootcite minimises egress and records what left the device. It does not certify compliance with any regulation or standard.

## Built with

TypeScript · Vite · Vitest · [`@mcap/core`](https://www.npmjs.com/package/@mcap/core) · Firebase (AI Logic, App Check, Authentication, Firestore, Remote Config, Hosting) · Gemini Nano (Chrome built-in AI) · Gemini

## License

Apache-2.0. See [LICENSE](LICENSE).

## Measured on the development laptop

| What | Result |
|---|---|
| Gemini Nano context window (`session.contextWindow`) | 9,216 tokens |
| Nano session create / short prompt | ~1.6 s / ~1.6 s |
| Nano with a chart image | ~1.8 s; described a drop correctly |
| Nano with the full nested claim schema (one-line prompt) | ~19 s, which is why evidence is trimmed and channel names are enums |
| Full on-device triage (table + chart + schema) | 30–92 s across runs; correct root cause, 7/7 claims verified in the best run |
| Cloud fallback, `gemini-3.5-flash-lite`, short prompt | ~1.0 s, `inferenceSource: in_cloud` |

Single-machine measurements, reported as observed. They are not benchmarks.
