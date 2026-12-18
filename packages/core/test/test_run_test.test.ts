// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_run_test.py

import { expect, test } from "bun:test";
import { sleep, TimeoutError } from "@pipedog/asyncio";
import { type Frame, TextFrame } from "../src/frames/frames.ts";
import {
  type FrameDirection,
  FrameProcessor,
  type FrameProcessorSetup,
} from "../src/processors/frame_processor.ts";
import { runTest, WaitUntilFrame } from "../src/tests/utils.ts";
import type { BaseTaskManager } from "../src/utils/asyncio/task_manager.ts";

// DIVERGENCE: JS has no `asyncio.all_tasks()`. "Nothing left running" is
// checked as: every task the pipeline's task manager created is done, and
// every `setup()` that started has returned (or been cancelled).
let taskManagers: BaseTaskManager[] = [];
let setupsRunning = 0;

class _TrackedProcessor extends FrameProcessor {
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    taskManagers.push(setup.taskManager);
    await super.setup(setup);
  }
}

function expectNothingRunning(): void {
  expect(setupsRunning).toEqual(0);
  for (const taskManager of taskManagers) {
    expect(taskManager.currentTasks().filter((t) => !t.done())).toEqual([]);
  }
  taskManagers = [];
}

/** Takes longer to set up than the test waits for the pipeline to start. */
class _SlowSetupProcessor extends _TrackedProcessor {
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    setupsRunning += 1;
    try {
      await super.setup(setup);
      await sleep(10);
    } finally {
      setupsRunning -= 1;
    }
  }
}

test("test_a_pipeline_that_does_not_start_in_time_leaves_nothing_running", async () => {
  await expect(
    runTest(new _SlowSetupProcessor(), {
      framesToSend: [new TextFrame({ text: "hi" })],
      startTimeout: 0.1,
    }),
  ).rejects.toThrow(TimeoutError);

  expectNothingRunning();
});

/** Records each text frame a while after it arrives. */
class _SlowEchoProcessor extends FrameProcessor {
  texts: string[] = [];

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof TextFrame) {
      this.createTask(() => this._recordLater(frame.text));
    }
    await this.pushFrame(frame, direction);
  }

  async _recordLater(text: string): Promise<void> {
    await sleep(0.05);
    this.texts.push(text);
  }
}

test("test_wait_until_frame_holds_the_next_frame_until_its_condition_holds", async () => {
  const processor = new _SlowEchoProcessor();
  let seenBeforeSecond: string[] = [];

  const firstRecorded = (): boolean => {
    seenBeforeSecond = [...processor.texts];
    return processor.texts.length === 1 && processor.texts[0] === "first";
  };

  await runTest(processor, {
    framesToSend: [
      new TextFrame({ text: "first" }),
      new WaitUntilFrame({ condition: firstRecorded }),
      new TextFrame({ text: "second" }),
      new WaitUntilFrame({ condition: () => processor.texts.length === 2 }),
    ],
  });

  expect(seenBeforeSecond).toEqual(["first"]);
  expect(processor.texts).toEqual(["first", "second"]);
});

// A bare FrameProcessor doesn't forward StartFrame, so (as upstream) the
// pipeline never starts and the TimeoutError comes after `startTimeout` (10 s
// here): the test needs more than bun's default 5 s.
test("test_wait_until_frame_fails_the_test_when_its_condition_never_holds", async () => {
  await expect(
    runTest(new FrameProcessor(), {
      framesToSend: [new WaitUntilFrame({ condition: () => false, timeout: 0.1 })],
    }),
  ).rejects.toThrow(TimeoutError);

  expectNothingRunning();
}, 30_000);
