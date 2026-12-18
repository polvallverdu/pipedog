// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nvidia_tts.py

/**
 * Tests for NvidiaTTSService setup.
 *
 * Porting notes:
 * - `pytest.importorskip("riva.client")` and the `patch("riva.client...")` calls
 *   → the fake gRPC client is injected through the `clientFactory` option.
 * - The `threading.Event` that blocks the server's answer → a promise that
 *   resolves when `answered` is set; the stub `GetRivaSynthesisConfig` awaits it.
 */

import { describe, expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { NvidiaTTSService } from "../src/tts.ts";

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

describe("test_nvidia_tts", () => {
  test("test_setup_keeps_the_event_loop_running_while_the_server_answers", async () => {
    const service = new NvidiaTTSService({
      apiKey: "test-key",
      clientFactory: (auth) => ({
        auth,
        getRivaSynthesisConfig: () => answered.promise,
        synthesizeOnline: () => {
          throw new Error("not expected");
        },
      }),
    });
    let setAnswered!: () => void;
    const answered = {
      promise: new Promise<void>((resolve) => {
        setAnswered = resolve;
      }),
      set: () => setAnswered(),
    };

    let done = false;
    const setup = service.setup(frameProcessorSetup(new TaskManager())).then(() => {
      done = true;
    });
    try {
      await sleep(0.1);
      expect(done).toBe(false);

      answered.set();
      await setup;
    } finally {
      answered.set();
      await service.cleanup();
    }
  });
});
