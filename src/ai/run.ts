// Executes triage (on-device) and investigation (cloud, after consent). Every outcome carries a
// routing record built from what the SDK REPORTS (response.inferenceSource), never from what we asked.
import { InferenceMode, Schema, type FunctionCall, type GenerateContentResult, type Part } from "firebase/ai";
import type { RoutingConfig } from "../firebase";
import { FAULT_CLASSES, type Recording } from "../core/types";
import type { Onset } from "../core/onsets";
import { buildEnvelope } from "../core/envelope";
import { parseModelAnswer, type ModelAnswer } from "../core/claims";
import { verifyAnswer, type Verification } from "../core/verifier";
import { makeModel, estimateTokens, IMAGE_TOKEN_ALLOWANCE } from "./hybrid";
import { answerSchemaFor } from "./schema";
import { TRIAGE_SYSTEM, INVESTIGATE_SYSTEM } from "./prompts";
import { buildStatsTable, blobToBase64, orderChannels, renderSmallMultiples } from "./evidence";
import type { EgressPayload } from "./egress";

export interface RoutingRecord {
  requestedMode: string;
  inferenceSource: "on_device" | "in_cloud" | "none";
  reason: string;
  estTokens: number;
  egressBytes: number;
  latencyMs: number;
  toolRounds: number;
  toolCallsDenied: number;
}

export interface RunOutcome {
  record: RoutingRecord;
  answer?: ModelAnswer;
  verification?: Verification;
  error?: string;
}

function sourceOf(r: GenerateContentResult): "on_device" | "in_cloud" | "none" {
  const s = r.response.inferenceSource;
  return s === "on_device" ? "on_device" : s === "in_cloud" ? "in_cloud" : "none";
}

function finish(raw: string, rec: Recording, onsets: Onset[], record: RoutingRecord): RunOutcome {
  const parsed = parseModelAnswer(raw);
  if (!parsed.ok) return { record, error: `model output rejected: ${parsed.reason}` };
  return { record, answer: parsed.answer, verification: verifyAnswer(parsed.answer, rec, onsets) };
}

export interface TriageInput {
  rec: Recording;
  onsets: Onset[];
  window: [number, number];
  maxChannels: number;
  withImage: boolean;
}

/** Builds the triage prompt once so the router can size it before anything runs. */
export async function prepareTriage(i: TriageInput): Promise<{ text: string; image?: string; estTokens: number }> {
  const text = buildStatsTable(i.rec, i.onsets, i.window, i.maxChannels);
  let image: string | undefined;
  if (i.withImage && typeof document !== "undefined") {
    const png = await renderSmallMultiples(i.rec, i.window, orderChannels(i.rec, i.onsets, Math.min(6, i.maxChannels)), i.onsets);
    image = await blobToBase64(png);
  }
  return { text, image, estTokens: estimateTokens(TRIAGE_SYSTEM + text) + (image ? IMAGE_TOKEN_ALLOWANCE : 0) };
}

/** Runs triage in the given mode. ONLY_ON_DEVICE normally; ONLY_IN_CLOUD only after consent. */
export async function runTriage(
  i: TriageInput,
  prepared: { text: string; image?: string; estTokens: number },
  mode: InferenceMode,
  cfg: RoutingConfig,
  reason: string,
  egressBytes: number,
): Promise<RunOutcome> {
  const model = makeModel({ mode, cloudModel: cfg.cloudModel, systemPrompt: TRIAGE_SYSTEM, schema: answerSchemaFor(orderChannels(i.rec, i.onsets, i.maxChannels)) });
  const parts: Part[] = [{ type: "text", text: prepared.text } as Part];
  if (prepared.image) parts.push({ type: "inlineData", inlineData: { mimeType: "image/png", data: prepared.image } } as Part);
  const record: RoutingRecord = { requestedMode: mode, inferenceSource: "none", reason, estTokens: prepared.estTokens, egressBytes, latencyMs: 0, toolRounds: 0, toolCallsDenied: 0 };
  const t0 = performance.now();
  try {
    const r = await model.generateContent(parts);
    record.latencyMs = Math.round(performance.now() - t0);
    record.inferenceSource = sourceOf(r);
    return finish(r.response.text(), i.rec, i.onsets, record);
  } catch (e) {
    record.latencyMs = Math.round(performance.now() - t0);
    return { record, error: (e as Error).message };
  }
}

