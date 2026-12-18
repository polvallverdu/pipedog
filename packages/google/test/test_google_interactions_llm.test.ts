// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_interactions_llm.py

/** Tests for GoogleInteractionsLLMService, against a stubbed Interactions API stream. */

import { describe, expect, mock, spyOn, test } from "bun:test";

import { HarmBlockThreshold, HarmCategory, type SafetySetting } from "@google/genai";
import { sleep } from "@pipedog/asyncio";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  ErrorFrame,
  type Frame,
  FunctionCallsStartedFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMTextFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
  MetricsFrame,
} from "@pipedog/core/frames/frames";
import { LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import type { FunctionCallParams } from "@pipedog/core/services/llm_service";
import { runTest } from "@pipedog/core/tests/utils";
import { LOG_LEVELS, type LogLevel, logger } from "@pipedog/core/utils/logger";
import {
  GoogleInteractionsLLMService,
  type GoogleInteractionsLLMServiceOptions,
} from "../src/interactions/llm.ts";

type Dict = Record<string, any>;

const SIGNATURE = new Uint8Array([0x12, 0x34, ...new TextEncoder().encode("signature")]);

const WEATHER = new FunctionSchema({
  name: "get_weather",
  description: "Get the weather for a city.",
  properties: { city: { type: "string" } },
  required: ["city"],
});

function start(index: number, step: Dict): Dict {
  return { index, step, event_type: "step.start" };
}

function delta(index: number, data: Dict): Dict {
  return { index, delta: data, event_type: "step.delta" };
}

function stop(index: number): Dict {
  return { index, event_type: "step.stop" };
}

function completed(status = "completed", usage: Dict = {}): Dict {
  return {
    interaction: {
      id: "",
      status,
      model: "gemini-3.6-flash",
      object: "interaction",
      usage: Object.keys(usage).length > 0 ? usage : null,
    },
    event_type: "interaction.completed",
  };
}

function signedThought(index = 0): Dict[] {
  return [
    start(index, { type: "thought" }),
    delta(index, {
      type: "thought_signature",
      signature: btoa(String.fromCharCode(...SIGNATURE)),
    }),
    stop(index),
  ];
}

function textReply(text: string, index = 1): Dict[] {
  return [
    start(index, { type: "model_output" }),
    delta(index, { type: "text", text }),
    stop(index),
  ];
}

function functionCall(index: number, callId: string, city: string): Dict[] {
  return [
    start(index, { type: "function_call", id: callId, name: "get_weather", arguments: {} }),
    delta(index, { type: "arguments_delta", arguments: `{"city": "${city}"}` }),
    stop(index),
  ];
}

async function* asStream(events: Dict[]): AsyncGenerator<Dict, void, unknown> {
  for (const event of events) {
    yield event;
  }
}

/** A service whose client streams each of `responses` in turn; returns it and the create mock. */
function makeService(
  responses: Dict[][],
  options: Partial<GoogleInteractionsLLMServiceOptions> = {},
): [GoogleInteractionsLLMService, ReturnType<typeof mock<(...args: any[]) => Promise<any>>>] {
  const queue = responses.map((events) => asStream(events));
  const create = mock(async (..._args: any[]): Promise<any> => queue.shift());
  const client = { interactions: { create }, aclose: mock(async () => {}) };
  const createClient = spyOn(
    GoogleInteractionsLLMService.prototype,
    "createClient",
  ).mockImplementation(function (this: any) {
    this._client = client;
  });
  try {
    return [new GoogleInteractionsLLMService({ apiKey: "test-key", ...options }), create];
  } finally {
    createClient.mockRestore();
  }
}

function userContext(text = "Hi", options: ConstructorParameters<typeof LLMContext>[0] = {}) {
  return new LLMContext({ messages: [{ role: "user", content: text }], ...options });
}

async function runContext(
  service: GoogleInteractionsLLMService,
  context: LLMContext,
  options: { pipelineParams?: PipelineParams } = {},
): Promise<Frame[]> {
  const [down] = await runTest(service, {
    framesToSend: [new LLMContextFrame({ context })],
    ...options,
  });
  return down;
}

function storedSignatures(frames: Frame[]): Dict[] {
  return frames
    .filter((frame): frame is LLMMessagesAppendFrame => frame instanceof LLMMessagesAppendFrame)
    .flatMap((frame) => frame.messages.map((message: any) => message.message as Dict));
}

/** Collect log output at `level` and above while calling `build`, one message per record. */
async function captureLogs(level: LogLevel, build: () => unknown): Promise<string> {
  const lines: string[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS[level]) {
      lines.push(record.message);
    }
  });
  try {
    await build();
  } finally {
    remove();
  }
  return lines.map((line) => `${line}\n`).join("");
}

