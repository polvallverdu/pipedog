// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_live_tracing.py

/**
 * Tests for the `llm_setup` span of `tracedGeminiLive`.
 *
 * `llm_setup` is the one operation left on this decorator: replies and tool
 * calls are traced by `tracedRealtimeLlm` (see `test_traced_realtime_llm`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FunctionSchema } from "../src/adapters/llm/schemas/function_schema.ts";
import { ToolsSchema } from "../src/adapters/llm/schemas/tools_schema.ts";
import { tracedGeminiLive } from "../src/utils/tracing/service_decorators.ts";
import {
  getOpenTelemetry,
  type OpenTelemetryModules,
  type OtelApi,
  type OtelTracer,
  registerOpenTelemetry,
} from "../src/utils/tracing/setup.ts";

// Upstream skips the suite unless opentelemetry is installed. `@opentelemetry/api`
// is an optional peer of core; it and `@opentelemetry/sdk-trace-base` are core
// devDependencies, so the suite runs here. They are still loaded optionally, as
// upstream does (module names in variables keep TypeScript from requiring them).
const OTEL_API = "@opentelemetry/api";
const OTEL_SDK = "@opentelemetry/sdk-trace-base";

interface ReadableSpan {
  name: string;
  attributes: Record<string, unknown>;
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

class _StubSettings {
  systemInstruction: string | null;

  constructor(systemInstruction: string | null) {
    this.systemInstruction = systemInstruction;
  }

  givenFields(): Record<string, unknown> {
    return {};
  }
}

/** Minimal stand-in exposing only what `tracedGeminiLive` reads. */
class _StubGeminiLiveService {
  _tracingEnabled = true;
  _tracingContext = null;
  _settings = null;
  settings: _StubSettings;
  _modelName = "gemini-live-test";
  _tools: ToolsSchema | null;
  _context = null;

  constructor(options: { tools?: ToolsSchema | null; systemInstruction?: string | null } = {}) {
    this.settings = new _StubSettings(options.systemInstruction ?? null);
    this._tools = options.tools ?? null;
  }

  async _setup(): Promise<null> {
    return null;
  }

  static {
    const proto = _StubGeminiLiveService.prototype as unknown as Record<string, unknown>;
    proto._setup = tracedGeminiLive("llm_setup")(proto._setup);
  }
}

describe.skipIf(!HAS_OPENTELEMETRY)("TestGeminiLiveSetupTracing", () => {
  let exporter: InstanceType<OtelSdk["InMemorySpanExporter"]>;
  let previous: OpenTelemetryModules | null = null;

  // Wire an in-memory span exporter into the tracer the decorator resolves
  // via `trace.getTracer("pipecat")`. Upstream attaches the processor to the
  // global provider (which can only be set once per process); here the
  // registered API's `trace.getTracer` is pointed at our own provider instead,
  // which leaves any global provider untouched.
  beforeAll(() => {
    const otelSdk = sdk as OtelSdk;
    const otelApi = api as OtelApi;
    exporter = new otelSdk.InMemorySpanExporter();
    const processor = new otelSdk.SimpleSpanProcessor(exporter);
    const provider = new otelSdk.BasicTracerProvider({ spanProcessors: [processor] });
    const trace = Object.create(otelApi.trace) as OtelApi["trace"];
    trace.getTracer = (name: string, version?: string) => provider.getTracer(name, version);
    previous = getOpenTelemetry();
    registerOpenTelemetry({ api: { ...otelApi, trace, context: otelApi.context } });
  });

  afterAll(() => {
    registerOpenTelemetry(previous);
  });

  beforeEach(() => {
    exporter.reset();
  });

  function _setupSpan(): ReadableSpan {
    const spans = exporter.getFinishedSpans().filter((s) => s.name === "llm_setup");
    expect(spans.length).toEqual(1);
    return spans[0]!;
  }

  test("test_records_tools_and_system_instruction", async () => {
    const tools = new ToolsSchema({
      standardTools: [
        new FunctionSchema({
          name: "get_weather",
          description: "Weather lookup",
          properties: { city: { type: "string" } },
          required: ["city"],
        }),
      ],
    });
    const service = new _StubGeminiLiveService({ tools, systemInstruction: "Be brief." });

    await service._setup();

    const attrs = _setupSpan().attributes;
    expect(attrs["gen_ai.operation.name"]).toEqual("llm_setup");
    expect(attrs["gen_ai.request.model"]).toEqual("gemini-live-test");
    expect(attrs["tools.names"]).toEqual("get_weather");
    expect(attrs["gen_ai.system_instructions"]).toEqual("Be brief.");
  });

  test("test_tracing_disabled_records_nothing", async () => {
    const service = new _StubGeminiLiveService();
    service._tracingEnabled = false;

    await service._setup();

    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
