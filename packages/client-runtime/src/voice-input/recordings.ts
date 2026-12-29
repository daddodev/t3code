import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import { messageFromError, translatableMessage } from "../errors/translatable.ts";
import type { VoiceRecordingOutcome } from "./controller.ts";
import { VoiceTranscriptionError } from "./transcription.ts";

/**
 * A dictation's audio, saved on the device that recorded it. `recording` is still being written,
 * or was when its app closed; every other status is how it ended.
 */
export type SavedVoiceRecording = {
  readonly id: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly sizeBytes: number;
  readonly status: "recording" | VoiceRecordingOutcome["kind"];
  readonly transcript: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Audio that became text, was attached or was cancelled is only a safety net. */
export const SETTLED_RECORDING_DAYS = 7;
/** Audio that never became text may be the only copy of what was said. */
export const UNTRANSCRIBED_RECORDING_DAYS = 30;
export const MAX_SAVED_RECORDING_BYTES = 1024 * 1024 * 1024;

// Nobody talks to silence this long: the engine probably misheard.
const LONG_SILENCE_MS = 10_000;

export function isUntranscribed(recording: SavedVoiceRecording): boolean {
  return (
    recording.status === "failed" ||
    recording.status === "recording" ||
    (recording.status === "transcribed" &&
      !recording.transcript?.trim() &&
      recording.durationMs > LONG_SILENCE_MS)
  );
}

const STATUS_TEXT: Record<SavedVoiceRecording["status"], string> = {
  recording: msg("In progress"),
  failed: msg("Not transcribed"),
  transcribed: msg("Transcribed"),
  attached: msg("Attached to a message"),
  discarded: msg("Cancelled"),
};

/** A marked message for the recording's list row. */
export const savedRecordingStatus = (recording: SavedVoiceRecording): string =>
  recording.status === "transcribed" && !recording.transcript?.trim()
    ? msg("No speech heard")
    : STATUS_TEXT[recording.status];

// Shorter leftovers are microphone presses, listed in Settings but not worth a notice.
const NOTICE_MIN_MS = 5_000;

/** The notice for recordings a reload, crash or closed app cut short; null when none matters. */
export function interruptedRecordingNotice(recordings: ReadonlyArray<SavedVoiceRecording>, m: M) {
  const longest = Math.max(0, ...recordings.map((recording) => recording.durationMs));
  // A phone learns the length only when a recording stops, so there an unknown length counts.
  const unknown = recordings.some(
    (recording) => recording.durationMs === 0 && recording.sizeBytes > 100_000,
  );
  if (longest < NOTICE_MIN_MS && !unknown) return null;
  return {
    title: m(msg("A dictation was cut short")),
    description: m(
      msg("What was recorded is in Settings → Voice, where you can try to transcribe it."),
    ),
  };
}

/** What still needs attention first; both parts keep their order. */
export const orderSavedRecordings = <A extends SavedVoiceRecording>(
  recordings: ReadonlyArray<A>,
): ReadonlyArray<A> => [
  ...recordings.filter(isUntranscribed),
  ...recordings.filter((recording) => !isUntranscribed(recording)),
];

export type RecordingRetry =
  | { readonly status: "running"; readonly cancel: () => void }
  | { readonly status: "failed"; readonly error: ReturnType<typeof messageFromError> };

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/**
 * Transcriptions of saved recordings. They live outside the settings screen: a long recording can
 * take minutes, and leaving must not stop it.
 */
export function createRecordingRetries(settle: (id: string, transcript: string) => Promise<void>) {
  let retries: ReadonlyMap<string, RecordingRetry> = new Map();
  const listeners = new Set<() => void>();
  const set = (id: string, retry: RecordingRetry | null) => {
    const next = new Map(retries);
    if (retry) next.set(id, retry);
    else next.delete(id);
    retries = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => retries,
    retry: async (id: string, transcribe: (signal: AbortSignal) => Promise<string>) => {
      if (retries.get(id)?.status === "running") return;
      const abort = new AbortController();
      set(id, { status: "running", cancel: () => abort.abort() });
      try {
        await settle(id, await transcribe(abort.signal));
        set(id, null);
      } catch (error) {
        const failure = isVoiceTranscriptionError(error)
          ? messageFromError(error)
          : translatableMessage(msg("Could not transcribe this recording."));
        set(id, abort.signal.aborted ? null : { status: "failed", error: failure });
      }
    },
  };
}

/**
 * Recordings to delete now: those past their time, then the oldest while the rest exceed the size
 * limit. The limit never takes audio without a transcript in its first week.
 */
export function expiredVoiceRecordings(
  recordings: ReadonlyArray<SavedVoiceRecording>,
  now: number,
): ReadonlyArray<string> {
  const expired: string[] = [];
  const kept: SavedVoiceRecording[] = [];
  for (const recording of recordings) {
    if (recording.status === "recording") continue;
    const days = isUntranscribed(recording) ? UNTRANSCRIBED_RECORDING_DAYS : SETTLED_RECORDING_DAYS;
    if (now - recording.startedAt > days * DAY_MS) expired.push(recording.id);
    else kept.push(recording);
  }
  let bytes = kept.reduce((sum, recording) => sum + recording.sizeBytes, 0);
  const removable = kept
    .filter(
      (recording) =>
        !isUntranscribed(recording) || now - recording.startedAt > SETTLED_RECORDING_DAYS * DAY_MS,
    )
    .sort(
      (left, right) =>
        Number(isUntranscribed(left)) - Number(isUntranscribed(right)) ||
        left.startedAt - right.startedAt,
    );
  for (const recording of removable) {
    if (bytes <= MAX_SAVED_RECORDING_BYTES) break;
    bytes -= recording.sizeBytes;
    expired.push(recording.id);
  }
  return expired;
}
