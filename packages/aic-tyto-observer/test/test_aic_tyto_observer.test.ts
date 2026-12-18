// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aic_tyto_observer.py
//
// PORTING NOTES:
// - The aic_sdk mocks (tests/aic_mocks.py: MockAnalysisResult, MockAnalyzer, MockCollector,
//   MockModel) are inlined below. The SDK binding is passed with the `sdk` option instead of
//   patching `set_sdk_id` and `analyzer_pair`; `AICModelManager` is patched with `spyOn`.
// - `threading.Event` (the analyzer's gate) becomes a promise gate: the analyzer awaits it.
// - The collector config has `numFrames` (the `TytoCollector` interface), where upstream's
//   test reads `block_size` off the config.
// - The observer's `_windows`, `_finish`, `_summarize` and `_onFilterBlock` are protected;
//   the tests reach them through `Internals`.
// - The aic-sdk skip (`HAS_AIC_SDK`) does not apply: the SDK is mocked.

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import {
  type AICFilter,
  AICModelManager,
  type AicModel,
} from "@pipedog/audio-aic-filter/aic_filter";
import { CancelFrame, EndFrame, type Frame, InputAudioRawFrame } from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { IdentityFilter } from "@pipedog/core/processors/filters/identity_filter";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import {
  AICAudioQualityScores,
  type AICAudioQualityScores as AICAudioQualityScoresType,
  type AICAudioQualitySummary,
  AICTytoObserver,
  type AICTytoObserverOptions,
  type AnalysisResult,
  type TytoAnalyzer,
  type TytoCollector,
  type TytoSdk,
} from "../src/aic_tyto_observer.ts";

const SAMPLE_RATE = 16000;

interface Internals {
  _windows: AICAudioQualityScoresType[];
  _finish(): Promise<void>;
  _summarize(): AICAudioQualitySummary;
  _onFilterBlock: (block: Float32Array, sampleRate: number) => void;
}

const internals = (o: AICTytoObserver): Internals => o as unknown as Internals;

class MockAnalysisResult implements AnalysisResult {
  riskScore: number;
  noise: number;
  speakerReverb: number;
  speakerLoudness: number;
  interferingSpeech: number;
  packetLoss: number;
  codecDegradation: number;

  constructor(options: Partial<AnalysisResult> = {}) {
    this.riskScore = options.riskScore ?? 0.0;
    this.noise = options.noise ?? 0.0;
    this.speakerReverb = options.speakerReverb ?? 0.0;
    this.speakerLoudness = options.speakerLoudness ?? 0.0;
    this.interferingSpeech = options.interferingSpeech ?? 0.0;
    this.packetLoss = options.packetLoss ?? 0.0;
    this.codecDegradation = options.codecDegradation ?? 0.0;
  }
}

class MockCollector implements TytoCollector {
  configs: { sampleRate: number; numFrames: number }[] = [];
  blocks: Float32Array[] = [];

  initialize(config: { sampleRate: number; numFrames: number }): void {
    this.configs.push(config);
  }

  buffer(block: Float32Array): void {
    this.blocks.push(new Float32Array(block));
  }
}

/** A gate that `analyzeBuffered` waits for (`threading.Event`). */
class Gate {
  promise: Promise<void>;
  #resolve!: () => void;

  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  set(): void {
    this.#resolve();
  }
}

class MockAnalyzer implements TytoAnalyzer {
  results: MockAnalysisResult[];
  analyzeCalls = 0;
  error: Error | null = null;
  gate: Gate | null = null;
  terminated = false;

  constructor(results: MockAnalysisResult[] | null = null) {
    this.results = [...(results ?? [new MockAnalysisResult()])];
  }

  async analyzeBuffered(): Promise<MockAnalysisResult> {
    this.analyzeCalls += 1;
    if (this.gate !== null) {
      await this.gate.promise;
      // A blocked thread takes a moment to wake up and hand over its result; a promise
      // would resume at once, before the observer sees the CancelFrame.
      await sleep(0.01);
    }
    if (this.error !== null) {
      throw this.error;
    }
    if (this.results.length > 1) {
      return this.results.shift() as MockAnalysisResult;
    }
    return this.results[0] as MockAnalysisResult;
  }

  terminateSession(): void {
    this.terminated = true;
  }
}

