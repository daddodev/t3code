import { encodeSpeechWav } from "@t3tools/shared/speech";

export function downloadWav(s16le: Uint8Array, startedAt: number) {
  const url = URL.createObjectURL(new Blob([encodeSpeechWav({ s16le })], { type: "audio/wav" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `dictation-${new Date(startedAt).toISOString().slice(0, 19).replaceAll(":", "-")}.wav`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
