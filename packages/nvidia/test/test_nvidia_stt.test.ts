// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nvidia_stt.py

/**
 * Tests for the NVIDIA STT services against a fake Riva ASR client.
 *
 * Porting notes:
 * - `pytest.importorskip("riva.client")` and the `monkeypatch` of `riva.client.Auth` /
 *   `riva.client.ASRService` -> the fake client is injected through `clientFactory`.
 * - Upstream's fake runs in the service's worker thread (`queue.Queue`, `threading.Event`);
 *   here the stream is an async iterable polled on the event loop.
 * - The `harness` async context manager -> `withHarness(service, riva, options, fn)`.
 * - `pytest.warns(DeprecationWarning, ...)` tests exercise the deprecated
 *   `diarization_max_speakers` setting, which is not ported (see stt.ts).
 * - `riva_factory` stands in for the fixture; services get it as `clientFactory`.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { Event, Queue, sleep, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  InterimTranscriptionFrame,
  MetricsFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { Language } from "@pipedog/core/transcriptions/language";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { concatenateAggregatedText, TextPartForConcatenation } from "@pipedog/core/utils/string";
import {
  getOpenTelemetry,
  type OpenTelemetryModules,
  type OtelApi,
  type OtelTracer,
  registerOpenTelemetry,
} from "@pipedog/core/utils/tracing/setup";
import { TracingContext } from "@pipedog/core/utils/tracing/tracing_context";
import type {
  RivaASRService,
  RivaAuth,
  RivaRecognitionConfig,
  RivaRecognizeResponse,
  RivaStreamingRecognitionConfig,
} from "../src/riva_client.ts";
import { NvidiaSegmentedSTTService, NvidiaSTTService } from "../src/stt.ts";

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

// 10 ms of 16 kHz mono 16-bit audio.
const AUDIO = new Uint8Array(320).map((_, i) => (i % 2 === 0 ? 1 : 0));

function audioFrame(options: { userId?: string } = {}): UserAudioRawFrame {
  return new UserAudioRawFrame({
    audio: AUDIO,
    sampleRate: 16000,
    numChannels: 1,
    ...options,
  });
}

/** One streaming recognition call: its config, its audio and the responses the test sends. */
class FakeStream {
  audioChunks: { readonly closed: boolean; next(): Promise<IteratorResult<Uint8Array>> };
  config: RivaStreamingRecognitionConfig;
  pending: RivaRecognizeResponse[] = [];
  finished = new Event();

  constructor(
    audioChunks: { readonly closed: boolean; next(): Promise<IteratorResult<Uint8Array>> },
    config: RivaStreamingRecognitionConfig,
  ) {
    this.audioChunks = audioChunks;
    this.config = config;
  }

  send(response: RivaRecognizeResponse): void {
    this.pending.push(response);
  }

  // Ends once the service closes its audio.
  async *responses(): AsyncGenerator<RivaRecognizeResponse> {
    try {
      while (!this.audioChunks.closed) {
        const response = this.pending.shift();
        if (response === undefined) {
          await sleep(0.01);
          continue;
        }
        yield response;
      }
    } finally {
      this.finished.set();
    }
  }
}

/** Stands in for `riva.client.ASRService`, recording each client and call. */
class FakeASRService {
  clients = 0;
  streams: FakeStream[] = [];
  opened = new Queue<FakeStream>();
  offlineConfigs: RivaRecognitionConfig[] = [];
  offlineResponse: RivaRecognizeResponse | null = null;

  /** The `clientFactory` handed to the services (`riva.client.ASRService`). */
  create = (_auth: RivaAuth): RivaASRService => {
    this.clients += 1;
    return this as unknown as RivaASRService;
  };

  streamingResponseGenerator(
    audioChunks: AsyncIterable<Uint8Array>,
    streamingConfig: RivaStreamingRecognitionConfig,
  ): AsyncIterable<RivaRecognizeResponse> {
    const stream = new FakeStream(
      audioChunks as unknown as FakeStream["audioChunks"],
      streamingConfig,
    );
    this.streams.push(stream);
    this.opened.putNowait(stream);
    return stream.responses();
  }

  async offlineRecognize(
    _audio: Uint8Array,
    config: RivaRecognitionConfig,
  ): Promise<RivaRecognizeResponse> {
    this.offlineConfigs.push(config);
    return this.offlineResponse as RivaRecognizeResponse;
  }
}

