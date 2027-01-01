import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentSpeechStatus,
  type SpeechStreamEvent,
} from "@t3tools/contracts/speech";
import { decodeSpeechPcmRequest, encodeSpeechPcm16 } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { createBrowserVoiceInputPlatform } from "./browserVoiceInput";

vi.mock("../connection/runtime", async () => {
  const [{ Atom }, { layerRemoteHttpClient }] = await Promise.all([
    import("effect/reactivity"),
    import("@t3tools/client-runtime/rpc"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
    ),
  };
});

const realFetch = globalThis.fetch;

function capture() {
  let receive: ((event: { data: Float32Array | "stopped" }) => void) | undefined;
  const stopTrack = vi.fn();
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const media = {
    getTracks: () => [{ stop: stopTrack, addEventListener() {} }],
  } as unknown as MediaStream;
  const getUserMedia = resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(media),
  );
  return {
    feed: (data: Float32Array) => receive?.({ data }),
    stopTrack,
    media,
    getUserMedia,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("remote-transcription"),
  label: "Remote transcription",
  connectionId: "remote",
});
const prepared = {
  environmentId: target.environmentId,
  label: target.label,
  target,
  httpBaseUrl: "https://transcription.example.test",
  socketUrl: "wss://transcription.example.test/ws",
  httpAuthorization: { _tag: "Bearer" as const, token: "audio-grant" },
};
const status = {
  supported: true,
  state: "ready",
  modelId: "native-streaming",
  model: "Native streaming",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsTranslation: true,
  languages: ["en", "fr"],
  supportsLanguageDetection: false,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
} satisfies EnvironmentSpeechStatus;

