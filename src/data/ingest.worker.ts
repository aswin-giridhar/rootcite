// Parses an MCAP file off the main thread. Protocol:
//   in:  { type: "parse", bytes: Uint8Array }
//   out: { type: "done", recording, skipped } | { type: "error", message }
import { readMcap } from "./mcap";

self.onmessage = async (e: MessageEvent<{ type: "parse"; bytes: Uint8Array }>) => {
  if (e.data?.type !== "parse") return;
  try {
    const { recording, skipped } = await readMcap(e.data.bytes);
    self.postMessage({ type: "done", recording, skipped });
  } catch (err) {
    self.postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