describe("TestStreaming", () => {
  test("test_text_reply", async () => {
    // Test text deltas becoming text frames inside a full response.
    const [service] = makeService([
      [...signedThought(), ...textReply("Hello there."), completed()],
    ]);

    const down = await runContext(service, userContext());

    const types = down.map((f) => f.constructor);
    expect(types.indexOf(LLMFullResponseStartFrame)).toBeLessThan(types.indexOf(LLMTextFrame));
    expect(types.at(-1)).toBe(LLMFullResponseEndFrame);
    expect(
      down
        .filter((f): f is LLMTextFrame => f instanceof LLMTextFrame)
        .map((f) => f.text)
        .join(""),
    ).toBe("Hello there.");
  });

  test("test_text_signature_stored_with_its_text", async () => {
    // Test a reply's signature being stored as raw bytes, bookmarked by the reply's text.
    const [service] = makeService([
      [...signedThought(), ...textReply("Hello there."), completed()],
    ]);

    const down = await runContext(service, userContext());

    expect(storedSignatures(down)).toEqual([
      {
        type: "thought_signature",
        signature: SIGNATURE,
        bookmark: { text: "Hello there." },
      },
    ]);
  });

  test("test_function_call", async () => {
    // Test a function call's arguments being collected and the call run.
    const [service] = makeService([
      [...signedThought(), ...functionCall(1, "call_1", "Paris"), completed("requires_action")],
    ]);
    const calls: [string, Dict][] = [];

    service.registerFunction("get_weather", async (params: FunctionCallParams) => {
      calls.push([params.toolCallId, params.arguments]);
      await params.resultCallback({ temperature_f: 72 });
    });

    const down = await runContext(
      service,
      userContext("Hi", { tools: new ToolsSchema({ standardTools: [WEATHER] }) }),
    );

    const started = down.filter((f) => f instanceof FunctionCallsStartedFrame);
    expect(started.length).toBe(1);
    expect(calls).toEqual([["call_1", { city: "Paris" }]]);
    expect(storedSignatures(down)[0]!.bookmark).toEqual({ function_call: "call_1" });
  });

  test("test_parallel_calls_signed_once", async () => {
    // Test parallel calls all running, with the signature stored for the first.
    const [service] = makeService([
      [
        ...signedThought(),
        ...functionCall(1, "call_1", "Paris"),
        ...functionCall(2, "call_2", "Tokyo"),
        completed("requires_action"),
      ],
    ]);
    const calls: string[] = [];

    service.registerFunction("get_weather", async (params: FunctionCallParams) => {
      calls.push(params.arguments.city as string);
      await params.resultCallback({ temperature_f: 72 });
    });

    const down = await runContext(
      service,
      userContext("Hi", { tools: new ToolsSchema({ standardTools: [WEATHER] }) }),
    );

    expect([...calls].sort()).toEqual(["Paris", "Tokyo"]);
    expect(storedSignatures(down).map((s) => s.bookmark)).toEqual([{ function_call: "call_1" }]);
  });

  test("test_thought_summary", async () => {
    // Test a thought summary being bracketed as one thought.
    const [service] = makeService([
      [
        start(0, { type: "thought" }),
        delta(0, { type: "thought_summary", content: { type: "text", text: "Hmm." } }),
        stop(0),
        ...textReply("Five cents."),
        completed(),
      ],
    ]);

    const down = await runContext(service, userContext());

    const thoughtFrames = down.filter(
      (f) =>
        f instanceof LLMThoughtStartFrame ||
        f instanceof LLMThoughtTextFrame ||
        f instanceof LLMThoughtEndFrame,
    );
    expect(thoughtFrames.map((f) => f.constructor)).toEqual([
      LLMThoughtStartFrame,
      LLMThoughtTextFrame,
      LLMThoughtEndFrame,
    ]);
    expect((thoughtFrames[1] as LLMThoughtTextFrame).text).toBe("Hmm.");
  });

  test("test_token_usage", async () => {
    // Test thought tokens counting as output and tool-use tokens as input.
    const [service] = makeService([
      [
        ...textReply("Hi."),
        completed("completed", {
          total_input_tokens: 10,
          total_tool_use_tokens: 4,
          total_output_tokens: 3,
          total_thought_tokens: 20,
          total_cached_tokens: 2,
        }),
      ],
    ]);

    const down = await runContext(service, userContext(), {
      pipelineParams: new PipelineParams({ enableMetrics: true, enableUsageMetrics: true }),
    });

    const usage = down
      .filter((frame): frame is MetricsFrame => frame instanceof MetricsFrame)
      .flatMap((frame) => frame.data)
      .filter((data): data is LLMUsageMetricsData => data instanceof LLMUsageMetricsData)
      .map((data) => data.value);
    expect(usage.length).toBe(1);
    expect(usage[0]!.promptTokens).toBe(14);
    expect(usage[0]!.completionTokens).toBe(23);
    expect(usage[0]!.totalTokens).toBe(37);
    expect(usage[0]!.reasoningTokens).toBe(20);
    expect(usage[0]!.cacheReadInputTokens).toBe(2);
  });

  test("test_incomplete_response_warns", async () => {
    // Test a response cut short (e.g. by the token limit) being logged as incomplete.
    const [service] = makeService([[...textReply("Han"), completed("incomplete")]]);

    const output = await captureLogs("WARNING", () => runContext(service, userContext()));

    expect(output).toContain("response incomplete, the interaction ended incomplete");
  });

  test("test_empty_response_reported", async () => {
    // Test a completed response with no text or function call reported as an error.
    const [service] = makeService([[...signedThought(), ...textReply(" "), completed()]]);

    let up: Frame[] = [];
    const output = await captureLogs("WARNING", async () => {
      [, up] = await runTest(service, {
        framesToSend: [new LLMContextFrame({ context: userContext() })],
      });
    });

    expect(output).toContain(
      "completed with no text or function call (steps: ['thought', 'model_output'])",
    );
    const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
    expect(errors.map((e) => e.error)).toEqual([
      "LLM response completed with no text or function call",
    ]);
  });
});