it("retains all PCM until stop, retries batch audio, and captures preferences before status resolves", async () => {
  using microphone = capture();
  let streaming = false;
  let options = { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" };
  const requests: Array<{ pcm: Uint8Array; options: typeof options }> = [];
  let resolveStatus!: (response: Response) => void;
  const pendingStatus = new Promise<Response>((resolve) => {
    resolveStatus = resolve;
  });
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${prepared.httpBaseUrl}/api/voice/status`)
      return (await pendingStatus).clone();
    if (request.url === `${prepared.httpBaseUrl}/api/voice/transcribe`) {
      expect(request.headers.get("authorization")).toBe("Bearer audio-grant");
      requests.push(decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer())));
      return requests.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({ text: "bonjour" });
    }
    return fetch(input, init);
  });
  const onError = vi.fn();
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => streaming,
    getTranscriptionOptions: () => options,
    getMicrophoneId: () => "",
    onLevel() {},
    onText() {},
    onError,
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    readDraft: () => ({
      ownerKey: "draft",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 0,
    }),
    commitDraft,
    onStateChange() {},
  });
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  const start = controller.start();
  await vi.waitFor(() => expect(_network).toHaveBeenCalled());
  streaming = true;
  options = { ...options, speechLanguage: "en" };
  await start;
  expect(controller.currentState.phase).toBe("recording");
  microphone.feed(new Float32Array([0.1, 0.2]));
  microphone.feed(new Float32Array([0.3]));
  expect(requests).toHaveLength(0);
  const stop = controller.stop();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledOnce());
  resolveStatus(Response.json(status));
  await stop;
  expect(controller.currentState.phase).toBe("error");
  expect(platform.recorder.uri).not.toBeNull();
  await controller.start();
  expect(controller.currentState.phase).toBe("idle");
  expect(commitDraft).toHaveBeenCalledExactlyOnceWith(
    "bonjour",
    { start: 7, end: 7 },
    expect.any(Function),
  );
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    const samples = [...new Float32Array(request.pcm.slice().buffer)];
    expect(samples.map((sample) => Number(sample.toFixed(3)))).toEqual([0.1, 0.2, 0.3]);
  }
  // A retry follows the settings of the moment, so changing the language can rescue it.
  expect(requests.map((request) => request.options.speechLanguage)).toEqual(["fr", "en"]);
  expect(platform.recorder.uri).toBeNull();
  expect(microphone.stopTrack).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
  streaming = false;
  await controller.start();
  microphone.feed(new Float32Array([0.4]));
  controller.cancel();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledTimes(2));
  expect(requests).toHaveLength(2);
  expect(platform.recorder.uri).toBeNull();
});

it("streams the opening audio in order when the destination becomes ready during capture", async () => {
  using microphone = capture();
  const feed = vi.fn();
  const finish = vi.fn(async () => "hello");
  const ready = Promise.withResolvers<void>();
  const platform = createBrowserPcmCapture(
    {
      getMicrophoneId: () => "",
      onLevel() {},
      onError() {},
    },
    async () => {
      await ready.promise;
      return { locale: "en", streaming: { feed, finish }, transcribe: async () => "" };
    },
  );
  const abort = new AbortController();
  using _abort = {
    [Symbol.dispose]: () => {
      abort.abort();
      platform.cancelRecording();
    },
  };
  const transcription = await platform.transcriber.prepare({ signal: abort.signal });
  await platform.recorder.prepareToRecordAsync(abort.signal);
  platform.recorder.record();
  const opening = new Float32Array([0.1]);
  const continuing = new Float32Array([0.2]);
  microphone.feed(opening);
  expect(feed).not.toHaveBeenCalled();
  ready.resolve();
  const pcm16 = (pcm: Float32Array) => ({ s16le: encodeSpeechPcm16(pcm) });
  await vi.waitFor(() => expect(feed).toHaveBeenCalledExactlyOnceWith(pcm16(opening)));
  microphone.feed(continuing);
  await platform.recorder.stop();
  expect(feed.mock.calls).toEqual([[pcm16(opening)], [pcm16(continuing)]]);
  await expect(transcription.streaming?.finish({ signal: abort.signal })).resolves.toBe("hello");
});

const PCM16_BYTES_PER_SECOND = 32_000;

it.each([
  { failure: "the socket closes in minute 20" },
  { failure: "the engine never answers Stop" },
])("transcribes all of a 25-minute recording when $failure", async ({ failure }) => {
  using microphone = capture();
  const sockets: EventTarget[] = [];
  let stopAsked = false;
  using _socket = stubGlobal(
    "WebSocket",
    class extends EventTarget {
      readonly breaks = sockets.push(this) === 1;
      bytes = 0;
      revision = 0;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(data: string | Uint8Array) {
        if (typeof data !== "string") {
          this.bytes += data.byteLength;
          if (
            this.breaks &&
            failure.startsWith("the socket") &&
            this.bytes > 20 * 60 * PCM16_BYTES_PER_SECOND
          )
            return this.close();
          return this.reply({ type: "update", revision: ++this.revision, text: null });
        }
        if (JSON.parse(data).type === "start") return this.reply({ type: "ready" });
        stopAsked = true;
        if (!this.breaks)
          this.reply({
            type: "finished",
            text: `${this.bytes / PCM16_BYTES_PER_SECOND} seconds`,
          });
      }
      close() {
        this.dispatchEvent(new Event("close"));
      }
      private reply(event: SpeechStreamEvent) {
        const message = new MessageEvent("message", { data: JSON.stringify(event) });
        queueMicrotask(() => this.dispatchEvent(message));
      }
    },
  );
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const { url } = new Request(input, init);
    if (url.endsWith("/api/voice/status"))
      return Response.json({
        ...status,
        supportsStreaming: false,
        supportsStreamPcm16: true,
      });
    if (url.includes("/api/auth/websocket-ticket/"))
      return Response.json({ ticket: "stream-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
    return realFetch(input, init);
  });
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => true,
    getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    getMicrophoneId: () => "",
    onLevel() {},
    onText() {},
    onError() {},
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    onRecordingOutcome: (_uri, outcome) => platform.settleRecording(outcome),
    readDraft: () => ({ ownerKey: "draft", text: "", selection: { start: 0, end: 0 } }),
    commitDraft,
    onStateChange() {},
  });
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  await controller.start();
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  let stopped: Promise<void>;
  {
    using _clock = fakeTimers();
    for (let minute = 0; minute < 25; minute++) {
      microphone.feed(new Float32Array(60 * 16_000).fill(0.1));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(controller.currentState.phase).toBe("recording");
    stopped = controller.stop();
    if (failure.startsWith("the engine")) {
      await vi.waitFor(() => expect(stopAsked).toBe(true));
      // How long the client waits for a silent engine.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    }
  }
  await stopped;
  expect(commitDraft.mock.calls[0]?.[0]).toBe("1500 seconds");
});

it.each([
  { native: true, enabled: true, buffered: true, live: true },
  { native: true, enabled: false, buffered: true, live: false },
  { native: false, enabled: false, buffered: true, live: true },
  { native: false, enabled: false, buffered: false, live: false },
])(
  "selects the destination model's processing path and streams only once audio flows: %j",
  async ({ native, enabled, buffered, live }) => {
    using microphone = capture();
    const prompt = Promise.withResolvers<MediaStream>();
    microphone.getUserMedia.mockReturnValueOnce(prompt.promise);
    const onStatus = vi.fn();
    const sockets: string[] = [];
    using _socket = stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(url: string) {
          super();
          sockets.push(url);
        }
        close() {}
      },
    );
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/api/voice/status"))
        return Response.json({
          ...status,
          supportsStreaming: native,
          supportsBufferedStreaming: buffered,
        });
      if (request.url.includes("/api/auth/websocket-ticket/"))
        return Response.json({ ticket: "stream-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const abort = new AbortController();
    const platform = createBrowserVoiceInputPlatform({
      prepared,
      hasAudioConsent: () => true,
      getStatusListener: () => onStatus,
      getStreamingEnabled: () => enabled,
      getTranscriptionOptions: () => ({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechTranslateToEnglish: true,
        speechLanguage: "fr",
      }),
      getMicrophoneId: () => "",
      onLevel() {},
      onText() {},
      onError() {},
    });
    using _abort = {
      [Symbol.dispose]: () => {
        abort.abort();
        platform.cancelRecording();
      },
    };
    const transcription = await platform.transcriber.prepare({ signal: abort.signal });
    const preparing = platform.recorder.prepareToRecordAsync(abort.signal);
    await vi.waitFor(() => expect(onStatus).toHaveBeenCalledOnce());
    // An unanswered microphone prompt can outlast the environment's 15 second idle timeout.
    expect(sockets).toEqual([]);
    prompt.resolve(microphone.media);
    await preparing;
    platform.recorder.record();
    await vi.waitFor(() => expect(transcription.locale).toBe(native && enabled ? "fr" : "en"));
    expect(Boolean(transcription.streaming)).toBe(live);
    expect(sockets).toEqual(
      live ? ["wss://transcription.example.test/ws/voice?wsTicket=stream-ticket"] : [],
    );
  },
);
