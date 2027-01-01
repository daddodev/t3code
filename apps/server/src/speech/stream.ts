import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  SPEECH_STREAM_PATH,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SpeechStreamCommand,
  SPEECH_MAX_OPTIONS_BYTES,
  type SpeechStreamEvent,
} from "@t3tools/contracts/speech";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SpeechService from "./SpeechService.ts";

// A recording client streams audio continuously; behind a proxy a vanished
// client never closes the server side, so silence is the only sign it is gone.
const SPEECH_SOCKET_IDLE_TIMEOUT = "15 seconds";
// A frame left unanswered this many idle periods (five minutes) means the engine is stuck;
// the client gives up after the same time.
const SPEECH_SOCKET_STALLED_PERIODS = 20;

/** The errors behind a failure, outermost first. They carry engine and protocol text, never audio. */
function describeFailure(cause: unknown): string {
  const parts: string[] = [];
  for (let error = cause; error instanceof Error && parts.length < 5; error = error.cause)
    parts.push(`${error.name}: ${error.message}`.slice(0, 300));
  return parts.join(" <- ") || String(cause).slice(0, 300);
}

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechStreamCommand));

/** One socket owns one stream. Audio is processed and acknowledged in arrival order. */
export const runSpeechSocket = Effect.fn("speech.runSocket")(function* (
  socket: Socket.Socket,
  speech: Pick<SpeechService.SpeechService["Service"], "startStream">,
) {
  const scope = yield* Scope.Scope;
  const writer = yield* socket.writer;
  const send = (event: SpeechStreamEvent) => writer.write(JSON.stringify(event));
  let stream: SpeechService.SpeechStream | undefined;
  let ended = false;
  let finished = false;
  // What the engine was asked to do and has not answered, so a trace can name a stalled call.
  let running: { readonly operation: "start" | "feed" | "finish"; readonly since: number } | null =
    null;
  let audioBytes = 0;
  let slowestMs = 0;
  const describeRunning = Effect.gen(function* () {
    if (!running) return {};
    const elapsedMs = (yield* Clock.currentTimeMillis) - running.since;
    return { "speech.operation": running.operation, "speech.operation_ms": elapsedMs };
  });
  // Untraced: it runs for every 100 ms of audio.
  const timed = Effect.fnUntraced(function* <A, E, R>(
    operation: "start" | "feed" | "finish",
    effect: Effect.Effect<A, E, R>,
  ) {
    const since = yield* Clock.currentTimeMillis;
    running = { operation, since };
    const result = yield* effect;
    slowestMs = Math.max(slowestMs, (yield* Clock.currentTimeMillis) - since);
    running = null;
    return result;
  });
  const fail = Effect.fn("speech.failSocket")(function* (message: string, cause?: unknown) {
    if (ended) return;
    ended = true;
    yield* Effect.annotateCurrentSpan({
      "speech.failure": cause === undefined ? message : describeFailure(cause),
      ...(yield* describeRunning),
    });
    yield* send({ type: "error", message });
    yield* writer.write(new Socket.CloseEvent(1008, "Speech stream ended"));
  });
  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return Effect.gen(function* () {
      if (typeof data === "string") {
        if (Buffer.byteLength(data, "utf8") > SPEECH_MAX_OPTIONS_BYTES)
          return yield* fail("Invalid speech stream command.");
        const command = yield* decodeCommand(data);
        if (command.type === "start") {
          if (stream) return yield* fail("Speech stream already started.");
          stream = yield* timed(
            "start",
            speech
              .startStream(command.options, {
                audioEncoding: command.audioEncoding,
                partialText: command.partialText,
              })
              .pipe(Scope.provide(scope)),
          );
          yield* send({ type: "ready" });
          return;
        }
        if (!stream) return yield* fail("Start speech transcription before finishing.");
        const text = yield* timed("finish", stream.finish);
        ended = finished = true;
        yield* send({ type: "finished", text });
        yield* writer.write(new Socket.CloseEvent(1000));
      } else {
        if (data.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES)
          return yield* fail("Speech audio chunk is too large.");
        if (!stream) return yield* fail("Start speech transcription before sending audio.");
        audioBytes += data.byteLength;
        const update = yield* timed("feed", stream.feed(data));
        yield* send({ type: "update", ...update });
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logError("live transcription operation failed", { cause }).pipe(
          Effect.andThen(fail("Live transcription failed.", cause)),
        ),
      ),
    );
  };
  const reader = yield* socket.reader;
  // Silence only counts while every received frame has been answered.
  let unanswered = 0;
  const activity = yield* Queue.sliding<void>(1);
  const idle = Effect.gen(function* () {
    let silentPeriods = 0;
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(SPEECH_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isSome(heard)) silentPeriods = 0;
      else if (unanswered === 0) return "client silent";
      else if (++silentPeriods >= SPEECH_SOCKET_STALLED_PERIODS) return "engine stalled";
    }
  });
  const read = Effect.gen(function* () {
    const pending = yield* Queue.bounded<string | Uint8Array>(2);
    yield* Effect.forever(
      Queue.take(pending).pipe(
        Effect.flatMap(receive),
        Effect.andThen(() => {
          unanswered--;
          return Queue.offer(activity, undefined);
        }),
      ),
    ).pipe(Effect.forkScoped);
    while (true) {
      const frames = yield* reader.pull;
      unanswered += frames.length;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), {
        discard: true,
      });
    }
  });
  const end = yield* Effect.raceFirst(read, idle).pipe(
    Effect.orElseSucceed(() => "socket closed" as const),
  );
  yield* Effect.annotateCurrentSpan({
    "speech.end": end,
    "speech.finished": finished,
    "speech.audio_bytes": audioBytes,
    "speech.slowest_operation_ms": slowestMs,
    ...(yield* describeRunning),
  });
});

export const speechStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const speech = yield* SpeechService.SpeechService;
    return HttpRouter.add(
      "GET",
      SPEECH_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runSpeechSocket(socket, speech).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
