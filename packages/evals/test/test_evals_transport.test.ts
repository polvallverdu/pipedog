// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_evals_transport.py

/**
 * Tests for the eval transport, over its server and over an accepted WebSocket.
 *
 * Each runs the transport in a pipeline: the server with a real WebSocket
 * client connecting to it, the accepted WebSocket with a stand-in for the
 * FastAPI WebSocket the bot accepted.
 */

import { describe, expect, mock, test } from "bun:test";
import { createTask, Queue, sleep, waitFor } from "@pipedog/asyncio";
import {
  EndFrame,
  type Frame,
  LLMConfigureOutputFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  TextFrame,
  UserImageRawFrame,
  UserImageRequestFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";
import { FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { type BaseTransport, VideoInSourceParams } from "@pipedog/core/transports/base_transport";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { WorkerRunner } from "@pipedog/core/workers/runner";
import { type FastAPIWebSocket, WebSocketState } from "@pipedog/transport-websocket/fastapi";
import type { WebsocketReceiveMessage } from "@pipedog/transport-websocket/socket";
import {
  EvalFastAPIWebsocketInputTransport,
  EvalFastAPIWebsocketOutputTransport,
  EvalFastAPIWebsocketTransport,
} from "../src/fastapi_transport.ts";
import {
  EVAL_BOT_IMAGE_TYPE,
  EVAL_IMAGE_MESSAGE_TYPE,
  EvalConnectionFlags,
  EvalSerializer,
} from "../src/serializer.ts";
import { EvalTransportParams } from "../src/transport.ts";

const IMAGE = new OutputImageRawFrame({ image: new Uint8Array(12), size: [2, 2], format: "RGB" });
const AUDIO = new OutputAudioRawFrame({
  audio: new Uint8Array(320),
  sampleRate: 16000,
  numChannels: 1,
});

/** Passes every frame on, keeping each one it sees going downstream. */
class _FrameRecorder extends FrameProcessor {
  frames: Frame[] = [];

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (direction === FrameDirection.DOWNSTREAM) {
      this.frames.push(frame);
    }
    await this.pushFrame(frame, direction);
  }

  /** The `skip_tts` of every output setting the transport pushed so far. */
  skipTtsSettings(): (boolean | null)[] {
    return this.frames
      .filter((f): f is LLMConfigureOutputFrame => f instanceof LLMConfigureOutputFrame)
      .map((f) => f.skipTts);
  }
}

/** Stands in for the FastAPI WebSocket a bot accepted, keeping what the bot sends. */
class _AcceptedWebSocket implements FastAPIWebSocket {
  clientState: WebSocketState = WebSocketState.CONNECTED;
  applicationState: WebSocketState = WebSocketState.CONNECTED;
  headers: { get(name: string): string | null | undefined } = { get: () => null };
  sent: (string | Uint8Array)[] = [];
  private _incoming = new Queue<WebsocketReceiveMessage>();

  async receive(): Promise<WebsocketReceiveMessage> {
    return await this._incoming.get();
  }

  async sendText(data: string): Promise<void> {
    this.sent.push(data);
  }

  async sendBytes(data: Uint8Array): Promise<void> {
    this.sent.push(data);
  }

  async close(_code = 1000, _reason: string | null = null): Promise<void> {
    this.applicationState = WebSocketState.DISCONNECTED;
    this._incoming.putNowait({ type: "websocket.disconnect" });
  }

  /** The type of each JSON message the bot sent. */
  sentTypes(): (string | undefined)[] {
    return this.sent
      .filter((m): m is string => typeof m === "string")
      .map((m) => (JSON.parse(m) as { type?: string }).type);
  }
}

/**
 * Run `transport` in a pipeline, ending it on the way out.
 *
 * With `greet`, the bot queues a greeting from `on_client_connected`.
 */
async function _running(
  transport: BaseTransport,
  body: (worker: PipelineWorker, recorder: _FrameRecorder) => Promise<void>,
  options: { greet?: boolean } = {},
): Promise<void> {
  const recorder = new _FrameRecorder();
  const worker = new PipelineWorker(
    new Pipeline([transport.input(), recorder, transport.output()]),
    {
      cancelOnIdleTimeout: false,
    },
  );
  if (options.greet) {
    transport.eventHandler("on_client_connected", async () => {
      await worker.queueFrames([new TextFrame({ text: "greeting" })]);
    });
  }

  const runner = new WorkerRunner({ handleSigint: false });
  await runner.addWorkers(worker);
  const runTask = createTask(() => runner.run());
  try {
    await body(worker, recorder);
    await worker.queueFrame(new EndFrame());
    await waitFor(() => runTask, 5);
  } finally {
    if (!runTask.done()) {
      await runner.cancel();
      runTask.cancel();
      try {
        await runTask;
      } catch {
        // Cancelled.
      }
    }
  }
}

/** For each greeting, the `skip_tts` of the last output setting pushed ahead of it. */
function _greetingSettings(recorder: _FrameRecorder): (boolean | null)[] {
  const settings: (boolean | null)[] = [];
  let current: boolean | null = null;
  for (const frame of recorder.frames) {
    if (frame instanceof LLMConfigureOutputFrame) {
      current = frame.skipTts;
    } else if (frame instanceof TextFrame && frame.text === "greeting") {
      settings.push(current);
    }
  }
  return settings;
}

/** Wait until `condition()` holds. */
async function _waitFor(condition: () => unknown, timeout = 5.0): Promise<void> {
  await waitFor(async () => {
    while (!condition()) {
      await sleep(0.01);
    }
  }, timeout);
}

/** Whether the serializer sends the bot's audio and its images to the harness. */
async function _captures(serializer: EvalSerializer): Promise<[boolean, boolean]> {
  return [
    (await serializer.serialize(AUDIO)).length > 0,
    (await serializer.serialize(IMAGE)).length > 0,
  ];
}

// These build the deprecated `EvalTransport` server (deprecated since 1.13.0,
// removed in 2.0.0), which is not ported: the flags arrive in the `eval-connect`
// message of `EvalFastAPIWebsocketTransport` instead.
describe("TestServerConnectionFlags", () => {
  test.skip("test_skip_tts_is_read_from_the_query", () => {});
  test.skip("test_each_greeting_sees_its_own_connections_output_setting", () => {});
  test.skip("test_capture_flags_are_read_from_the_query", () => {});
});

describe("TestEvalFastAPIWebsocketTransport", () => {
  const _transport = (
    flags: EvalConnectionFlags,
    websocket: _AcceptedWebSocket | null = null,
  ): EvalFastAPIWebsocketTransport => {
    const params = new EvalTransportParams({ serializer: new EvalSerializer() });
    return new EvalFastAPIWebsocketTransport(websocket ?? new _AcceptedWebSocket(), params, flags);
  };

  test("test_uses_the_eval_input_and_output", () => {
    const transport = _transport(new EvalConnectionFlags());
    expect(transport.input()).toBeInstanceOf(EvalFastAPIWebsocketInputTransport);
    expect(transport.output()).toBeInstanceOf(EvalFastAPIWebsocketOutputTransport);
  });

  test("test_capture_flags_reach_the_serializer", async () => {
    for (const [audio, images] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      const serializer = new EvalSerializer();
      new EvalFastAPIWebsocketTransport(
        new _AcceptedWebSocket(),
        new EvalTransportParams({ serializer }),
        new EvalConnectionFlags({ captureBotAudio: audio, captureBotImages: images }),
      );
      expect(await _captures(serializer)).toEqual([audio, images]);
    }
  });

  test("test_images_are_not_written_again", async () => {
    // Images reach the serializer as they arrive, so the video output skips them.
    const websocket = new _AcceptedWebSocket();
    const params = new EvalTransportParams({
      serializer: new EvalSerializer(),
      videoOutEnabled: true,
      videoOutWidth: 2,
      videoOutHeight: 2,
    });
    const transport = new EvalFastAPIWebsocketTransport(
      websocket,
      params,
      new EvalConnectionFlags({ captureBotImages: true }),
    );
    await _running(transport, async (worker, recorder) => {
      await worker.queueFrames([IMAGE]);
      await _waitFor(() => recorder.frames.includes(IMAGE));
      // Give the video output time to write the image.
      await sleep(0.2);
    });
    expect(websocket.sentTypes().filter((t) => t === EVAL_BOT_IMAGE_TYPE).length).toBe(1);
  });

  test("test_accepts_an_on_request_only_camera", () => {
    const params = new EvalTransportParams({
      serializer: new EvalSerializer(),
      videoInEnabled: true,
      videoInSources: { camera: new VideoInSourceParams({ onRequestOnly: true }) },
    });
    new EvalFastAPIWebsocketTransport(new _AcceptedWebSocket(), params, new EvalConnectionFlags());
  });

  test("test_skip_tts_is_configured_before_on_client_connected", async () => {
    for (const skipTts of [true, false]) {
      const transport = _transport(new EvalConnectionFlags({ skipTts }));
      let seen: (boolean | null)[] = [];
      await _running(
        transport,
        async (_worker, recorder) => {
          await _waitFor(() => _greetingSettings(recorder).length > 0);
          seen = _greetingSettings(recorder);
        },
        { greet: true },
      );
      expect(seen).toEqual([skipTts]);
    }
  });
});

// -- A minimal PNG encoder (upstream builds the image with Pillow) --

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** `Image.new("RGB", (width, height), color).save(buffer, format="PNG")`. */
async function solidPng(
  width: number,
  height: number,
  color: [number, number, number],
): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(color, y * (1 + width * 3) + 1 + x * 3);
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const idat = new Uint8Array(await new Response(stream).arrayBuffer());
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Register an image with the serializer, as the harness's eval-image message does. */
async function _registerImage(serializer: EvalSerializer): Promise<void> {
  const png = await solidPng(4, 3, [255, 0, 0]);
  const message = {
    label: RTVI.MESSAGE_LABEL,
    type: "client-message",
    id: "1",
    data: {
      t: EVAL_IMAGE_MESSAGE_TYPE,
      d: { image: bytesToBase64(png), format: "image/png" },
    },
  };
  await serializer.deserialize(pyJsonDumps(message));
}

describe("TestUserImageRequests", () => {
  // The input answers an image request with the harness's image, or an error without one.

  /**
   * The eval transport over its server and over an accepted WebSocket, with their serializers.
   *
   * Upstream also covers the deprecated `EvalTransport` server (deprecated since
   * 1.13.0, removed in 2.0.0), which is not ported; only the accepted WebSocket
   * transport is exercised here.
   */
  const _transports = (): [BaseTransport, EvalSerializer][] => {
    const acceptedSerializer = new EvalSerializer();
    const accepted = new EvalFastAPIWebsocketTransport(
      new _AcceptedWebSocket(),
      new EvalTransportParams({ serializer: acceptedSerializer }),
      new EvalConnectionFlags(),
    );
    return [[accepted, acceptedSerializer]];
  };

  /** Request the user's image; return the request and the frames pushed after it. */
  const _requestImage = async (
    transport: BaseTransport,
  ): Promise<[UserImageRequestFrame, Frame[]]> => {
    const resultCallback = mock(async (_result: unknown) => {});
    const request = new UserImageRequestFrame({ userId: "user", resultCallback });
    let after: Frame[] = [];
    await _running(transport, async (worker, recorder) => {
      await worker.queueFrames([request]);
      await _waitFor(() => recorder.frames.includes(request));
      // The image, when there is one, follows the request.
      await sleep(0.2);
      after = recorder.frames.slice(recorder.frames.indexOf(request) + 1);
    });
    return [request, after];
  };

  test("test_request_without_an_image_is_answered_with_an_error", async () => {
    for (const [transport] of _transports()) {
      const [request, after] = await _requestImage(transport);

      const callback = request.resultCallback as ReturnType<typeof mock>;
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0]![0]).toHaveProperty("error");
      expect(after.some((f) => f instanceof UserImageRawFrame)).toBe(false);
    }
  });

  test("test_request_with_an_image_is_served_the_image", async () => {
    for (const [transport, serializer] of _transports()) {
      await _registerImage(serializer);

      const [request, after] = await _requestImage(transport);

      const images = after.filter((f): f is UserImageRawFrame => f instanceof UserImageRawFrame);
      expect(images.length).toBe(1);
      expect(images[0]!.request).toBe(request);
      expect(images[0]!.size).toEqual([4, 3]);
      const callback = request.resultCallback as ReturnType<typeof mock>;
      expect(callback).not.toHaveBeenCalled();
    }
  });
});