class Capture extends FrameProcessor {
  frames: Frame[] = [];
  changed = new Event();

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    this.changed.set();
    await this.pushFrame(frame, direction);
  }

  get transcriptions(): (TranscriptionFrame | InterimTranscriptionFrame)[] {
    return this.frames.filter(
      (f): f is TranscriptionFrame | InterimTranscriptionFrame =>
        f instanceof TranscriptionFrame || f instanceof InterimTranscriptionFrame,
    );
  }

  async waitForTranscriptions(
    count: number,
  ): Promise<(TranscriptionFrame | InterimTranscriptionFrame)[]> {
    await waitFor(
      (async () => {
        while (this.transcriptions.length < count) {
          this.changed.clear();
          await this.changed.wait();
        }
      })(),
      2,
    );
    return this.transcriptions;
  }
}

class Harness {
  service: NvidiaSTTService | NvidiaSegmentedSTTService;
  riva: FakeASRService;
  capture: Capture;

  constructor(
    service: NvidiaSTTService | NvidiaSegmentedSTTService,
    riva: FakeASRService,
    capture: Capture,
  ) {
    this.service = service;
    this.riva = riva;
    this.capture = capture;
  }

  get stream(): FakeStream {
    return this.riva.streams[this.riva.streams.length - 1] as FakeStream;
  }

  async send(...frames: Frame[]): Promise<void> {
    for (const frame of frames) {
      await this.service.processFrame(frame, FrameDirection.DOWNSTREAM);
    }
  }

  async nextStream(): Promise<FakeStream> {
    return await waitFor(this.riva.opened.get(), 2);
  }

  /** Send a response on the open stream and return the `count` frames it produces. */
  async respond(response: RivaRecognizeResponse, count = 1) {
    const start = this.capture.transcriptions.length;
    this.stream.send(response);
    const frames = await this.capture.waitForTranscriptions(start + count);
    return frames.slice(start);
  }

  /** Speak one segment to a segmented service and return its transcriptions. */
  async transcribeSegment(response: RivaRecognizeResponse, count = 1) {
    this.riva.offlineResponse = response;
    const start = this.capture.transcriptions.length;
    await this.send(
      new VADUserStartedSpeakingFrame({ startSecs: 0, timestamp: 0 }),
      audioFrame({ userId: "session-user" }),
      new VADUserStoppedSpeakingFrame({ stopSecs: 0, timestamp: 0 }),
    );
    const frames = await this.capture.waitForTranscriptions(start + count);
    return frames.slice(start);
  }
}

/** Start `service` against the fake NVIDIA client, with a capture after it. */
async function withHarness(
  service: NvidiaSTTService | NvidiaSegmentedSTTService,
  riva: FakeASRService,
  options: { userAudio?: boolean; tracing?: boolean },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userAudio = options.userAudio ?? true;
  const manager = new TaskManager();
  const setup = frameProcessorSetup(manager, {
    enableUsageMetrics: true,
    enableTracing: options.tracing ?? false,
    ...(options.tracing ? { tracingContext: new TracingContext() } : {}),
  });
  const before = new Capture();
  const after = new Capture();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) {
    await processor.setup(setup);
  }
  const h = new Harness(service, riva, after);
  try {
    await before.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await waitFor(
      (async () => {
        while (!after.frames.some((f) => f instanceof StartFrame)) {
          await sleep(0);
        }
      })(),
      2,
    );
    if (service instanceof NvidiaSTTService) {
      await h.nextStream();
    }
    if (userAudio) {
      await h.send(audioFrame({ userId: "session-user" }));
    }
    await fn(h);
  } finally {
    for (const processor of processors) {
      await processor.cleanup();
    }
    for (const stream of riva.streams) {
      await waitFor(stream.finished.wait(), 2).catch(() => {});
    }
    for (const task of [...manager.currentTasks()]) {
      await manager.cancelTask(task);
    }
  }
}

function makeService(riva: FakeASRService, options: Record<string, unknown> = {}) {
  return new NvidiaSTTService({ apiKey: "test-key", clientFactory: riva.create, ...options });
}

function diarizedService(riva: FakeASRService, settings: Record<string, unknown> = {}) {
  return makeService(riva, {
    settings: new NvidiaSTTService.Settings({ speakerDiarization: true, ...settings }),
  });
}

