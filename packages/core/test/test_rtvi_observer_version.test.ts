// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_observer_version.py

/** Tests for the client version RTVIObserver serves before and after client-ready. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Event, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "../src/clocks/system_clock.ts";
import {
  type Frame,
  LLMTextFrame,
  OutputTransportMessageUrgentFrame,
  StartFrame,
} from "../src/frames/frames.ts";
import { FramePushed } from "../src/observers/base_observer.ts";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import * as RTVI from "../src/processors/frameworks/rtvi/models.ts";
import type { RTVIObserver } from "../src/processors/frameworks/rtvi/observer.ts";
import { RTVIObserverParams } from "../src/processors/frameworks/rtvi/observer.ts";
import { RTVIProcessor } from "../src/processors/frameworks/rtvi/processor.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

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

describe("TestRTVIObserverClientVersion", () => {
  let processor: RTVIProcessor;
  let observer: RTVIObserver;
  let sent: string[];
  let source: FrameProcessor;

  beforeEach(async () => {
    processor = new RTVIProcessor();
    // llm-raw-text is sent only to clients of 2.2.0 and later.
    observer = processor.createRtviObserver({
      params: new RTVIObserverParams({ llmRawTextEnabled: true }),
    });
    sent = [];

    const pushFrame = async (
      frame: Frame,
      _direction: FrameDirection = FrameDirection.DOWNSTREAM,
    ): Promise<void> => {
      if (frame instanceof OutputTransportMessageUrgentFrame) {
        sent.push((frame.message as Record<string, unknown>).type as string);
      }
    };

    processor.pushFrame = pushFrame;
    await processor.setup(frameProcessorSetup(new TaskManager()));
    await processor.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    source = new FrameProcessor();
  });

  afterEach(async () => {
    await observer.cleanup();
    await processor.cleanup();
  });

  async function _pushLlmText(): Promise<void> {
    await observer.onPushFrame(
      new FramePushed({
        source,
        destination: source,
        frame: new LLMTextFrame({ text: "Hello" }),
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
        firstPush: true,
      }),
    );
  }

  test("test_before_client_ready_the_current_protocol_is_served", async () => {
    await _pushLlmText();

    expect(sent).toContain("llm-raw-text");
  });

  test("test_after_client_ready_the_client_version_is_served", async () => {
    const ready = new Event();

    processor.eventHandler("on_client_ready", async (_processor: RTVIProcessor) => {
      ready.set();
    });

    await processor.handleMessage(
      new RTVI.Message({ type: "client-ready", id: "ready", data: { version: "2.1.0" } }),
    );
    await waitFor(ready.wait(), 5);
    await _pushLlmText();

    expect(sent).not.toContain("llm-raw-text");
  });
});
