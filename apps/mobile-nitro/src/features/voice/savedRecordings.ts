import {
  createRecordingLibrary,
  createRecordingRetries,
  type LibraryRecording,
  VoiceTranscriptionError,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

import { randomUUID, t3Platform } from "../../platform/native.ts";
import { getNativeVoice } from "../../state/voice.ts";
import { holdsNoAudio } from "./recordingRead.ts";

const INDEX = "dictations/index.json";
const path = (file: string) => `dictations/${file}`;
const playbackPath = (file: string) => `dictation-copies/${file}-playing.wav`;

/** Every dictation's audio, beside the app's preferences, until it expires or the person deletes it. */
export const recordingLibrary = createRecordingLibrary({
  readIndex: async () => (await t3Platform().readCacheFile(INDEX)) ?? null,
  writeIndex: (json) => t3Platform().writeCacheFile(INDEX, json),
  keep: async (source) => {
    const bytes = await getNativeVoice()
      .readRecording(source)
      .catch((error: unknown) => {
        if (holdsNoAudio(error)) return null;
        throw error;
      });
    if (!bytes?.byteLength) return null;
    const file = `${randomUUID()}${source.slice(source.lastIndexOf("."))}`;
    await t3Platform().writeCacheFileBytes(path(file), bytes);
    return { file, sizeBytes: bytes.byteLength };
  },
  remove: async (file) => {
    await t3Platform().removeCacheFiles(path(file));
    await t3Platform().removeCacheFiles(playbackPath(file));
  },
  randomId: randomUUID,
  now: Date.now,
});

export const recordingRetries = createRecordingRetries((id, transcript) =>
  recordingLibrary.settleTranscript(id, transcript),
);

/** Runs `use` on a copy at an absolute path, which the native decoder and transcriber need. */
async function withRecordingFile<A>(
  recording: LibraryRecording,
  use: (path: string) => Promise<A>,
): Promise<A> {
  if (recording.file === null) throw new Error("The recording was not kept.");
  const copy = `dictation-copies/${randomUUID()}${recording.file.slice(recording.file.lastIndexOf("."))}`;
  const url = await t3Platform().copyCacheFile(path(recording.file), copy);
  try {
    return await use(decodeURIComponent(url.replace(/^file:\/\//, "")));
  } finally {
    await t3Platform().removeCacheFiles(copy);
  }
}

export function retrySavedRecording(
  recording: LibraryRecording,
  transcriber: VoiceTranscriber | null,
): Promise<void> {
  return recordingRetries.retry(recording.id, async (signal) => {
    if (!transcriber)
      throw new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Voice transcription is not available.")),
      });
    const prepared = await transcriber.prepare({ signal, recorded: true });
    return withRecordingFile(recording, (file) => prepared.transcribe(file, { signal }));
  });
}

export const savedRecordingWav = (recording: LibraryRecording): Promise<Uint8Array<ArrayBuffer>> =>
  withRecordingFile(recording, async (file) =>
    encodeSpeechWav({ s16le: new Uint8Array(await getNativeVoice().decodeRecording(file)) }),
  );

/** Writes a WAV the audio player opens by URL; `dispose` deletes it. */
export async function openSavedRecording(recording: LibraryRecording) {
  if (recording.file === null) throw new Error("The recording was not kept.");
  const source = `dictation-copies/${recording.file}.wav`;
  const playing = playbackPath(recording.file);
  await t3Platform().writeCacheFileBytes(source, (await savedRecordingWav(recording)).buffer);
  // A copy never replaces a file, and an app that closed while playing left one.
  await t3Platform().removeCacheFiles(playing);
  const url = await t3Platform().copyCacheFile(source, playing);
  await t3Platform().removeCacheFiles(source);
  return { url, dispose: () => void t3Platform().removeCacheFiles(playing) };
}