class MockModel implements AicModel {
  #modelId: string;
  #optimalBlockSize: number;

  constructor(modelId = "test-model", optimalBlockSize = 160) {
    this.#modelId = modelId;
    this.#optimalBlockSize = optimalBlockSize;
  }

  getId(): string {
    return this.#modelId;
  }

  getOptimalBlockSize(_sampleRate: number): number {
    return this.#optimalBlockSize;
  }

  getOptimalSampleRate(): number {
    return 16000;
  }
}

function audioFrame(secs: number): InputAudioRawFrame {
  const samples = new Int16Array(Math.trunc(secs * SAMPLE_RATE));
  return new InputAudioRawFrame({
    audio: new Uint8Array(samples.buffer),
    sampleRate: SAMPLE_RATE,
    numChannels: 1,
  });
}

/** Releases `gate` while a CancelFrame push is in progress. */
class CancelProbe extends FrameProcessor {
  gate: Gate;

  constructor(gate: Gate) {
    super({ enableDirectMode: true });
    this.gate = gate;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    if (frame instanceof CancelFrame) {
      this.gate.set();
      await sleep(0.1);
    }
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }
}

type Tap = ((block: Float32Array, sampleRate: number) => void) | null;

class TapFilter {
  tap: Tap = null;
  taps: Tap[] = [];

  setPreProcessTap(tap: Tap): void {
    this.tap = tap;
    this.taps.push(tap);
  }
}

/** Stands in for the input transport, which calls the filter tap for each block. */
class TapFeeder extends FrameProcessor {
  audioFilter: TapFilter;

  constructor(audioFilter: TapFilter) {
    super();
    this.audioFilter = audioFilter;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof InputAudioRawFrame && this.audioFilter.tap !== null) {
      const samples = new Float32Array(new Int16Array(frame.audio.slice().buffer));
      for (let i = 0; i < samples.length; i += 160) {
        this.audioFilter.tap(samples.subarray(i, i + 160), frame.sampleRate);
      }
    }
    await this.pushFrame(frame, direction);
  }
}

