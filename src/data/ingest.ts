import type { Recording } from "../core/types";

export type IngestResult = { recording: Recording; skipped: { topic: string; reason: string }[] };

type WorkerReply =
  | ({ type: "done" } & IngestResult)
  | { type: "error"; message: string };

/** Parse MCAP bytes in a module worker. Rejects with the parser's error message on failure. */
export function parseInWorker(bytes: Uint8Array): Promise<IngestResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./ingest.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<WorkerReply>) => {
      worker.terminate();
      const msg = e.data;
      if (msg.type === "done") resolve({ recording: msg.recording, skipped: msg.skipped });
      else reject(new Error(msg.message));
    };
    worker.onerror = (e: ErrorEvent) => {
      worker.terminate();
      reject(new Error(`ingest worker failed: ${e.message || "unknown error"}`));
    };
    worker.onmessageerror = () => {
      worker.terminate();
      reject(new Error("ingest worker reply could not be deserialized"));
    };
    worker.postMessage({ type: "parse", bytes });
  });
}
