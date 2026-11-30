import { Schema } from "firebase/ai";
import { FAULT_CLASSES } from "../core/types";

/** Mirrors ModelAnswer (src/core/claims.ts). Claims POINT at data; they never carry values.
 *  When channel names are given, they become enums: constrained decoding then makes an invented
 *  channel name impossible (measured: unconstrained Nano wrote "battery_voltage" for "battery/voltage"). */
export function answerSchemaFor(channels?: string[]) {
  const ch = (description: string) => (channels?.length ? Schema.enumString({ enum: channels, description }) : Schema.string({ description }));
  return Schema.object({
  properties: {
    summary: Schema.string({ description: "Plain-language causal story. No measured numbers." }),
    root_cause_channel: ch("Exact channel name of the root cause"),
    fault_class: Schema.enumString({ enum: FAULT_CLASSES }),
    claims: Schema.array({
      items: Schema.object({
        properties: {
          channel: ch("Exact channel name from the table"),
          t0: Schema.number({ description: "Window start, seconds" }),
          t1: Schema.number({ description: "Window end, seconds" }),
          stat: Schema.enumString({ enum: ["min", "max", "mean", "delta", "onset"] }),
          direction: Schema.enumString({ enum: ["rise", "drop", "spike", "flatline"] }),
          role: Schema.enumString({ enum: ["root_cause", "propagation", "effect"] }),
        },
      }),
    }),
  },
});
}

export const answerSchema = answerSchemaFor();
