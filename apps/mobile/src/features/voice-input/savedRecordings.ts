import {
  createRecordingLibrary,
  createRecordingRetries,
  type LibraryRecording,
  VoiceTranscriptionError,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { Directory, File, Paths } from "expo-file-system";
import { msg } from "gt-react-native";

import { uuidv4 } from "../../lib/uuid";
import { decodeRecording } from "./voiceDestination";

function recordingsDirectory(): Directory {
  const directory = new Directory(Paths.document, "dictations");
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}
const savedFile = (name: string) => new File(recordingsDirectory(), name);
const playbackFile = (name: string) => new File(Paths.cache, `dictation-${name}.wav`);

/** Every dictation's audio, in the app's documents until it expires or the person deletes it. */
export const recordingLibrary = createRecordingLibrary({
  readIndex: async () => {
    // A move cut off on iOS can leave only the staged file.
    const index = [savedFile("index.json"), savedFile("index.tmp")].find((file) => file.exists);
    return index ? index.text() : null;
  },
  writeIndex: async (json) => {
    // Expo truncates before it writes, and a cut-off index would orphan every recording.
    const staged = savedFile("index.tmp");
    staged.create({ intermediates: true, overwrite: true });
    staged.write(json);
    staged.moveSync(savedFile("index.json"), { overwrite: true });
  },
  keep: async (source) => {
    const recorded = new File(source);
    if (!recorded.exists || !recorded.size) return null;
    const file = `${uuidv4()}${recorded.extension}`;
    await recorded.copy(savedFile(file));
    return { file, sizeBytes: recorded.size };
  },
  remove: async (name) => {
    for (const file of [savedFile(name), playbackFile(name)]) if (file.exists) file.delete();
  },
  randomId: uuidv4,
  now: Date.now,
});

export const recordingRetries = createRecordingRetries((id, transcript) =>
  recordingLibrary.settleTranscript(id, transcript),
);

export function retrySavedRecording(
  recording: LibraryRecording,
  transcriber: VoiceTranscriber | null,
): Promise<void> {
  return recordingRetries.retry(recording.id, async (signal) => {
    if (!transcriber || recording.file === null)
      throw new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Voice transcription is not available.")),
      });
    const prepared = await transcriber.prepare({ signal, recorded: true });
    return prepared.transcribe(savedFile(recording.file).uri, { signal });
  });
}

/** A file other apps and the audio player read; Android's live recorder writes bare samples. */
export async function playableRecordingUri(recording: LibraryRecording): Promise<string | null> {
  if (recording.file === null) return null;
  const file = savedFile(recording.file);
  if (!file.exists || !recording.file.endsWith(".pcm")) return file.exists ? file.uri : null;
  const wav = playbackFile(recording.file);
  wav.create({ overwrite: true });
  wav.write(encodeSpeechWav({ s16le: await decodeRecording(file.uri) }));
  return wav.uri;
}
