// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_websocket_pacing.py

/** WebSocket output transports send audio at the speed it plays unless pacing is skipped. */

import { afterEach, describe, expect, mock, test } from "bun:test";

import * as asyncio from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { type Frame, OutputAudioRawFrame } from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { FrameSerializer, type SerializedData } from "@pipedog/core/serializers/base_serializer";
import type { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import { WebsocketClientOutputTransport, WebsocketClientParams } from "../src/client.ts";
import { FastAPIWebsocketOutputTransport, FastAPIWebsocketParams } from "../src/fastapi.ts";
import {
  SingleClientWebsocketServerParams,
  SingleClientWebsocketServerTransport,
} from "../src/server.ts";

type Any = any;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: Any,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

class _Serializer extends FrameSerializer {
  async serialize(_frame: Frame): Promise<SerializedData[]> {
    return [new TextEncoder().encode("payload")];
  }

  async deserialize(_data: SerializedData): Promise<Frame | null> {
    return null;
  }
}

/** The stand-in for the connection: what the transports send through. */
function _connection(): Any {
  return {
    isClosing: false,
    isConnected: true,
    // For the server transport, which sends on the socket directly.
    send: mock(async (_data: unknown) => true),
    setup: mock(async () => {}),
    connect: mock(async () => {}),
  };
}

async function _fastapi(skip: boolean): Promise<BaseOutputTransport> {
  const params = new FastAPIWebsocketParams({
    serializer: new _Serializer(),
    audioOutSkipPacing: skip,
  });
  return new FastAPIWebsocketOutputTransport({} as Any, _connection(), params);
}

async function _client(skip: boolean): Promise<BaseOutputTransport> {
  const params = new WebsocketClientParams({
    serializer: new _Serializer(),
    addWavHeader: false,
    audioOutSkipPacing: skip,
  });
  return new WebsocketClientOutputTransport({} as Any, _connection(), params);
}

async function _server(skip: boolean): Promise<BaseOutputTransport> {
  const params = new SingleClientWebsocketServerParams({
    serializer: new _Serializer(),
    audioOutSkipPacing: skip,
  });
  const output = new SingleClientWebsocketServerTransport(params).output();
  await output.setClientConnection(_connection());
  return output;
}

// Like upstream's `patch(f"{module}.time.monotonic")` and `patch("asyncio.sleep")`. Replace
// the module rather than spying on a namespace object.
const originalAsyncio = { ...asyncio };
afterEach(() => {
  mock.module("@pipedog/asyncio", () => originalAsyncio);
});

describe("test_audio_is_paced_unless_pacing_is_skipped", () => {
  for (const [name, makeOutput] of [
    ["_fastapi", _fastapi],
    ["_client", _client],
    ["_server", _server],
  ] as const) {
    for (const skip of [false, true]) {
      test(`[${skip ? "True" : "False"}-${name}]`, async () => {
        const output = await makeOutput(skip);
        // 40 ms chunks, so each chunk takes 40 ms to play.
        await output.setup(
          frameProcessorSetup(new TaskManager(), {
            audioOutSampleRate: 16000,
          }),
        );
        const audio = new OutputAudioRawFrame({
          audio: new Uint8Array(640 * 2),
          sampleRate: 16000,
          numChannels: 1,
        });

        // The clock stands still, so the second chunk waits out all of the first one's playback.
        const sleep = mock(async (_seconds: number) => {});
        mock.module("@pipedog/asyncio", () => ({
          ...originalAsyncio,
          monotonic: () => 100.0,
          sleep,
        }));
        expect(await (output as Any).writeFrame(audio)).toBeTruthy();
        expect(await (output as Any).writeFrame(audio)).toBeTruthy();

        if (skip) {
          expect(sleep).not.toHaveBeenCalled();
        } else {
          const calls = sleep.mock.calls;
          expect(calls[calls.length - 1]?.[0]).toBeCloseTo(0.04, 7);
        }
      });
    }
  }
});
