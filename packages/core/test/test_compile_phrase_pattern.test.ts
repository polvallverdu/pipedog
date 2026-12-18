// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_compile_phrase_pattern.py

import { describe, expect, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";

import { SystemClock } from "../src/clocks/system_clock.ts";
import { TranscriptionFrame } from "../src/frames/frames.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { WakePhraseUserTurnStartStrategy } from "../src/turns/user_start/wake_phrase_user_turn_start_strategy.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { compilePhrasePattern } from "../src/utils/string.ts";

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

// Python's (Unicode-aware) `\b`, as the port spells it: JS's `\b` only knows
// ASCII word characters, so upstream's `\b` is translated to this group.
const PY_WORD_BOUNDARY =
  "(?:(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_]))";

describe("TestCompilePhrasePattern", () => {
  test("test_spaced_phrase_needs_word_boundaries", () => {
    const pattern = compilePhrasePattern("hey pipecat");
    expect(pattern.exec("well Hey   Pipecat what's up")).not.toBeNull();
    expect(pattern.exec("heypipecat")).not.toBeNull();
    expect(pattern.exec("they pipecats")).toBeNull();
  });

  test("test_chinese_phrase_inside_unspaced_sentence", () => {
    const pattern = compilePhrasePattern("小助手");
    expect(pattern.exec("小助手今天天气怎么样")).not.toBeNull();
    expect(pattern.exec("你好小助手")).not.toBeNull();
    expect(pattern.exec(" 你好小助手今天天气怎么样")).not.toBeNull();
    expect(pattern.exec("你好小明")).toBeNull();
  });

  test("test_japanese_phrase_inside_unspaced_sentence", () => {
    const pattern = compilePhrasePattern("ねえアシスタント");
    expect(pattern.exec("ねえアシスタント今日の天気は")).not.toBeNull();
  });

  test("test_mixed_phrase_keeps_boundary_on_latin_side", () => {
    const pattern = compilePhrasePattern("hey 小助手");
    expect(pattern.exec("hey 小助手今天天气怎么样")).not.toBeNull();
    expect(pattern.exec("they 小助手")).toBeNull();
  });

  test("test_empty_phrase_keeps_previous_behavior", () => {
    // Upstream: r"\b\b".
    expect(compilePhrasePattern("").source).toEqual(PY_WORD_BOUNDARY + PY_WORD_BOUNDARY);
  });
});

// Where upstream asserts the deprecated `ProcessFrameResult.STOP`, this asserts
// that `processFrame` returns nothing: `ProcessFrameResult` is not ported.
describe("TestWakePhraseUnspacedScripts", () => {
  test("test_chinese_wake_phrase_followed_by_request", async () => {
    const strategy = new WakePhraseUserTurnStartStrategy({ phrases: ["小助手"] });
    await strategy.setup(frameProcessorSetup(new TaskManager()));
    await sleep(0);

    const result = await strategy.processFrame(
      new TranscriptionFrame({ text: "小助手，今天天气怎么样？", userId: "user1", timestamp: "" }),
    );
    expect(result).toBeUndefined();
    expect(strategy.state).toEqual("awake");

    await strategy.cleanup();
  });

  test("test_chinese_wake_phrase_inside_sentence", async () => {
    const strategy = new WakePhraseUserTurnStartStrategy({ phrases: ["小助手"] });
    await strategy.setup(frameProcessorSetup(new TaskManager()));
    await sleep(0);

    await strategy.processFrame(
      new TranscriptionFrame({ text: "你好小助手帮我订一张机票", userId: "user1", timestamp: "" }),
    );
    expect(strategy.state).toEqual("awake");

    await strategy.cleanup();
  });
});
