// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ttfat_metrics.py

/**
 * Tests for time-to-first-answer-token (TTFAT) metrics.
 *
 * PORTING NOTES:
 * - `patch.object(service, name, fake)` → the fake is assigned on the instance
 *   and the original restored afterwards.
 * - `pytest.approx(x, abs=e)` → `Math.abs(a - x) <= e`; bare `pytest.approx(x)`
 *   (relative 1e-6) → `toBeCloseTo`.
 * - Google chunks are built as plain objects with the JS SDK's camelCase field
 *   names instead of the google-genai pydantic models; the service only reads
 *   those fields. Anthropic `SimpleNamespace` events are plain objects.
 * - Google services are imported by relative path from `@pipedog/google`,
 *   which this package does not depend on.
 * - `StreamingGoogleLLMService` sets its canned chunks after `super()` (a TS
 *   constructor cannot use `this` before it) and builds the client again.
 */

import { describe, expect, mock, test } from "bun:test";
import { time } from "@pipedog/asyncio";
import { LLMContextFrame, LLMTextFrame, MetricsFrame } from "@pipedog/core/frames/frames";
import { TTFATMetricsData, TTFBMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { FrameProcessorMetrics } from "@pipedog/core/processors/metrics/frame_processor_metrics";
import { runTest } from "@pipedog/core/tests/utils";
import { LLMTurnCompletionLLMExtension } from "@pipedog/core/turns/user_stop/llm_turn_completion/llm_extension";
import { GeminiLiveLLMService } from "../../google/src/gemini_live/llm.ts";
import { GoogleLLMService } from "../../google/src/llm.ts";
import { AnthropicLLMService } from "../src/llm.ts";

type Internals = any;

/** Assign `value` to `obj[name]`, returning a function that restores it. */
function patchObject(obj: Internals, name: string, value: unknown): () => void {
  const had = Object.hasOwn(obj, name);
  const original = obj[name];
  obj[name] = value;
  return () => {
    if (had) {
      obj[name] = original;
    } else {
      delete obj[name];
    }
  };
}

/** Run `fn` with the patches applied, restoring them afterwards. */
async function withPatches<T>(restores: (() => void)[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    for (const restore of restores.reverse()) {
      restore();
    }
  }
}

/** `assert value == pytest.approx(expected, abs=tol)`. */
function expectApprox(value: number, expected: number, tol: number): void {
  expect(Math.abs(value - expected)).toBeLessThanOrEqual(tol);
}

/** A streamed chunk carrying model output. */
function _googleChunk(text: string): Record<string, unknown> {
  return {
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
  };
}

/** A streamed chunk carrying a tool call. */
function _googleChunkWithFunctionCall(name: string): Record<string, unknown> {
  return {
    candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: {} } }] } }],
  };
}

/** An API call that returns the chunks as a stream. */
function _stream(chunks: Iterable<unknown>) {
  async function* generator(): AsyncGenerator<unknown> {
    for (const chunk of chunks) {
      yield chunk;
    }
  }
  return mock(async (..._args: unknown[]) => generator());
}

/** A Google LLM service whose client streams canned chunks. */
class StreamingGoogleLLMService extends GoogleLLMService {
  chunks: Iterable<unknown> | undefined;

  constructor(chunks: Iterable<unknown>, options: Record<string, unknown> = {}) {
    super({ apiKey: "test-key", ...options });
    this.chunks = chunks;
    this.createClient();
  }

  override createClient(): void {
    // Called by the base constructor before the chunks are set.
    if (this.chunks === undefined) {
      return;
    }
    (this as Internals)._client = { models: { generateContentStream: _stream(this.chunks) } };
  }
}

/** An Anthropic LLM service whose client streams canned events. */
function _anthropicService(events: Iterable<unknown>): AnthropicLLMService {
  const client = { beta: { messages: { create: _stream(events) } } };
  return new AnthropicLLMService({ apiKey: "test-key", client });
}

/** Run one LLM response and return the frames pushed downstream. */
async function _runContext(service: Internals, options: { pipelineParams?: PipelineParams } = {}) {
  const [down] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context: new LLMContext() })],
    ...options,
  });
  return down;
}

