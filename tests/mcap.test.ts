import { vi as __vi } from "vitest";
__vi.setConfig({ testTimeout: 30000 });
import { describe, expect, it } from "vitest";
import { McapWriter, TempBuffer } from "@mcap/core";
import { readMcap, writeMcap } from "../src/data/mcap";
import { generateIncident } from "../src/data/synthetic";

const enc = new TextEncoder();

async function buildMixed(channels: { topic: string; encoding: string; payload: Uint8Array }[]): Promise<Uint8Array> {
  const buf = new TempBuffer();
  const w = new McapWriter({ writable: buf });
  await w.start({ profile: "", library: "test" });
  const schemaId = await w.registerSchema({ name: "x", encoding: "", data: new Uint8Array() });
  for (const c of channels) {
    const id = await w.registerChannel({ schemaId, topic: c.topic, messageEncoding: c.encoding, metadata: new Map() });
    for (let i = 0; i < 3; i++) {
      await w.addMessage({ channelId: id, sequence: i, logTime: BigInt(i) * 100_000_000n, publishTime: 0n, data: c.payload });
    }
  }
  await w.end();
  return buf.get();
}

describe("mcap", () => {
  it("round-trips a synthetic incident", async () => {
    const src = generateIncident("battery_brownout", 1).recording;
    const { recording, skipped } = await readMcap(await writeMcap(src));
    expect(skipped).toEqual([]);
    expect(recording.source).toBe("file");
    expect(recording.channels.map((c) => c.name).sort()).toEqual(src.channels.map((c) => c.name).sort());
    for (const a of src.channels) {
      const b = recording.channels.find((c) => c.name === a.name)!;
      expect(b.unit).toBe(a.unit);
      expect(b.t.length).toBe(a.t.length);
      for (let i = 0; i < a.t.length; i++) {
        expect(Math.abs(b.v[i] - a.v[i])).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(b.t[i] - a.t[i])).toBeLessThanOrEqual(1e-9);
      }
    }
    expect(recording.events.length).toBe(src.events.length);
    recording.events.forEach((e, i) => {
      expect(e.topic).toBe(src.events[i].topic);
      expect(e.text).toBe(src.events[i].text);
      expect(Math.abs(e.t - src.events[i].t)).toBeLessThanOrEqual(1e-9);
    });
    const maxT = Math.max(...src.channels.map((c) => c.t[c.t.length - 1]), ...src.events.map((e) => e.t));
    expect(recording.durationS).toBeCloseTo(maxT, 9);
  });

  it("round-trips image frames", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0x00, 0x7f, 0x80, 0xff, 0xd9]);
    const { recording } = await readMcap(
      await writeMcap({ channels: [], events: [], images: [{ t: 0.25, topic: "camera/front", jpeg }], durationS: 0.25, source: "x" }),
    );
    expect(recording.images.length).toBe(1);
    expect(Array.from(recording.images[0].jpeg)).toEqual(Array.from(jpeg));
    expect(recording.images[0].topic).toBe("camera/front");
  });

  it("skips non-json channels but parses json ones", async () => {
    const bytes = await buildMixed([
      { topic: "lidar/points", encoding: "cdr", payload: new Uint8Array([1, 2, 3]) },
      { topic: "battery/voltage", encoding: "json", payload: enc.encode(JSON.stringify({ v: 24.5, unit: "V" })) },
    ]);
    const { recording, skipped } = await readMcap(bytes);
    expect(skipped).toEqual([{ topic: "lidar/points", reason: "unsupported encoding: cdr" }]);
    expect(recording.channels.length).toBe(1);
    expect(recording.channels[0].name).toBe("battery/voltage");
    expect(recording.channels[0].unit).toBe("V");
    expect(Array.from(recording.channels[0].v)).toEqual([24.5, 24.5, 24.5]);
    expect(recording.durationS).toBeCloseTo(0.2, 9);
  });

  it("rejects a file with no readable topics", async () => {
    const bytes = await buildMixed([
      { topic: "a", encoding: "cdr", payload: new Uint8Array([1]) },
      { topic: "b", encoding: "cdr", payload: new Uint8Array([2]) },
    ]);
    await expect(readMcap(bytes)).rejects.toThrow(/^no readable topics/);
  });
});
