// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_stt_usage_metrics.py

/**
 * Tests for STT usage metrics accounting and emission.
 *
 * Porting notes:
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 * - `MagicMock`/`AsyncMock` become plain objects with `mock()` from `bun:test`.
 * - `pytest.approx` becomes `toBeCloseTo`.
 * - The `no_push` monkeypatch replaces `AIService.prototype.pushFrame`.
 * - The OpenTelemetry tests run when `@opentelemetry/api` and
 *   `@opentelemetry/sdk-trace-base` can be loaded (optional, as upstream).
 * - SonioxSTTService comes from its sibling package by relative path.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  InputAudioRawFrame,
  MetricsFrame,
  STTMetadataFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { STTUsage, STTUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { FrameProcessorMetrics } from "@pipedog/core/processors/metrics/frame_processor_metrics";
import { AIService } from "@pipedog/core/services/ai_service";
import { STTSettings } from "@pipedog/core/services/settings";
import {
  STTService,
  type STTServiceOptions,
  WebsocketSTTService,
  type WebsocketSTTServiceOptions,
} from "@pipedog/core/services/stt_service";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import {
  getOpenTelemetry,
  type OtelApi,
  registerOpenTelemetry,
} from "@pipedog/core/utils/tracing/setup";
import { TracingContext } from "@pipedog/core/utils/tracing/tracing_context";
import { SonioxSTTService } from "../../soniox/src/stt.ts";
import { DeepgramSTTService } from "../src/stt.ts";

const SAMPLE_RATE = 16000;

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

/** Continuous STT service that produces no transcripts. */
class FakeSTTService extends STTService {
  constructor(options: STTServiceOptions = {}) {
    super({ settings: new STTSettings({ model: null, language: null }), ...options });
  }

  override canGenerateMetrics(): boolean {
    return true;
  }

  async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    yield null;
  }
}

/** STT service that reports usage, twice, on its second audio frame. */
class BillingSTTService extends FakeSTTService {
  audioFrames = 0;

  override async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    this.audioFrames += 1;
    if (this.audioFrames === 2) {
      await this.emitSttUsageMetrics();
      await this.emitSttUsageMetrics();
    }
    yield null;
  }
}

/** Websocket STT service using the default silence keepalive. */
class FakeWebsocketSTTService extends WebsocketSTTService {
  constructor(options: WebsocketSTTServiceOptions = {}) {
    super({
      settings: new STTSettings({ model: null, language: null }),
      keepaliveTimeout: 0.01,
      keepaliveInterval: 0.01,
      ...options,
    });
  }

  override canGenerateMetrics(): boolean {
    return true;
  }

  override async start(frame: any): Promise<void> {
    await super.start(frame);
    await this._connect();
  }

  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
  }

  async *runStt(_audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    yield null;
  }

  async _connectWebsocket(): Promise<void> {
    this._websocket = {
      state: State.OPEN,
      send: mock(async () => {}),
      close: mock(async () => {}),
    } as any;
  }

  async _disconnectWebsocket(): Promise<void> {}

  async _receiveMessages(): Promise<void> {}
}

function audioFrame(seconds: number): InputAudioRawFrame {
  const numSamples = Math.trunc(SAMPLE_RATE * seconds);
  return new InputAudioRawFrame({
    audio: new Uint8Array(numSamples * 2),
    sampleRate: SAMPLE_RATE,
    numChannels: 1,
  });
}

function usageSeconds(frames: Frame[]): number[] {
  const out: number[] = [];
  for (const frame of frames) {
    if (!(frame instanceof MetricsFrame)) continue;
    for (const data of frame.data) {
      if (data instanceof STTUsageMetricsData) out.push(data.value.audioSeconds);
    }
  }
  return out;
}

test("test_collector_returns_stt_usage_metrics_frame", async () => {
  const metrics = new FrameProcessorMetrics();
  metrics.setProcessorName("stt");

  const frame = await metrics.startSttUsageMetrics(new STTUsage({ audioSeconds: 1.25 }));

  expect(frame).toBeInstanceOf(MetricsFrame);
  expect(frame.data).toHaveLength(1);
  const data = frame.data[0] as STTUsageMetricsData;
  expect(data).toBeInstanceOf(STTUsageMetricsData);
  expect(data.processor).toBe("stt");
  expect(data.value.audioSeconds).toBe(1.25);
});

