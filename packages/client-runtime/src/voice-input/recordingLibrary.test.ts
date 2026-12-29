import { expect, it } from "vite-plus/test";

import { createRecordingLibrary } from "./recordingLibrary.ts";

/** One device: its storage outlives the library, which an app start creates again. */
function device() {
  const disk = { index: null as string | null, files: new Map<string, number>(), full: false };
  let nextId = 0;
  const start = () =>
    createRecordingLibrary({
      readIndex: async () => disk.index,
      writeIndex: async (json) => {
        if (disk.full) throw new Error("No space left");
        disk.index = json;
      },
      keep: async (source) => {
        if (source.includes("empty")) return null;
        if (disk.full) throw new Error("No space left");
        const file = `kept-${source}`;
        disk.files.set(file, 10);
        return { file, sizeBytes: 10 };
      },
      remove: async (file) => void disk.files.delete(file),
      randomId: () => `id-${++nextId}`,
      now: () => 1_000 + nextId,
    });
  return { disk, start };
}

it("keeps audio the app was recording when it closed, and a failure until its retry succeeds", async () => {
  const { disk, start } = device();
  const before = start();
  await before.start("failed.m4a");
  await before.settle("failed.m4a", { kind: "failed" }, 90_000);
  await before.start("crashed.pcm");
  await before.start("empty.m4a");

  const after = start();
  expect((await after.interrupted()).map(({ source }) => source)).toEqual(["crashed.pcm"]);
  expect(after.getSnapshot()?.map(({ source, status }) => [source, status])).toEqual([
    ["crashed.pcm", "failed"],
    ["failed.m4a", "failed"],
  ]);
  await after.settle("failed.m4a", { kind: "transcribed", transcript: "saved words" }, 0);
  expect(after.getSnapshot()?.[1]).toMatchObject({
    status: "transcribed",
    transcript: "saved words",
    durationMs: 90_000,
  });

  await after.remove(after.getSnapshot()!.map(({ id }) => id));
  await after.settle("failed.m4a", { kind: "transcribed", transcript: "late" }, 0);
  expect(after.getSnapshot()).toEqual([]);
  expect(disk.files.size).toBe(0);
});

it("reports audio it could not save when the disk was full from the start", async () => {
  const { disk, start } = device();
  const library = start();
  await library.interrupted();
  disk.full = true;
  await expect(library.start("long.pcm")).rejects.toThrow("No space");
  // A settle that passed here would tell the recorder its only file is safe to delete.
  await expect(library.settle("long.pcm", { kind: "failed" }, 90_000)).rejects.toThrow("No space");
  expect(library.getSnapshot()?.map(({ source }) => source)).toEqual(["long.pcm"]);
});

it("keeps listing audio it could not copy, and copies it once there is room", async () => {
  const { disk, start } = device();
  const before = start();
  await before.start("long.pcm");
  disk.full = true;
  await expect(before.settle("long.pcm", { kind: "failed" }, 90_000)).rejects.toThrow("No space");
  expect(await start().interrupted()).toEqual([]);
  disk.full = false;
  expect((await start().interrupted()).map(({ file }) => file)).toEqual(["kept-long.pcm"]);
});