describe("TestErrors", () => {
  test("test_stalled_stream_times_out", async () => {
    // Test a stream that stops producing ending the response with a timeout error.
    async function* stalled() {
      yield start(0, { type: "model_output" });
      await sleep(10);
    }

    const [service, create] = makeService([], { streamIdleTimeoutSecs: 0.05 });
    create.mockImplementation(async () => stalled());

    const [down, up] = await runTest(service, {
      framesToSend: [new LLMContextFrame({ context: userContext() })],
    });

    expect(down.at(-1)).toBeInstanceOf(LLMFullResponseEndFrame);
    const errors = up.filter((f): f is ErrorFrame => f instanceof ErrorFrame);
    expect(errors.map((e) => e.error)).toEqual(["LLM completion timeout"]);
  });

  test("test_bad_request_removes_pending_file_message", async () => {
    // Test a 400 removing the file message that likely caused it.
    const context = new LLMContext();
    context.addMessage({ role: "user", content: "hello" });
    await context.addFileFrameMessage({
      type: "bytes",
      format: "application/pdf",
      file: "data:application/pdf;base64,JVBERg==",
    });

    const [service, create] = makeService([]);
    create.mockImplementation(async () => {
      throw Object.assign(new Error("bad"), { status: 400 });
    });

    await runTest(service, { framesToSend: [new LLMContextFrame({ context })] });

    expect(context.getMessages()).toEqual([{ role: "user", content: "hello" }]);
  });

  // DIVERGENCE: upstream checks at construction that google-genai >= 2.0.0 is installed
  // (StepStart is None otherwise). @google/genai always ships the Interactions API, so the check
  // is not ported.
  test.skip("test_requires_google_genai_2", () => {
    // Test the service refusing to start on an SDK without the current Interactions schema.
  });
});