test("test_emit_reports_accumulated_audio_and_resets", async () => {
  const service = new BillingSTTService({ sampleRate: SAMPLE_RATE });

  const [receivedDown] = await runTest(service, {
    framesToSend: [audioFrame(1.0), audioFrame(0.5)],
    pipelineParams: new PipelineParams({ enableMetrics: false, enableUsageMetrics: true }),
  });

  // Pending was consumed: the second emit, and the flush at stop, have no
  // new audio to report.
  const seconds = usageSeconds(receivedDown);
  expect(seconds).toHaveLength(1);
  expect(seconds[0]).toBeCloseTo(1.5);
});

test("test_emit_gated_off_pushes_nothing", async () => {
  const service = new BillingSTTService({ sampleRate: SAMPLE_RATE });

  const [receivedDown] = await runTest(service, {
    framesToSend: [audioFrame(1.0), audioFrame(0.5)],
    pipelineParams: new PipelineParams({ enableMetrics: false, enableUsageMetrics: false }),
  });

  expect(usageSeconds(receivedDown)).toEqual([]);
});

test("test_stop_flushes_trailing_audio_usage", async () => {
  const service = new FakeSTTService({ sampleRate: SAMPLE_RATE });

  const [receivedDown] = await runTest(service, {
    framesToSend: [audioFrame(1.0), audioFrame(0.5)],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame, InputAudioRawFrame, MetricsFrame],
    pipelineParams: new PipelineParams({ enableMetrics: false, enableUsageMetrics: true }),
  });

  const metricsFrame = receivedDown.at(-1) as MetricsFrame;
  const data = metricsFrame.data[0];
  expect(data).toBeInstanceOf(STTUsageMetricsData);
  expect((data as STTUsageMetricsData).value.audioSeconds).toBeCloseTo(1.5);
});

test("test_usage_metrics_disabled_by_default", async () => {
  const service = new FakeSTTService({ sampleRate: SAMPLE_RATE });

  await runTest(service, {
    framesToSend: [audioFrame(1.0)],
    expectedDownFrames: [STTMetadataFrame, InputAudioRawFrame],
  });
});

test("test_default_keepalive_silence_counts_toward_usage", async () => {
  const service = new FakeWebsocketSTTService({ sampleRate: SAMPLE_RATE });

  const [receivedDown] = await runTest(service, {
    framesToSend: [new SleepFrame({ sleep: 0.2 })],
    pipelineParams: new PipelineParams({ enableMetrics: false, enableUsageMetrics: true }),
  });

  // No audio was sent, so all usage is keepalive silence, 100 ms at a time.
  const seconds = usageSeconds(receivedDown);
  expect(seconds).toHaveLength(1);
  expect(seconds[0]).toBeGreaterThan(0);
  expect(seconds[0]! / 0.1).toBeCloseTo(Math.round(seconds[0]! / 0.1));
});

// Upstream skips these unless opentelemetry is installed. The modules are
// loaded optionally (names in variables keep TypeScript from requiring them).
const OTEL_API = "@opentelemetry/api";
const OTEL_SDK = "@opentelemetry/sdk-trace-base";

interface ReadableSpan {
  name: string;
  attributes: Record<string, unknown> | undefined;
}

interface InMemorySpanExporter {
  getFinishedSpans(): ReadableSpan[];
  reset(): void;
}

interface OtelSdk {
  BasicTracerProvider: new (
    config?: Record<string, unknown>,
  ) => {
    getTracer(name: string, version?: string): ReturnType<OtelApi["trace"]["getTracer"]>;
  };
  SimpleSpanProcessor: new (exporter: unknown) => unknown;
  InMemorySpanExporter: new () => InMemorySpanExporter;
}

let api: OtelApi | null = null;
let sdk: OtelSdk | null = null;
// Neither is a dependency of this package; they are core devDependencies, so
// fall back to core's own install.
const CORE_MODULES = "../../core/node_modules/";
async function loadOptional<T>(name: string): Promise<T | null> {
  for (const specifier of [name, CORE_MODULES + name]) {
    try {
      return (await import(specifier)) as T;
    } catch {}
  }
  return null;
}
api = await loadOptional<OtelApi>(OTEL_API);
sdk = await loadOptional<OtelSdk>(OTEL_SDK);
const HAS_OPENTELEMETRY = api !== null && sdk !== null;

