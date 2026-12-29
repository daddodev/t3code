import {
  isUntranscribed,
  type LibraryRecording,
  orderSavedRecordings,
  savedRecordingStatus,
  SETTLED_RECORDING_DAYS,
  UNTRANSCRIBED_RECORDING_DAYS,
} from "@t3tools/client-runtime/voice-input";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { voiceRouteAtom } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, confirmAlert, shareFile } from "../../ui/uikit.ts";
import { AudioFilePreview } from "../files/AudioFilePreview.tsx";
import {
  openSavedRecording,
  recordingLibrary,
  recordingRetries,
  retrySavedRecording,
  savedRecordingWav,
} from "../voice/savedRecordings.ts";
import { localTranscriber, useLocalSpeechAvailable } from "../voice/voiceSession.ts";

const COLLAPSED_COUNT = 3;

function RecordingPlayer(props: { readonly recording: LibraryRecording }) {
  const [opened, setOpened] = useState<Awaited<ReturnType<typeof openSavedRecording>> | null>(null);
  const { recording } = props;
  useEffect(() => {
    let closed = false;
    const opening = openSavedRecording(recording).catch(() => null);
    void opening.then((file) => {
      if (!closed) setOpened(file);
    });
    return () => {
      closed = true;
      void opening.then((file) => file?.dispose());
    };
  }, [recording]);
  return (
    <View layout={{ height: 150 }}>
      <AudioFilePreview url={opened?.url ?? null} />
    </View>
  );
}

function SavedRecordingRow(props: { readonly recording: LibraryRecording }) {
  const m = useMessages();
  const theme = useTheme();
  const { recording } = props;
  const route = useAtomValue(voiceRouteAtom);
  const localAvailable = useLocalSpeechAvailable();
  const retries = useSyncExternalStore(recordingRetries.subscribe, recordingRetries.getSnapshot);
  const retry = retries.get(recording.id);
  const [playing, setPlaying] = useState(false);
  const title = new Date(recording.startedAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const transcribing = retry?.status === "running";
  const transcript = recording.transcript?.trim();

  const share = async () => {
    try {
      await shareFile(await savedRecordingWav(recording), `dictation-${recording.startedAt}.wav`);
    } catch {
      alert(m(msg("This recording couldn’t be read.")), "");
    }
  };
  const remove = async () => {
    const confirmed =
      !isUntranscribed(recording) ||
      (await confirmAlert({
        title: m(msg("Delete this recording?")),
        message: m(msg("It was never transcribed, so what you said will be gone.")),
        confirmTitle: m(msg({ context: "verb, removes a recording" })`Delete`),
        destructive: true,
      }));
    if (confirmed) await recordingLibrary.remove([recording.id]);
  };
  const actions = [
    transcribing
      ? { title: m(msg("Stop transcribing")), run: () => retry.cancel() }
      : {
          title: transcript
            ? m(msg("Transcribe again"))
            : m(msg({ context: "verb, turns a recording into text" })`Transcribe`),
          run: () =>
            void retrySavedRecording(
              recording,
              route ? route.transcriber : localAvailable ? localTranscriber : null,
            ),
        },
    ...(transcript ? [{ title: m(msg("Copy transcript")), run: () => copyText(transcript) }] : []),
    {
      title: m(msg({ context: "verb, plays audio" })`Play`),
      run: () => setPlaying((current) => !current),
    },
    { title: m(msg("Share…")), run: () => void share() },
    {
      title: m(msg({ context: "verb, removes a recording" })`Delete`),
      run: () => void remove(),
    },
  ];
  const status = transcribing ? msg("Transcribing…") : savedRecordingStatus(recording);

  return (
    <View>
      <GroupedRow
        icon="waveform"
        title={title}
        subtitle={[
          recording.durationMs > 0 ? formatDuration(recording.durationMs, m) : null,
          m(status),
        ]
          .filter(Boolean)
          .join(" · ")}
        disabled={recording.status === "recording"}
        onPress={async () => {
          const index = await chooseOption(
            title,
            actions.map((action) => ({ title: action.title, selected: false })),
          );
          actions[index]?.run();
        }}
      />
      {retry?.status === "failed" ? (
        <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 10 }}>
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {retry.error.i18nMessage === undefined
              ? retry.error.message
              : resolveMarkedText(retry.error.i18nMessage, m)}
          </Text>
        </View>
      ) : null}
      {transcript ? (
        <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 10 }}>
          <Text fontSize={14} color={theme.secondary} numberOfLines={6}>
            {transcript}
          </Text>
        </View>
      ) : null}
      {playing ? <RecordingPlayer recording={recording} /> : null}
    </View>
  );
}

/** The audio of recent dictations, kept on this device so a failed transcription loses nothing. */
export function SavedRecordingsSection() {
  const m = useMessages();
  const recordings = useSyncExternalStore(recordingLibrary.subscribe, recordingLibrary.getSnapshot);
  const [expanded, setExpanded] = useState(false);
  if (!recordings || recordings.length === 0) return null;
  const ordered = orderSavedRecordings(recordings);
  return (
    <GroupedSection
      title={m(msg("Saved recordings"))}
      footer={m(
        msg`Dictation audio stays on this device for ${{ settledDays: SETTLED_RECORDING_DAYS }} days, or ${{ failedDays: UNTRANSCRIBED_RECORDING_DAYS }} days if it was never transcribed. Transcribing one sends it to the destination above.`,
      )}
    >
      {ordered.slice(0, expanded ? undefined : COLLAPSED_COUNT).map((recording) => (
        <SavedRecordingRow key={recording.id} recording={recording} />
      ))}
      {ordered.length > COLLAPSED_COUNT && !expanded ? (
        <GroupedRow
          title={m(msg`Show all ${{ count: ordered.length }}`)}
          onPress={() => setExpanded(true)}
        />
      ) : null}
    </GroupedSection>
  );
}
