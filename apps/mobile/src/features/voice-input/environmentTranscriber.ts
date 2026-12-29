import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";

// About two minutes at the bit rates the recorders use.
const LONG_M4A_BYTES = 1_500_000;

export function createEnvironmentTranscriber(input: {
  /** False for a cloud provider, which takes one file. */
  readonly streamsLongRecordings: boolean;
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (uri: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
      });
      void ready.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(_uri, { signal }) {
          await ready;
          check(signal);
          return null;
        },
        async transcribe(uri, { signal }) {
          await ready;
          check(signal);
          let m4a = uri.endsWith(".m4a") ? input.readM4a : undefined;
          let decoded = await (m4a ?? input.decode)(uri);
          // A long recording is sent as samples: the environment acknowledges those piece by piece,
          // where one upload of the whole file would wait minutes for its only answer.
          if (m4a && input.streamsLongRecordings && decoded.length > LONG_M4A_BYTES) {
            m4a = undefined;
            decoded = await input.decode(uri);
          }
          check(signal);
          if (!decoded.length || (!m4a && decoded.length % 2)) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload(m4a ? { m4a: decoded } : { s16le: decoded }, signal);
          check(signal);
          return text;
        },
      };
    },
  };
}
