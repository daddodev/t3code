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
  // Strict: a power cut or a hung GPU can end the session as well as a closed tab.
  const transaction = (await openDatabase()).transaction([RECORDINGS, AUDIO], mode, {
    durability: "strict",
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
  void refresh();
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

export async function settleSavedRecording(
  id: string,
  outcome: VoiceRecordingOutcome,
): Promise<void> {
  await transact("readwrite", (recordings) => {
    const request = recordings.get(id);
    request.addEventListener("success", () => {
      const recording = request.result as SavedVoiceRecording | undefined;
      if (recording) recordings.put(settled(recording, outcome));
    });
  });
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
  const { held = [] } = await navigator.locks.query();
  const recordingNow = new Set(held.map((lock) => lock.name));
  const recordings = await readRecordings();
  const interrupted = recordings.filter(
    (recording) => recording.status === "recording" && !recordingNow.has(lockName(recording.id)),
  );
  for (const { id } of interrupted) await settleSavedRecording(id, { kind: "failed" });
  await deleteSavedRecordings(expiredVoiceRecordings(await readRecordings(), Date.now()));
  return interrupted;
}

export type RecordingWriter = {
  /** Appends 16 kHz mono PCM16. The caller must not change `pcm` afterwards. */
  readonly append: (pcm: Uint8Array<ArrayBuffer>) => void;
  /** Writes what remains and how the recording ended. A retry settles it again. */
  readonly settle: (outcome: VoiceRecordingOutcome) => Promise<void>;
};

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
  let pendingBytes = 0;
  let position = 0;
  let reported = false;
  let writes: Promise<void> = locked;

  // Audio that could not be written stays pending, so the next write tries it again.
  const flush = () =>
    (writes = writes.then(async () => {
      const chunks = pending;
      if (chunks.length === 0 && position === 0) return;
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
          const write = () => {
            recordings.put(next);
            if (pcm.byteLength > 0) audio.put(pcm, [next.id, position]);
          };
          if (position === 0) return write();
          // Deleted from the list since: settling a retry must not bring it back.
          const existing = recordings.getKey(next.id);
          existing.addEventListener("success", () => {
            if (existing.result !== undefined) write();
          });
        });
        recording = next;
        position += 1;
      } catch (error) {
        pending = [...chunks, ...pending];
        pendingBytes = pending.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        if (!reported) onUnsaved(error);
        reported = true;
      }
    }));

  return {
    append: (pcm) => {
      pending.push(pcm);
      pendingBytes += pcm.byteLength;
      if (pendingBytes >= FLUSH_BYTES) {
        pendingBytes = 0;
        void flush();
      }
    },
    settle: async (outcome) => {
      recording = settled(recording, outcome);
      await flush();
      released.resolve();
      await refresh();
    },
  };
}