describe("TestRequest", () => {
  /** The request a service built with `options` sends for a context. */
  async function requestFor(
    context: LLMContext | null = null,
    options: Partial<GoogleInteractionsLLMServiceOptions> = {},
  ): Promise<Dict> {
    const [service, create] = makeService([[...textReply("Hi."), completed()]], options);
    await runContext(service, context ?? userContext());
    return create.mock.calls[0]![0] as Dict;
  }

  test("test_stateless_streamed_request", async () => {
    // Test the request streaming, storing nothing, and naming the model.
    const request = await requestFor();
    expect(request.stream).toBe(true);
    expect(request.store).toBe(false);
    expect(request.model).toBe("gemini-3.6-flash");
    expect(request.input[0].type).toBe("user_input");
    expect(request).not.toHaveProperty("tools");
  });

  test("test_generation_settings", async () => {
    // Test sampling settings and the system instruction reaching the request.
    const request = await requestFor(null, {
      settings: new GoogleInteractionsLLMService.Settings({
        systemInstruction: "Be brief.",
        temperature: 0.2,
        maxTokens: 100,
        seed: 7,
      }),
    });
    expect(request.system_instruction).toBe("Be brief.");
    expect(request.generation_config.temperature).toBe(0.2);
    expect(request.generation_config.max_output_tokens).toBe(100);
    expect(request.generation_config.seed).toBe(7);
  });

  test("test_thinking_default", async () => {
    // Test a listed model getting its lowest thinking level when none is set.
    const request = await requestFor();
    expect(request.generation_config.thinking_level).toBe("minimal");
  });

  /** The request's generation config for a model, and the warnings logged building it. */
  async function thinkingFor(model: string): Promise<[Dict, string]> {
    let request: Dict = {};
    const output = await captureLogs("WARNING", async () => {
      request = await requestFor(null, {
        settings: new GoogleInteractionsLLMService.Settings({ model }),
      });
    });
    return [request.generation_config ?? {}, output];
  }

  test("test_unlisted_model_that_can_think_warned_about", async () => {
    // Test an alias, which has no default, being warned about as GoogleLLMService does.
    const [config, warnings] = await thinkingFor("gemini-flash-latest");
    expect(config).not.toHaveProperty("thinking_level");
    expect(warnings).toContain("Pipecat has no thinking default for gemini-flash-latest");
  });

  test("test_gemini_25_runs_at_googles_default_without_warning", async () => {
    // Test Gemini 2.5, whose default is a budget, getting no level and no warning.
    for (const model of ["gemini-2.5-flash-lite", "gemini-2.5-flash-preview"]) {
      const [config, warnings] = await thinkingFor(model);
      expect(config).not.toHaveProperty("thinking_level");
      expect(warnings).not.toContain("thinking default");
    }
  });

  test("test_rerouted_gemini_25_models_get_their_successors_level", async () => {
    // Test gemini-2.5-flash and -pro, served by Gemini 3 models, getting a level.
    for (const [model, level] of [
      ["gemini-2.5-flash", "minimal"],
      ["gemini-2.5-pro", "low"],
    ] as const) {
      const [config] = await thinkingFor(model);
      expect(config.thinking_level).toBe(level);
    }
  });

  test("test_thinking_settings", async () => {
    // Test an explicit thinking level and thought summaries replacing the default.
    const request = await requestFor(null, {
      settings: new GoogleInteractionsLLMService.Settings({
        thinking: new GoogleInteractionsLLMService.ThinkingConfig({
          thinkingLevel: "high",
          includeThoughts: true,
        }),
      }),
    });
    expect(request.generation_config.thinking_level).toBe("high");
    expect(request.generation_config.thinking_summaries).toBe("auto");
  });

  test("test_provider_thinking_default", async () => {
    // Test useProviderThinkingDefault leaving thinking to Google.
    const request = await requestFor(null, {
      settings: new GoogleInteractionsLLMService.Settings({ useProviderThinkingDefault: true }),
    });
    expect(request.generation_config ?? {}).not.toHaveProperty("thinking_level");
  });

  test("test_unsupported_settings_ignored_with_warning", async () => {
    // Test topK and a thinking budget being left out, each warned about once.
    let request: Dict = {};
    const output = await captureLogs("WARNING", async () => {
      request = await requestFor(null, {
        settings: new GoogleInteractionsLLMService.Settings({
          topK: 5,
          thinking: new GoogleInteractionsLLMService.ThinkingConfig({ thinkingBudget: 100 }),
        }),
      });
    });

    expect(request.generation_config).not.toHaveProperty("top_k");
    expect(output).toContain("ignoring top_k");
    expect(output).toContain("ignoring thinking_budget");
  });

  test("test_safety_settings_converted", async () => {
    // Test generateContent safety settings taking the Interactions API's names.
    const safety: SafetySetting = {
      category: HarmCategory.HARM_CATEGORY_HARASSMENT,
      threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
    };
    const request = await requestFor(null, {
      settings: new GoogleInteractionsLLMService.Settings({ safetySettings: [safety] }),
    });
    expect(request.safety_settings).toEqual([{ type: "harassment", threshold: "block_only_high" }]);
  });

  test("test_tool_config_converted", async () => {
    // Test a function_calling_config becoming the Interactions API's tool_choice.
    const request = await requestFor(null, {
      toolConfig: {
        function_calling_config: { mode: "ANY", allowed_function_names: ["a"] },
      },
    });
    expect(request.generation_config.tool_choice).toEqual({
      allowed_tools: { mode: "any", tools: ["a"] },
    });
  });

  test("test_context_tools", async () => {
    // Test the context's tools being sent as function tools.
    const request = await requestFor(
      userContext("Hi", { tools: new ToolsSchema({ standardTools: [WEATHER] }) }),
    );
    expect(request.tools.map((t: Dict) => t.type)).toEqual(["function"]);
  });

  test("test_service_tools_used_without_context_tools", async () => {
    // Test tools given to the service, in generateContent format, filling in for the context's.
    const request = await requestFor(null, { tools: [{ google_search: {} }] });
    expect(request.tools).toEqual([{ type: "google_search" }]);
  });

  test("test_extra", async () => {
    // Test extra request fields being merged in, generation_config field by field.
    const request = await requestFor(null, {
      settings: new GoogleInteractionsLLMService.Settings({
        extra: { service_tier: "flex", generation_config: { stop_sequences: ["END"] } },
      }),
    });
    expect(request.service_tier).toBe("flex");
    expect(request.generation_config.stop_sequences).toEqual(["END"]);
    expect(request.generation_config.thinking_level).toBe("minimal");
  });
});
