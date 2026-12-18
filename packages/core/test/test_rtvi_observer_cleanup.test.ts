// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_observer_cleanup.py

/** Tests for RTVIObserver cleanup. */

import { describe, expect, test } from "bun:test";
import { RTVIObserver, RTVIObserverParams } from "../src/processors/frameworks/rtvi/observer.ts";
import type { RTVIModelLike } from "../src/processors/frameworks/rtvi/processor.ts";
import { logger } from "../src/utils/logger.ts";

/** An RTVIObserver that records the messages it sends. */
class _RecordingObserver extends RTVIObserver {
  sent: RTVIModelLike[] = [];

  override async sendRtviMessage(model: RTVIModelLike, _excludeNone = true): Promise<void> {
    this.sent.push(model);
  }
}

// loguru's `logger.complete()`: let the scheduled coroutine-sink tasks run.
async function loggerComplete(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("TestRTVIObserverCleanup", () => {
  test("test_cleanup_can_run_twice_with_system_logs", async () => {
    // An observer removed from a worker and added back is cleaned up on
    // removal and again at shutdown.
    const observer = new _RecordingObserver(null, {
      params: new RTVIObserverParams({ systemLogsEnabled: true }),
    });
    logger.info("Before cleanup");
    await loggerComplete();
    expect(observer.sent.some((m) => (m as { type?: string }).type === "system-log")).toBe(true);

    await observer.cleanup();
    await observer.cleanup();

    observer.sent.length = 0;
    logger.info("After cleanup");
    await loggerComplete();
    expect(observer.sent).toEqual([]);
  });
});
