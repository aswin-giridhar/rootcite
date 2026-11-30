// Hybrid inference wrapper around Firebase AI Logic.
// Every call reports WHERE it ran (inferenceSource), WHY (the routing reason) and how long it took,
// so the UI can show the hybrid behaviour instead of hiding it.
import { getGenerativeModel, InferenceMode, type Schema, type GenerativeModel } from "firebase/ai";
import { ai, type RoutingConfig } from "../firebase";

export interface HybridRequest {
  prompt: string;
  /** Content the user has marked as must-not-leave-the-device (proprietary log, PII, ...). */
  sensitive: boolean;
  /** Optional structured-output schema, applied to BOTH paths (on-device + cloud). */
  schema?: Schema;
  systemPrompt?: string;
}

export interface RoutingDecision {
  mode: InferenceMode;
  reason: string;
}

export interface HybridResult {
  text: string;
  source: "on_device" | "in_cloud" | "unknown";
  decision: RoutingDecision;
  latencyMs: number;
}

/** Rough token estimate. countTokens is NOT supported for hybrid (per docs), so we estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Decide which InferenceMode a request should use.
 *
 * TODO(you): this is the heart of the "hybrid" story judges score. Inputs available:
 *   req.sensitive, estimateTokens(req.prompt), cfg.maxOnDeviceTokens, cfg.cloudEgressAllowed
 * Must return a mode AND a human-readable reason (shown in the UI).
 * Things to decide:
 *   - sensitive + too big for on-device: refuse? truncate? ask the user to approve egress?
 *   - cloud egress disabled by Remote Config: always ONLY_ON_DEVICE?
 *   - otherwise: PREFER_ON_DEVICE (falls back to cloud automatically) vs PREFER_IN_CLOUD?
 * The placeholder below is a safe default so the app runs; replace it.
 */
export function chooseMode(req: HybridRequest, cfg: RoutingConfig): RoutingDecision {
  void req;
  void cfg;
  return { mode: InferenceMode.PREFER_ON_DEVICE, reason: "default (routing policy not yet written)" };
}

const modelCache = new Map<string, GenerativeModel>();

function modelFor(mode: InferenceMode, cfg: RoutingConfig, req: HybridRequest): GenerativeModel {
  const key = `${mode}|${cfg.cloudModel}|${req.systemPrompt ?? ""}|${req.schema ? JSON.stringify(req.schema) : ""}`;
  const cached = modelCache.get(key);
  if (cached) return cached;
  const model = getGenerativeModel(ai, {
    mode,
    inCloudParams: {
      model: cfg.cloudModel,
      ...(req.systemPrompt ? { systemInstruction: req.systemPrompt } : {}),
      ...(req.schema
        ? { generationConfig: { responseMimeType: "application/json", responseSchema: req.schema } }
        : {}),
    },
    onDeviceParams: {
      createOptions: req.systemPrompt
        ? { initialPrompts: [{ role: "system", content: [{ type: "text", value: req.systemPrompt }] }] }
        : undefined,
      promptOptions: req.schema ? { responseConstraint: req.schema as unknown as object } : undefined,
    },
  });
  modelCache.set(key, model);
  return model;
}

/** Must be called from a user gesture (click/keypress) — Chrome requires it for the model download. */
export async function initOnDevice(cfg: RoutingConfig, onProgress?: (p: number) => void): Promise<void> {
  const model = modelFor(InferenceMode.PREFER_ON_DEVICE, cfg, { prompt: "", sensitive: false });
  await model.initializeDeviceModel(onProgress);
}

export async function runHybrid(req: HybridRequest, cfg: RoutingConfig): Promise<HybridResult> {
  const decision = chooseMode(req, cfg);
  const model = modelFor(decision.mode, cfg, req);
  const t0 = performance.now();
  const result = await model.generateContent(req.prompt);
  const latencyMs = Math.round(performance.now() - t0);
  const raw = result.response.inferenceSource;
  // Report the path the SDK says it used; never infer it from the requested mode.
  const source = raw === "on_device" ? "on_device" : raw === "in_cloud" ? "in_cloud" : "unknown";
  return { text: result.response.text(), source, decision, latencyMs };
}
