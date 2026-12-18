// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_traced_realtime_llm.py

/**
 * Tests for `tracedRealtimeLlm`.
 *
 * The decorator is driven through a stub class that defines only what it wraps
 * and reads: `pushFrame`, `startLlmUsageMetrics`, `cleanup`, `createTask`,
 * `name`, `_tracingEnabled` and `_tracingContext`. Frames are pushed as a
 * realtime service would push them, and the exported spans are checked.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { createTask, type Task, time } from "@pipedog/asyncio";
import {
  CancelFrame,
  EndFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  TextType,
  TranscriptionFrame,
  TTSAudioRawFrame,
  TTSTextFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../src/frames/frames.ts";
import {
  LLMTokenUsage,
  type LLMTokenUsageOptions,
  TTFBMetricsData,
} from "../src/metrics/metrics.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { tracedRealtimeLlm } from "../src/utils/tracing/service_decorators.ts";
import {
  getOpenTelemetry,
  type OpenTelemetryModules,
  type OtelApi,
  type OtelTracer,
  registerOpenTelemetry,
} from "../src/utils/tracing/setup.ts";
import { TracingContext } from "../src/utils/tracing/tracing_context.ts";

// Upstream skips the suite unless opentelemetry is installed. `@opentelemetry/api`
// is an optional peer of core; it and `@opentelemetry/sdk-trace-base` are core
// devDependencies, so the suite runs here. They are still loaded optionally, as
// upstream does (module names in variables keep TypeScript from requiring them).
const OTEL_API = "@opentelemetry/api";
const OTEL_SDK = "@opentelemetry/sdk-trace-base";

type HrTime = [number, number];

interface ReadableSpan {
  name: string;
  attributes: Record<string, unknown>;
  startTime: HrTime;
  endTime: HrTime;
  parentSpanContext?: { spanId: string };
  status: { code: number; message?: string };
}

interface OtelSdk {
  BasicTracerProvider: new (
    config?: Record<string, unknown>,
  ) => {
    getTracer(name: string, version?: string): OtelTracer;
  };
  SimpleSpanProcessor: new (exporter: unknown) => unknown;
  InMemorySpanExporter: new () => {
    getFinishedSpans(): ReadableSpan[];
    reset(): void;
  };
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
const HAS_OPENTELEMETRY = api !== null && sdk !== null;

/** `trace.StatusCode` from `@opentelemetry/api`. */
const StatusCode = { UNSET: 0, OK: 1, ERROR: 2 } as const;

const UP = FrameDirection.UPSTREAM;

// The test's own sleeps are real ones; only the decorators' sleep is patched.
const originalAsyncio = { ...asyncio };
const realSleep = originalAsyncio.sleep;

/** `time.time_ns()`. */
function timeNs(): number {
  return Math.trunc(time() * 1e9);
}

/** A span's `HrTime` as nanoseconds since the epoch. */
function ns(hr: HrTime): number {
  return hr[0] * 1e9 + hr[1];
}

/** A realtime service reduced to what the decorator touches. */
class _Stub {
  name = "stub-realtime";
  tracingContext: TracingContext;
  _tracingEnabled: boolean;
  _tracingContext: TracingContext;
  _modelName: string;
  pushed: [Frame, FrameDirection][] = [];
  tasks: Task<unknown>[] = [];

  constructor(tracingEnabled = true) {
    this.tracingContext = new TracingContext();
    // The decorator reads these, as it does on a service.
    this._tracingEnabled = tracingEnabled;
    this._tracingContext = this.tracingContext;
    this._modelName = "rt-model";
  }

  async pushFrame(frame: Frame, direction: FrameDirection = FrameDirection.DOWNSTREAM) {
    this.pushed.push([frame, direction]);
  }

  async startLlmUsageMetrics(_tokens: LLMTokenUsage) {}

  async cleanup() {}

  createTask<T>(fn: () => Promise<T>, name?: string): Task<T> {
    const task = createTask(fn, name);
    this.tasks.push(task as Task<unknown>);
    return task;
  }
}

