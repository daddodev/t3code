import { expect, it, vi } from "vite-plus/test";

import {
  deleteSavedRecordings,
  readSavedRecordingPcm,
  recoverSavedRecordings,
  startSavedRecording,
} from "./savedRecordings";

const second = (value: number) => new Uint8Array(32_000).fill(value);

/** As a reload or a crash leaves it: the tab's locks are gone and nothing settled its recording. */
function closedTab() {
  return vi.spyOn(navigator.locks, "query").mockResolvedValue({ held: [], pending: [] });
}

it("recovers a recording its tab never finished, and leaves one that is still running", async () => {
  const onUnsaved = vi.fn();
  const writer = startSavedRecording(onUnsaved);
  for (let value = 1; value <= 5; value++) writer.append(second(value));
  expect(await recoverSavedRecordings()).toEqual([]);

  const recovered = await vi.waitFor(async () => {
    using _locks = closedTab();
    const [recording] = await recoverSavedRecordings();
    if (!recording) throw new Error("The recording was not saved.");
    return recording;
  });
  expect(recovered.durationMs).toBe(5_000);
  const pcm = await readSavedRecordingPcm(recovered.id);
  expect(pcm.byteLength).toBe(5 * 32_000);
  expect([0, 1, 2, 3, 4].map((index) => pcm[index * 32_000])).toEqual([1, 2, 3, 4, 5]);

  // Deleting it wins over a late write from the page that recorded it.
  await deleteSavedRecordings([recovered.id]);
  await writer.settle({ kind: "transcribed", transcript: "late" });
  expect((await readSavedRecordingPcm(recovered.id)).byteLength).toBe(0);
  expect(onUnsaved).not.toHaveBeenCalled();
});

it("keeps audio through a refused write and stores it with the next one", async () => {
  const onUnsaved = vi.fn();
  const writer = startSavedRecording(onUnsaved);
  using put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  writer.append(second(1));
  await vi.waitFor(() => expect(onUnsaved).toHaveBeenCalledOnce());
  writer.append(second(2));
  await writer.settle({ kind: "failed" });
  const { id } = put.mock.calls.at(0)![0] as { id: string };
  const pcm = await readSavedRecordingPcm(id);
  expect([pcm.byteLength, pcm[0], pcm[32_000]]).toEqual([64_000, 1, 2]);
  await deleteSavedRecordings([id]);
});

it("keeps the outcome of a recording that settles while its audio is still being written", async () => {
  const writer = startSavedRecording(vi.fn());
  let settling: Promise<void> | undefined;
  const put = IDBObjectStore.prototype.put;
  using _put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    settling ??= writer.settle({ kind: "transcribed", transcript: "saved words" });
    return put.apply(this, args);
  });
  writer.append(second(1));
  await vi.waitFor(() => expect(settling).toBeDefined());
  await settling;
  using _locks = closedTab();
  expect(await recoverSavedRecordings()).toEqual([]);
});
