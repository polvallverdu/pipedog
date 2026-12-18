// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_stt.py

/**
 * Deepgram STT service tests against a local stand-in for Deepgram's WebSocket API.
 *
 * Porting notes:
 * - The `websockets` server is a `Bun.serve` websocket server. `process_request`
 *   (recording the handshake request, or refusing it) is `fetch()` before the upgrade.
 * - `patch("pipecat.services.websocket_service.websocket_connect", fake)` is the
 *   service's `webSocketFactory` option, which `websocketConnect` calls to open the socket.
 * - `monkeypatch.setattr("pipecat.services.stt_service.time", clock)` is `mock.module()`
 *   on `@pipedog/asyncio` (where `monotonic` comes from), restored after each test.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import * as asyncioModule from "@pipedog/asyncio";
import { Event, sleep, timeout } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  MetricsFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import {
  type BaseTaskManager,
  getRunningLoop,
  TaskManager,
} from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { extractDeepgramProbability } from "../../whisper/src/utils.ts";
import { DeepgramSTTService, USER_AGENT } from "../src/stt.ts";

// Snapshot taken before any test mocks the module: mock.module also changes the namespace object.
const originalAsyncioModule = { ...asyncioModule };

afterEach(() => {
  mock.module("@pipedog/asyncio", () => originalAsyncioModule);
});

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

/** Records the frames that reach it, in either direction, and passes them on. */
class Capture extends FrameProcessor {
  frames: Frame[] = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    await this.pushFrame(frame, direction);
  }

  of<T extends Frame>(...types: (abstract new (...args: any[]) => T)[]): T[] {
    return this.frames.filter((f): f is T => types.some((t) => f instanceof t));
  }

  async waitFor<T extends Frame>(cls: abstract new (...args: any[]) => T, count = 1): Promise<T[]> {
    await eventually(() => this.of(cls).length >= count);
    return this.of(cls);
  }
}

/** Wait until the condition holds. */
async function eventually(condition: () => unknown, timeoutSeconds = 2.0): Promise<void> {
  await timeout(timeoutSeconds, async () => {
    while (!condition()) {
      await sleep(0.005);
    }
  });
}

/**
 * Set the service up between two captures and start it.
 *
 * Calls `body` with the capture before the service, which receives the frames it pushes
 * upstream, and the one after it, which receives those it pushes downstream.
 */