const Stub = tracedRealtimeLlm(_Stub as any) as unknown as typeof _Stub;

const _GRACE_SECS = 0.05;

// `asyncio` for the tracing decorators, with a fixed grace period. The reply
// export grace period is the decorators' only sleep, so every sleep there
// lasts `graceSecs`. Like upstream's monkeypatch of `asyncio` in the module.
let graceSecs = _GRACE_SECS;
mock.module("@pipedog/asyncio", () => ({
  ...originalAsyncio,
  sleep: (_delay: number) => realSleep(graceSecs),
}));

/** Let the grace period run out so pending replies export. */
async function _settle(): Promise<void> {
  await realSleep(_GRACE_SECS * 3);
}

function _usage(
  prompt = 10,
  completion = 5,
  kw: Partial<LLMTokenUsageOptions> = {},
): LLMTokenUsage {
  return new LLMTokenUsage({
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    ...kw,
  });
}

function _ttfb(processor: string, value: number): MetricsFrame {
  return new MetricsFrame({ data: [new TTFBMetricsData({ processor, value })] });
}

function _audio(): TTSAudioRawFrame {
  return new TTSAudioRawFrame({
    audio: new Uint8Array([0, 0]),
    sampleRate: 16000,
    numChannels: 1,
  });
}

function _transcription(text: string): TranscriptionFrame {
  return new TranscriptionFrame({ text, userId: "", timestamp: "", finalized: false });
}

