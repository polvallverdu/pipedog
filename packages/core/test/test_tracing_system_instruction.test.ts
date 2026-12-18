// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tracing_system_instruction.py

/**
 * Tests for the system instruction an LLM span records.
 *
 * System instructions can live on the LLM service (`settings.systemInstruction`,
 * the norm) or arrive as an initial system message in the context. The span
 * records the effective value, with the service setting taking priority,
 * matching service behavior.
 */

import { describe, expect, test } from "bun:test";
import { SystemClock } from "../src/clocks/system_clock.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { LLMService } from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { addGeminiLiveSpanAttributes } from "../src/utils/tracing/service_attributes.ts";
import { tracedLlm } from "../src/utils/tracing/service_decorators.ts";
import {
  getOpenTelemetry,
  type OtelApi,
  registerOpenTelemetry,
} from "../src/utils/tracing/setup.ts";
import { TracingContext } from "../src/utils/tracing/tracing_context.ts";

// Upstream skips the suite unless opentelemetry is installed. `@opentelemetry/api`
// is an optional peer of core; it and `@opentelemetry/sdk-trace-base` are core
// devDependencies, so the suite runs here. They are still loaded optionally, as
// upstream does (module names in variables keep TypeScript from requiring them).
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
try {
  api = (await import(OTEL_API)) as unknown as OtelApi;
  sdk = (await import(OTEL_SDK)) as unknown as OtelSdk;
} catch {
  api = null;
  sdk = null;
}
const HAS_OPENTELEMETRY = api !== null && sdk !== null;

const SYSTEM_CONTEXT = new LLMContext({ messages: [{ role: "system", content: "from context" }] });

let exporter: InMemorySpanExporter | null = null;

/** Traces the contexts it runs, as LLM services do. */
class TracedLLMService extends LLMService {
  async runContext(_context: LLMContext): Promise<void> {}

  static {
    const proto = TracedLLMService.prototype;
    proto.runContext = tracedLlm(proto.runContext);
  }
}

/**
 * Build a setup configuration for a processor used outside a pipeline.
 *
 * Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`.
 */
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

// Upstream attaches the processor to the global provider (which can only be set
// once per process); here the registered API's `trace.getTracer` is pointed at
// our own provider instead, which leaves any global provider untouched.
function _installExporter(): InMemorySpanExporter {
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
  return exporter;
}

/** The system instruction the span of a service running `context` records. */
async function _tracedSystemInstruction(
  context: LLMContext,
  systemInstruction: string | null = null,
): Promise<unknown> {
  const spans = _installExporter();
  spans.reset();
  const service = new TracedLLMService({ settings: new LLMSettings({ systemInstruction }) });
  await service.setup(
    frameProcessorSetup(new TaskManager(), {
      enableTracing: true,
      tracingContext: new TracingContext(),
    }),
  );
  await service.runContext(context);
  await service.cleanup();
  const llmSpans = spans.getFinishedSpans().filter((s) => s.name === "llm");
  expect(llmSpans.length).toBe(1);
  const span = llmSpans[0]!;
  expect(span.attributes).toBeDefined();
  return span.attributes?.["gen_ai.system_instructions"] ?? null;
}

describe.skipIf(!HAS_OPENTELEMETRY)("tracing system instruction", () => {
  test("test_settings_system_instruction_takes_priority", async () => {
    expect(await _tracedSystemInstruction(SYSTEM_CONTEXT, "from settings")).toBe("from settings");
  });

  test("test_falls_back_to_context_system_message", async () => {
    expect(await _tracedSystemInstruction(SYSTEM_CONTEXT)).toBe("from context");
  });

  test("test_context_multipart_system_message", async () => {
    const context = new LLMContext({
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "part one." },
            { type: "text", text: "part two." },
          ],
        },
      ],
    });
    expect(await _tracedSystemInstruction(context)).toBe("part one. part two.");
  });

  test("test_none_when_no_instruction_anywhere", async () => {
    expect(await _tracedSystemInstruction(new LLMContext())).toBeNull();
    const userContext = new LLMContext({ messages: [{ role: "user", content: "x" }] });
    expect(await _tracedSystemInstruction(userContext)).toBeNull();
  });

  test("test_gemini_span_attributes_accept_dotted_kwarg", () => {
    // The Gemini Live decorator passes `gen_ai.system_instructions` through
    // `addGeminiLiveSpanAttributes(span, operationAttrs)` — dotted keys must
    // survive the options round trip and land on the span.
    class _FakeSpan {
      attributes: Record<string, unknown> = {};

      setAttribute(key: string, value: unknown) {
        this.attributes[key] = value;
        return this;
      }
    }

    const span = new _FakeSpan();
    addGeminiLiveSpanAttributes(span as any, {
      serviceName: "GeminiLiveLLMService",
      model: "gemini-live",
      operationName: "llm_setup",
      "gen_ai.system_instructions": "be helpful",
    });
    expect(span.attributes["gen_ai.system_instructions"]).toBe("be helpful");
  });
});