async function started(
  service: FrameProcessor,
  setupOptions: Partial<FrameProcessorSetupOptions>,
  body: (upstream: Capture, downstream: Capture) => Promise<void>,
): Promise<{ upstream: Capture; downstream: Capture }> {
  const manager = new TaskManager({ loop: getRunningLoop() });
  const setup = frameProcessorSetup(manager, setupOptions);
  const upstream = new Capture();
  const downstream = new Capture();
  upstream.link(service);
  service.link(downstream);
  const processors = [upstream, service, downstream];
  try {
    for (const processor of processors) {
      await processor.setup(setup);
    }
    await upstream.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await downstream.waitFor(StartFrame);
    await body(upstream, downstream);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
  return { upstream, downstream };
}

async function send(service: FrameProcessor, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

function audio(seconds = 0.01, userId = ""): UserAudioRawFrame {
  const samples = Math.trunc(16000 * seconds);
  const bytes = new Uint8Array(samples * 2);
  for (let i = 0; i < samples; i++) bytes[i * 2] = 1;
  return new UserAudioRawFrame({ audio: bytes, sampleRate: 16000, numChannels: 1, userId });
}

/** Collect log messages emitted while the sink is installed. */
function capturedLogs(): { value: () => string; remove: () => void } {
  const messages: string[] = [];
  const remove = logger.addSink((record) => {
    messages.push(record.message);
  });
  return { value: () => messages.join("\n"), remove };
}

async function withCapturedLogs<T>(
  body: (logs: { value: () => string }) => Promise<T>,
): Promise<T> {
  const logs = capturedLogs();
  try {
    return await body(logs);
  } finally {
    logs.remove();
  }
}

type Message = Record<string, any>;

/**
 * A local stand-in for Deepgram's `/v1/listen` WebSocket API.
 *
 * Records each connection's request and what the service sends on it, and
 * sends the service the messages the test gives it.
 */
class FakeDeepgram {
  url = "";
  paths: string[] = [];
  headers: Headers[] = [];
  connections: any[] = [];
  control: Message[] = [];
  audioChunks = 0;
  #server: ReturnType<typeof Bun.serve> | null = null;

  /** Each connection's query parameters. */
  get queries(): Record<string, string>[] {
    return this.paths.map((path) => Object.fromEntries(new URL(path, "http://x").searchParams));
  }

  async serving<T>(body: (server: FakeDeepgram) => Promise<T>): Promise<T> {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => {
        const url = new URL(req.url);
        this.paths.push(url.pathname + url.search);
        this.headers.push(req.headers);
        if (server.upgrade(req)) return undefined;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.connections.push(ws);
        },
        message: async (ws, message) => {
          if (typeof message !== "string") {
            this.audioChunks += 1;
            await this.onAudio(ws);
            return;
          }
          const data = JSON.parse(message);
          this.control.push(data);
          await this.onControl(ws, data);
        },
      },
    });
    this.url = `ws://127.0.0.1:${this.#server.port}`;
    try {
      return await body(this);
    } finally {
      await this.#server.stop(true);
    }
  }

  /** Called for each audio chunk the service sends. */
  async onAudio(_websocket: any): Promise<void> {}

  /** Called for each control message the service sends. */
  async onControl(_websocket: any, _data: Message): Promise<void> {}

  /** Send a message to the service on its latest connection. */
  async send(message: Message): Promise<void> {
    await eventually(() => this.connections.length > 0);
    this.connections[this.connections.length - 1].send(JSON.stringify(message));
  }

  hasControl(message: Message): boolean {
    return this.control.some((c) => JSON.stringify(c) === JSON.stringify(message));
  }
}

function service(server: FakeDeepgram, kwargs: Record<string, any> = {}): DeepgramSTTService {
  return new DeepgramSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    baseUrl: server.url,
    ...kwargs,
  });
}

/** Run a service with `baseUrl` and return the URL it connects to, without the query. */
async function connectedUrl(baseUrl: string): Promise<string> {
  const uris: string[] = [];

  const refuse = async (uri: string): Promise<never> => {
    uris.push(uri);
    const e = new Error("nothing is listening");
    e.name = "ConnectionRefusedError";
    throw e;
  };

  const stt = new DeepgramSTTService({
    apiKey: "k",
    sampleRate: 16000,
    baseUrl,
    webSocketFactory: refuse,
  });
  await runTest(stt, { framesToSend: [], expectedUpFrames: null });
  return uris[0]!.split("?")[0]!;
}

