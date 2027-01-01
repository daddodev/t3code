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
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { shareFileFromSource } from "../../lib/shareFileFromSource";
import { AudioFilePreview } from "../files/AudioFilePreview";
import {
  playableRecordingUri,
  recordingLibrary,
  recordingRetries,
  retrySavedRecording,
} from "../voice-input/savedRecordings";
import { voiceRouteAtom } from "../voice-input/voiceDestination";
import { localVoiceTranscriberAtom } from "../voice-input/VoiceInputProvider";
import { SettingsSection } from "./components/SettingsSection";

const COLLAPSED_COUNT = 3;

function SavedRecordingRow(props: {
  readonly recording: LibraryRecording;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { recording } = props;
  const route = useAtomValue(voiceRouteAtom);
  const local = useAtomValue(localVoiceTranscriberAtom);
  const transcriber = route ? route.transcriber : local === "checking" ? null : local;
  const retries = useSyncExternalStore(recordingRetries.subscribe, recordingRetries.getSnapshot);
  const retry = retries.get(recording.id);
  const [playing, setPlaying] = useState<string | null>(null);
  const title = new Date(recording.startedAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const transcribing = retry?.status === "running";
  const transcript = recording.transcript?.trim();
  const actions: MenuAction[] = [
    transcribing
      ? { id: "stop", title: gt`Stop transcribing`, image: "stop" }
      : {
          id: "transcribe",
          title: transcript
            ? gt`Transcribe again`
            : gt({ context: "verb, turns a recording into text" })`Transcribe`,
          image: "text.bubble",
        },
    ...(transcript
      ? [{ id: "copy", title: gt`Copy transcript`, image: "doc.on.doc" } satisfies MenuAction]
      : []),
    { id: "play", title: gt({ context: "verb, plays audio" })`Play`, image: "play" },
    { id: "share", title: gt`Share…`, image: "square.and.arrow.up" },
    {
      id: "delete",
      title: gt({ context: "verb, removes a recording" })`Delete`,
      image: "trash",
      attributes: { destructive: true },
    },
  ];
  const remove = () => {
    const confirm = () => void recordingLibrary.remove([recording.id]);
    if (!isUntranscribed(recording)) return confirm();
    Dialog.alert(
      gt`Delete this recording?`,
      gt`It was never transcribed, so what you said will be gone.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, removes a recording" })`Delete`,
          style: "destructive",
          onPress: confirm,
        },
      ],
    );
  };
  const onAction = async (action: string) => {
    if (action === "stop") return retry?.status === "running" ? retry.cancel() : undefined;
    if (action === "transcribe") return retrySavedRecording(recording, transcriber);
    if (action === "copy") return copyTextWithHaptic(transcript ?? "", { target: "transcript" });
    if (action === "delete") return remove();
    if (action === "play" && playing) return setPlaying(null);
    const uri = await playableRecordingUri(recording).catch(() => null);
    if (!uri) return Dialog.alert(gt`This recording couldn’t be read.`, "");
    if (action === "play") setPlaying(uri);
    else await shareFileFromSource(uri, {}, recording.id).catch(() => undefined);
  };

  return (
    <View className={cn("gap-2 px-4 py-3", props.divider && "border-t border-border-subtle")}>
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 shrink grow gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {[
              recording.durationMs > 0 ? formatDuration(recording.durationMs, m) : null,
              transcribing ? gt`Transcribing…` : m(savedRecordingStatus(recording)),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {recording.status === "recording" ? null : (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Options for the recording from ${{ time: title }}`}
            title={title}
            actions={actions}
            onPressAction={({ nativeEvent }) => void onAction(nativeEvent.event)}
          >
            <ControlPill
              icon="ellipsis"
              accessibilityLabel={gt`Options for the recording from ${{ time: title }}`}
            />
          </Menu>
        )}
      </View>
      {retry?.status === "failed" ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {retry.error.i18nMessage === undefined
            ? retry.error.message
            : resolveMarkedText(retry.error.i18nMessage, m)}
        </Text>
      ) : null}
      {transcript ? (
        <Text selectable className="text-sm text-foreground" numberOfLines={6}>
          {transcript}
        </Text>
      ) : null}
      {playing ? (
        <View className="h-40">
          <AudioFilePreview uri={playing} environmentId={null} onRetry={() => setPlaying(null)} />
        </View>
      ) : null}
    </View>
  );
}

/** The audio of recent dictations, kept on this device so a failed transcription loses nothing. */
export function SavedRecordingsSection() {
  const gt = useGT();
  const recordings = useSyncExternalStore(recordingLibrary.subscribe, recordingLibrary.getSnapshot);
  const [expanded, setExpanded] = useState(false);
  if (!recordings || recordings.length === 0) return null;
  const ordered = orderSavedRecordings(recordings);
  return (
    <SettingsSection
      title={gt`Saved recordings`}
      footer={gt`Dictation audio stays on this device for ${{ settledDays: SETTLED_RECORDING_DAYS }} days, or ${{ failedDays: UNTRANSCRIBED_RECORDING_DAYS }} days if it was never transcribed. Transcribing one sends it to the destination above.`}
    >
      {ordered.slice(0, expanded ? undefined : COLLAPSED_COUNT).map((recording, index) => (
        <SavedRecordingRow key={recording.id} recording={recording} divider={index > 0} />
      ))}
      {ordered.length > COLLAPSED_COUNT && !expanded ? (
        <ListActionRow
          icon="chevron.down"
          label={gt`Show all ${{ count: ordered.length }}`}
          onPress={() => setExpanded(true)}
        />
      ) : null}
    </SettingsSection>
  );
}
