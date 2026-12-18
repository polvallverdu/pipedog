// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_interactions_adapter.py

import { beforeEach, describe, expect, test } from "bun:test";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { AdapterType, ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  LLMContext,
  type LLMContextOptions,
  LLMSpecificMessage,
} from "@pipedog/core/processors/aggregators/llm_context";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { LOG_LEVELS, logger } from "@pipedog/core/utils/logger";
import { GeminiInteractionsLLMAdapter } from "../src/gemini_interactions_adapter.ts";

type Dict = Record<string, any>;

const enc = new TextEncoder();
const SIGNATURE = new Uint8Array([0x12, 0x34, ...enc.encode("signature")]);
const SIGNATURE_B64 = bytesToBase64(SIGNATURE);
const PLACEHOLDER_B64 = bytesToBase64(enc.encode("skip_thought_signature_validator"));

const WEATHER = new FunctionSchema({
  name: "get_weather",
  description: "Get the weather for a city.",
  properties: { city: { type: "string" } },
  required: ["city"],
});

function toolCall(callId: string, city: string): Dict {
  return {
    id: callId,
    type: "function",
    function: { name: "get_weather", arguments: JSON.stringify({ city }) },
  };
}

function toolResult(callId: string, result: Dict): Dict {
  return { role: "tool", tool_call_id: callId, content: JSON.stringify(result) };
}

/** A thought signature stored the way the Gemini services store them. */
function signature(bookmark: Dict, value: Uint8Array | string = SIGNATURE): LLMSpecificMessage {
  return new LLMSpecificMessage({
    llm: "google",
    message: { type: "thought_signature", signature: value, bookmark },
  });
}

function b64(s: string): string {
  return bytesToBase64(enc.encode(s));
}

