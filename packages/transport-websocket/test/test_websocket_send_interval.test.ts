// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_websocket_send_interval.py

// Websocket output transports pace each audio chunk for its duration.

import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import { WebsocketClientOutputTransport, WebsocketClientParams } from "../src/client.ts";
import { FastAPIWebsocketOutputTransport, FastAPIWebsocketParams } from "../src/fastapi.ts";
import {
  SingleClientWebsocketServerParams,
  SingleClientWebsocketServerTransport,
} from "../src/server.ts";

type Any = any;

/** Stand-in for `AsyncMock()`: every attribute is an async mock. */
function asyncMock(): Any {
  const attrs = new Map<string | symbol, unknown>();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") return undefined;
        if (!attrs.has(prop))
          attrs.set(
            prop,
            mock(async () => {}),
          );
        return attrs.get(prop);
      },
    },
  );
}

const SAMPLE_RATE = 16000;
const CHUNKS = 4;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: TaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

describe("TestWebsocketSendInterval", () => {
  let taskManager: TaskManager;

  beforeEach(() => {
    taskManager = new TaskManager();
  });

  const setup = (sampleRate: number) =>
    frameProcessorSetup(taskManager, { audioOutSampleRate: sampleRate });

  test("test_server_mono_interval_matches_the_chunk", async () => {
    const output = new SingleClientWebsocketServerTransport(
      new SingleClientWebsocketServerParams({
        audioOutEnabled: true,
        audioOutSampleRate: SAMPLE_RATE,
        audioOutChannels: 1,
        audioOut10msChunks: CHUNKS,
      }),
    ).output();
    await output.setup(setup(SAMPLE_RATE));

    expect(output.audioChunkSize).toBe(1280);
    expect((output as Any)._sendInterval).toBeCloseTo(0.04, 6);
  });

  test("test_server_stereo_interval_is_not_doubled", async () => {
    const output = new SingleClientWebsocketServerTransport(
      new SingleClientWebsocketServerParams({
        audioOutEnabled: true,
        audioOutSampleRate: SAMPLE_RATE,
        audioOutChannels: 2,
        audioOut10msChunks: CHUNKS,
      }),
    ).output();
    await output.setup(setup(SAMPLE_RATE));

    // 40ms of stereo is twice the bytes of mono, and the same amount of time.
    expect(output.audioChunkSize).toBe(2560);
    expect((output as Any)._sendInterval).toBeCloseTo(0.04, 6);
  });

  test("test_fastapi_and_client_use_the_same_interval", async () => {
    const cases: [string, Any, Any][] = [
      ["FastAPIWebsocketOutputTransport", FastAPIWebsocketOutputTransport, FastAPIWebsocketParams],
      ["WebsocketClientOutputTransport", WebsocketClientOutputTransport, WebsocketClientParams],
    ];
    for (const [name, OutputCls, ParamsCls] of cases) {
      const params = new ParamsCls({
        audioOutEnabled: true,
        audioOutSampleRate: 48000,
        audioOutChannels: 2,
        audioOut10msChunks: CHUNKS,
      });
      const output = new OutputCls(asyncMock(), asyncMock(), params);
      await output.setup(setup(48000));
      expect(Math.abs(output._sendInterval - 0.04), name).toBeLessThan(5e-7);
    }
  });
});