describe("test_deepgram_stt", () => {
  for (const [baseUrl, expected] of [
    ["", "wss://api.deepgram.com/v1/listen"],
    ["wss://mydeepgram.com", "wss://mydeepgram.com/v1/listen"],
    ["https://mydeepgram.com", "wss://mydeepgram.com/v1/listen"],
    ["ws://mydeepgram.com", "ws://mydeepgram.com/v1/listen"],
    ["http://mydeepgram.com", "ws://mydeepgram.com/v1/listen"],
    ["mydeepgram.com", "wss://mydeepgram.com/v1/listen"],
    ["http://localhost:8080/", "ws://localhost:8080/v1/listen"],
    ["https://proxy.example.com/deepgram", "wss://proxy.example.com/deepgram/v1/listen"],
  ] as const) {
    test(`test_connects_to_listen_under_the_base_url[${baseUrl}-${expected}]`, async () => {
      expect(await connectedUrl(baseUrl)).toBe(expected);
    });
  }

  test("test_base_url_with_an_unknown_scheme_warns_and_uses_wss", async () => {
    await withCapturedLogs(async (logs) => {
      const url = await connectedUrl("ftp://mydeepgram.com");

      expect(url).toBe("wss://mydeepgram.com/v1/listen");
      expect(logs.value()).toContain("Unrecognized scheme");
    });
  });

  test("test_connects_with_the_settings_as_query_parameters", async () => {
    const server = new FakeDeepgram();
    await server.serving(async () => {
      const stt = service(server, {
        tag: "billing",
        mipOptOut: true,
        addons: { vad_events: true },
        settings: new DeepgramSTTService.Settings({
          keyterm: ["Pipecat", "Deepgram"],
          endpointing: false,
          utteranceEndMs: 1000,
          extra: { filler_words: true },
        }),
      });
      await runTest(stt, { framesToSend: [] });
    });

    const params = [...new URL(server.paths[0]!, "http://x").searchParams.entries()];
    const count = (k: string, v: string) =>
      params.filter(([pk, pv]) => pk === k && pv === v).length;
    expect(count("keyterm", "Pipecat")).toBe(1);
    expect(count("keyterm", "Deepgram")).toBe(1);
    const query = Object.fromEntries(params);
    expect(query.model).toBe("nova-3-general");
    expect(query.language).toBe("en");
    expect(query.endpointing).toBe("false");
    expect(query.utterance_end_ms).toBe("1000");
    expect(query.interim_results).toBe("true");
    expect(query.encoding).toBe("linear16");
    expect(query.channels).toBe("1");
    expect(query.multichannel).toBe("false");
    expect(query.sample_rate).toBe("16000");
    expect(query.tag).toBe("billing");
    expect(query.mip_opt_out).toBe("true");
    expect(query.filler_words).toBe("true");
    expect(query.vad_events).toBe("true");
    // None leaves a setting out.
    expect("keywords" in query).toBe(false);
    expect("redact" in query).toBe(false);
  });

  test("test_run_stt_skips_send_when_not_connected", async () => {
    const stt = new DeepgramSTTService({ apiKey: "k" });

    for await (const frame of stt.runStt(new Uint8Array(160))) {
      expect(frame).toBeNull();
    }
  });

  test("test_a_failed_audio_send_is_logged_not_raised", async () => {
    /** An open connection whose sends fail. */
    class SocketThatCannotSend extends EventTarget {
      readyState = 1;
      bufferedAmount = 0;
      url = "ws://socket.test";

      send(_message: unknown): void {
        const e = new Error("websocket closed");
        e.name = "ConnectionError";
        throw e;
      }

      close(): void {
        this.readyState = 3;
        this.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "" }));
      }
    }

    const connect = async () => new SocketThatCannotSend() as unknown as WebSocket;

    await withCapturedLogs(async (logs) => {
      const stt = new DeepgramSTTService({
        apiKey: "k",
        sampleRate: 16000,
        webSocketFactory: connect,
      });
      await runTest(stt, { framesToSend: [audio()], expectedUpFrames: null });

      expect(logs.value()).toContain("send failed");
    });
  });

  test("test_an_idle_connection_gets_deepgram_keepalive_messages", async () => {
    // Each reading of the keepalive clock is 10 s after the one before, so the
    // connection is idle at the first check.
    let ticks = -10;
    mock.module("@pipedog/asyncio", () => ({
      ...originalAsyncioModule,
      monotonic: () => {
        ticks += 10;
        return ticks;
      },
    }));

    const server = new FakeDeepgram();
    await server.serving(async () => {
      await started(service(server), {}, async () => {
        await eventually(() => server.hasControl({ type: "KeepAlive" }), 3);
      });
    });

    // The KeepAlive message takes the place of silent audio, which would be billed.
    expect(server.audioChunks).toBe(0);
  });

  /** Transcribes the fifth audio chunk, and answers a Finalize with the rest. */
  class TranscribingDeepgram extends FakeDeepgram {
    override async onAudio(websocket: any): Promise<void> {
      if (this.audioChunks === 5) {
        websocket.send(JSON.stringify(resultsMessage("hello", true)));
      }
    }

    override async onControl(websocket: any, data: Message): Promise<void> {
      if (data.type === "Finalize") {
        websocket.send(JSON.stringify(resultsMessage("world", true, null, true)));
      }
    }
  }

  test("test_transcribes_against_a_deepgram_websocket", async () => {
    const frames: Frame[] = [];
    for (let i = 0; i < 10; i++) {
      frames.push(
        new InputAudioRawFrame({
          audio: new Uint8Array(640),
          sampleRate: 16000,
          numChannels: 1,
        }),
      );
      frames.push(new SleepFrame({ sleep: 0.02 }));
    }
    frames.push(new VADUserStoppedSpeakingFrame());
    frames.push(new SleepFrame({ sleep: 0.2 }));

    const server = new TranscribingDeepgram();
    let down: Frame[] = [];
    await server.serving(async () => {
      const stt = new DeepgramSTTService({ apiKey: "test-key", baseUrl: server.url });
      [down] = await runTest(stt, { framesToSend: frames });
      await sleep(0.1);
    });

    const path = new URL(server.paths[0]!, "http://x");
    expect(path.pathname).toBe("/v1/listen");
    expect(path.searchParams.get("model")).toBe("nova-3-general");
    expect(server.headers[0]!.get("Authorization")).toBe("Token test-key");
    expect(server.headers[0]!.get("User-Agent")).toBe(USER_AGENT);
    expect(server.audioChunks).toBeGreaterThanOrEqual(5);
    expect(server.hasControl({ type: "Finalize" })).toBe(true);
    expect(server.hasControl({ type: "CloseStream" })).toBe(true);

    const transcripts = down.filter(
      (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
    );
    expect(transcripts.map((f) => [f.text, f.finalized])).toEqual([
      ["hello", false],
      ["world", true],
    ]);
    expect((transcripts[0]!.result as any).metadata.request_id).toBe("req-123");
    expect(extractDeepgramProbability(transcripts[0]!)).toBe(0.99);
  });

  test("test_extract_deepgram_probability_averages_words_without_alternative_confidence", () => {
    const result = resultsMessage("hi there", true, [word("hi", 0), word("there", 0)]);
    delete result.channel.alternatives[0].confidence;
    result.channel.alternatives[0].words[1].confidence = 0.5;
    const frame = new TranscriptionFrame({
      text: "hi there",
      userId: "user",
      timestamp: "now",
      result,
    });

    expect(extractDeepgramProbability(frame)).toBeCloseTo(0.7, 6);
    expect(
      extractDeepgramProbability(
        new TranscriptionFrame({ text: "x", userId: "user", timestamp: "now" }),
      ),
    ).toBeNull();
  });

  test("test_gives_up_and_becomes_unusable_when_deepgram_keeps_refusing", async () => {
    // Giving up reaches the pipeline as a permanent error, so a ServiceSwitcher can fail over.
    let handshakes = 0;

    const frames: Frame[] = [];
    for (let i = 0; i < 25; i++) {
      frames.push(
        new InputAudioRawFrame({
          audio: new Uint8Array(640),
          sampleRate: 16000,
          numChannels: 1,
        }),
      );
      frames.push(new SleepFrame({ sleep: 0.02 }));
    }

    const s = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        handshakes += 1;
        return new Response("unavailable\n", { status: 503 });
      },
      websocket: { message() {} },
    });
    let stt: DeepgramSTTService;
    let up: Frame[] = [];
    try {
      stt = new DeepgramSTTService({
        apiKey: "test-key",
        baseUrl: `ws://127.0.0.1:${s.port}`,
        reconnectBackoffMinWait: 0.01,
        reconnectBackoffMaxWait: 0.01,
      });
      [, up] = await runTest(stt, { framesToSend: frames, expectedUpFrames: null });
    } finally {
      await s.stop(true);
    }

    expect(handshakes).toBe(4);
    expect((stt as any).isUsable).toBe(false);
    expect(up.some((f) => f instanceof ErrorFrame && f.error.includes("4 times in a row"))).toBe(
      true,
    );
  });

  function resultsMessage(
    transcript: string,
    isFinal: boolean,
    words: Message[] | null = null,
    fromFinalize = false,
  ): Message {
    return {
      type: "Results",
      from_finalize: fromFinalize,
      channel_index: [0, 1],
      duration: 1.2,
      start: 0.0,
      is_final: isFinal,
      speech_final: isFinal,
      channel: {
        alternatives: [{ transcript, confidence: 0.99, words: words ?? [] }],
      },
      metadata: {
        request_id: "req-123",
        model_info: { name: "n", version: "v", arch: "a" },
        model_uuid: "u",
      },
    };
  }

  test("test_final_transcript_emits_usage_before_transcription_frame", async () => {
    const server = new FakeDeepgram();
    let downstream!: Capture;
    await server.serving(async () => {
      const stt = service(server);
      ({ downstream } = await started(stt, { enableUsageMetrics: true }, async (_, down) => {
        await send(stt, audio(1.25));
        // Interim results don't emit usage.
        await server.send(resultsMessage("hello", false));
        // A final transcript emits usage before the TranscriptionFrame so
        // tracing can attach it to the span the frame closes.
        await server.send(resultsMessage("hello world", true));
        // The usage was reported, so the next final has none to report.
        await server.send(resultsMessage("again", true));
        await down.waitFor(TranscriptionFrame, 2);
      }));
    });

    const frames = downstream.of(InterimTranscriptionFrame, MetricsFrame, TranscriptionFrame);
    expect(frames.map((f) => f.constructor)).toEqual([
      InterimTranscriptionFrame,
      MetricsFrame,
      TranscriptionFrame,
      TranscriptionFrame,
    ]);
    const data = (frames[1] as MetricsFrame).data[0];
    expect(data).toBeInstanceOf(STTUsageMetricsData);
    expect((data as STTUsageMetricsData).value.audioSeconds).toBe(1.25);
  });

  function word(w: string, speaker: number, punctuated: string | null = null): Message {
    return {
      word: w,
      punctuated_word: punctuated || w,
      start: 0.0,
      end: 0.1,
      confidence: 0.9,
      speaker,
    };
  }

  test("test_diarized_final_result_emits_one_frame_per_speaker_run", async () => {
    const server = new FakeDeepgram();
    let frames: TranscriptionFrame[] = [];
    await server.serving(async () => {
      const stt = service(server, {
        settings: new DeepgramSTTService.Settings({
          diarize: true,
          speakerFormat: "{speaker}: {text}",
        }),
      });
      await started(stt, {}, async (_, downstream) => {
        await send(stt, audio(0.01, "session-user"));
        await server.send(
          resultsMessage("Hi there. Hello.", true, [
            word("hi", 0, "Hi"),
            word("there", 0, "there."),
            word("hello", 1, "Hello."),
          ]),
        );
        frames = await downstream.waitFor(TranscriptionFrame, 2);
      });
    });

    expect(frames.map((f) => [f.speaker, f.text])).toEqual([
      [new TranscriptionSpeaker({ label: "0", number: 1 }), "0: Hi there."],
      [new TranscriptionSpeaker({ label: "1", number: 2 }), "1: Hello."],
    ]);
    expect(frames.every((f) => f.userId === "session-user")).toBe(true);
  });

  test("test_empty_finalize_response_finalizes_the_transcript_before_it", async () => {
    // Deepgram's endpointing can send the transcript before it is asked to finalize.
    //
    // The finalize response then has no text. The transcript already pushed
    // cannot be marked finalized any more, so the confirmation is pushed as a
    // frame of its own.
    const server = new FakeDeepgram();
    let downstream!: Capture;
    await server.serving(async () => {
      const stt = service(server);
      ({ downstream } = await started(stt, {}, async (_, down) => {
        await send(stt, audio(0.01, "session-user"));
        await server.send(resultsMessage("Hello there.", true));
        await down.waitFor(TranscriptionFrame);
        // The VAD stop asks Deepgram to finalize.
        await send(stt, new VADUserStoppedSpeakingFrame());
        await eventually(() => server.hasControl({ type: "Finalize" }));
        await server.send(resultsMessage("", true, null, true));
        await down.waitFor(TranscriptionFinalizedFrame);
      }));
    });

    const [transcript, confirmation] = downstream.of(
      TranscriptionFrame,
      TranscriptionFinalizedFrame,
    );
    expect(transcript).toBeInstanceOf(TranscriptionFrame);
    expect([
      (transcript as TranscriptionFrame).text,
      (transcript as TranscriptionFrame).finalized,
    ]).toEqual(["Hello there.", false]);
    expect(confirmation).toBeInstanceOf(TranscriptionFinalizedFrame);
    expect((confirmation as TranscriptionFinalizedFrame).userId).toBe("session-user");
  });

  test("test_finalize_response_with_text_finalizes_its_own_transcript", async () => {
    const server = new FakeDeepgram();
    let downstream!: Capture;
    await server.serving(async () => {
      const stt = service(server);
      ({ downstream } = await started(stt, {}, async (_, down) => {
        await send(stt, new VADUserStoppedSpeakingFrame());
        await eventually(() => server.hasControl({ type: "Finalize" }));
        await server.send(resultsMessage("Hello there.", true, null, true));
        await down.waitFor(TranscriptionFrame);
      }));
    });

    const frames = downstream.of(TranscriptionFrame, TranscriptionFinalizedFrame);
    expect(frames.map((f) => [f.constructor, (f as any).text, (f as any).finalized])).toEqual([
      [TranscriptionFrame, "Hello there.", true],
    ]);
  });

  test("test_empty_finalize_response_nobody_asked_for_finalizes_nothing", async () => {
    // A confirmation that arrives after the user spoke again belongs to no utterance.
    const server = new FakeDeepgram();
    let downstream!: Capture;
    await server.serving(async () => {
      const stt = service(server);
      ({ downstream } = await started(stt, {}, async (_, down) => {
        await server.send(resultsMessage("", true, null, true));
        // A later transcript, so the confirmation has been handled by the time it arrives.
        await server.send(resultsMessage("Later.", true));
        await down.waitFor(TranscriptionFrame);
      }));
    });

    const frames = downstream.of(TranscriptionFrame, TranscriptionFinalizedFrame);
    expect(frames.map((f) => [f.constructor, (f as any).text, (f as any).finalized])).toEqual([
      [TranscriptionFrame, "Later.", false],
    ]);
  });

  test("test_final_result_is_not_split_without_diarization", async () => {
    const server = new FakeDeepgram();
    let frames: TranscriptionFrame[] = [];
    await server.serving(async () => {
      const stt = service(server);
      await started(stt, {}, async (_, downstream) => {
        await server.send(
          resultsMessage("Hi. Hello.", true, [word("hi", 0, "Hi."), word("hello", 1, "Hello.")]),
        );
        frames = await downstream.waitFor(TranscriptionFrame);
      });
    });

    expect(frames.map((f) => [f.speaker, f.text])).toEqual([[null, "Hi. Hello."]]);
  });

  test("test_speaker_format_is_not_sent_to_deepgram", async () => {
    const server = new FakeDeepgram();
    await server.serving(async () => {
      const stt = service(server, {
        settings: new DeepgramSTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
      });
      await runTest(stt, { framesToSend: [] });
    });

    expect(server.queries[0]!.model).toBe("nova-3-general");
    expect("speaker_format" in server.queries[0]!).toBe(false);
  });

  test("test_speaker_format_update_does_not_reconnect", async () => {
    const Settings = DeepgramSTTService.Settings;

    const server = new FakeDeepgram();
    await server.serving(async () => {
      const stt = service(server);
      await started(stt, {}, async () => {
        await send(
          stt,
          new STTUpdateSettingsFrame({
            delta: new Settings({ speakerFormat: "{speaker}: {text}" }),
          }),
        );
        expect((stt as any).settings.speakerFormat).toBe("{speaker}: {text}");

        // A connection setting reconnects, and is the only reconnect.
        await send(stt, new STTUpdateSettingsFrame({ delta: new Settings({ language: "es" }) }));
        await eventually(() => server.paths.length >= 2);
        await sleep(0.1);
      });
    });

    expect(server.queries.length).toBe(2);
    expect(server.queries[1]!.language).toBe("es");
  });
});