describe("TestAICTytoObserver", () => {
  let model: MockModel;
  let collector: MockCollector;
  let analyzer: MockAnalyzer;
  let sdk: TytoSdk;
  let acquire: ReturnType<typeof spyOn>;
  let release: ReturnType<typeof spyOn>;
  let results: [AICAudioQualityScoresType, number][];
  let summaries: AICAudioQualitySummary[];

  beforeEach(() => {
    model = new MockModel("tyto-test", 160);
    collector = new MockCollector();
    analyzer = new MockAnalyzer();
    sdk = {
      setSdkId: mock(() => {}),
      analyzerPair: mock(() => [collector, analyzer] as [TytoCollector, TytoAnalyzer]),
    };
    acquire = spyOn(AICModelManager, "acquire").mockImplementation(async () => [
      model,
      "test-cache-key",
    ]);
    release = spyOn(AICModelManager, "release").mockImplementation(() => {});
  });

  afterEach(() => {
    acquire.mockRestore();
    release.mockRestore();
  });

  function create(options: Partial<AICTytoObserverOptions> = {}): AICTytoObserver {
    const observer = new AICTytoObserver({ licenseKey: "test-key", sdk, ...options });
    results = [];
    summaries = [];

    observer.eventHandler(
      "on_analysis_result",
      async (_observer: unknown, scores: AICAudioQualityScoresType, audioSecs: number) => {
        results.push([scores, audioSecs]);
      },
    );

    observer.eventHandler(
      "on_call_summary",
      async (_observer: unknown, summary: AICAudioQualitySummary) => {
        summaries.push(summary);
      },
    );

    return observer;
  }

  async function run(
    observer: AICTytoObserver,
    frames: Frame[],
    options: { processor?: FrameProcessor; sendEndFrame?: boolean } = {},
  ) {
    return runTest(options.processor ?? new IdentityFilter(), {
      framesToSend: frames,
      observers: [observer],
      ...(options.sendEndFrame === undefined ? {} : { sendEndFrame: options.sendEndFrame }),
    });
  }

  function scores(values: Partial<AICAudioQualityScoresType> = {}): AICAudioQualityScores {
    return new AICAudioQualityScores({
      riskScore: 0.0,
      noise: 0.0,
      speakerReverb: 0.0,
      speakerLoudness: 0.0,
      interferingSpeech: 0.0,
      packetLoss: 0.0,
      codecDegradation: 0.0,
      ...values,
    });
  }

  test("test_init_validation", () => {
    expect(
      () => new AICTytoObserver({ licenseKey: "k", modelId: null, modelPath: null, sdk }),
    ).toThrow(Error);
    expect(() => new AICTytoObserver({ licenseKey: "k", degradedThreshold: 1.5, sdk })).toThrow(
      Error,
    );
  });

  test("test_no_analysis_before_window_is_full", async () => {
    const observer = create();

    await run(observer, [audioFrame(3.0), new SleepFrame({ sleep: 0.3 })]);

    expect(analyzer.analyzeCalls).toBe(0);
    expect(results).toEqual([]);
    expect(summaries).toEqual([]);
  });

  test("test_analysis_triggers_on_audio_seconds", async () => {
    const observer = create();

    // The sleeps add no audio. They only let each analysis finish.
    await run(observer, [
      ...Array.from({ length: 5 }, () => audioFrame(1.0)),
      new SleepFrame({ sleep: 0.1 }),
      ...Array.from({ length: 5 }, () => audioFrame(1.0)),
      new SleepFrame({ sleep: 0.1 }),
      audioFrame(1.0),
    ]);

    expect(results.map(([, audioSecs]) => audioSecs)).toEqual([5.0, 10.0]);
  });

  test("test_each_run_starts_a_new_session", async () => {
    const observer = create();

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.1 })]);
    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.1 })]);

    expect(summaries.map((s) => s.windows)).toEqual([1, 1]);
    expect(collector.configs.length).toBe(2);
  });

  test("test_window_result_event", async () => {
    analyzer.results = [new MockAnalysisResult({ riskScore: 0.4, noise: 0.6 })];
    const observer = create();

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.3 })]);

    const [windowScores, audioSecs] = results[0] as [AICAudioQualityScoresType, number];
    expect(audioSecs).toBe(6.0);
    expect(windowScores.riskScore).toBe(0.4);
    expect(windowScores.noise).toBe(0.6);
  });

  test("test_summary_on_end_frame", async () => {
    const observer = create();

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.3 }), new EndFrame()], {
      sendEndFrame: false,
    });

    expect(summaries.length).toBe(1);
    expect((summaries[0] as AICAudioQualitySummary).windows).toBe(results.length);
  });

  test("test_summary_on_cleanup", async () => {
    const observer = create();
    await observer.setup(new TaskManager());
    internals(observer)._windows = [scores({ riskScore: 0.1 })];

    await observer.cleanup();

    expect(summaries.length).toBe(1);
  });

  test("test_slow_summary_handler_completes_before_cleanup_returns", async () => {
    const observer = create();
    const slowSummaries: AICAudioQualitySummary[] = [];

    observer.eventHandler(
      "on_call_summary",
      async (_observer: unknown, summary: AICAudioQualitySummary) => {
        await sleep(0.3);
        slowSummaries.push(summary);
      },
    );

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.3 })]);

    expect(slowSummaries.length).toBe(1);
  });

  test("test_summary_sent_once", async () => {
    const observer = create();
    internals(observer)._windows = [scores({ riskScore: 0.1 })];

    await internals(observer)._finish();
    await internals(observer)._finish();
    // Event handlers run in tasks.
    await sleep(0.01);

    expect(summaries.length).toBe(1);
  });

  test("test_summarize", () => {
    const observer = create({ degradedThreshold: 0.5 });
    internals(observer)._windows = [
      scores({ riskScore: 0.2, noise: 0.4, speakerLoudness: 0.9 }),
      scores({ riskScore: 0.6, noise: 0.2, speakerLoudness: 0.9 }),
    ];

    const summary = internals(observer)._summarize();

    expect(summary.windows).toBe(2);
    expect(summary.mean.riskScore).toBeCloseTo(0.4, 7);
    expect(summary.mean.noise).toBeCloseTo(0.3, 7);
    expect(summary.max.riskScore).toBeCloseTo(0.6, 7);
    expect(summary.p95.riskScore).toBeCloseTo(0.58, 7);
    expect(summary.degradedThreshold).toBe(0.5);
    expect(summary.degradedFraction).toBe(0.5);
    // speakerLoudness has the highest mean but is not a degradation.
    expect(summary.dominantDimension).toBe("noise");
  });

  test("test_standalone_mode_buffers_fixed_blocks", async () => {
    const observer = create();

    await run(
      observer,
      Array.from({ length: 5 }, () => audioFrame(100 / SAMPLE_RATE)),
    );

    expect(collector.configs.length).toBe(1);
    expect((collector.configs[0] as { sampleRate: number }).sampleRate).toBe(SAMPLE_RATE);
    expect((collector.configs[0] as { numFrames: number }).numFrames).toBe(160);
    expect(collector.blocks.length).toBe(3);
    expect(collector.blocks.every((b) => b.length === 160)).toBe(true);
  });

  test("test_filter_mode_attaches_tap_and_skips_buffering", async () => {
    const setPreProcessTap = mock((_tap: Tap) => {});
    const audioFilter = { setPreProcessTap } as unknown as AICFilter;
    const observer = create({ audioFilter });

    await run(observer, [audioFrame(1.0)]);

    expect(collector.blocks).toEqual([]);
    expect(setPreProcessTap.mock.calls.map((c) => c[0])).toEqual([
      internals(observer)._onFilterBlock,
      null,
    ]);
  });

  test("test_filter_tap_feeds_collector_and_reattaches_on_setup", async () => {
    const audioFilter = new TapFilter();
    const observer = create({ audioFilter: audioFilter as unknown as AICFilter });

    for (let i = 0; i < 2; i++) {
      await run(observer, [audioFrame(320 / SAMPLE_RATE)], {
        processor: new TapFeeder(audioFilter),
      });
    }

    expect(collector.configs.map((c) => [c.sampleRate, c.numFrames])).toEqual([
      [SAMPLE_RATE, 160],
      [SAMPLE_RATE, 160],
    ]);
    expect(collector.blocks.length).toBe(4);
    expect(audioFilter.taps).toEqual([
      internals(observer)._onFilterBlock,
      null,
      internals(observer)._onFilterBlock,
      null,
    ]);
  });

  test("test_filter_mode_analyzes_only_tapped_audio", async () => {
    const audioFilter = new TapFilter();
    const observer = create({ audioFilter: audioFilter as unknown as AICFilter });
    const frames = [audioFrame(6.0), new SleepFrame({ sleep: 0.1 })];

    // No feeder simulates a filter that failed to initialize.
    await run(observer, frames);

    expect(analyzer.analyzeCalls).toBe(0);
    expect(summaries).toEqual([]);

    await run(observer, frames, { processor: new TapFeeder(audioFilter) });

    expect(analyzer.analyzeCalls).toBe(1);
    expect(summaries.length).toBe(1);
  });

  test("test_analysis_error_stops_analysis", async () => {
    analyzer.error = new Error("processing not allowed");
    const observer = create();

    await run(observer, [
      audioFrame(6.0),
      new SleepFrame({ sleep: 0.1 }),
      audioFrame(6.0),
      new SleepFrame({ sleep: 0.1 }),
    ]);

    expect(analyzer.analyzeCalls).toBe(1);
    expect(results).toEqual([]);
  });

  test("test_no_result_after_cancel_frame", async () => {
    const gate = new Gate();
    analyzer.gate = gate;
    const observer = create();

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.1 }), new CancelFrame()], {
      processor: new Pipeline([new CancelProbe(gate)]),
      sendEndFrame: false,
    });

    expect(analyzer.analyzeCalls).toBe(1);
    expect(results).toEqual([]);
  });

  test("test_setup_failure_skips_analysis", async () => {
    acquire.mockImplementation(async () => {
      throw new Error("download failed");
    });
    const observer = create();

    await run(observer, [audioFrame(6.0), new SleepFrame({ sleep: 0.1 })]);

    expect(analyzer.analyzeCalls).toBe(0);
    expect(summaries).toEqual([]);
    expect(release).not.toHaveBeenCalled();
  });

  test("test_cleanup_ends_session_and_releases_model", async () => {
    const observer = create();

    await run(observer, []);

    expect(analyzer.terminated).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("test-cache-key");
  });
});
