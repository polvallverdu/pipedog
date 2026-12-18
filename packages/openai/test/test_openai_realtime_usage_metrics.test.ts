// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_usage_metrics.py

/**
 * Porting notes:
 * - Upstream's `FakeRealtimeServer`, `ServerEventFrame`, `run_realtime`
 *   (tests/openai_realtime_helpers.py) and `frame_processor_setup`
 *   (tests/frame_processor_helpers.py) are ported locally; the fake server is
 *   a real local `Bun.serve` websocket server because the service connects
 *   through core's `websocketConnect()`.
 * - `@opentelemetry/sdk-trace-base` is a devDependency of core, so it is
 *   imported from there; the span exporter is attached to a provider of its
 *   own through the registered `api.trace.getTracer`.
 *
 * Tests for OpenAI Realtime token usage reporting.
 *
 * Covers:
 * - `response.done` usage details (audio/cached breakdown) land on the
 *   `LLMTokenUsage` the service reports in its usage metrics.
 * - Missing detail objects degrade to null fields rather than errors.
 * - A traced LLM span carries the audio token attributes, for both
 *   `LLMTokenUsage` objects and plain dicts.
 */

import { beforeAll, expect, test } from "bun:test";

import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  DataFrame,
  type DataFrameOptions,
  ErrorFrame,
  type Frame,
  LLMFullResponseEndFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { LLMTokenUsage, LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  type FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { LLMService } from "@pipedog/core/services/llm_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { tracedLlm } from "@pipedog/core/utils/tracing/service_decorators";
import {
  getOpenTelemetry,
  loadOpenTelemetry,
  registerOpenTelemetry,
} from "@pipedog/core/utils/tracing/setup";
import { TracingContext } from "@pipedog/core/utils/tracing/tracing_context";

import { OpenAIRealtimeLLMService } from "../src/realtime/llm.ts";

// Upstream runs with opentelemetry installed; the SDK is a devDependency of
// core, so it is imported from there (module names in variables keep
// TypeScript from requiring them).
const OTEL_SDK = "../../core/node_modules/@opentelemetry/sdk-trace-base";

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
  ) => { getTracer(name: string, version?: string): unknown };
  SimpleSpanProcessor: new (exporter: unknown) => unknown;
  InMemorySpanExporter: new () => InMemorySpanExporter;
}

let sdk: OtelSdk | null = null;
let HAS_OPENTELEMETRY = false;
beforeAll(async () => {
  HAS_OPENTELEMETRY = await loadOpenTelemetry();
  if (HAS_OPENTELEMETRY) {
    try {
      sdk = (await import(OTEL_SDK)) as unknown as OtelSdk;
    } catch {
      sdk = null;
      HAS_OPENTELEMETRY = false;
    }
  }
});

type Json = Record<string, any>;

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

interface FakeConnection {
  uri: string;
  ws: { send(message: string): void } | null;
}

/** Local port of upstream tests/openai_realtime_helpers.py `FakeRealtimeServer`. */
class FakeRealtimeServer {
  readonly greeting: Json[];
  readonly answers: Record<string, Json[]>;
  readonly connections: FakeConnection[] = [];
  readonly sent: Json[] = [];
  #eventIds = 0;
  #server: ReturnType<typeof Bun.serve> | null = null;

  constructor(options: { greeting?: Json[]; answers?: Record<string, Json[]> } = {}) {
    this.greeting = options.greeting ?? [];
    this.answers = options.answers ?? {};
  }

  get url(): string {
    return `ws://localhost:${this.#server!.port}/v1/realtime`;
  }

  nextEventId(): string {
    return `evt_${this.#eventIds++}`;
  }

  /** Send a server event on the latest connection. */
  receive(event: Json): void {
    this.#deliver(this.connections[this.connections.length - 1]!, event);
  }

  #deliver(connection: FakeConnection, event: Json): void {
    connection.ws?.send(JSON.stringify({ event_id: this.nextEventId(), ...event }));
  }

  /** Every client event of a type sent. */
  events(eventType: string): Json[] {
    return this.sent.filter((e) => e.type === eventType);
  }

  async serving<T>(body: () => Promise<T>): Promise<T> {
    const connectionOf = new WeakMap<object, FakeConnection>();
    this.#server = Bun.serve({
      port: 0,
      fetch: (req, srv) => {
        const connection: FakeConnection = { uri: req.url, ws: null };
        this.connections.push(connection);
        if (srv.upgrade(req, { data: connection })) return undefined;
        return new Response("expected a websocket", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          const connection = (ws.data as FakeConnection) ?? connectionOf.get(ws)!;
          connection.ws = ws;
          for (const event of this.greeting) this.#deliver(connection, event);
        },
        message: (ws, message) => {
          const connection = ws.data as FakeConnection;
          const event = JSON.parse(String(message));
          this.sent.push(event);
          for (const answer of this.answers[event.type] ?? []) this.#deliver(connection, answer);
        },
      },
    });
    try {
      return await body();
    } finally {
      await this.#server.stop(true);
    }
  }
}

