export type FaultClass =
  | "power_sag"
  | "motor_desync"
  | "sensor_dropout"
  | "comms_loss"
  | "mechanical_stall"
  | "other";

export const FAULT_CLASSES: FaultClass[] = [
  "power_sag",
  "motor_desync",
  "sensor_dropout",
  "comms_loss",
  "mechanical_stall",
  "other",
];

/** One numeric telemetry channel. t is seconds from log start. Lives in browser memory only. */
export interface Channel {
  name: string;
  unit: string;
  t: Float64Array;
  v: Float64Array;
}

export interface TextEvent {
  t: number;
  topic: string;
  text: string;
}

export interface ImageFrame {
  t: number;
  topic: string;
  jpeg: Uint8Array;
}

export interface Recording {
  channels: Channel[];
  events: TextEvent[];
  images: ImageFrame[];
  durationS: number;
  /** e.g. "sample:battery_brownout" or "file:run42.mcap" */
  source: string;
}

export interface Incident {
  recording: Recording;
  groundTruth: { rootChannel: string; onsetS: number; faultClass: FaultClass };
}

export function channelByName(rec: Recording, name: string): Channel | undefined {
  return rec.channels.find((c) => c.name === name);
}