describe.skipIf(!HAS_OPENTELEMETRY)("test_traced_realtime_llm", () => {
  let exporter: InstanceType<OtelSdk["InMemorySpanExporter"]>;
  let previous: OpenTelemetryModules | null = null;
  let tracer: OtelTracer;
  let svc: _Stub;

  // Upstream attaches the processor to the global provider (which can only be
  // set once per process); here the registered API's `trace.getTracer` is
  // pointed at our own provider instead.
  beforeAll(() => {
    const otelSdk = sdk as OtelSdk;
    const otelApi = api as OtelApi;
    exporter = new otelSdk.InMemorySpanExporter();
    const processor = new otelSdk.SimpleSpanProcessor(exporter);
    const provider = new otelSdk.BasicTracerProvider({ spanProcessors: [processor] });
    const trace = Object.create(otelApi.trace) as OtelApi["trace"];
    trace.getTracer = (name: string, version?: string) => provider.getTracer(name, version);
    tracer = provider.getTracer("pipecat");
    previous = getOpenTelemetry();
    registerOpenTelemetry({ api: { ...otelApi, trace, context: otelApi.context } });
  });

  afterAll(() => {
    registerOpenTelemetry(previous);
    mock.module("@pipedog/asyncio", () => originalAsyncio);
  });

  beforeEach(() => {
    exporter.reset();
    graceSecs = _GRACE_SECS;
    svc = new Stub();
  });

  afterEach(() => {
    graceSecs = _GRACE_SECS;
  });

  function _spans(name = "llm_response"): ReadableSpan[] {
    return exporter.getFinishedSpans().filter((s) => s.name === name);
  }

  function _one(name = "llm_response"): ReadableSpan {
    const spans = _spans(name);
    expect(spans.length).toEqual(1);
    return spans[0]!;
  }

  function _two(name = "llm_response"): [ReadableSpan, ReadableSpan] {
    const spans = _spans(name);
    expect(spans.length).toEqual(2);
    return [spans[0]!, spans[1]!];
  }

  /** Open a turn span, make it current on `ctx`, and return it. */
  function _turnContext(ctx: TracingContext, name: string) {
    const span = tracer.startSpan(name) as ReturnType<OtelTracer["startSpan"]> & {
      spanContext(): { spanId: string; traceId: string; traceFlags: number };
    };
    ctx.setTurnContext(span.spanContext() as any);
    return span;
  }

  /** User stops speaking, the model replies, End, then usage. */
  async function _normalReply(
    s: _Stub,
    options: { speechEnd?: number | null; text?: string; usage?: boolean } = {},
  ): Promise<void> {
    const speechEnd = options.speechEnd ?? null;
    const text = options.text ?? "Hi there.";
    const usage = options.usage ?? true;
    if (speechEnd !== null) {
      await s.pushFrame(
        new VADUserStoppedSpeakingFrame({ stopSecs: 0.2, timestamp: speechEnd + 0.2 }),
      );
    }
    await s.pushFrame(new LLMFullResponseStartFrame());
    await s.pushFrame(new LLMTextFrame({ text }));
    await s.pushFrame(_audio());
    await s.pushFrame(new LLMFullResponseEndFrame());
    if (usage) {
      await s.startLlmUsageMetrics(_usage());
    }
    await _settle();
  }

  // -------------------------------------------------------------------------
  // Reply spans
  // -------------------------------------------------------------------------

  test("test_normal_reply_starts_at_speech_end_with_attributes", async () => {
    const speechEnd = time() - 1.0;
    await svc.pushFrame(_transcription("What time is it?"), UP);
    const beforeEnd = timeNs();
    await _normalReply(svc, { speechEnd });

    const span = _one();
    expect(ns(span.startTime)).toEqual(Math.trunc(speechEnd * 1e9));
    expect(ns(span.endTime)).toBeGreaterThanOrEqual(beforeEnd);
    const attrs = span.attributes;
    expect(attrs["gen_ai.provider.name"]).toEqual("_stub");
    expect(attrs["gen_ai.request.model"]).toEqual("rt-model");
    expect(attrs["gen_ai.operation.name"]).toEqual("chat");
    expect(attrs["gen_ai.output.type"]).toEqual("speech");
    expect(attrs.input).toEqual("What time is it?");
    expect(attrs.input_modality).toEqual("AUDIO");
    expect(attrs.output).toEqual("Hi there.");
    expect(attrs.output_modality).toEqual("AUDIO");
    expect(attrs["gen_ai.usage.input_tokens"]).toEqual(10);
    expect(attrs["gen_ai.usage.output_tokens"]).toEqual(5);
    expect(attrs["llm.interrupted"]).toBe(false);
  });

  test("test_usage_and_transcript_after_end_are_waited_for", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Sure." }));
    const endBefore = timeNs();
    await svc.pushFrame(new LLMFullResponseEndFrame());
    const endAfter = timeNs();
    expect(_spans()).toEqual([]);

    await svc.startLlmUsageMetrics(_usage());
    // still waiting for the transcript
    expect(_spans()).toEqual([]);

    await svc.pushFrame(_transcription("Hello."), UP);
    // the transcript may come in several pieces
    expect(_spans()).toEqual([]);

    await _settle();
    const span = _one();
    expect(span.attributes.input).toEqual("Hello.");
    expect(span.attributes["gen_ai.usage.input_tokens"]).toEqual(10);
    // The span ends when the End frame passed, not when the late data arrived.
    expect(ns(span.endTime)).toBeGreaterThanOrEqual(endBefore);
    expect(ns(span.endTime)).toBeLessThanOrEqual(endAfter);
  });

  test("test_transcript_sentences_after_usage_all_belong_to_the_reply", async () => {
    // Gemini Live pushes one TranscriptionFrame per sentence, often after the
    // reply has ended and its usage has arrived.
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Sunny, 21 degrees." }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await svc.pushFrame(_transcription("What's the weather in Rome?"), UP);
    await svc.pushFrame(_transcription(" Use Celsius."), UP);
    expect(_spans()).toEqual([]);

    // The next reply closes the pending one without waiting for the grace period.
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(_transcription("Thanks."), UP);
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await _settle();

    const [first, second] = _two();
    expect(first.attributes.input).toEqual("What's the weather in Rome? Use Celsius.");
    expect(second.attributes.input).toEqual("Thanks.");
  });

  test("test_reply_without_speech_exports_as_soon_as_usage_arrives", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Hello! How can I help?" }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    expect(_spans()).toEqual([]);
    await svc.startLlmUsageMetrics(_usage());
    const span = _one();
    expect("input" in span.attributes).toBe(false);
  });

  test("test_grace_period_exports_an_incomplete_reply", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Hi there." }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    expect(_spans()).toEqual([]);

    await _settle();
    const span = _one();
    expect("gen_ai.usage.input_tokens" in span.attributes).toBe(false);
    expect(span.attributes.output).toEqual("Hi there.");
  });

  test("test_interruption_with_late_usage_and_duplicate_end", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(_transcription("Tell me a story"), UP);
    await svc.pushFrame(new LLMTextFrame({ text: "Let me tell you a long" }));
    const onset = time();
    await svc.pushFrame(
      new VADUserStartedSpeakingFrame({ startSecs: 0.1, timestamp: onset + 0.1 }),
    );
    await svc.pushFrame(new InterruptionFrame());
    // The cancelled response finishes: End again, then its usage.
    await svc.pushFrame(new LLMFullResponseEndFrame());
    expect(_spans()).toEqual([]);
    await svc.startLlmUsageMetrics(_usage(3, 1));

    await _settle();
    const span = _one();
    expect(span.attributes.input).toEqual("Tell me a story");
    expect(span.attributes["llm.interrupted"]).toBe(true);
    expect(span.attributes["gen_ai.usage.input_tokens"]).toEqual(3);
    expect(ns(span.endTime)).toEqual(Math.trunc(onset * 1e9));
  });

  test("test_barge_in_transcript_goes_to_the_next_reply", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(_transcription("First question"), UP);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Answer one" }));
    await svc.pushFrame(new VADUserStartedSpeakingFrame({ startSecs: 0.1 }));
    // The user is speaking again, so this transcript is theirs, not the first reply's.
    await svc.pushFrame(_transcription("Second question"), UP);
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Answer two" }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    await _settle();
    const [first, second] = _two();
    expect(first.attributes.input).toEqual("First question");
    expect(first.attributes.output).toEqual("Answer one");
    expect(second.attributes.input).toEqual("Second question");
    expect(second.attributes.output).toEqual("Answer two");
  });

  test("test_duplicate_starts_make_one_span_and_a_bare_end_makes_none", async () => {
    await svc.pushFrame(new LLMFullResponseEndFrame());
    expect(_spans()).toEqual([]);

    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "One reply" }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await svc.pushFrame(new LLMFullResponseEndFrame());

    const span = _one();
    expect(span.attributes.output).toEqual("One reply");
  });

  test("test_upstream_copies_of_broadcast_frames_are_ignored", async () => {
    const longAgo = time() - 60;
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2, timestamp: longAgo }), UP);
    const before = timeNs();
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(ns(span.startTime)).toBeGreaterThanOrEqual(before);
  });

  test("test_user_stopped_speaking_is_the_fallback_start_and_a_late_one_is_ignored", async () => {
    const before = timeNs();
    await svc.pushFrame(new UserStoppedSpeakingFrame());
    const after = timeNs();
    await svc.pushFrame(_transcription("Hi"), UP);
    await realSleep(0.01);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    // A turn strategy ends the user turn after the service already started replying.
    await svc.pushFrame(new UserStoppedSpeakingFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    await _settle();
    const span = _one();
    expect(ns(span.startTime)).toBeGreaterThanOrEqual(before);
    expect(ns(span.startTime)).toBeLessThanOrEqual(after);
    expect(span.attributes.input).toEqual("Hi");

    // The late stop must not become the next reply's start either.
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await _settle();
    const [, second] = _two();
    expect(ns(second.startTime)).toBeGreaterThan(after);
  });

  test("test_barge_in_after_a_late_user_stop_ends_the_reply_at_the_new_onset", async () => {
    // The service's own VAD starts the reply before the turn strategy's stop.
    await svc.pushFrame(new ProposedUserStartedSpeakingFrame());
    await svc.pushFrame(new UserStartedSpeakingFrame());
    await realSleep(0.01);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new UserStoppedSpeakingFrame());
    await realSleep(0.1);
    const beforeBargeIn = timeNs();
    await svc.pushFrame(new ProposedUserStartedSpeakingFrame());
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());

    await _settle();
    const span = _one();
    expect(span.attributes["llm.interrupted"]).toBe(true);
    expect(ns(span.endTime)).toBeGreaterThanOrEqual(beforeBargeIn);
  });

  test("test_vad_speech_end_wins_over_user_stopped_speaking", async () => {
    const speechEnd = time() - 2.0;
    await svc.pushFrame(
      new VADUserStoppedSpeakingFrame({ stopSecs: 0.2, timestamp: speechEnd + 0.2 }),
    );
    await svc.pushFrame(new UserStoppedSpeakingFrame());
    await svc.pushFrame(_transcription("Hi"), UP);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    await _settle();
    const span = _one();
    expect(ns(span.startTime)).toEqual(Math.trunc(speechEnd * 1e9));
  });

  test("test_reply_with_no_speech_before_it_has_no_input", async () => {
    const before = timeNs();
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Hello! I'm your assistant." }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(ns(span.startTime)).toBeGreaterThanOrEqual(before);
    expect("input" in span.attributes).toBe(false);
    expect("input_modality" in span.attributes).toBe(false);
  });

  test("test_reply_is_parented_to_the_turn_of_its_speech_end", async () => {
    const turnA = _turnContext(svc.tracingContext, "turn");
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(_transcription("Hi"), UP);
    turnA.end();
    const turnB = _turnContext(svc.tracingContext, "turn");
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    turnB.end();

    await _settle();
    const span = _one();
    expect(span.parentSpanContext?.spanId).toEqual(turnA.spanContext().spanId);
  });

  test("test_reply_without_speech_end_is_parented_to_the_current_turn", async () => {
    const turn = _turnContext(svc.tracingContext, "turn");
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    turn.end();

    const span = _one();
    expect(span.parentSpanContext?.spanId).toEqual(turn.spanContext().spanId);
  });

  for (const closer of ["end_frame", "cancel_frame", "cleanup"]) {
    test(`test_pipeline_end_closes_an_open_reply[${closer}]`, async () => {
      await svc.pushFrame(new LLMFullResponseStartFrame());
      await svc.pushFrame(new LLMTextFrame({ text: "Bye" }));
      if (closer === "end_frame") {
        await svc.pushFrame(new EndFrame());
      } else if (closer === "cancel_frame") {
        await svc.pushFrame(new CancelFrame());
      } else {
        await svc.cleanup();
      }

      const span = _one();
      expect(span.attributes.output).toEqual("Bye");
      expect(span.attributes["llm.interrupted"]).toBe(true);
    });
  }

  test("test_pipeline_end_exports_a_pending_reply", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    expect(_spans()).toEqual([]);
    await svc.pushFrame(new EndFrame());
    const span = _one();
    expect(span.attributes["llm.interrupted"]).toBe(false);
  });

  for (const closer of ["end_frame", "next_reply"]) {
    test(`test_exporting_a_reply_cancels_its_grace_timer[${closer}]`, async () => {
      graceSecs = 10.0;
      await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
      await svc.pushFrame(new LLMFullResponseStartFrame());
      await svc.pushFrame(new LLMFullResponseEndFrame());
      await svc.startLlmUsageMetrics(_usage());
      expect(svc.tasks.length).toBeGreaterThan(0);
      if (closer === "end_frame") {
        await svc.pushFrame(new EndFrame());
      } else {
        await svc.pushFrame(new LLMFullResponseStartFrame());
      }
      await realSleep(0);

      expect(_spans().length).toEqual(1);
      expect(svc.tasks.every((task) => task.done())).toBe(true);
    });
  }

  test("test_pipeline_end_mid_reply_leaves_no_grace_timer", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new EndFrame());
    await svc.cleanup();

    const span = _one();
    expect(span.attributes["llm.interrupted"]).toBe(true);
    expect(svc.tasks).toEqual([]);
  });

  test("test_tts_text_is_the_fallback_output_including_text_before_start", async () => {
    const tts = new TTSTextFrame({ text: "Weather", textType: TextType.SENTENCE });
    await svc.pushFrame(tts);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    const tts2 = new TTSTextFrame({ text: "today", textType: TextType.SENTENCE });
    await svc.pushFrame(tts2);
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(span.attributes.output).toEqual("Weather today");
    expect(span.attributes.output_modality).toEqual("TEXT");
    expect(span.attributes["gen_ai.output.type"]).toEqual("text");
  });

  test("test_llm_text_is_preferred_over_tts_text", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Hello " }));
    await svc.pushFrame(new TTSTextFrame({ text: "Hello", textType: TextType.SENTENCE }));
    await svc.pushFrame(new LLMTextFrame({ text: "world." }));
    await svc.pushFrame(new TTSTextFrame({ text: "world.", textType: TextType.SENTENCE }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(span.attributes.output).toEqual("Hello world.");
  });

  test("test_ttfb_before_start_belongs_to_the_next_reply", async () => {
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(_ttfb("stub-realtime", 0.42));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(_ttfb("stub-realtime", 0.99));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await svc.pushFrame(_transcription("Hi"), UP);

    await _settle();
    const span = _one();
    expect(span.attributes["metrics.ttfb"]).toEqual(0.42);
    expect(span.attributes["gen_ai.response.time_to_first_chunk"]).toEqual(0.42);
  });

  test("test_metrics_from_other_processors_are_ignored", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(_ttfb("some-stt", 0.31));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect("metrics.ttfb" in span.attributes).toBe(false);
  });

  test("test_partial_usage_reports_are_summed", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.startLlmUsageMetrics(_usage(100, 10, { reasoningTokens: 4 }));
    await svc.startLlmUsageMetrics(_usage(20, 5, { inputAudioTokens: 7 }));
    await svc.pushFrame(new LLMFullResponseEndFrame());

    const span = _one();
    const attrs = span.attributes;
    expect(attrs["gen_ai.usage.input_tokens"]).toEqual(120);
    expect(attrs["gen_ai.usage.output_tokens"]).toEqual(15);
    expect(attrs["gen_ai.usage.reasoning.output_tokens"]).toEqual(4);
    expect(attrs["gen_ai.usage.audio.input_tokens"]).toEqual(7);
  });

  test("test_tracing_disabled_records_nothing", async () => {
    const svc = new Stub(false);
    await _normalReply(svc, { speechEnd: time() });
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "f", toolCallId: "c1", arguments: {} }),
    );
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Interrupted reply end times
  // -------------------------------------------------------------------------

  test("test_interrupted_reply_ends_at_the_vad_onset", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await realSleep(0.01);
    const onset = time();
    await svc.pushFrame(
      new VADUserStartedSpeakingFrame({ startSecs: 0.15, timestamp: onset + 0.15 }),
    );
    await realSleep(0.01);
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(ns(span.endTime)).toEqual(Math.trunc(onset * 1e9));
  });

  test("test_interrupted_reply_ends_at_the_services_proposed_start", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await realSleep(0.01);
    const before = timeNs();
    await svc.pushFrame(new ProposedUserStartedSpeakingFrame());
    const after = timeNs();
    await realSleep(0.01);
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(ns(span.endTime)).toBeGreaterThanOrEqual(before);
    expect(ns(span.endTime)).toBeLessThanOrEqual(after);
  });

  /** OpenAI Realtime pushes End from _handle_interruption, before the InterruptionFrame. */
  test("test_end_pushed_by_the_interruption_handler_still_counts_as_interrupted", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Once upon a time" }));
    await realSleep(0.01);
    const onset = time();
    await svc.pushFrame(new ProposedUserStartedSpeakingFrame());
    await realSleep(0.01);
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(span.attributes["llm.interrupted"]).toBe(true);
    expect(Math.abs(ns(span.endTime) - Math.trunc(onset * 1e9))).toBeLessThan(5_000_000);
  });

  test("test_interruption_after_a_normally_ended_reply_leaves_it_alone", async () => {
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMFullResponseEndFrame());
    const endNs = timeNs();
    await realSleep(0.01);
    // The user speaks later, during silence; the aggregator still broadcasts an interruption.
    await svc.pushFrame(new VADUserStartedSpeakingFrame({ startSecs: 0.0 }));
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());

    const span = _one();
    expect(span.attributes["llm.interrupted"]).toBe(false);
    expect(ns(span.endTime)).toBeLessThanOrEqual(endNs);
  });

  test("test_interrupted_reply_never_ends_before_its_start", async () => {
    // The user was already speaking when the reply started (e.g. a tool
    // follow-up colliding with the next utterance).
    await svc.pushFrame(new VADUserStartedSpeakingFrame({ startSecs: 0.1 }));
    await realSleep(0.01);
    await svc.pushFrame(new LLMFullResponseStartFrame());
    // The utterance under way is not the follow-up's input, even though it
    // arrives while the follow-up is open.
    await svc.pushFrame(_transcription("Actually, wait."), UP);
    await svc.pushFrame(new InterruptionFrame());
    await svc.startLlmUsageMetrics(_usage());
    await svc.pushFrame(new VADUserStoppedSpeakingFrame({ stopSecs: 0.2 }));
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Sure, go ahead." }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage());
    await _settle();

    const [followUp, answer] = _two();
    expect(ns(followUp.endTime)).toEqual(ns(followUp.startTime));
    expect("input" in followUp.attributes).toBe(false);
    expect(answer.attributes.input).toEqual("Actually, wait.");
  });

  // -------------------------------------------------------------------------
  // Tool call spans
  // -------------------------------------------------------------------------

  test("test_tool_call_span_covers_in_progress_to_final_result", async () => {
    const turn = _turnContext(svc.tracingContext, "turn");
    await svc.pushFrame(
      new FunctionCallInProgressFrame({
        functionName: "get_weather",
        toolCallId: "c1",
        arguments: { city: "Rome" },
      }),
    );
    expect(_spans("llm_tool_call")).toEqual([]);
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "get_weather",
        toolCallId: "c1",
        arguments: { city: "Rome" },
        result: { temp_c: 21 },
      }),
    );
    turn.end();

    const span = _one("llm_tool_call");
    const attrs = span.attributes;
    expect(attrs["gen_ai.operation.name"]).toEqual("execute_tool");
    expect(attrs["gen_ai.tool.name"]).toEqual("get_weather");
    expect(attrs["gen_ai.tool.call.id"]).toEqual("c1");
    expect(attrs["gen_ai.tool.call.arguments"]).toEqual('{"city": "Rome"}');
    expect(attrs["gen_ai.tool.call.result"]).toEqual('{"temp_c": 21}');
    expect(span.parentSpanContext?.spanId).toEqual(turn.spanContext().spanId);
    expect(span.status.code).toEqual(StatusCode.UNSET);
  });

  test("test_tool_only_response_without_start_frame_opens_a_reply", async () => {
    // OpenAI Realtime pushes no LLMFullResponseStartFrame for a response that
    // only calls a tool: the function call frames, then usage and End from
    // response.done, then a Start for the follow-up response.
    const speechEnd = time() - 0.5;
    await svc.pushFrame(
      new VADUserStoppedSpeakingFrame({ stopSecs: 0.2, timestamp: speechEnd + 0.2 }),
    );
    await svc.pushFrame(_transcription("Weather in Rome?"), UP);
    await svc.pushFrame(
      new FunctionCallInProgressFrame({
        functionName: "get_weather",
        toolCallId: "c1",
        arguments: { city: "Rome" },
      }),
    );
    await svc.startLlmUsageMetrics(_usage(7, 2));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "get_weather",
        toolCallId: "c1",
        arguments: { city: "Rome" },
        result: { temp_c: 21 },
      }),
    );
    await svc.pushFrame(new LLMFullResponseStartFrame());
    await svc.pushFrame(new LLMTextFrame({ text: "Sunny, 21 degrees." }));
    await svc.pushFrame(new LLMFullResponseEndFrame());
    await svc.startLlmUsageMetrics(_usage(9, 4));

    const [toolReply, followUp] = _two();
    expect(ns(toolReply.startTime)).toEqual(Math.trunc(speechEnd * 1e9));
    expect(toolReply.attributes.input).toEqual("Weather in Rome?");
    expect(toolReply.attributes["gen_ai.usage.input_tokens"]).toEqual(7);
    expect("output" in toolReply.attributes).toBe(false);
    expect(followUp.attributes.output).toEqual("Sunny, 21 degrees.");
    expect(followUp.attributes["gen_ai.usage.input_tokens"]).toEqual(9);
    const tool = _one("llm_tool_call");
    expect(tool.attributes["gen_ai.tool.name"]).toEqual("get_weather");
  });

  test("test_tool_call_error_sets_error_status", async () => {
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "boom", toolCallId: "c2", arguments: {} }),
    );
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "boom",
        toolCallId: "c2",
        arguments: {},
        result: "The tool failed.",
        error: "ValueError: nope",
      }),
    );

    const span = _one("llm_tool_call");
    expect(span.status.code).toEqual(StatusCode.ERROR);
    expect(span.attributes["error.type"]).toEqual("tool_error");
  });

  test("test_intermediate_result_keeps_the_tool_span_open", async () => {
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "slow", toolCallId: "c3", arguments: {} }),
    );
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "slow",
        toolCallId: "c3",
        arguments: {},
        result: "working...",
        properties: new FunctionCallResultProperties({ isFinal: false }),
      }),
    );
    expect(_spans("llm_tool_call")).toEqual([]);
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "slow",
        toolCallId: "c3",
        arguments: {},
        result: "done",
        properties: new FunctionCallResultProperties({ isFinal: true }),
      }),
    );
    const span = _one("llm_tool_call");
    expect(span.attributes["gen_ai.tool.call.result"]).toEqual('"done"');
  });

  test("test_cancelled_tool_call_is_marked", async () => {
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "slow", toolCallId: "c4", arguments: {} }),
    );
    await svc.pushFrame(new FunctionCallCancelFrame({ functionName: "slow", toolCallId: "c4" }));

    const span = _one("llm_tool_call");
    expect(span.attributes["tool.cancelled"]).toBe(true);
  });

  test("test_tool_attributes_are_truncated", async () => {
    const big = { blob: "x".repeat(5000) };
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "big", toolCallId: "c5", arguments: big }),
    );
    await svc.pushFrame(
      new FunctionCallResultFrame({
        functionName: "big",
        toolCallId: "c5",
        arguments: big,
        result: big,
      }),
    );

    const span = _one("llm_tool_call");
    const args = span.attributes["gen_ai.tool.call.arguments"] as string;
    expect(args.length).toEqual(2003);
    expect(args.endsWith("...")).toBe(true);
    expect((span.attributes["gen_ai.tool.call.result"] as string).length).toEqual(2003);
  });

  test("test_pipeline_end_closes_open_tool_calls", async () => {
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "slow", toolCallId: "c6", arguments: {} }),
    );
    await svc.pushFrame(new EndFrame());

    const span = _one("llm_tool_call");
    expect(span.attributes["tool.cancelled"]).toBe(true);
  });

  test("test_upstream_tool_frames_are_ignored", async () => {
    await svc.pushFrame(
      new FunctionCallInProgressFrame({ functionName: "f", toolCallId: "c7", arguments: {} }),
      UP,
    );
    await svc.pushFrame(new EndFrame());
    expect(_spans("llm_tool_call")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Decorator mechanics
// ---------------------------------------------------------------------------

test("test_decorating_a_subclass_wraps_once", () => {
  class Child extends Stub {}

  expect(tracedRealtimeLlm(Child as any)).toBe(Child);
  expect(Child.prototype.pushFrame).toBe(Stub.prototype.pushFrame);
});
