import {
  isUntranscribed,
  orderSavedRecordings,
  savedRecordingStatus,
  SETTLED_RECORDING_DAYS,
  UNTRANSCRIBED_RECORDING_DAYS,
  type SavedVoiceRecording,
} from "@t3tools/client-runtime/voice-input";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { CopyIcon, DownloadIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { formatBytes } from "~/lib/formatBytes";
import {
  retrySavedRecording,
  useSavedRecordingRetries,
} from "~/speech/savedRecordingTranscription";
import {
  deleteSavedRecordings,
  readSavedRecordingPcm,
  useSavedRecordings,
} from "~/speech/savedRecordings";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const COLLAPSED_COUNT = 5;

async function wavUrl(id: string) {
  const s16le = await readSavedRecordingPcm(id);
  return URL.createObjectURL(new Blob([encodeSpeechWav({ s16le })], { type: "audio/wav" }));
}

async function download(recording: SavedVoiceRecording) {
  const url = await wavUrl(recording.id);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `dictation-${new Date(recording.startedAt).toISOString().slice(0, 19).replaceAll(":", "-")}.wav`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function RecordingPlayer({ id, label }: { id: string; label: string }) {
  const [src, setSrc] = useState<string>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads audio from browser storage and frees its URL
  useEffect(() => {
    let url: string | undefined;
    let closed = false;
    void wavUrl(id).then((loaded) => {
      if (closed) return URL.revokeObjectURL(loaded);
      url = loaded;
      setSrc(loaded);
    });
    return () => {
      closed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  return <audio autoPlay controls src={src} aria-label={label} className="mt-3 h-10 w-full" />;
}

function SavedRecordingRow({ recording }: { recording: SavedVoiceRecording }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { prepared, grantId, onDevice, cloudProvider, cloudModel } =
    useVoiceTranscriptionDestination();
  const attempt = useSavedRecordingRetries().get(recording.id);
  const [playing, setPlaying] = useState(false);
  const title = formatDateTimeTimestamp(
    new Date(recording.startedAt).toISOString(),
    timestampFormat,
  );
  const transcribing = attempt?.status === "running";
  const canTranscribe = grantId !== null && (onDevice || prepared !== null);
  const status = m(savedRecordingStatus(recording));

  return (
    <SettingsRow
      devicePreference
      title={title}
      description={
        <>
          {formatDuration(recording.durationMs, m)} · {formatBytes(recording.sizeBytes)} · {status}
        </>
      }
      status={
        attempt?.status === "failed" ? (
          <span role="alert" className="text-destructive">
            {attempt.error.i18nMessage === undefined
              ? attempt.error.message
              : resolveMarkedText(attempt.error.i18nMessage, m)}
          </span>
        ) : null
      }
      control={
        recording.status === "recording" ? null : (
          <div className="flex items-center gap-1">
            {transcribing ? (
              <Button size="sm" variant="outline" onClick={attempt.cancel}>
                <Spinner aria-hidden size="sm" />
                <T>Stop transcribing</T>
              </Button>
            ) : (
              <Button
                size="sm"
                variant={isUntranscribed(recording) ? "outline" : "ghost"}
                disabled={!canTranscribe}
                onClick={() =>
                  void retrySavedRecording(
                    {
                      prepared: onDevice ? null : prepared,
                      grantId,
                      cloudProvider,
                      cloudModel,
                    },
                    recording.id,
                  )
                }
              >
                {recording.status === "transcribed" ? (
                  <T>Transcribe again</T>
                ) : (
                  <T context="verb, turns a recording into text">Transcribe</T>
                )}
              </Button>
            )}
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Play the recording from ${{ time: title }}`}
                  aria-expanded={playing}
                  onClick={() => setPlaying((current) => !current)}
                />
              }
              label={gt({ context: "verb, plays audio" })`Play`}
            >
              <PlayIcon />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Download the recording from ${{ time: title }}`}
                  onClick={() => void download(recording)}
                />
              }
              label={gt({ context: "verb, saves a file" })`Download`}
            >
              <DownloadIcon />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Delete the recording from ${{ time: title }}`}
                  disabled={transcribing}
                  onClick={async () => {
                    const confirmed =
                      !isUntranscribed(recording) ||
                      (await requestConfirmDialog(
                        gt`Delete this recording? It was never transcribed, so what you said will be gone.`,
                        { variant: "destructive" },
                      ));
                    if (confirmed) await deleteSavedRecordings([recording.id]);
                  }}
                />
              }
              label={gt({ context: "verb, removes a recording" })`Delete`}
            >
              <Trash2Icon />
            </SharedTooltipTrigger>
          </div>
        )
      }
    >
      {playing ? (
        <RecordingPlayer id={recording.id} label={gt`Recording from ${{ time: title }}`} />
      ) : null}
      {recording.transcript?.trim() ? (
        <div className="mt-3 flex items-start gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 ps-3 pe-1">
          <p
            dir="auto"
            className="max-h-32 min-w-0 flex-1 overflow-y-auto py-1.5 text-sm leading-relaxed break-words whitespace-pre-wrap select-text"
          >
            {recording.transcript}
          </p>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Copy transcript`}
                onClick={() => void writeTextToClipboard(recording.transcript ?? "")}
              />
            }
            label={gt`Copy transcript`}
          >
            <CopyIcon />
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** The audio of recent dictations, kept in this browser so a failed transcription loses nothing. */
export function SavedRecordingsSection() {
  const gt = useGT();
  const recordings = useSavedRecordings();
  const [expanded, setExpanded] = useState(false);
  if (!recordings) return null;
  const ordered = orderSavedRecordings(recordings);
  const deletable = recordings.filter((recording) => recording.status !== "recording");
  return (
    <SettingsSection
      id="saved-recordings"
      title={gt`Saved recordings`}
      description={gt`Dictation audio stays in this browser for ${{ settledDays: SETTLED_RECORDING_DAYS }} days, or ${{ failedDays: UNTRANSCRIBED_RECORDING_DAYS }} days if it was never transcribed. Transcribing one sends it to the destination above.`}
      headerAction={
        deletable.length > 1 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              const confirmed = await requestConfirmDialog(
                gt`Delete all saved recordings? Any that were never transcribed can’t be recovered.`,
                { variant: "destructive" },
              );
              if (confirmed) await deleteSavedRecordings(deletable.map(({ id }) => id));
            }}
          >
            <T>Delete all</T>
          </Button>
        ) : null
      }
    >
      {ordered.length === 0 ? (
        <SettingsRow
          devicePreference
          title={gt`No recordings yet`}
          description={gt`Dictate something and its audio appears here.`}
        />
      ) : (
        ordered
          .slice(0, expanded ? undefined : COLLAPSED_COUNT)
          .map((recording) => <SavedRecordingRow key={recording.id} recording={recording} />)
      )}
      {ordered.length > COLLAPSED_COUNT && !expanded ? (
        <div className="px-3 py-2 sm:px-4">
          <Button size="sm" variant="ghost" onClick={() => setExpanded(true)}>
            {gt`Show all ${{ count: ordered.length }}`}
          </Button>
        </div>
      ) : null}
    </SettingsSection>
  );
}