/** A server event for the fake server to send to the service. */
class ServerEventFrame extends DataFrame {
  event: Json;

  constructor(event: Json, options: DataFrameOptions = {}) {
    super(options);
    this.event = event;
  }
}

/**
 * Has the server send each ServerEventFrame's event once the service passes it on.
 *
 * Placed after the service, so the service has handled every earlier frame by then.
 */
class ServerEventSender extends FrameProcessor {
  constructor(readonly server: FakeRealtimeServer) {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof ServerEventFrame) {
      this.server.receive(frame.event);
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/** Run frames through a realtime service connected to the fake server. */
async function runRealtime(
  service: FrameProcessor,
  server: FakeRealtimeServer,
  frames: Frame[],
  options: { pipelineParams?: PipelineParams } = {},
): Promise<[Frame[], Frame[]]> {
  return server.serving(async () => {
    // The service connects to the fake server.
    (service as any).baseUrl = server.url;
    return runTest(new Pipeline([service, new ServerEventSender(server)]), {
      framesToSend: frames,
      pipelineParams: options.pipelineParams ?? null,
    });
  });
}

// ---------------------------------------------------------------------------
// response.done -> LLMTokenUsage
// ---------------------------------------------------------------------------

function _responseDone(response: Json): Json {
  return { type: "response.done", response };
}

function _completedWithUsage(usage: Json): Json {
  return _responseDone({
    id: "resp_1",
    object: "realtime.response",
    status: "completed",
    status_details: null,
    output: [],
    usage,
  });
}

/** Have the server send an event; return the frames pushed downstream and upstream. */
async function _receive(event: Json): Promise<[Frame[], Frame[]]> {
  const service = new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings: new OpenAIRealtimeLLMService.Settings({ model: "gpt-realtime" }),
  });
  return runRealtime(
    service,
    new FakeRealtimeServer(),
    [new ServerEventFrame(event), new SleepFrame({ sleep: 0.1 })],
    { pipelineParams: new PipelineParams({ enableMetrics: true, enableUsageMetrics: true }) },
  );
}

function _usageReports(frames: Frame[]): LLMTokenUsage[] {
  return frames
    .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
    .flatMap((frame) => frame.data)
    .filter((data): data is LLMUsageMetricsData => data instanceof LLMUsageMetricsData)
    .map((data) => data.value);
}

test("test_response_done_reports_audio_and_cached_audio_tokens", async () => {
  const [down] = await _receive(
    _completedWithUsage({
      total_tokens: 100,
      input_tokens: 60,
      output_tokens: 40,
      input_token_details: {
        cached_tokens: 30,
        text_tokens: 20,
        audio_tokens: 40,
        cached_tokens_details: { text_tokens: 10, audio_tokens: 20 },
      },
      output_token_details: { text_tokens: 15, audio_tokens: 25 },
    }),
  );

  const reports = _usageReports(down);
  expect(reports.length).toBe(1);
  const tokens = reports[0]!;
  expect(tokens.promptTokens).toBe(60);
  expect(tokens.completionTokens).toBe(40);
  expect(tokens.totalTokens).toBe(100);
  expect(tokens.cacheReadInputTokens).toBe(30);
  expect(tokens.inputAudioTokens).toBe(40);
  expect(tokens.outputAudioTokens).toBe(25);
  expect(tokens.cacheReadInputAudioTokens).toBe(20);
});

test("test_response_done_without_cached_details_reports_none", async () => {
  const [down] = await _receive(
    _completedWithUsage({
      total_tokens: 10,
      input_tokens: 6,
      output_tokens: 4,
      input_token_details: { cached_tokens: 0, text_tokens: 6, audio_tokens: 0 },
      output_token_details: { text_tokens: 4, audio_tokens: 0 },
    }),
  );

  const reports = _usageReports(down);
  expect(reports.length).toBe(1);
  const tokens = reports[0]!;
  expect(tokens.cacheReadInputAudioTokens).toBeNull();
  expect(tokens.inputAudioTokens).toBe(0);
  expect(tokens.outputAudioTokens).toBe(0);
});

test("test_response_done_without_usage_reports_no_usage", async () => {
  const [down, up] = await _receive(_responseDone({ status: "completed" }));

  expect(_usageReports(down)).toEqual([]);
  expect(down.some((f) => f instanceof LLMFullResponseEndFrame)).toBe(true);
  expect(up.some((f) => f instanceof ErrorFrame)).toBe(false);
});

