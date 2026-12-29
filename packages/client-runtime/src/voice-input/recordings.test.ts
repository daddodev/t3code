import { expect, it } from "vite-plus/test";

import { expiredVoiceRecordings, type SavedVoiceRecording } from "./recordings.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const MIB = 1024 * 1024;

const recording = (
  id: string,
  status: SavedVoiceRecording["status"],
  ageDays: number,
  sizeMib = 1,
): SavedVoiceRecording => ({
  id,
  status,
  startedAt: NOW - ageDays * DAY,
  durationMs: 1_000,
  sizeBytes: sizeMib * MIB,
  transcript: null,
});

it("keeps audio without a transcript far longer, and never expires one still recording", () => {
  expect(
    expiredVoiceRecordings(
      [
        recording("transcribed-6d", "transcribed", 6),
        recording("transcribed-8d", "transcribed", 8),
        recording("discarded-8d", "discarded", 8),
        recording("failed-8d", "failed", 8),
        recording("failed-31d", "failed", 31),
        recording("recording-31d", "recording", 31),
      ],
      NOW,
    ),
  ).toEqual(["transcribed-8d", "discarded-8d", "failed-31d"]);
});

it("frees space from transcribed audio first and spares a recent failure even over the limit", () => {
  expect(
    expiredVoiceRecordings(
      [
        recording("failed-1d", "failed", 1, 900),
        recording("failed-10d", "failed", 10, 100),
        recording("transcribed-1d", "transcribed", 1, 100),
        recording("transcribed-2d", "transcribed", 2, 100),
      ],
      NOW,
    ),
  ).toEqual(["transcribed-2d", "transcribed-1d"]);
  expect(expiredVoiceRecordings([recording("failed-1d", "failed", 1, 2_000)], NOW)).toEqual([]);
});
