import * as Schema from "effect/Schema";

import type { VoiceRecordingOutcome } from "./controller.ts";
import { expiredVoiceRecordings } from "./recordings.ts";

const Entry = Schema.Struct({
  id: Schema.String,
  startedAt: Schema.Number,
  durationMs: Schema.Number,
  sizeBytes: Schema.Number,
  status: Schema.Literals(["recording", "failed", "transcribed", "attached", "discarded"]),
  transcript: Schema.NullOr(Schema.String),
  /** Where the recorder wrote it. A retry settles the same recording again. */
  source: Schema.String,
  /** Its name in durable storage, once kept. */
  file: Schema.NullOr(Schema.String),
});
export type LibraryRecording = typeof Entry.Type;

const Index = Schema.fromJsonString(Schema.Array(Entry));
const decodeIndex = Schema.decodeSync(Index);
const encodeIndex = Schema.encodeSync(Index);

/** What a native client supplies: durable files, and a small index beside them. */
export interface RecordingLibraryHost {
  readonly readIndex: () => Promise<string | null>;
  readonly writeIndex: (json: string) => Promise<void>;
  /** Copies the recorder's file to durable storage. Null when it is gone or holds no audio. */
  readonly keep: (
    source: string,
  ) => Promise<{ readonly file: string; readonly sizeBytes: number } | null>;
  readonly remove: (file: string) => Promise<void>;
  readonly randomId: () => string;
  readonly now: () => number;
}

/** Recordings of clients whose microphone writes a file. Web streams into browser storage instead. */
export function createRecordingLibrary(host: RecordingLibraryHost) {
  let entries: ReadonlyArray<LibraryRecording> | null = null;
  const interrupted: LibraryRecording[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const run = <A>(operation: (current: ReadonlyArray<LibraryRecording>) => Promise<A>) => {
    const next = queue.then(async () => operation((entries ??= await load())));
    queue = next.catch(() => undefined);
    return next;
  };
  // Runs before anything records, so whatever still says `recording` was cut short: keep it, then
  // delete expired audio.
  const load = async () => {
    const json = await host.readIndex();
    let saved: ReadonlyArray<LibraryRecording> = [];
    try {
      if (json !== null) saved = decodeIndex(json);
    } catch {}
    const recovered: LibraryRecording[] = [];
    for (const entry of saved) {
      if (entry.status !== "recording") {
        recovered.push(entry);
        continue;
      }
      // A copy that failed, such as on a full disk, is tried again at the next launch.
      const kept = await settled(entry, { kind: "failed" }).catch(() => entry);
      if (!kept) continue;
      recovered.push(kept);
      if (kept !== entry) interrupted.push(kept);
    }
    await drop(recovered, new Set(expiredVoiceRecordings(recovered, host.now())));
    return entries ?? [];
  };
  const save = async (next: ReadonlyArray<LibraryRecording>) => {
    entries = [...next].sort((left, right) => right.startedAt - left.startedAt);
    for (const listener of listeners) listener();
    await host.writeIndex(encodeIndex(entries));
  };
  const drop = async (current: ReadonlyArray<LibraryRecording>, ids: ReadonlySet<string>) => {
    for (const entry of current) {
      if (ids.has(entry.id) && entry.file !== null) await host.remove(entry.file);
    }
    await save(current.filter((entry) => !ids.has(entry.id)));
  };
  const settled = async (
    entry: LibraryRecording,
    outcome: VoiceRecordingOutcome,
  ): Promise<LibraryRecording | null> => {
    const kept = entry.file === null ? await host.keep(entry.source) : {};
    if (kept === null) return null;
    return {
      ...entry,
      ...kept,
      status: outcome.kind,
      transcript: outcome.kind === "transcribed" ? outcome.transcript : entry.transcript,
    };
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      void run(async () => {
        for (const notify of listeners) notify();
      });
      return () => listeners.delete(listener);
    },
    /** Newest first; null until the index is read. */
    getSnapshot: (): ReadonlyArray<LibraryRecording> | null => entries,

    start: (source: string) =>
      run(async (current) => {
        await drop(current, new Set(expiredVoiceRecordings(current, host.now())));
        await save([
          ...(entries ?? []),
          {
            id: host.randomId(),
            startedAt: host.now(),
            durationMs: 0,
            sizeBytes: 0,
            status: "recording",
            transcript: null,
            source,
            file: null,
          },
        ]);
      }),

    settle: (source: string, outcome: VoiceRecordingOutcome, durationMs: number) =>
      run(async (current) => {
        const entry = current.find((candidate) => candidate.source === source);
        // Deleted from the list since: settling a retry must not bring it back.
        if (!entry) return;
        const next = await settled(
          { ...entry, durationMs: entry.durationMs || durationMs },
          outcome,
        );
        const others = current.filter((candidate) => candidate !== entry);
        await save(next ? [...others, next] : others);
      }),

    settleTranscript: (id: string, transcript: string) =>
      run((current) =>
        save(
          current.map((entry) =>
            entry.id === id ? { ...entry, status: "transcribed", transcript } : entry,
          ),
        ),
      ),

    remove: (ids: ReadonlyArray<string>) => run((current) => drop(current, new Set(ids))),

    /** What the app was recording when it last closed. */
    interrupted: () => run(async () => interrupted),
  };
}

export type RecordingLibrary = ReturnType<typeof createRecordingLibrary>;
