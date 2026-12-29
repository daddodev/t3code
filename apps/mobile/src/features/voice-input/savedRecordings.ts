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

/** Every dictation's audio, in the app's documents until it expires or the person deletes it. */
export const recordingLibrary = createRecordingLibrary({
  readIndex: async () => {
    const index = savedFile("index.json");
    return index.exists ? index.text() : null;
  },
  writeIndex: async (json) => {
    const index = savedFile("index.json");
    index.create({ intermediates: true, overwrite: true });
    index.write(json);
  },
  keep: async (source) => {
    const recorded = new File(source);
    if (!recorded.exists || !recorded.size) return null;
    const file = `${uuidv4()}${recorded.extension}`;
    await recorded.copy(savedFile(file));
    return { file, sizeBytes: recorded.size };
  },
  remove: async (name) => {
    const file = savedFile(name);
    if (file.exists) file.delete();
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
  const wav = new File(Paths.cache, `dictation-${recording.id}.wav`);
  wav.create({ overwrite: true });
  wav.write(encodeSpeechWav({ s16le: await decodeRecording(file.uri) }));
  return wav.uri;
}
