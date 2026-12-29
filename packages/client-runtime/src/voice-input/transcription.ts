import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";

/** Cancellation is cooperative: settle only after the underlying work has stopped. */
export type VoiceTranscriptionOptions = {
  readonly signal: AbortSignal;
};

export type VoicePreparationOptions = VoiceTranscriptionOptions & {
  /** The audio already exists, so nothing will be captured or streamed. */
  readonly recorded?: boolean;
};

export type VoiceStreamingSession = {
  readonly finish: (options: VoiceTranscriptionOptions) => Promise<string>;
};

export type PreparedVoiceTranscription = {
  readonly locale: string;
  /**
   * Runs alongside capture once recording starts. Resolves with the transcript when it
   * transcribed live, or null when `transcribe` still runs after the recording stops.
   * A rejection that `isPassingVoiceFailure` accepts leaves the recording running, for its audio
   * to be transcribed afterwards. Any other means this destination cannot, and stops it.
   */
  readonly start?: (uri: string, options: VoiceTranscriptionOptions) => Promise<string | null>;
  readonly transcribe: (uri: string, options: VoiceTranscriptionOptions) => Promise<string>;
  /** Present when audio streams during capture; `transcribe` then runs only if `finish` fails. */
  readonly streaming?: VoiceStreamingSession | undefined;
};

export type VoiceTranscriber = {
  readonly prepare: (options: VoicePreparationOptions) => Promise<PreparedVoiceTranscription>;
};

const VoiceTranscriptionErrorCode = Schema.Literals([
  "unavailable",
  "unsupported-locale",
  "preparation-failed",
  "transcription-failed",
  "cancelled",
]);
export type VoiceTranscriptionErrorCode = typeof VoiceTranscriptionErrorCode.Type;

export class VoiceTranscriptionError extends Schema.TaggedError<VoiceTranscriptionError>()(
  "VoiceTranscriptionError",
  {
    code: VoiceTranscriptionErrorCode,
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/** False when trying again cannot help: the choice changed, or the destination cannot transcribe. */
export function isPassingVoiceFailure(error: unknown): boolean {
  return !(
    isVoiceTranscriptionError(error) &&
    (error.code === "cancelled" ||
      error.code === "unavailable" ||
      error.code === "unsupported-locale")
  );
}

export function throwIfVoiceTranscriptionAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new VoiceTranscriptionError({
      code: "cancelled",
      ...translatableMessage(msg("Voice transcription was cancelled.")),
    });
  }
}
