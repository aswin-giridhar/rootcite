// MCAP read/write for RootCite recordings, JSON message encoding only.
//
// Topic conventions:
//   numeric channel  → topic = channel name, schema "rootcite.Scalar", {"v": number, "unit"?: string}
//                      (unit is written on the first message of each channel)
//   text events      → topic = event.topic (e.g. "diagnostics"), schema "rootcite.Text", {"text": string}
//   image frames     → topic = frame.topic (e.g. "camera/front"), schema "rootcite.Image", {"jpeg_b64": string}
// logTime = round(t * 1e9) nanoseconds.
import { McapStreamReader, McapWriter, TempBuffer } from "@mcap/core";
import type { Channel, ImageFrame, Recording, TextEvent } from "../core/types";

const SCALAR_SCHEMA = "rootcite.Scalar";
const TEXT_SCHEMA = "rootcite.Text";
const IMAGE_SCHEMA = "rootcite.Image";

const enc = new TextEncoder();
const dec = new TextDecoder();

function toNs(t: number): bigint {
  return BigInt(Math.round(t * 1e9));
}

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

interface PendingMsg {
  channelId: number;
  logTime: bigint;
  data: Uint8Array;
}

export async function writeMcap(rec: Recording): Promise<Uint8Array> {
  const buf = new TempBuffer();
  const writer = new McapWriter({ writable: buf });
  await writer.start({ profile: "", library: "rootcite" });

  const jsonSchema = (title: string, props: Record<string, unknown>) =>
    enc.encode(JSON.stringify({ title, type: "object", properties: props }));

  const scalarSchemaId = await writer.registerSchema({
    name: SCALAR_SCHEMA,
    encoding: "jsonschema",
    data: jsonSchema(SCALAR_SCHEMA, { v: { type: "number" }, unit: { type: "string" } }),
  });

  const pending: PendingMsg[] = [];

  for (const ch of rec.channels) {
    const channelId = await writer.registerChannel({
      schemaId: scalarSchemaId,
      topic: ch.name,
      messageEncoding: "json",
      metadata: new Map([["unit", ch.unit]]),
    });
    for (let i = 0; i < ch.t.length; i++) {
      const body = i === 0 ? { v: ch.v[i], unit: ch.unit } : { v: ch.v[i] };
      pending.push({ channelId, logTime: toNs(ch.t[i]), data: enc.encode(JSON.stringify(body)) });
    }
  }

  if (rec.events.length > 0) {
    const textSchemaId = await writer.registerSchema({
      name: TEXT_SCHEMA,
      encoding: "jsonschema",
      data: jsonSchema(TEXT_SCHEMA, { text: { type: "string" } }),
    });
    const ids = new Map<string, number>();
    for (const ev of rec.events) {
      let id = ids.get(ev.topic);
      if (id === undefined) {
        id = await writer.registerChannel({
          schemaId: textSchemaId,
          topic: ev.topic,
          messageEncoding: "json",
          metadata: new Map(),
        });
        ids.set(ev.topic, id);
      }
      pending.push({ channelId: id, logTime: toNs(ev.t), data: enc.encode(JSON.stringify({ text: ev.text })) });
    }
  }

  if (rec.images.length > 0) {
    const imageSchemaId = await writer.registerSchema({
      name: IMAGE_SCHEMA,
      encoding: "jsonschema",
      data: jsonSchema(IMAGE_SCHEMA, { jpeg_b64: { type: "string" } }),
    });
    const ids = new Map<string, number>();
    for (const img of rec.images) {
      let id = ids.get(img.topic);
      if (id === undefined) {
        id = await writer.registerChannel({
          schemaId: imageSchemaId,
          topic: img.topic,
          messageEncoding: "json",
          metadata: new Map(),
        });
        ids.set(img.topic, id);
      }
      pending.push({
        channelId: id,
        logTime: toNs(img.t),
        data: enc.encode(JSON.stringify({ jpeg_b64: bytesToB64(img.jpeg) })),
      });
    }
  }

  // Stable sort by time so the file is in log order across channels.
  pending.sort((a, b) => (a.logTime < b.logTime ? -1 : a.logTime > b.logTime ? 1 : 0));
  const seq = new Map<number, number>();
  for (const m of pending) {
    const s = seq.get(m.channelId) ?? 0;
    seq.set(m.channelId, s + 1);
    await writer.addMessage({
      channelId: m.channelId,
      sequence: s,
      logTime: m.logTime,
      publishTime: m.logTime,
      data: m.data,
    });
  }

  await writer.end();
  return buf.get();
}

type Kind = "scalar" | "text" | "image";

interface TopicAcc {
  topic: string;
  kind: Kind | undefined;
  unit: string;
  t: bigint[];
  v: number[];
  text: string[];
  jpeg: Uint8Array[];
  error: string | undefined;
}