/** TTFAT measurement in the metrics collector. */
describe("TestTTFATMetrics", () => {
  function _makeMetrics(): FrameProcessorMetrics {
    const m = new FrameProcessorMetrics();
    m.setProcessorName("TestLLM");
    return m;
  }

  /** Run a TTFB measurement of `ttfb` seconds, which arms TTFAT. */
  async function _measureTtfb(
    m: FrameProcessorMetrics,
    start: number,
    ttfb: number,
    { reportOnlyInitialTtfb = false }: { reportOnlyInitialTtfb?: boolean } = {},
  ): Promise<void> {
    await m.startTtfbMetrics({ startTime: start, reportOnlyInitialTtfb });
    await m.stopTtfbMetrics({ endTime: start + ttfb });
  }

  test("test_ttfat_carries_breakdown", async () => {
    const m = _makeMetrics();
    const start = time();
    await _measureTtfb(m, start, 0.2);

    const frame = await m.stopTtfatMetrics({ endTime: start + 0.9 });
    expect(frame).not.toBeNull();
    const data = frame!.data[0] as TTFATMetricsData;
    expect(data).toBeInstanceOf(TTFATMetricsData);
    expectApprox(data.ttfat, 0.9, 1e-3);
    expectApprox(data.ttfb, 0.2, 1e-3);
    expectApprox(data.thinkingTime, 0.7, 1e-3);
    expect(data.ttfat).toBeCloseTo(data.ttfb + data.thinkingTime, 6);
  });

  /** The two measurements share a start, so TTFAT is never the gap alone. */
  test("test_ttfat_measures_from_the_request_not_from_ttfb", async () => {
    const m = _makeMetrics();
    const start = time();
    await _measureTtfb(m, start, 0.5);

    const frame = await m.stopTtfatMetrics({ endTime: start + 0.6 });
    expect(frame).not.toBeNull();
    const data = frame!.data[0] as TTFATMetricsData;
    expectApprox(data.ttfat, 0.6, 1e-3);
    expectApprox(data.thinkingTime, 0.1, 1e-3);
  });

  test("test_answer_token_arriving_with_first_output_reports_no_thinking", async () => {
    const m = _makeMetrics();
    const start = time();
    await _measureTtfb(m, start, 0.3);

    const frame = await m.stopTtfatMetrics({ endTime: start + 0.3 });
    expect(frame).not.toBeNull();
    expectApprox((frame!.data[0] as TTFATMetricsData).thinkingTime, 0.0, 1e-3);
  });

  test("test_ttfat_reported_once_per_response", async () => {
    const m = _makeMetrics();
    const start = time();
    await _measureTtfb(m, start, 0.1);

    expect(await m.stopTtfatMetrics({ endTime: start + 0.4 })).not.toBeNull();
    // Later tokens in the same response do not re-report.
    expect(await m.stopTtfatMetrics({ endTime: start + 0.5 })).toBeNull();
  });

  /** Nothing arms TTFAT if the response produced no output at all. */
  test("test_no_metric_without_ttfb", async () => {
    const m = _makeMetrics();
    expect(await m.stopTtfatMetrics({ endTime: time() })).toBeNull();
  });

  /** A response cut off before its answer token reports nothing. */
  test("test_interrupted_response_does_not_leak_into_the_next", async () => {
    const m = _makeMetrics();
    const first = time();
    await _measureTtfb(m, first, 0.2);
    // No answer token arrives; the next request starts instead.
    const second = first + 10.0;
    await _measureTtfb(m, second, 0.3);

    const frame = await m.stopTtfatMetrics({ endTime: second + 0.8 });
    expect(frame).not.toBeNull();
    const data = frame!.data[0] as TTFATMetricsData;
    // Measured against the second request, not the abandoned first.
    expectApprox(data.ttfat, 0.8, 1e-3);
    expectApprox(data.thinkingTime, 0.5, 1e-3);
  });

  /** `reportOnlyInitialTtfb` stops later requests measuring anything at all. */
  test("test_interrupted_response_does_not_leak_when_reporting_only_initial_ttfb", async () => {
    const m = _makeMetrics();
    const first = time();
    await _measureTtfb(m, first, 0.2, { reportOnlyInitialTtfb: true });
    // No answer token arrives; the next request starts instead. Its TTFB
    // goes unmeasured, so there is no request start to measure TTFAT from.
    const second = first + 10.0;
    await _measureTtfb(m, second, 0.3, { reportOnlyInitialTtfb: true });

    expect(await m.stopTtfatMetrics({ endTime: second + 0.8 })).toBeNull();
  });
});