test("test_failed_response_without_status_details_pushes_error", async () => {
  const [, up] = await _receive(_responseDone({ status: "failed" }));

  const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
  expect(errors.map((e) => e.error)).toEqual(["Response failed"]);
});

// ---------------------------------------------------------------------------
// Token usage on a traced LLM span
// ---------------------------------------------------------------------------

/** Reports the given usage while running a context, as LLM services do. */
class TracedLLMService extends LLMService {
  async runContext(_context: LLMContext, usage: unknown): Promise<void> {
    await this.startLlmUsageMetrics(usage as LLMTokenUsage);
  }

  static {
    const proto = TracedLLMService.prototype;
    proto.runContext = tracedLlm(proto.runContext);
  }
}

let _exporter: InMemorySpanExporter | null = null;

// Upstream attaches the processor to the global provider (which can only be set
// once per process); here the registered API's `trace.getTracer` is pointed at
// our own provider instead, which leaves any global provider untouched.
function _installExporter(): InMemorySpanExporter {
  if (_exporter === null) {
    const otelSdk = sdk as OtelSdk;
    const previous = getOpenTelemetry()!;
    const otelApi = previous.api;
    _exporter = new otelSdk.InMemorySpanExporter();
    const provider = new otelSdk.BasicTracerProvider({
      spanProcessors: [new otelSdk.SimpleSpanProcessor(_exporter)],
    });
    const trace = Object.create(otelApi.trace) as typeof otelApi.trace;
    trace.getTracer = ((name: string, version?: string) =>
      provider.getTracer(name, version)) as typeof otelApi.trace.getTracer;
    registerOpenTelemetry({ ...previous, api: { ...otelApi, trace, context: otelApi.context } });
  }
  return _exporter;
}

/** The attributes of the span of a traced LLM call that reports `usage`. */
async function _spanAttributes(usage: unknown): Promise<Record<string, unknown>> {
  const spans = _installExporter();
  spans.reset();
  const service = new TracedLLMService();
  await service.setup(
    frameProcessorSetup(new TaskManager(), {
      enableTracing: true,
      tracingContext: new TracingContext(),
    }),
  );
  await service.runContext(new LLMContext(), usage);
  await service.cleanup();
  const finished = spans.getFinishedSpans().filter((s) => s.name === "llm");
  expect(finished.length).toBe(1);
  return { ...(finished[0]!.attributes ?? {}) };
}

/** Upstream's `pytest.mark.skipif(not HAS_OPENTELEMETRY)`, decided once the SDK is loaded. */
function tracing(name: string, body: () => Promise<void>): void {
  test(name, async () => {
    if (!HAS_OPENTELEMETRY) return;
    await body();
  });
}

tracing("test_span_attributes_from_llm_token_usage_object", async () => {
  const attributes = await _spanAttributes(
    new LLMTokenUsage({
      promptTokens: 60,
      completionTokens: 40,
      totalTokens: 100,
      cacheReadInputTokens: 30,
      inputAudioTokens: 40,
      outputAudioTokens: 25,
      cacheReadInputAudioTokens: 20,
    }),
  );
  expect(attributes["gen_ai.usage.input_tokens"]).toBe(60);
  expect(attributes["gen_ai.usage.output_tokens"]).toBe(40);
  expect(attributes["gen_ai.usage.cache_read.input_tokens"]).toBe(30);
  expect(attributes["gen_ai.usage.audio.input_tokens"]).toBe(40);
  expect(attributes["gen_ai.usage.audio.output_tokens"]).toBe(25);
  expect(attributes["gen_ai.usage.audio.cache_read.input_tokens"]).toBe(20);
});

tracing("test_span_attributes_omitted_when_audio_fields_unset", async () => {
  const attributes = await _spanAttributes(
    new LLMTokenUsage({ promptTokens: 6, completionTokens: 4, totalTokens: 10 }),
  );
  expect(attributes["gen_ai.usage.input_tokens"]).toBe(6);
  expect("gen_ai.usage.audio.input_tokens" in attributes).toBe(false);
  expect("gen_ai.usage.audio.output_tokens" in attributes).toBe(false);
  expect("gen_ai.usage.audio.cache_read.input_tokens" in attributes).toBe(false);
});

tracing("test_span_attributes_from_dict", async () => {
  const attributes = await _spanAttributes({
    prompt_tokens: 60,
    completion_tokens: 40,
    input_audio_tokens: 40,
    output_audio_tokens: 25,
    cache_read_input_audio_tokens: 20,
  });
  expect(attributes["gen_ai.usage.audio.input_tokens"]).toBe(40);
  expect(attributes["gen_ai.usage.audio.output_tokens"]).toBe(25);
  expect(attributes["gen_ai.usage.audio.cache_read.input_tokens"]).toBe(20);
});
