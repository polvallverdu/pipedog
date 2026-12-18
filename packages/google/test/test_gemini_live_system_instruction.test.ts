//
// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_live_system_instruction.py

/**
 * Tests for the system instruction GeminiLiveLLMService configures sessions with.
 *
 * These tests fake the Live API connection and read the system instruction of
 * every connect from the config it recorded.
 */

import { expect, mock, test } from "bun:test";
import { LLMContextFrame, LLMUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { ASYNC_TOOL_INSTRUCTIONS } from "@pipedog/core/processors/aggregators/async_tool_messages";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { GeminiLiveLLMService } from "../src/gemini_live/llm.ts";
import { connectionDropped, FakeLiveAPI, LivePipeline, waitUntil } from "./gemini_live_helpers.ts";

function _service(live: FakeLiveAPI, systemInstruction: string): GeminiLiveLLMService {
  return live.service({
    settings: new GeminiLiveLLMService.Settings({ systemInstruction }),
  });
}

function _contextFrame(): LLMContextFrame {
  return new LLMContextFrame({
    context: new LLMContext({ messages: [{ role: "user", content: "Hello" }] }),
  });
}

/** Send the first context once connected, and wait for the session to be seeded with it. */
async function _sendFirstContext(live: FakeLiveAPI, pipeline: LivePipeline): Promise<void> {
  await live.connected();
  await pipeline.send(_contextFrame());
  await waitUntil(
    () => live.sessions.some((session) => session.clientContents().length > 0),
    "the session to be seeded with the context",
  );
}

function _systemInstructions(live: FakeLiveAPI): unknown[] {
  return live.configs.map((config) => config.systemInstruction);
}

test("test_first_connect_sends_composed_instruction", async () => {
  // Async-tool guidance composed at setup reaches the model on the first connect.
  const live = new FakeLiveAPI();
  const service = _service(live, "base prompt");
  service.registerFunction(
    "check_order",
    mock(async () => {}),
    {
      cancelOnInterruption: false,
    },
  );
  const pipeline = new LivePipeline(service);
  await pipeline.running(async () => {
    await _sendFirstContext(live, pipeline);
  });

  const instructions = _systemInstructions(live);
  expect(instructions).toHaveLength(1);
  const first = instructions[0] as string;
  expect(first.startsWith("base prompt")).toBe(true);
  expect(first).toContain(ASYNC_TOOL_INSTRUCTIONS);
});

test("test_first_context_reconnects_with_instruction_composed_after_setup", async () => {
  // An instruction appended after setup reaches the model on the first context.
  const live = new FakeLiveAPI();
  const service = _service(live, "base prompt");
  const pipeline = new LivePipeline(service);
  await pipeline.running(async () => {
    await live.connected();
    service.appendSystemInstruction("more guidance");
    await _sendFirstContext(live, pipeline);
  });

  const instructions = _systemInstructions(live);
  expect(instructions).toHaveLength(2);
  const [first, reconnect] = instructions as string[];
  expect(first).toEqual("base prompt");
  expect(reconnect?.startsWith("base prompt")).toBe(true);
  expect(reconnect).toContain("more guidance");
});

test("test_first_context_keeps_session_when_instruction_unchanged", async () => {
  // Without composed additions the first context does not reconnect.
  const live = new FakeLiveAPI();
  const pipeline = new LivePipeline(_service(live, "base prompt"));
  await pipeline.running(async () => {
    await _sendFirstContext(live, pipeline);
  });

  expect(_systemInstructions(live)).toEqual(["base prompt"]);
});

test("test_reconnect_sends_current_instruction", async () => {
  // A reconnect after a runtime system_instruction update sends the new value.
  const live = new FakeLiveAPI();
  const pipeline = new LivePipeline(_service(live, "first"));
  await pipeline.running(async () => {
    await _sendFirstContext(live, pipeline);
    await pipeline.send(
      new LLMUpdateSettingsFrame({
        delta: new GeminiLiveLLMService.Settings({ systemInstruction: "second" }),
      }),
    );
    live.session.deliver(connectionDropped());
    await live.connected(2);
  });

  expect(_systemInstructions(live)).toEqual(["first", "second"]);
});
