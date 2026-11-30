// Direct Chrome Prompt API probe — independent of the SDK, so "Nano missing on this machine"
// can be told apart from "SDK chose cloud".
export type NanoState = "available" | "downloadable" | "downloading" | "unavailable" | "no_api";

interface LanguageModelStatic {
  availability: (opts?: unknown) => Promise<string>;
}

export async function detectNano(): Promise<NanoState> {
  const LM = (globalThis as unknown as { LanguageModel?: LanguageModelStatic }).LanguageModel;
  if (!LM) return "no_api";
  try {
    const s = await LM.availability({
      expectedInputs: [{ type: "text" }, { type: "image" }],
      expectedOutputs: [{ type: "text" }],
    });
    if (s === "available" || s === "downloadable" || s === "downloading" || s === "unavailable") return s;
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

export function describeNano(s: NanoState): string {
  switch (s) {
    case "available": return "Gemini Nano is ready on this device: explanations run locally.";
    case "downloadable": return "Gemini Nano can be downloaded to this device (one click, several minutes).";
    case "downloading": return "Gemini Nano is downloading…";
    case "unavailable": return "Gemini Nano isn't available on this device. AI explanations need your approval to use the cloud.";
    case "no_api": return "This browser has no on-device AI. AI explanations need your approval to use the cloud.";
  }
}
