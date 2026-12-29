import {
  expiredVoiceRecordings,
  type SavedVoiceRecording,
  type VoiceRecordingOutcome,
} from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

import { randomUUID } from "../lib/utils";

/**
 * Every dictation's audio, written to this browser about once a second while it is recorded, so
 * no failure after the microphone can lose it. It never leaves the device from here.
 */
const DATABASE_NAME = "t3code:dictations";
const RECORDINGS = "recordings";
/** 16 kHz mono PCM16, keyed by recording id and position. */
const AUDIO = "audio";
const BYTES_PER_SECOND = 32_000;
const FLUSH_BYTES = BYTES_PER_SECOND;
const MAX_FLUSH_BYTES = 60 * BYTES_PER_SECOND;

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(RECORDINGS, { keyPath: "id" });
      request.result.createObjectStore(AUDIO);
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function transact<A>(
  mode: IDBTransactionMode,
  use: (recordings: IDBObjectStore, audio: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  // Relaxed: the write survives a crashed browser once the system has it. Waiting for a busy disk
  // each second would leave more audio behind in memory than it protects from a power cut.
  const transaction = (await openDatabase()).transaction([RECORDINGS, AUDIO], mode, {
    durability: "relaxed",
  });
  const request = use(transaction.objectStore(RECORDINGS), transaction.objectStore(AUDIO));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request?.result;
}

const audioRange = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

const listeners = new Set<() => void>();
let snapshot: ReadonlyArray<SavedVoiceRecording> | null = null;

async function readRecordings(): Promise<ReadonlyArray<SavedVoiceRecording>> {
  const all = await transact<SavedVoiceRecording[]>("readonly", (recordings) =>
    recordings.getAll(),
  );
  return (all ?? []).toSorted((left, right) => right.startedAt - left.startedAt);
}

async function refresh() {
  if (listeners.size === 0) return;
  snapshot = await readRecordings().catch(() => snapshot ?? []);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Also settles what another tab left behind since this one loaded.
  void recoverSavedRecordings().then(refresh, refresh);
  return () => listeners.delete(listener);
}

/** Newest first; null until the first read. */
export function useSavedRecordings(): ReadonlyArray<SavedVoiceRecording> | null {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export async function readSavedRecordingPcm(id: string): Promise<Uint8Array<ArrayBuffer>> {
  const chunks = await transact<ArrayBuffer[]>("readonly", (_recordings, audio) =>
    audio.getAll(audioRange(id)),
  );
  return new Uint8Array(await new Blob(chunks ?? []).arrayBuffer());
}

export async function deleteSavedRecordings(ids: ReadonlyArray<string>): Promise<void> {
  if (ids.length > 0)
    await transact("readwrite", (recordings, audio) => {
      for (const id of ids) {
        recordings.delete(id);
        audio.delete(audioRange(id));
      }
    });
  await refresh();
}

async function updateRecording(
  id: string,
  update: (recording: SavedVoiceRecording) => SavedVoiceRecording,
): Promise<void> {
  await transact("readwrite", (recordings) => {
    const request = recordings.get(id);
    request.addEventListener("success", () => {
      const recording = request.result as SavedVoiceRecording | undefined;
      if (recording) recordings.put(update(recording));
    });
  });
}

export async function settleSavedRecording(
  id: string,
  outcome: VoiceRecordingOutcome,
): Promise<void> {
  await updateRecording(id, (recording) => settled(recording, outcome));
  await refresh();
}

const settled = (
  recording: SavedVoiceRecording,
  outcome: VoiceRecordingOutcome,
): SavedVoiceRecording => ({
  ...recording,
  status: outcome.kind,
  transcript: outcome.kind === "transcribed" ? outcome.transcript : recording.transcript,
});

/** Held by the tab that is recording, so another tab can tell it from one that crashed. */
const lockName = (id: string) => `t3code:dictation:${id}`;

/**
 * Settles recordings whose tab closed, reloaded or crashed, and deletes expired ones. Returns
 * the interrupted recordings it found.
 */
export async function recoverSavedRecordings(): Promise<ReadonlyArray<SavedVoiceRecording>> {
  // Rows before locks: a recording takes its lock before its first row and keeps it until its last.
  const unfinished = (await readRecordings()).filter(({ status }) => status === "recording");
  const { held = [] } = await navigator.locks.query();
  const recordingNow = new Set(held.map((lock) => lock.name));
  const interrupted = unfinished.filter(({ id }) => !recordingNow.has(lockName(id)));
  for (const { id } of interrupted) {
    await updateRecording(id, (recording) =>
      recording.status === "recording" ? { ...recording, status: "failed" } : recording,
    );
  }
  await deleteSavedRecordings(expiredVoiceRecordings(await readRecordings(), Date.now()));
  return interrupted;
}

export type RecordingWriter = {
  /** Appends 16 kHz mono PCM16. The caller must not change `pcm` afterwards. */
  readonly append: (pcm: Uint8Array<ArrayBuffer>) => void;
  /** Writes the last part second, once capture has stopped. */
  readonly flush: () => void;
  /** Writes what remains and how the recording ended. A retry settles it again. */
  readonly settle: (outcome: VoiceRecordingOutcome) => Promise<void>;
  /** True while the browser's last answer was to refuse this audio. */
  readonly isRefused: () => boolean;
};

let askedToKeep = false;

/** Asks the browser not to evict this audio when the disk runs low. Firefox asks the person. */
async function keepStorage() {
  if (askedToKeep) return;
  askedToKeep = true;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {}
}

/** `onUnsaved` fires once if the browser refuses to store the audio. */
export function startSavedRecording(onUnsaved: (error: unknown) => void): RecordingWriter {
  const released = Promise.withResolvers<void>();
  let recording: SavedVoiceRecording = {
    id: randomUUID(),
    startedAt: Date.now(),
    durationMs: 0,
    sizeBytes: 0,
    status: "recording",
    transcript: null,
  };
  const locked = new Promise<void>((resolve) => {
    navigator.locks
      .request(lockName(recording.id), () => {
        resolve();
        return released.promise;
      })
      .catch(() => resolve());
  });
  let pending: Uint8Array<ArrayBuffer>[] = [];
  /** Bytes since the last attempt, so a full disk is not asked again for every new chunk. */
  let pendingBytes = 0;
  let position = 0;
  let reported = false;
  let refused = false;
  let flushBytes = FLUSH_BYTES;
  let writes: Promise<void> = locked;
  void keepStorage();
  void recoverSavedRecordings().catch(() => []);

  // Audio that could not be written stays pending, so the next write tries it again.
  const flush = () =>
    (writes = writes.then(async () => {
      const chunks = pending;
      // An earlier write already took this audio, or there was none.
      if (chunks.length === 0 && (position === 0 || recording.status === "recording")) return;
      pending = [];
      pendingBytes = 0;
      try {
        const pcm = await new Blob(chunks).arrayBuffer();
        const sizeBytes = recording.sizeBytes + pcm.byteLength;
        const next = {
          ...recording,
          sizeBytes,
          durationMs: Math.round((sizeBytes / BYTES_PER_SECOND) * 1000),
        };
        await transact("readwrite", (recordings, audio) => {
          const write = (row: SavedVoiceRecording) => {
            recordings.put(row);
            if (pcm.byteLength > 0) audio.put(pcm, [next.id, position]);
          };
          if (position === 0) return write(next);
          const existing = recordings.get(next.id);
          existing.addEventListener("success", () => {
            const row = existing.result as SavedVoiceRecording | undefined;
            // Deleted from the list since: settling a retry must not bring it back.
            if (!row) return;
            // Transcribed from the list since: a retry that failed must not take that away.
            const { status, transcript } = row;
            write(
              status === "transcribed" && next.status === "failed"
                ? { ...next, status, transcript }
                : next,
            );
          });
        });
        // Only the size: the recording may have settled while this was being written.
        recording = { ...recording, sizeBytes, durationMs: next.durationMs };
        position += 1;
        refused = false;
        flushBytes = FLUSH_BYTES;
      } catch (error) {
        flushBytes = Math.min(flushBytes * 2, MAX_FLUSH_BYTES);
        pending = [...chunks, ...pending];
        refused = true;
        if (!reported) onUnsaved(error);
        reported = true;
      }
    }));

  return {
    append: (pcm) => {
      pending.push(pcm);
      pendingBytes += pcm.byteLength;
      if (pendingBytes >= flushBytes) {
        pendingBytes = 0;
        void flush();
      }
    },
    flush: () => void flush(),
    isRefused: () => refused,
    settle: async (outcome) => {
      recording = settled(recording, outcome);
      await flush();
      released.resolve();
      await refresh();
    },
  };
}
