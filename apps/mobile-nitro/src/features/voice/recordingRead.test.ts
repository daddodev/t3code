import { expect, it } from "vite-plus/test";

import { holdsNoAudio } from "./recordingRead.ts";

it("only a missing or empty file counts as no recording", () => {
  expect(holdsNoAudio(new Error("Recording file does not exist"))).toBe(true);
  expect(holdsNoAudio(new Error("Recording is empty"))).toBe(true);
  expect(holdsNoAudio(new Error("java.lang.OutOfMemoryError: Failed to allocate"))).toBe(false);
});