describe("TestGeminiInteractionsInvocationParams", () => {
  let adapter: GeminiInteractionsLLMAdapter;

  beforeEach(() => {
    adapter = new GeminiInteractionsLLMAdapter();
  });

  async function params(messages: any[], options: Omit<LLMContextOptions, "messages"> = {}) {
    const context = new LLMContext({ messages, ...options });
    return { ...(await adapter.getLlmInvocationParams(context)) } as Dict;
  }

  test("test_text_conversation", async () => {
    // Test user and assistant text becoming user_input and model_output steps.
    const p = await params([
      { role: "user", content: "Name a color." },
      { role: "assistant", content: "Blue." },
      { role: "user", content: "Another?" },
    ]);

    expect(p.system_instruction).toBeNull();
    expect(p.input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "Name a color." }] },
      { type: "model_output", content: [{ type: "text", text: "Blue." }] },
      { type: "user_input", content: [{ type: "text", text: "Another?" }] },
    ]);
  });

  test("test_system_instruction_setting", async () => {
    // Test a service's system instruction applying when the context has none.
    const context = new LLMContext({ messages: [{ role: "user", content: "Hi" }] });
    const p = await adapter.getLlmInvocationParams(context, { systemInstruction: "Be kind." });
    expect(p.system_instruction).toBe("Be kind.");
  });

  test("test_input_ends_on_the_users_side", async () => {
    // Test a context ending with an assistant message gaining a trailing user turn.
    const p = await params([
      { role: "user", content: "Count to three." },
      { role: "assistant", content: "One, two," },
    ]);
    expect(p.input.at(-1)).toEqual({ type: "user_input", content: [{ type: "text", text: "." }] });
  });

  test("test_signed_function_call", async () => {
    // Test a stored signature becoming a thought step ahead of its call.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      signature({ function_call: "call_1" }),
      toolResult("call_1", { temperature_f: 72 }),
    ]);

    expect(p.input.slice(1)).toEqual([
      { type: "thought", signature: SIGNATURE_B64 },
      {
        type: "function_call",
        id: "call_1",
        name: "get_weather",
        arguments: { city: "Paris" },
      },
      {
        type: "function_result",
        call_id: "call_1",
        name: "get_weather",
        result: { temperature_f: 72 },
      },
    ]);
  });

  test("test_string_signature_passes_through", async () => {
    // Test a signature already in base64 text form being sent as it is.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      signature({ function_call: "call_1" }, "already-base64"),
      toolResult("call_1", { temperature_f: 72 }),
    ]);
    expect(p.input[1]).toEqual({ type: "thought", signature: "already-base64" });
  });

  test("test_unsigned_function_call_gets_placeholder", async () => {
    // Test a call with no signature, as from another LLM, getting the placeholder.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      toolResult("call_1", { temperature_f: 72 }),
    ]);
    expect(p.input[1]).toEqual({ type: "thought", signature: PLACEHOLDER_B64 });
    expect(p.input[2].type).toBe("function_call");
  });

  test("test_parallel_calls_share_one_thought", async () => {
    // Test parallel calls signed on the first call becoming one thought, then the calls.
    const p = await params([
      { role: "user", content: "Weather in Paris and Tokyo?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      { role: "assistant", tool_calls: [toolCall("call_2", "Tokyo")] },
      signature({ function_call: "call_1" }),
      toolResult("call_1", { temperature_f: 72 }),
      toolResult("call_2", { temperature_f: 60 }),
    ]);

    expect(p.input.slice(1).map((s: Dict) => [s.type, s.id ?? s.call_id ?? null])).toEqual([
      ["thought", null],
      ["function_call", "call_1"],
      ["function_call", "call_2"],
      ["function_result", "call_1"],
      ["function_result", "call_2"],
    ]);
  });

  test("test_interleaved_parallel_calls_regrouped", async () => {
    // Test a batch stored call-then-result per call being sent as calls, then results.
    const p = await params([
      { role: "user", content: "Weather in Paris and Tokyo?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      toolResult("call_1", { temperature_f: 72 }),
      { role: "assistant", tool_calls: [toolCall("call_2", "Tokyo")] },
      toolResult("call_2", { temperature_f: 60 }),
      signature({ function_call: "call_1" }),
      { role: "user", content: "And Rome?" },
      { role: "assistant", tool_calls: [toolCall("call_3", "Rome")] },
      signature({ function_call: "call_3" }),
      toolResult("call_3", { temperature_f: 80 }),
    ]);

    expect(p.input.map((s: Dict) => [s.type, s.id ?? s.call_id ?? null])).toEqual([
      ["user_input", null],
      ["thought", null],
      ["function_call", "call_1"],
      ["function_call", "call_2"],
      ["function_result", "call_1"],
      ["function_result", "call_2"],
      ["user_input", null],
      ["thought", null],
      ["function_call", "call_3"],
      ["function_result", "call_3"],
    ]);
  });

  test("test_sequential_signed_calls_stay_apart", async () => {
    // Test a call signed on its own starting a new turn rather than joining the last batch.
    const p = await params([
      { role: "user", content: "Weather in Paris, then Tokyo?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      toolResult("call_1", { temperature_f: 72 }),
      { role: "assistant", tool_calls: [toolCall("call_2", "Tokyo")] },
      toolResult("call_2", { temperature_f: 60 }),
      signature({ function_call: "call_1" }),
      signature({ function_call: "call_2" }),
    ]);
    expect(p.input.map((s: Dict) => s.type)).toEqual([
      "user_input",
      "thought",
      "function_call",
      "function_result",
      "thought",
      "function_call",
      "function_result",
    ]);
  });

  test("test_model_turn_starts_with_its_thought", async () => {
    // Test text stored apart from its signed calls still opening the turn with the thought.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: "Let me check." },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      signature({ function_call: "call_1" }),
      toolResult("call_1", { temperature_f: 72 }),
    ]);

    expect(p.input.map((s: Dict) => s.type)).toEqual([
      "user_input",
      "thought",
      "model_output",
      "function_call",
      "function_result",
    ]);
  });

  test("test_signed_text_turn", async () => {
    // Test a text reply's signature becoming a thought step ahead of the text.
    const p = await params([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello!" },
      signature({ text: "Hello!" }),
      { role: "user", content: "Name a color." },
    ]);
    expect(p.input.map((s: Dict) => s.type)).toEqual([
      "user_input",
      "thought",
      "model_output",
      "user_input",
    ]);
  });

  test("test_image_input", async () => {
    // Test an inline image becoming an image content item with base64 data.
    const data = enc.encode("\x89PNG fake");
    const url = `data:image/png;base64,${bytesToBase64(data)}`;
    const p = await params([
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image_url", image_url: { url } },
        ],
      },
    ]);

    expect(p.input).toEqual([
      {
        type: "user_input",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image", mime_type: "image/png", data: bytesToBase64(data) },
        ],
      },
    ]);
  });

  test("test_non_image_media_types", async () => {
    // Test audio and documents getting their own content types.
    const audio = b64("RIFF");
    const pdf = `data:application/pdf;base64,${b64("%PDF")}`;
    const p = await params([
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { data: audio, format: "wav" } },
          {
            type: "file_base64",
            file: { file_data: pdf, filename: "a.pdf", mime_type: "application/pdf" },
          },
        ],
      },
    ]);
    expect(p.input[0].content.map((item: Dict) => [item.type, item.mime_type])).toEqual([
      ["audio", "audio/wav"],
      ["document", "application/pdf"],
    ]);
  });

  test("test_tools", async () => {
    // Test standard tools becoming flat function tools.
    const p = await params([{ role: "user", content: "Hi" }], {
      tools: new ToolsSchema({ standardTools: [WEATHER] }),
    });
    expect(p.tools).toEqual([
      {
        type: "function",
        name: "get_weather",
        description: "Get the weather for a city.",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    ]);
  });

  test("test_builtin_tools_included", async () => {
    // Test tools a service injects into the adapter being sent with the context's.
    adapter.builtinTools.get_weather = WEATHER;
    const p = await params([{ role: "user", content: "Hi" }]);
    expect(p.tools.map((t: Dict) => t.name)).toEqual(["get_weather"]);
  });

  test("test_system_instruction_sent_once", async () => {
    // Test a context with no plain-text message not repeating the system instruction.
    const url = `data:image/png;base64,${b64("png")}`;
    const context = new LLMContext({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
    });
    const p = await adapter.getLlmInvocationParams(context, { systemInstruction: "Be kind." });
    expect(p.system_instruction).toBe("Be kind.");
    expect(p.input.map((s) => s.type)).toEqual(["user_input"]);
  });

  test("test_one_placeholder_per_unsigned_turn", async () => {
    // Test unsigned parallel calls opening their turn with a single placeholder.
    const p = await params([
      { role: "user", content: "Weather in Rome and Oslo?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Rome")] },
      { role: "assistant", tool_calls: [toolCall("call_2", "Oslo")] },
      toolResult("call_1", { temperature_f: 70 }),
      toolResult("call_2", { temperature_f: 50 }),
    ]);
    expect(p.input.map((s: Dict) => s.type)).toEqual([
      "user_input",
      "thought",
      "function_call",
      "function_call",
      "function_result",
      "function_result",
    ]);
    expect(p.input[1].signature).toBe(PLACEHOLDER_B64);
  });

  test("test_assistant_text_and_calls_in_one_message", async () => {
    // Test an assistant message carrying both text and calls keeping both.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      {
        role: "assistant",
        content: "Let me check.",
        tool_calls: [toolCall("call_1", "Paris")],
      },
      signature({ function_call: "call_1" }),
      toolResult("call_1", { temperature_f: 72 }),
    ]);
    expect(p.input.map((s: Dict) => s.type)).toEqual([
      "user_input",
      "thought",
      "model_output",
      "function_call",
      "function_result",
    ]);
  });

  test("test_text_function_result", async () => {
    // Test a tool result that isn't a JSON object being sent as text.
    const p = await params([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
      { role: "tool", tool_call_id: "call_1", content: "COMPLETED" },
    ]);
    expect(p.input.at(-1).result).toBe("COMPLETED");
    expect(p.input.at(-1).name).toBe("get_weather");
  });

  test("test_files_api_uri_passes_through", async () => {
    // Test a Gemini Files API URL being sent as a URI rather than inlined.
    const url = "https://generativelanguage.googleapis.com/v1beta/files/abc";
    const p = await params([
      {
        role: "user",
        content: [{ type: "file_url", file: { url, mime_type: "application/pdf" } }],
      },
    ]);
    expect(p.input[0].content).toEqual([
      { type: "document", mime_type: "application/pdf", uri: url },
    ]);
  });

  test("test_specific_step_passes_through", async () => {
    // Test an Interactions step stored as a Google-specific message being sent as it is.
    const step = { type: "user_input", content: [{ type: "text", text: "Hi" }] };
    const p = await params([new LLMSpecificMessage({ llm: "google", message: step })]);
    expect(p.input).toEqual([step]);
  });

  test("test_unsupported_specific_message_skipped", async () => {
    // Test a Google-specific message that isn't a step being left out, with a warning.
    const sink: string[] = [];
    const remove = logger.addSink((record) => {
      if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) sink.push(record.message);
    });
    let p: Dict;
    try {
      p = await params([
        new LLMSpecificMessage({ llm: "google", message: { role: "user", parts: [] } }),
        { role: "user", content: "Hi" },
      ]);
    } finally {
      remove();
    }

    expect(p.input.map((s: Dict) => s.type)).toEqual(["user_input"]);
    expect(sink.join("\n")).toContain("Skipping Google-specific");
  });
});