export interface WindowRequest { channel: string; t0: number; t1: number; resolution: number }

export const fetchWindowTool = {
  functionDeclarations: [
    {
      name: "fetch_window",
      description: "Request finer-resolution min/max/mean buckets for one channel and time window. The engineer may deny the request.",
      parameters: Schema.object({
        properties: {
          channel: Schema.string(),
          t0: Schema.number(),
          t1: Schema.number(),
          resolution: Schema.number({ description: "bucket size in seconds, >= 0.05" }),
        },
      }),
    },
  ],
};

/** Cloud investigation over approved envelopes, with a gated fetch_window tool. */
export async function runInvestigation(
  rec: Recording,
  onsets: Onset[],
  approved: { payload: EgressPayload; json: string; bytes: number },
  cfg: RoutingConfig,
  gate: (req: WindowRequest) => Promise<boolean>,
  onEgress?: (bytes: number) => void,
): Promise<RunOutcome> {
  const model = makeModel({ mode: InferenceMode.ONLY_IN_CLOUD, cloudModel: cfg.cloudModel, systemPrompt: INVESTIGATE_SYSTEM, tools: [fetchWindowTool] });
  const record: RoutingRecord = {
    requestedMode: InferenceMode.ONLY_IN_CLOUD, inferenceSource: "none", reason: "multi-window investigation, approved by the engineer",
    estTokens: estimateTokens(approved.json), egressBytes: approved.bytes, latencyMs: 0, toolRounds: 0, toolCallsDenied: 0,
  };
  const t0 = performance.now();
  try {
    const chat = model.startChat();
    const channels = approved.payload.envelopes.map((e) => e.channel).join(", ");
    let r = await chat.sendMessage(
      `Approved data (JSON):\n${approved.json}\n\nInvestigate the incident. First call fetch_window once for the earliest-onset channel around its onset at resolution 0.1 to confirm the fine-grained shape (the engineer may deny it). ` +
      `Then answer with JSON only: {summary, root_cause_channel, fault_class, claims:[{channel,t0,t1,stat,direction,role}]}. ` +
      `Allowed values: fault_class one of ${FAULT_CLASSES.join("|")}; stat one of min|max|mean|delta|onset; direction one of rise|drop|spike|flatline; role one of root_cause|propagation|effect; channel one of ${channels}.`);
    record.inferenceSource = sourceOf(r);
    while (record.toolRounds < cfg.maxToolRounds) {
      const calls: FunctionCall[] = r.response.functionCalls() ?? [];
      if (!calls.length) break;
      record.toolRounds++;
      const responses: Part[] = [];
      for (const c of calls) {
        const req = c.args as WindowRequest;
        const ok = c.name === "fetch_window" && (await gate(req));
        let response: object = { denied: true };
        if (ok) {
          const ch = rec.channels.find((x) => x.name === req.channel);
          if (!ch) response = { error: `unknown channel ${req.channel}` };
          else {
            const env = buildEnvelope(ch, Math.max(0.05, req.resolution), [req.t0, req.t1]);
            response = env;
            const bytes = new TextEncoder().encode(JSON.stringify(env)).length;
            record.egressBytes += bytes;
            onEgress?.(bytes);
          }
        } else record.toolCallsDenied++;
        responses.push({ type: "functionResponse", functionResponse: { name: c.name, response } } as Part);
      }
      r = await chat.sendMessage(responses);
    }
    let text = r.response.text();
    if (!text.trim() || (r.response.functionCalls()?.length ?? 0) > 0) {
      r = await chat.sendMessage("Stop requesting data. Answer now with the JSON only.");
      text = r.response.text();
    }
    // Self-repair for format: tools disable schema enforcement, so validate and allow one correction.
    const first = parseModelAnswer(text);
    if (!first.ok) {
      r = await chat.sendMessage(`Your answer was rejected by the validator: ${first.reason}. Reply again with JSON only, using exactly the allowed values listed earlier.`);
      text = r.response.text();
    }
    record.latencyMs = Math.round(performance.now() - t0);
    return finish(text, rec, onsets, record);
  } catch (e) {
    record.latencyMs = Math.round(performance.now() - t0);
    return { record, error: (e as Error).message };
  }
}