export async function readMcap(
  bytes: Uint8Array,
): Promise<{ recording: Recording; skipped: { topic: string; reason: string }[] }> {
  const reader = new McapStreamReader();
  reader.append(bytes);

  const skipped: { topic: string; reason: string }[] = [];
  const schemas = new Map<number, string>();
  /** channel id → accumulator, or null when the channel is skipped */
  const byId = new Map<number, TopicAcc | null>();
  const accs: TopicAcc[] = [];
  let sawFooter = false;

  for (let rec; (rec = reader.nextRecord()); ) {
    switch (rec.type) {
      case "Schema":
        schemas.set(rec.id, rec.name);
        break;
      case "Channel": {
        if (byId.has(rec.id)) break; // repeated channel record
        if (rec.messageEncoding !== "json") {
          byId.set(rec.id, null);
          skipped.push({ topic: rec.topic, reason: `unsupported encoding: ${rec.messageEncoding}` });
          break;
        }
        const schemaName = schemas.get(rec.schemaId);
        const kind: Kind | undefined =
          schemaName === SCALAR_SCHEMA ? "scalar" : schemaName === TEXT_SCHEMA ? "text" : schemaName === IMAGE_SCHEMA ? "image" : undefined;
        const acc: TopicAcc = {
          topic: rec.topic,
          kind,
          unit: rec.metadata.get("unit") ?? "",
          t: [],
          v: [],
          text: [],
          jpeg: [],
          error: undefined,
        };
        byId.set(rec.id, acc);
        accs.push(acc);
        break;
      }
      case "Message": {
        const acc = byId.get(rec.channelId);
        if (!acc || acc.error) break;
        let obj: unknown;
        try {
          obj = JSON.parse(dec.decode(rec.data));
        } catch {
          acc.error = "invalid json message";
          break;
        }
        if (typeof obj !== "object" || obj === null) {
          acc.error = "message is not a JSON object";
          break;
        }
        const o = obj as Record<string, unknown>;
        // Infer kind from the payload when the schema name is not one of ours.
        if (acc.kind === undefined) {
          acc.kind = typeof o.v === "number" ? "scalar" : typeof o.text === "string" ? "text" : typeof o.jpeg_b64 === "string" ? "image" : undefined;
          if (acc.kind === undefined) {
            acc.error = "unrecognized message shape (expected v, text or jpeg_b64)";
            break;
          }
        }
        if (acc.kind === "scalar") {
          if (typeof o.v !== "number") {
            acc.error = "scalar message missing numeric v";
            break;
          }
          if (typeof o.unit === "string" && acc.unit === "") acc.unit = o.unit;
          acc.t.push(rec.logTime);
          acc.v.push(o.v);
        } else if (acc.kind === "text") {
          if (typeof o.text !== "string") {
            acc.error = "text message missing text";
            break;
          }
          acc.t.push(rec.logTime);
          acc.text.push(o.text);
        } else {
          if (typeof o.jpeg_b64 !== "string") {
            acc.error = "image message missing jpeg_b64";
            break;
          }
          try {
            acc.jpeg.push(b64ToBytes(o.jpeg_b64));
          } catch {
            acc.error = "invalid base64 in jpeg_b64";
            break;
          }
          acc.t.push(rec.logTime);
        }
        break;
      }
      case "Footer":
        sawFooter = true;
        break;
      default:
        break;
    }
  }
  if (!sawFooter && !reader.done()) {
    throw new Error("truncated or invalid MCAP file (no footer reached)");
  }

  const good: TopicAcc[] = [];
  for (const acc of accs) {
    if (acc.error) skipped.push({ topic: acc.topic, reason: acc.error });
    else if (acc.t.length === 0) skipped.push({ topic: acc.topic, reason: "no messages" });
    else good.push(acc);
  }

  if (good.length === 0) {
    const reasons = skipped.map((s) => `${s.topic}: ${s.reason}`).join("; ") || "file contains no channels";
    throw new Error("no readable topics: " + reasons);
  }

  let t0: bigint | undefined;
  for (const acc of good) for (const t of acc.t) if (t0 === undefined || t < t0) t0 = t;
  const base = t0 ?? 0n;
  const sec = (t: bigint) => Number(t - base) / 1e9;

  const channels: Channel[] = [];
  const events: TextEvent[] = [];
  const images: ImageFrame[] = [];
  let durationS = 0;

  for (const acc of good) {
    if (acc.kind === "scalar") {
      // Sort by time in case the file was not written in log order.
      const order = acc.t.map((_, i) => i).sort((a, b) => (acc.t[a] < acc.t[b] ? -1 : acc.t[a] > acc.t[b] ? 1 : a - b));
      const t = new Float64Array(order.length);
      const v = new Float64Array(order.length);
      order.forEach((idx, i) => {
        t[i] = sec(acc.t[idx]);
        v[i] = acc.v[idx];
      });
      if (t.length) durationS = Math.max(durationS, t[t.length - 1]);
      channels.push({ name: acc.topic, unit: acc.unit, t, v });
    } else if (acc.kind === "text") {
      acc.t.forEach((t, i) => {
        const ts = sec(t);
        durationS = Math.max(durationS, ts);
        events.push({ t: ts, topic: acc.topic, text: acc.text[i] });
      });
    } else {
      acc.t.forEach((t, i) => {
        const ts = sec(t);
        durationS = Math.max(durationS, ts);
        images.push({ t: ts, topic: acc.topic, jpeg: acc.jpeg[i] });
      });
    }
  }
  events.sort((a, b) => a.t - b.t);
  images.sort((a, b) => a.t - b.t);

  return { recording: { channels, events, images, durationS, source: "file" }, skipped };
}