describe("TestGeminiInteractionsTools", () => {
  test("test_custom_gemini_tools", () => {
    // Test built-in Gemini tools keyed by name becoming typed tools.
    const tools = new ToolsSchema({
      standardTools: [],
      customTools: { [AdapterType.GEMINI]: [{ google_search: {} }, { url_context: {} }] },
    });
    expect(new GeminiInteractionsLLMAdapter().toProviderToolsFormat(tools)).toEqual([
      { type: "google_search" },
      { type: "url_context" },
    ]);
  });

  test("test_typed_tools_pass_through", () => {
    // Test tools already in the Interactions format passing through unchanged.
    const tool = { type: "google_search", search_types: ["web_search"] };
    expect(GeminiInteractionsLLMAdapter.toInteractionsTools([tool])).toEqual([tool]);
  });

  test("test_function_declarations", () => {
    // Test each declaration of a function_declarations entry becoming its own tool.
    const tools = [{ function_declarations: [{ name: "a" }, { name: "b" }] }];
    expect(GeminiInteractionsLLMAdapter.toInteractionsTools(tools)).toEqual([
      { type: "function", name: "a" },
      { type: "function", name: "b" },
    ]);
  });
});

describe("TestGeminiInteractionsLogging", () => {
  test("test_media_and_signatures_redacted", () => {
    // Test the logging view hiding media data and thought signatures.
    const url = `data:image/png;base64,${b64("png")}`;
    const context = new LLMContext({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Look" },
            { type: "image_url", image_url: { url } },
          ],
        },
        { role: "assistant", tool_calls: [toolCall("call_1", "Paris")] },
        signature({ function_call: "call_1" }),
        toolResult("call_1", { temperature_f: 72 }),
      ] as any[],
    });

    const steps = new GeminiInteractionsLLMAdapter().getMessagesForLogging(context) as Dict[];

    expect(steps[0]?.content[1].data).toBe("...");
    expect(steps[1]).toEqual({ type: "thought", signature: "..." });
    // The context itself is untouched.
    expect((context.messages[0] as Dict).content[1].image_url.url).toBe(url);
  });
});