/** Which services report TTFAT, and when they record it. */
describe("TestTTFATServiceReporting", () => {
  test("test_text_service_reports_ttfat", () => {
    expect(new GoogleLLMService({ apiKey: "test-key" }).reportsTtfat).toBe(true);
  });

  test("test_speech_to_speech_service_does_not_report_ttfat", () => {
    expect(new GeminiLiveLLMService({ apiKey: "test-key" }).reportsTtfat).toBe(false);
  });

  /**
   * The measurement belongs to the model, not to what the pipeline does next.
   *
   * Turn-completion filtering can hold a response's text back or drop it, so
   * recording TTFAT downstream of that would time the filter instead.
   */
  test("test_recorded_even_when_turn_completion_withholds_the_text", async () => {
    // The incomplete marker opens the response, so none of its text is spoken.
    const service: Internals = new StreamingGoogleLLMService([_googleChunk("○ Hello")]);
    service.addExtension(new LLMTurnCompletionLLMExtension());

    const stopTtfat = mock(async (..._args: unknown[]) => {});
    const down = await withPatches([patchObject(service, "stopTtfatMetrics", stopTtfat)], () =>
      _runContext(service),
    );

    // TTFAT should be recorded when the model produces the token
    expect(stopTtfat.mock.calls.length).toBeGreaterThan(0);
    // no text reaches the pipeline
    expect(down.filter((f) => f instanceof LLMTextFrame)).toHaveLength(0);
  });

  /** The full path: a streamed response emits TTFAT alongside TTFB. */
  test("test_streamed_response_pushes_a_ttfat_frame", async () => {
    const service = new StreamingGoogleLLMService([_googleChunk("Hello")]);

    const down = await _runContext(service, {
      pipelineParams: new PipelineParams({ enableMetrics: true }),
    });

    // The worker reports zeroed metrics on start.
    const [, ...reported] = down.filter((f) => f instanceof MetricsFrame) as MetricsFrame[];
    const metrics = reported.flatMap((f) => f.data);
    const ttfat = metrics.filter((d) => d instanceof TTFATMetricsData) as TTFATMetricsData[];
    const ttfb = metrics.filter((d) => d instanceof TTFBMetricsData);
    // TTFB is still reported on its own
    expect(ttfb).toHaveLength(1);
    // TTFAT is reported once for the response
    expect(ttfat).toHaveLength(1);
    expect(ttfat[0]!.ttfat).toBeGreaterThanOrEqual(ttfat[0]!.ttfb);
    expect(ttfat[0]!.thinkingTime).toBeCloseTo(ttfat[0]!.ttfat - ttfat[0]!.ttfb, 6);
  });
});

/** A tool-only turn ends TTFAT at its first tool call, not at end of stream. */
describe("TestTTFATToolCalls", () => {
  /** Stream canned chunks and report which one ended TTFAT. */
  async function _stopIndex(
    makeService: (chunks: Iterable<unknown>) => Internals,
    chunks: unknown[],
  ): Promise<number | null> {
    const state: { index: number; stoppedAt: number | null } = { index: -1, stoppedAt: null };

    async function fakeStopTtfat(..._args: unknown[]): Promise<void> {
      if (state.stoppedAt === null) {
        state.stoppedAt = state.index;
      }
    }

    function* indexed(): Generator<unknown> {
      for (const [index, chunk] of chunks.entries()) {
        state.index = index;
        yield chunk;
      }
    }

    const service = makeService(indexed());
    await withPatches(
      [
        patchObject(service, "stopTtfatMetrics", fakeStopTtfat),
        patchObject(
          service,
          "runFunctionCalls",
          mock(async () => {}),
        ),
      ],
      () => _runContext(service),
    );

    return state.stoppedAt;
  }

  test("test_google_stops_at_the_tool_call_not_end_of_stream", async () => {
    const chunks = [
      _googleChunkWithFunctionCall("get_weather"),
      // Trailing chunks the model streams before the response ends.
      _googleChunk(""),
      _googleChunk(""),
    ];
    expect(await _stopIndex((c) => new StreamingGoogleLLMService(c), chunks)).toBe(0);
  });

  test("test_anthropic_stops_at_the_tool_call_not_end_of_stream", async () => {
    const events = [
      { type: "message_start", message: { usage: null } },
      {
        type: "content_block_start",
        content_block: { type: "tool_use", id: "t1", name: "get_weather" },
      },
      // Arguments stream after the call begins; TTFAT must not wait for them.
      { type: "content_block_delta", delta: { partial_json: '{"city":' } },
      { type: "content_block_delta", delta: { partial_json: '"Paris"}' } },
    ];
    expect(await _stopIndex(_anthropicService, events)).toBe(1);
  });

  /** Text and tool calls share one measurement; whichever comes first ends it. */
  test("test_answer_text_before_a_tool_call_wins", async () => {
    const chunks = [
      _googleChunk("Let me look that up."),
      _googleChunkWithFunctionCall("get_weather"),
    ];
    expect(await _stopIndex((c) => new StreamingGoogleLLMService(c), chunks)).toBe(0);
  });
});