function segmentedService(riva: FakeASRService, settings: Record<string, unknown>) {
  return new NvidiaSegmentedSTTService({
    apiKey: "test-key",
    clientFactory: riva.create,
    settings: new NvidiaSegmentedSTTService.Settings(settings),
  });
}

interface Word {
  word: string;
  speaker_tag: number;
}

// Riva's `speaker_tag` is a proto3 int: speakers are numbered from 1, and an
// untagged word reads as 0.
function word(text: string, speakerTag = 0): Word {
  return { word: text, speaker_tag: speakerTag };
}

function streamingResponse(
  transcript: string,
  options: { words?: Word[]; isFinal?: boolean } = {},
): RivaRecognizeResponse {
  const alternative = { transcript, words: options.words ?? [] };
  const result = { alternatives: [alternative], is_final: options.isFinal ?? true };
  return { results: [result] };
}

function aggregate(frames: (TranscriptionFrame | InterimTranscriptionFrame)[]): string {
  return concatenateAggregatedText(
    frames.map(
      (frame) =>
        new TextPartForConcatenation({
          text: frame.text,
          includesInterPartSpaces: frame.includesInterFrameSpaces,
        }),
    ),
  );
}

const texts = (frames: { text: string }[]) => frames.map((f) => f.text);

describe("test_nvidia_stt", () => {
  const realAsyncio = { ...asyncio };
  let patched = false;
  afterEach(() => {
    if (patched) {
      mock.module("@pipedog/asyncio", () => realAsyncio);
      patched = false;
    }
  });

  test("test_idle_stream_gets_keepalive_silence", async () => {
    // After 30 s without audio the stream is sent silence, checked every 5 s.
    const clock = { now: 0.0 };
    patched = true;
    mock.module("@pipedog/asyncio", () => ({
      ...realAsyncio,
      monotonic: () => clock.now,
      // Run the 5 s keepalive checks back to back.
      sleep: (delay: number) => realAsyncio.sleep(delay === 5.0 ? 0.01 : delay),
    }));

    const nextChunk = async (stream: FakeStream) =>
      (await waitFor(stream.audioChunks.next(), 2)).value;

    const riva = new FakeASRService();
    await withHarness(makeService(riva), riva, { userAudio: false }, async (h) => {
      clock.now = 29.0;
      await realAsyncio.sleep(0.1);
      await h.send(audioFrame());
      expect(await nextChunk(h.stream)).toEqual(AUDIO);

      clock.now = 59.0;
      // 100 ms of 16 kHz mono 16-bit silence.
      expect(await nextChunk(h.stream)).toEqual(new Uint8Array(3200));
    });
  });

  test("test_update_settings_reconnects_so_the_stream_uses_them", async () => {
    // A settings change must reach the gRPC stream, not just the local config.
    //
    // streamingResponseGenerator() is handed streamingConfig once, when the
    // stream is opened, so rebuilding the config without reconnecting leaves the
    // live stream transcribing with the previous settings and nothing logs.
    const riva = new FakeASRService();
    const service = makeService(riva);
    let stream!: FakeStream;
    await withHarness(service, riva, {}, async (h) => {
      expect(h.stream.config.config.language_code).toBe(Language.EN_US);

      await h.send(
        new STTUpdateSettingsFrame({
          delta: new NvidiaSTTService.Settings({ language: Language.ES }),
        }),
      );
      stream = await h.nextStream();
    });

    expect(service.settings.language).toBe(Language.ES);
    expect(riva.clients).toBe(2);
    expect(stream.config.config.language_code).toBe(Language.ES);
  });

  test("test_update_settings_without_changes_does_not_reconnect", async () => {
    // A no-op delta must not tear down a healthy stream.
    const riva = new FakeASRService();
    await withHarness(makeService(riva), riva, {}, async (h) => {
      await h.send(new STTUpdateSettingsFrame({ delta: new NvidiaSTTService.Settings() }));
    });

    expect(riva.clients).toBe(1);
  });

  test("test_speaker_format_update_does_not_reconnect", async () => {
    // Local speaker text formatting does not restart the NVIDIA stream.
    const riva = new FakeASRService();
    const service = makeService(riva);
    await withHarness(service, riva, {}, async (h) => {
      await h.send(
        new STTUpdateSettingsFrame({
          delta: new NvidiaSTTService.Settings({ speakerFormat: "Speaker {speaker}: {text}" }),
        }),
      );
    });

    expect(service.settings.speakerFormat).toBe("Speaker {speaker}: {text}");
    expect(riva.clients).toBe(1);
  });

  test("test_speaker_format_update_applies_to_next_result", async () => {
    // A speaker format update keeps the stream and labels later results.
    const riva = new FakeASRService();
    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      await h.send(
        new STTUpdateSettingsFrame({
          delta: new NvidiaSTTService.Settings({ speakerFormat: "[{speaker}] {text}" }),
        }),
      );
      frames = await h.respond(streamingResponse("Hello", { words: [word("Hello", 1)] }));
    });

    expect(riva.clients).toBe(1);
    expect((frames[0] as TranscriptionFrame).text).toBe("[1] Hello");
  });

  test("test_speaker_format_with_server_setting_still_reconnects", async () => {
    // A delta mixing local and server settings still reconnects.
    const riva = new FakeASRService();
    let stream!: FakeStream;
    await withHarness(makeService(riva), riva, {}, async (h) => {
      await h.send(
        new STTUpdateSettingsFrame({
          delta: new NvidiaSTTService.Settings({
            speakerFormat: "{speaker}: {text}",
            language: Language.ES,
          }),
        }),
      );
      stream = await h.nextStream();
    });

    expect(stream.config.config.language_code).toBe(Language.ES);
  });

  test("test_max_speakers_reaches_recognition_config", async () => {
    // The configured speaker limit is sent with the diarization config.
    const riva = new FakeASRService();
    let config!: RivaStreamingRecognitionConfig;
    await withHarness(diarizedService(riva, { maxSpeakers: 3 }), riva, {}, async (h) => {
      config = h.stream.config;
    });

    expect(config.config.diarization_config?.max_speaker_count).toBe(3);
  });

  test.skip("test_deprecated_diarization_max_speakers_sets_max_speakers", () => {
    // Deprecated-only: the `diarization_max_speakers` setting is not ported.
  });

  test.skip("test_max_speakers_wins_over_deprecated_diarization_max_speakers", () => {
    // Deprecated-only: the `diarization_max_speakers` setting is not ported.
  });

  test.skip("test_deprecated_diarization_max_speakers_update[NvidiaSTTService]", () => {
    // Deprecated-only: the `diarization_max_speakers` setting is not ported.
  });

  test.skip("test_deprecated_diarization_max_speakers_update[NvidiaSegmentedSTTService]", () => {
    // Deprecated-only: the `diarization_max_speakers` setting is not ported.
  });

  test("test_diarization_does_not_change_word_time_offsets", async () => {
    // Diarization leaves the word time offset setting as configured.
    const riva = new FakeASRService();
    let config!: RivaStreamingRecognitionConfig;
    await withHarness(diarizedService(riva, { wordTimeOffsets: false }), riva, {}, async (h) => {
      config = h.stream.config;
    });

    expect(config.config.enable_word_time_offsets).toBe(false);
    expect(config.config.diarization_config?.enable_speaker_diarization).toBeTruthy();
  });

  test("test_diarization_off_emits_one_unlabelled_frame", async () => {
    // Speaker metadata has no effect unless diarization is enabled.
    const response = streamingResponse("Hi there", { words: [word("Hi", 1), word("there", 2)] });

    const riva = new FakeASRService();
    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(makeService(riva), riva, {}, async (h) => {
      frames = await h.respond(response);
    });

    expect(frames).toHaveLength(1);
    const frame = frames[0] as TranscriptionFrame;
    expect(frame.text).toBe("Hi there");
    expect(frame.userId).toBe("session-user");
    expect(frame.speaker ?? null).toBeNull();
  });

  test("test_tagged_final_result_carries_speaker", async () => {
    // A single-speaker final result carries the speaker tag as its label.
    const response = streamingResponse(" Hello there", {
      words: [word("Hello", 1), word("there", 1)],
    });

    const riva = new FakeASRService();
    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      frames = await h.respond(response);
    });

    expect(frames).toHaveLength(1);
    const frame = frames[0] as TranscriptionFrame;
    expect(frame).toBeInstanceOf(TranscriptionFrame);
    expect(frame.text).toBe("Hello there");
    expect(frame.speaker?.label).toBe("1");
    expect(frame.userId).toBe("session-user");
    expect(frame.result).toBe(response.results[0]);
    expect(frame.finalized).toBeTruthy();
  });

  const interimCases: [string, Word[]][] = [
    ["[]", []],
    ["[Hi/1, there/1, hello/2]", [word("Hi", 1), word("there", 1), word("hello", 2)]],
  ];
  for (const [label, words] of interimCases) {
    test(`test_interim_results_are_not_split_by_speaker[${label}]`, async () => {
      // Interim results are emitted whole, unlabelled, with the session user.
      const riva = new FakeASRService();
      const service = diarizedService(riva, { speakerFormat: "Speaker {speaker}: {text}" });
      const response = streamingResponse(" Hi there hello", { words, isFinal: false });

      let frames: Awaited<ReturnType<Harness["respond"]>> = [];
      await withHarness(service, riva, {}, async (h) => {
        frames = await h.respond(response);
      });

      expect(frames).toHaveLength(1);
      const frame = frames[0] as InterimTranscriptionFrame;
      expect(frame).toBeInstanceOf(InterimTranscriptionFrame);
      expect(frame.text).toBe(" Hi there hello");
      expect(frame.userId).toBe("session-user");
      expect(frame.speaker ?? null).toBeNull();
    });
  }

  test("test_mixed_speakers_emit_contiguous_run_frames", async () => {
    // A mixed-speaker NVIDIA result becomes one frame per contiguous run.
    const response = streamingResponse("Hi there hello again", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2), word("again", 1)],
    });

    const riva = new FakeASRService();
    let frames: TranscriptionFrame[] = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      frames = (await h.respond(response, 3)) as TranscriptionFrame[];
    });

    expect(texts(frames)).toEqual(["Hi there", "hello", "again"]);
    expect(frames.map((f) => f.speaker?.label)).toEqual(["1", "2", "1"]);
    expect(frames.map((f) => f.speaker?.number)).toEqual([1, 2, 1]);
    expect(frames.every((f) => f.userId === "session-user")).toBe(true);
    expect(new Set(frames.map((f) => f.timestamp)).size).toBe(1);
    expect(frames.every((f) => f instanceof TranscriptionFrame)).toBe(true);
    expect(frames.map((f) => f.finalized)).toEqual([false, false, true]);
    expect(frames.some((f) => f.includesInterFrameSpaces)).toBe(false);
    expect(aggregate(frames)).toBe("Hi there hello again");
  });

  test("test_split_result_reports_usage_once_before_its_frames", async () => {
    // Usage metrics see one report per result, not one per run, ahead of the frames.
    const response = streamingResponse("Hi there hello", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2)],
    });

    const riva = new FakeASRService();
    let pushed: string[] = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      await h.respond(response, 2);
      pushed = h.capture.frames
        .filter(
          (f) =>
            f instanceof TranscriptionFrame ||
            (f instanceof MetricsFrame && f.data.some((d) => d instanceof STTUsageMetricsData)),
        )
        .map((f) => (f instanceof MetricsFrame ? "usage" : (f as TranscriptionFrame).text));
    });

    expect(pushed).toEqual(["usage", "Hi there", "hello"]);
  });

  describe("tracing", async () => {
    const OTEL_API = "@opentelemetry/api";
    const OTEL_SDK = "@opentelemetry/sdk-trace-base";
    interface ReadableSpan {
      name: string;
      attributes: Record<string, unknown>;
    }
    interface OtelSdk {
      BasicTracerProvider: new (
        config?: Record<string, unknown>,
      ) => { getTracer(name: string, version?: string): OtelTracer };
      SimpleSpanProcessor: new (exporter: unknown) => unknown;
      InMemorySpanExporter: new () => { getFinishedSpans(): ReadableSpan[] };
    }
    let api: OtelApi | null = null;
    let sdk: OtelSdk | null = null;
    try {
      api = (await import(OTEL_API)) as unknown as OtelApi;
      sdk = (await import(OTEL_SDK)) as unknown as OtelSdk;
    } catch {
      api = null;
      sdk = null;
    }

    // Upstream skips the test unless opentelemetry.sdk is installed.
    test.skipIf(api === null || sdk === null)(
      "test_split_result_is_traced_as_one_span_with_the_full_transcript",
      async () => {
        // Tracing sees one STT span per result, holding every run's text.
        const otelSdk = sdk as OtelSdk;
        const otelApi = api as OtelApi;
        const exporter = new otelSdk.InMemorySpanExporter();
        const processor = new otelSdk.SimpleSpanProcessor(exporter);
        const provider = new otelSdk.BasicTracerProvider({ spanProcessors: [processor] });
        const trace = Object.create(otelApi.trace) as OtelApi["trace"];
        trace.getTracer = (name: string, version?: string) => provider.getTracer(name, version);
        const previous: OpenTelemetryModules | null = getOpenTelemetry();
        registerOpenTelemetry({ api: { ...otelApi, trace, context: otelApi.context } });
        const response = streamingResponse("Hi there hello", {
          words: [word("Hi", 1), word("there", 1), word("hello", 2)],
        });

        try {
          const riva = new FakeASRService();
          await withHarness(diarizedService(riva), riva, { tracing: true }, async (h) => {
            await h.respond(response, 2);
          });
        } finally {
          registerOpenTelemetry(previous);
        }

        const spans = exporter.getFinishedSpans().filter((s) => s.name === "stt");
        expect(spans).toHaveLength(1);
        const span = spans[0] as ReadableSpan;
        expect(span.attributes.transcript).toBe("Hi there hello");
        expect(span.attributes.is_final).toBe(true);
      },
    );
  });

  test("test_each_result_in_a_response_is_split_and_finalized", async () => {
    // Every final result in one response finalizes its own last run.
    const first = streamingResponse("Hi there", { words: [word("Hi", 1), word("there", 2)] });
    const second = streamingResponse("Bye", { words: [word("Bye", 2)] });
    const response: RivaRecognizeResponse = { results: [...first.results, ...second.results] };

    const riva = new FakeASRService();
    let frames: TranscriptionFrame[] = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      frames = (await h.respond(response, 3)) as TranscriptionFrame[];
    });

    expect(texts(frames)).toEqual(["Hi", "there", "Bye"]);
    expect(frames.map((f) => f.finalized)).toEqual([false, true, true]);
    expect(frames[0]?.result).toBe(first.results[0]);
    expect(frames[2]?.result).toBe(second.results[0]);
  });

  test("test_separate_results_keep_joining_spaces", async () => {
    // Split runs and separate results are both joined by the aggregator.
    const split = streamingResponse("Hi there hello", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2)],
    });
    const single = streamingResponse("Again", { words: [word("Again", 2)] });

    const riva = new FakeASRService();
    let frames: (TranscriptionFrame | InterimTranscriptionFrame)[] = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      frames = await h.respond(split, 2);
      frames = [...frames, ...(await h.respond(single))];
    });

    expect(frames.some((f) => f.includesInterFrameSpaces)).toBe(false);
    expect(aggregate(frames)).toBe("Hi there hello Again");
  });

  test("test_consecutive_mixed_speaker_results_keep_result_spacing", async () => {
    // Consecutive split results join cleanly with or without a leading space.
    const first = streamingResponse("Hi there hello", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2)],
    });
    const second = streamingResponse("Hello again friend.", {
      words: [word("Hello", 2), word("again", 2), word("friend", 1)],
    });
    const third = streamingResponse(" Goodnight moon.", {
      words: [word("Goodnight", 1), word("moon", 2)],
    });

    const riva = new FakeASRService();
    let frames: (TranscriptionFrame | InterimTranscriptionFrame)[] = [];
    await withHarness(diarizedService(riva), riva, {}, async (h) => {
      frames = await h.respond(first, 2);
      frames = [...frames, ...(await h.respond(second, 2))];
      frames = [...frames, ...(await h.respond(third, 2))];
    });

    expect(texts(frames)).toEqual([
      "Hi there",
      "hello",
      "Hello again",
      "friend.",
      "Goodnight",
      "moon.",
    ]);
    expect(aggregate(frames)).toBe("Hi there hello Hello again friend. Goodnight moon.");
  });

  const preserveCases: [string, string, Word[], string[], string][] = [
    [
      "Hi, hello!",
      "Hi, hello!",
      [word("Hi", 1), word("hello", 2)],
      ["Hi,", "hello!"],
      "Hi, hello!",
    ],
    ["你好世界", "你好世界", [word("你好", 1), word("世界", 2)], ["你好", "世界"], "你好 世界"],
  ];
  for (const [label, transcript, words, expected, aggregated] of preserveCases) {
    test(`test_speaker_runs_preserve_provider_text[${label}]`, async () => {
      // Splitting speaker runs preserves punctuation and CJK text within each run.
      const riva = new FakeASRService();
      let frames: (TranscriptionFrame | InterimTranscriptionFrame)[] = [];
      await withHarness(diarizedService(riva), riva, {}, async (h) => {
        frames = await h.respond(streamingResponse(transcript, { words }), 2);
      });

      expect(texts(frames)).toEqual(expected);
      expect(aggregate(frames)).toBe(aggregated);
    });
  }

  test("test_speaker_format_labels_speaker_and_strips_whitespace", async () => {
    // Speaker formatting labels the run and strips provider whitespace.
    const riva = new FakeASRService();
    const service = diarizedService(riva, { speakerFormat: "Speaker {speaker}: {text}" });

    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(service, riva, {}, async (h) => {
      frames = await h.respond(streamingResponse(" Hello", { words: [word("Hello", 1)] }));
    });

    expect((frames[0] as TranscriptionFrame).text).toBe("Speaker 1: Hello");
    expect((frames[0] as TranscriptionFrame).speaker?.label).toBe("1");
  });

  test("test_speaker_format_labels_each_run", async () => {
    // Each speaker run gets its own label.
    const riva = new FakeASRService();
    const service = diarizedService(riva, { speakerFormat: "Speaker {speaker}: {text}" });
    const response = streamingResponse("Hi there hello", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2)],
    });

    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(service, riva, {}, async (h) => {
      frames = await h.respond(response, 2);
    });

    expect(texts(frames)).toEqual(["Speaker 1: Hi there", "Speaker 2: hello"]);
  });

  test("test_speaker_format_is_not_applied_to_unsplit_fallback", async () => {
    // A result that can't be split is emitted unlabelled.
    const riva = new FakeASRService();
    const service = diarizedService(riva, { speakerFormat: "Speaker {speaker}: {text}" });
    const response = streamingResponse("No speaker", {
      words: [word("No", 1), word("missing", 2)],
    });

    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(service, riva, {}, async (h) => {
      frames = await h.respond(response);
    });

    expect(texts(frames)).toEqual(["No speaker"]);
    const frame = frames[0] as TranscriptionFrame;
    expect(frame.userId).toBe("session-user");
    expect(frame.speaker ?? null).toBeNull();
  });

  const unsplittableCases: [string, Word[]][] = [
    ["[]", []],
    ["[No/1, missing/2, metadata/1]", [word("No", 1), word("missing", 2), word("metadata", 1)]],
  ];
  for (const [label, words] of unsplittableCases) {
    test(`test_unsplittable_result_falls_back_to_full_transcript[${label}]`, async () => {
      // No word information, or a word not in the transcript, keeps the transcript whole.
      const response = streamingResponse("No speaker metadata", { words });

      const riva = new FakeASRService();
      let frames: Awaited<ReturnType<Harness["respond"]>> = [];
      await withHarness(diarizedService(riva), riva, {}, async (h) => {
        frames = await h.respond(response);
      });

      expect(frames).toHaveLength(1);
      const frame = frames[0] as TranscriptionFrame;
      expect(frame.text).toBe("No speaker metadata");
      expect(frame.userId).toBe("session-user");
      expect(frame.speaker ?? null).toBeNull();
    });
  }

  const untaggedCases: [string, Word[]][] = [
    ["[No, speaker, tags]", [word("No"), word("speaker"), word("tags")]],
    ["[No/1, speaker, tags/2]", [word("No", 1), word("speaker"), word("tags", 2)]],
  ];
  for (const [label, words] of untaggedCases) {
    test(`test_untagged_words_are_not_labelled[${label}]`, async () => {
      // A result with a word the server did not tag (speaker 0) is not split.
      const riva = new FakeASRService();
      const service = diarizedService(riva, { speakerFormat: "Speaker {speaker}: {text}" });

      let frames: Awaited<ReturnType<Harness["respond"]>> = [];
      await withHarness(service, riva, {}, async (h) => {
        frames = await h.respond(streamingResponse("No speaker tags", { words }));
      });

      expect(texts(frames)).toEqual(["No speaker tags"]);
      const frame = frames[0] as TranscriptionFrame;
      expect(frame.userId).toBe("session-user");
      expect(frame.speaker ?? null).toBeNull();
    });
  }

  test("test_deferred_diarization_update_uses_active_stream_config", async () => {
    // A reconnect deferred while the user speaks keeps the open stream's diarization.
    const response = streamingResponse("Hello", { words: [word("Hello", 1)] });

    const riva = new FakeASRService();
    let frames: Awaited<ReturnType<Harness["respond"]>> = [];
    await withHarness(makeService(riva), riva, {}, async (h) => {
      const oldStream = h.stream;
      await h.send(
        new VADUserStartedSpeakingFrame({ startSecs: 0, timestamp: 0 }),
        new STTUpdateSettingsFrame({
          delta: new NvidiaSTTService.Settings({ speakerDiarization: true }),
        }),
      );
      expect(riva.clients).toBe(1);
      expect(oldStream.config.config.diarization_config?.enable_speaker_diarization).toBeFalsy();

      frames = await h.respond(response);
      expect((frames[0] as TranscriptionFrame).speaker ?? null).toBeNull();

      await h.send(new UserStoppedSpeakingFrame());
      const newStream = await h.nextStream();
      expect(newStream.config.config.diarization_config?.enable_speaker_diarization).toBeTruthy();

      frames = await h.respond(response);
    });

    const frame = frames[0] as TranscriptionFrame;
    expect(frame.speaker?.label).toBe("1");
    expect(frame.userId).toBe("session-user");
  });

  test("test_segmented_diarization_reaches_recognition_config", async () => {
    const riva = new FakeASRService();
    const service = segmentedService(riva, { speakerDiarization: true, maxSpeakers: 2 });

    await withHarness(service, riva, {}, async (h) => {
      await h.transcribeSegment(streamingResponse("Hi"));
    });

    const config = riva.offlineConfigs[riva.offlineConfigs.length - 1] as RivaRecognitionConfig;
    expect(config.diarization_config?.enable_speaker_diarization).toBeTruthy();
    expect(config.diarization_config?.max_speaker_count).toBe(2);
  });

  test("test_segmented_diarized_result_yields_one_frame_per_speaker_run", async () => {
    const riva = new FakeASRService();
    const service = segmentedService(riva, {
      speakerDiarization: true,
      speakerFormat: "Speaker {speaker}: {text}",
    });
    const response = streamingResponse("Hi there hello", {
      words: [word("Hi", 1), word("there", 1), word("hello", 2)],
    });

    let frames: TranscriptionFrame[] = [];
    await withHarness(service, riva, {}, async (h) => {
      frames = (await h.transcribeSegment(response, 2)) as TranscriptionFrame[];
    });

    expect(frames.map((f) => [f.speaker, f.text])).toEqual([
      [new TranscriptionSpeaker({ label: "1", number: 1 }), "Speaker 1: Hi there"],
      [new TranscriptionSpeaker({ label: "2", number: 2 }), "Speaker 2: hello"],
    ]);
    expect(frames.every((f) => f.userId === "session-user")).toBe(true);
  });

  test("test_segmented_result_without_words_is_not_split", async () => {
    // A model that returns no words yields each segment whole.
    const riva = new FakeASRService();
    const service = segmentedService(riva, { speakerDiarization: true });
    // loguru sink -> spy on the logger's debug output.
    const { logger } = await import("@pipedog/core/utils/logger");
    const logged: string[] = [];
    const spies = (["debug", "info", "warning", "error"] as const).map((level) => {
      const original = logger[level].bind(logger);
      logger[level] = ((message: unknown, ...rest: unknown[]) => {
        logged.push(String(message));
        return original(message as never, ...(rest as never[]));
      }) as typeof logger.debug;
      return () => {
        logger[level] = original as typeof logger.debug;
      };
    });

    let frames: (TranscriptionFrame | InterimTranscriptionFrame)[] = [];
    try {
      await withHarness(service, riva, {}, async (h) => {
        frames = await h.transcribeSegment(streamingResponse("Hi there"));
      });
    } finally {
      for (const restore of spies) restore();
    }

    expect(frames.map((f) => [f.speaker ?? null, f.text])).toEqual([[null, "Hi there"]]);
    expect(logged.join("\n")).not.toContain("could not split");
  });
});
