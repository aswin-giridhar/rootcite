// Model output schema. The model never states measured numbers: each claim only POINTS at data
// (channel, window, statistic, direction). The deterministic verifier computes every value.
import type { Direction } from "./onsets";
import { FAULT_CLASSES, type FaultClass } from "./types";

export type Stat = "min" | "max" | "mean" | "delta" | "onset";
export type Role = "root_cause" | "propagation" | "effect";

export const STATS: Stat[] = ["min", "max", "mean", "delta", "onset"];
export const ROLES: Role[] = ["root_cause", "propagation", "effect"];
export const DIRECTIONS: Direction[] = ["rise", "drop", "spike", "flatline"];

export interface Claim {
  channel: string;
  t0: number;
  t1: number;
  stat: Stat;
  direction: Direction;
  role: Role;
}

export interface ModelAnswer {
  summary: string;
  root_cause_channel: string;
  fault_class: FaultClass;
  claims: Claim[];
}

type Parsed = { ok: true; answer: ModelAnswer } | { ok: false; reason: string };

function extractJson(raw: string): string {
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fence ? fence[1] : raw).trim();
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function parseModelAnswer(raw: string): Parsed {
  let data: unknown;
  try {
    data = JSON.parse(extractJson(raw));
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
  if (!isObj(data)) return { ok: false, reason: "answer is not a JSON object" };
  for (const f of ["summary", "root_cause_channel", "fault_class", "claims"]) {
    if (!(f in data)) return { ok: false, reason: `missing field: ${f}` };
  }
  if (typeof data.summary !== "string") return { ok: false, reason: "summary must be a string" };
  if (typeof data.root_cause_channel !== "string") return { ok: false, reason: "root_cause_channel must be a string" };
  if (typeof data.fault_class !== "string" || !FAULT_CLASSES.includes(data.fault_class as FaultClass)) {
    return { ok: false, reason: `invalid fault_class: ${String(data.fault_class)}` };
  }
  if (!Array.isArray(data.claims)) return { ok: false, reason: "claims must be an array" };
  const claims: Claim[] = [];
  for (let i = 0; i < data.claims.length; i++) {
    const c: unknown = data.claims[i];
    if (!isObj(c)) return { ok: false, reason: `claim ${i} is not an object` };
    for (const f of ["channel", "t0", "t1", "stat", "direction", "role"]) {
      if (!(f in c)) return { ok: false, reason: `claim ${i} missing field: ${f}` };
    }
    if (typeof c.channel !== "string") return { ok: false, reason: `claim ${i}: channel must be a string` };
    if (typeof c.t0 !== "number" || !Number.isFinite(c.t0)) return { ok: false, reason: `claim ${i}: t0 must be a number` };
    if (typeof c.t1 !== "number" || !Number.isFinite(c.t1)) return { ok: false, reason: `claim ${i}: t1 must be a number` };
    if (typeof c.stat !== "string" || !STATS.includes(c.stat as Stat)) return { ok: false, reason: `invalid stat: ${String(c.stat)}` };
    if (typeof c.direction !== "string" || !DIRECTIONS.includes(c.direction as Direction)) {
      return { ok: false, reason: `invalid direction: ${String(c.direction)}` };
    }
    if (typeof c.role !== "string" || !ROLES.includes(c.role as Role)) return { ok: false, reason: `invalid role: ${String(c.role)}` };
    claims.push({ channel: c.channel, t0: c.t0, t1: c.t1, stat: c.stat as Stat, direction: c.direction as Direction, role: c.role as Role });
  }
  return {
    ok: true,
    answer: { summary: data.summary, root_cause_channel: data.root_cause_channel, fault_class: data.fault_class as FaultClass, claims },
  };
}
