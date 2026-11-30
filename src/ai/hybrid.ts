// Routing policy + model factory for Firebase AI Logic hybrid inference.
//
// Thesis: log data never uses the SDK's silent PREFER_* fallback. On-device requests are
// ONLY_ON_DEVICE (they cannot leak to the cloud); cloud requests are ONLY_IN_CLOUD and are only
// issued after the engineer approves the exact egress payload. Fallback is a consented action.
import { getGenerativeModel, InferenceMode, type GenerativeModel, type Schema, type Tool } from "firebase/ai";
import { ai, type RoutingConfig } from "../firebase";
import type { NanoState } from "./capability";

export type RouteAction = "on_device" | "needs_consent" | "needs_download" | "reduce" | "blocked";

export interface RouteInput {
  kind: "triage" | "investigate";
  estTokens: number;
  nano: NanoState;
  forceCloud: boolean;
  /** true once the request has already been reduced to fit on-device (prevents reduce loops) */
  reduced?: boolean;
  /** Measured history: Nano's verified-claim rate on this device (null until enough answers). */
  nanoRate?: { rate: number; answers: number } | null;
}

export interface RoutingDecision {
  action: RouteAction;
  mode?: InferenceMode;
  reason: string;
}

/** Rough token estimate. countTokens is not supported for hybrid, so we estimate (~4 chars/token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Tokens charged for the chart image on-device. PROVISIONAL — refine against session.contextUsage. */
export const IMAGE_TOKEN_ALLOWANCE = 1000;

export function chooseMode(i: RouteInput, cfg: RoutingConfig): RoutingDecision {
  const nanoReady = i.nano === "available";
  const cloud = (reason: string): RoutingDecision =>
    cfg.cloudEgressAllowed
      ? { action: "needs_consent", mode: InferenceMode.ONLY_IN_CLOUD, reason }
      : { action: "blocked", reason: `${reason}, but cloud egress is disabled by your organisation's policy` };

  if (i.kind === "investigate") return cloud("multi-window investigation needs the cloud model and its tools");
  if (i.forceCloud) return cloud("on-device AI is switched off by the demo toggle");

  if (i.nano === "downloadable" || i.nano === "downloading")
    return { action: "needs_download", mode: InferenceMode.ONLY_ON_DEVICE, reason: "Gemini Nano must finish downloading first; nothing is sent to the cloud meanwhile" };

  if (nanoReady) {
    // Adaptive routing: if Nano's measured verified rate here is below the org's bar, recommend cloud.
    if (i.nanoRate && i.nanoRate.rate < cfg.minOnDeviceVerifiedRate)
      return cloud(`Gemini Nano has verified ${Math.round(i.nanoRate.rate * 100)}% of its claims over ${i.nanoRate.answers} answers here, below the ${Math.round(cfg.minOnDeviceVerifiedRate * 100)}% bar set in Remote Config`);
    if (i.estTokens <= cfg.maxOnDeviceTokens)
      return { action: "on_device", mode: InferenceMode.ONLY_ON_DEVICE, reason: `fits the on-device budget (~${i.estTokens} of ${cfg.maxOnDeviceTokens} tokens)` };
    if (!i.reduced) return { action: "reduce", reason: `~${i.estTokens} tokens exceeds the on-device budget; reducing channels and resolution` };
    return cloud("still too large for on-device after reduction");
  }
  return cloud("Gemini Nano is not available on this device");
}

interface ModelOptions {
  mode: InferenceMode;
  cloudModel: string;
  systemPrompt: string;
  schema?: Schema;
  tools?: Tool[];
}

export function makeModel(o: ModelOptions): GenerativeModel {
  return getGenerativeModel(ai, {
    mode: o.mode,
    inCloudParams: {
      model: o.cloudModel,
      systemInstruction: o.systemPrompt,
      ...(o.tools ? { tools: o.tools } : {}),
      // Tools + forced JSON don't combine reliably, so the tool loop parses JSON from text instead.
      ...(o.schema && !o.tools ? { generationConfig: { responseMimeType: "application/json", responseSchema: o.schema } } : {}),
    },
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: "text", languages: ["en"] }, { type: "image" }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
        initialPrompts: [{ role: "system", content: [{ type: "text", value: o.systemPrompt }] }],
      },
      promptOptions: o.schema ? { responseConstraint: o.schema as unknown as object } : undefined,
    },
  });
}

/** Must be called from a user gesture (click/keypress) — Chrome requires it for the download. */
export async function initOnDevice(onProgress?: (p: number) => void): Promise<void> {
  const model = makeModel({ mode: InferenceMode.ONLY_ON_DEVICE, cloudModel: "unused", systemPrompt: "init" });
  await model.initializeDeviceModel(onProgress);
}