let exporter: InMemorySpanExporter | null = null;

/**
 * Export the spans the services finish to memory (the `span_exporter` fixture).
 *
 * Upstream attaches the processor to the global provider; here the registered
 * API's `trace.getTracer` is pointed at our own provider instead.
 */
function spanExporter(): InMemorySpanExporter {
  if (exporter === null) {
    const otelSdk = sdk as OtelSdk;
    const otelApi = api as OtelApi;
    exporter = new otelSdk.InMemorySpanExporter();
    const processor = new otelSdk.SimpleSpanProcessor(exporter);
    const provider = new otelSdk.BasicTracerProvider({ spanProcessors: [processor] });
    const trace = Object.create(otelApi.trace) as OtelApi["trace"];
    trace.getTracer = (name: string, version?: string) => provider.getTracer(name, version);
    const previous = getOpenTelemetry();
    registerOpenTelemetry({
      ...(previous ?? {}),
      api: { ...otelApi, trace, context: otelApi.context },
    });
  }
  exporter.reset();
  return exporter;
}

const originalPushFrame = AIService.prototype.pushFrame;

/** Push frames nowhere, so a service is driven by direct calls (the `no_push` fixture). */
function installNoPush(): void {
  AIService.prototype.pushFrame = async (_frame: Frame, _direction?: any) => {};
}

async function traced<T extends STTService>(service: T): Promise<T> {
  await service.setup(
    frameProcessorSetup(new TaskManager(), {
      enableTracing: true,
      enableUsageMetrics: true,
      tracingContext: new TracingContext(),
    }),
  );
  return service;
}

function sttSpans(spans: InMemorySpanExporter): ReadableSpan[] {
  return spans.getFinishedSpans().filter((span) => span.name === "stt");
}

describe.skipIf(!HAS_OPENTELEMETRY)("traced stt", () => {
  beforeEach(() => {
    installNoPush();
  });

  afterEach(() => {
    AIService.prototype.pushFrame = originalPushFrame;
  });

  test("test_traced_stt_adds_accumulated_usage_to_the_span", async () => {
    // SonioxSTTService is decorated with traced STT, so its
    // startSttUsageMetrics is wrapped to accumulate usage into the STT
    // span, where it is attached when the span closes.
    const spans = spanExporter();
    const service = await traced(new SonioxSTTService({ apiKey: "test-key" }));

    await service.startSttUsageMetrics(new STTUsage({ audioSeconds: 1.0 }));
    await service.startSttUsageMetrics(new STTUsage({ audioSeconds: 0.5 }));
    await service.pushFrame(
      new TranscriptionFrame({ text: "Hi.", userId: "", timestamp: "now", finalized: true }),
    );

    const found = sttSpans(spans);
    expect(found).toHaveLength(1);
    expect(found[0]!.attributes?.["metrics.audio_seconds"]).toBeCloseTo(1.5);
  });

  test("test_traced_stt_closes_the_span_on_a_finalization_without_text", async () => {
    // The text opened the span; its finalization arrives later, as a frame of its own.
    const spans = spanExporter();
    const service = await traced(new DeepgramSTTService({ apiKey: "test-key" }));
    await service.startSttUsageMetrics(new STTUsage({ audioSeconds: 1.0 }));

    await service.pushFrame(new TranscriptionFrame({ text: "Hi.", userId: "", timestamp: "now" }));
    expect(sttSpans(spans)).toEqual([]);

    await service.pushFrame(new TranscriptionFinalizedFrame());

    const found = sttSpans(spans);
    expect(found).toHaveLength(1);
    expect(found[0]!.attributes?.is_final).toBe(true);
    expect(found[0]!.attributes?.transcript).toBe("Hi.");
    expect(found[0]!.attributes?.["metrics.audio_seconds"]).toBe(1.0);

    // The span is closed, so the next transcript opens a span of its own.
    await service.pushFrame(
      new TranscriptionFrame({ text: "Bye.", userId: "", timestamp: "now", finalized: true }),
    );
    expect(sttSpans(spans).map((span) => span.attributes?.transcript)).toEqual(["Hi.", "Bye."]);
  });
});
