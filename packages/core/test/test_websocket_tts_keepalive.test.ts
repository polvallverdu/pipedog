// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_websocket_tts_keepalive.py

/** Tests for the WebsocketTTSService keepalive. */

import { expect, test } from "bun:test";
import { sleep, type Task, timeout } from "@pipedog/asyncio";
import { SystemClock } from "../src/clocks/system_clock.ts";
import type { Frame } from "../src/frames/frames.ts";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "../src/processors/frame_processor.ts";
import { WebsocketTTSService } from "../src/services/tts_service.ts";
import {
  ConnectionClosedError,
  State,
  type WebsocketClientConnection,
} from "../src/services/websocket_service.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

const KEEPALIVE_INTERVAL = 0.01;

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

/** Minimal websocket TTS service that records its keepalives. */
class KeepaliveTTSService extends WebsocketTTSService {
  keepalives = 0;
  failuresLeft = 0;
  // Stand-in for MagicMock(state=State.OPEN).
  connection: { state: State } = { state: State.OPEN };

  constructor() {
    super();
    this._websocket = this.connection as unknown as WebsocketClientConnection;
  }

  async startKeepalive(): Promise<void> {
    this._createKeepaliveTask(KEEPALIVE_INTERVAL);
  }

  async stopKeepalive(): Promise<void> {
    await this._cancelKeepaliveTask();
  }

  override async *runTts(_text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    yield null;
  }

  override async _connectWebsocket(): Promise<void> {}

  override async _disconnectWebsocket(): Promise<void> {}

  override async _receiveMessages(): Promise<void> {}

  protected override async _sendKeepalive(): Promise<void> {
    if (this.failuresLeft) {
      this.failuresLeft -= 1;
      throw new ConnectionClosedError(null, null);
    }
    this.keepalives += 1;
  }
}

/** Port of the `_running_service()` async context manager. */
async function _runningService(
  body: (service: KeepaliveTTSService, taskManager: TaskManager) => Promise<void>,
): Promise<void> {
  const taskManager = new TaskManager();
  const service = new KeepaliveTTSService();
  await service.setup(frameProcessorSetup(taskManager));
  try {
    await body(service, taskManager);
  } finally {
    await service.stopKeepalive();
    await service.cleanup();
  }
}

function _keepaliveTasks(taskManager: TaskManager): Task<unknown>[] {
  return taskManager.currentTasks().filter((t) => t.getName().endsWith("::keepalive"));
}

async function _waitForKeepalives(service: KeepaliveTTSService, count: number): Promise<void> {
  await timeout(1, async () => {
    while (service.keepalives < count) {
      await sleep(KEEPALIVE_INTERVAL);
    }
  });
}

/** Keepalives are sent every interval while the websocket is open, until stopped. */
test("test_keepalive_sent_periodically", async () => {
  await _runningService(async (service, taskManager) => {
    await service.startKeepalive();
    await _waitForKeepalives(service, 3);

    await service.stopKeepalive();
    expect(_keepaliveTasks(taskManager)).toEqual([]);
    const sent = service.keepalives;
    await sleep(KEEPALIVE_INTERVAL * 5);
    expect(service.keepalives).toBe(sent);
  });
});

/** A failed send is logged and later keepalives still go out. */
test("test_keepalive_survives_failed_send", async () => {
  await _runningService(async (service, taskManager) => {
    service.failuresLeft = 2;
    await service.startKeepalive();
    await _waitForKeepalives(service, 2);
    expect(service.failuresLeft).toBe(0);
    expect(_keepaliveTasks(taskManager).length).toBe(1);
  });
});

/** No keepalive is sent while the websocket is closed, and sending resumes once it reopens. */
test("test_keepalive_skipped_while_websocket_not_open", async () => {
  await _runningService(async (service) => {
    service.connection.state = State.CLOSED;
    await service.startKeepalive();
    await sleep(KEEPALIVE_INTERVAL * 5);
    expect(service.keepalives).toBe(0);
    service.connection.state = State.OPEN;
    await _waitForKeepalives(service, 1);
  });
});

/** Starting the keepalive while it is running leaves the running task in place. */
test("test_starting_keepalive_keeps_running_task", async () => {
  await _runningService(async (service, taskManager) => {
    await service.startKeepalive();
    const task = _keepaliveTasks(taskManager);
    await service.startKeepalive();
    expect(_keepaliveTasks(taskManager)).toEqual(task);
  });
});

/** A keepalive task that has finished is replaced by a new one. */
test("test_starting_keepalive_replaces_finished_task", async () => {
  await _runningService(async (service, taskManager) => {
    await service.startKeepalive();
    const [finished] = _keepaliveTasks(taskManager);
    await taskManager.cancelTask(finished!);
    expect(finished!.done()).toBe(true);

    await service.startKeepalive();
    const [task] = _keepaliveTasks(taskManager);
    expect(task).not.toBe(finished);
    await _waitForKeepalives(service, 1);
  });
});
