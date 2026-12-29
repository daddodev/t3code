import { createRecordingRetries } from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

import { readSavedRecordingPcm, settleSavedRecording } from "./savedRecordings";
import { transcribeSavedAudio, type SessionKey } from "./voiceInputSession";

const retries = createRecordingRetries((id, transcript) =>
  settleSavedRecording(id, { kind: "transcribed", transcript }),
);

export function useSavedRecordingRetries() {
  return useSyncExternalStore(retries.subscribe, retries.getSnapshot);
}

export const retrySavedRecording = (key: SessionKey, id: string) =>
  retries.retry(id, async (signal) =>
    transcribeSavedAudio(key, await readSavedRecordingPcm(id), signal),
  );
