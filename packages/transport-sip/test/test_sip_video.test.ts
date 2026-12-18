// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sip_video.py

/** Tests for the SIP transport's video plane. */

import { describe, expect, mock, test } from "bun:test";
import { CancelledError } from "@pipedog/asyncio";
import { OutputImageRawFrame } from "@pipedog/core/frames/frames";
import { SIPConnection } from "../src/connection.ts";
import {
  _i420ToRgb,
  _rgbToI420,
  SIPInputTransport,
  SIPOutputTransport,
  SIPParams,
  SIPTransport,
} from "../src/transport.ts";

// Upstream skips these when OpenCV is missing; the conversions are pure TypeScript here, so
// nothing to skip.

const WIDTH = 64;
const HEIGHT = 48;

// Tests reach protected members, like Python's `_x`.
type Any = any;

function makeConnection(kwargs: Record<string, unknown> = {}): Any {
  const connection: Any = new SIPConnection({
    user: "1001",
    domain: "example.com",
    password: "secret",
    ...kwargs,
  });
  connection.connect = mock(async () => {});
  connection.disconnect = mock(async () => {});
  connection.requestKeyframe = mock(async () => {});
  return connection;
}

function linspace(start: number, stop: number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.trunc(start + ((stop - start) * i) / (n - 1));
  return out;
}

function gradientRgb(): Uint8Array {
  const rgb = new Uint8Array(HEIGHT * WIDTH * 3);
  const r = linspace(0, 255, WIDTH);
  const g = linspace(255, 0, HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const o = (y * WIDTH + x) * 3;
      rgb[o] = r[x] as number;
      rgb[o + 1] = g[y] as number;
      rgb[o + 2] = 128;
    }
  }
  return rgb;
}

describe("test_sip_video", () => {
  test("test_i420_rgb_round_trip_within_chroma_tolerance", () => {
    const rgb = gradientRgb();

    const i420 = _rgbToI420(rgb, WIDTH, HEIGHT);
    expect(i420.length).toBe(Math.trunc((WIDTH * HEIGHT * 3) / 2));

    const back = _i420ToRgb(i420, WIDTH, HEIGHT);
    let maxError = 0;
    for (let i = 0; i < rgb.length; i++) {
      maxError = Math.max(maxError, Math.abs((back[i] as number) - (rgb[i] as number)));
    }
    expect(maxError).toBeLessThanOrEqual(8); // 4:2:0 chroma subsampling loss only
  });

  test("test_video_geometry_aligned_from_params_before_connect", () => {
    const connection = makeConnection();
    new SIPTransport(
      connection,
      new SIPParams({
        videoOutEnabled: true,
        videoOutWidth: 320,
        videoOutHeight: 240,
        videoOutFramerate: 15,
      }),
    );
    expect([...connection._settings.videoSize]).toEqual([320, 240]);
    expect(connection._settings.videoFps).toBe(15.0);
  });

  test("test_video_geometry_mismatch_after_connect_raises", () => {
    const connection = makeConnection({ videoSize: [640, 480] });
    connection._connected = true;

    expect(
      () =>
        new SIPTransport(
          connection,
          new SIPParams({ videoOutEnabled: true, videoOutWidth: 320, videoOutHeight: 240 }),
        ),
    ).toThrow(/video geometry is fixed/);
  });

  test("test_audio_only_transport_leaves_video_geometry_alone", () => {
    const connection = makeConnection({ videoSize: [640, 480] });
    new SIPTransport(connection, new SIPParams({ audioInEnabled: true, audioOutEnabled: true }));
    expect([...connection._settings.videoSize]).toEqual([640, 480]);
  });

  test("test_write_video_frame_converts_rgb_to_i420", async () => {
    const connection = makeConnection();
    const params = new SIPParams({
      videoOutEnabled: true,
      videoOutWidth: WIDTH,
      videoOutHeight: HEIGHT,
    });
    const transport = new SIPTransport(connection, params);
    const output = new SIPOutputTransport(transport, connection, params);
    connection.writeVideoFrame = mock(() => true);

    const frame = new OutputImageRawFrame({
      image: gradientRgb(),
      size: [WIDTH, HEIGHT],
      format: "RGB",
    });
    expect(await output.writeFrame(frame)).toBe(true);

    const written = connection.writeVideoFrame.mock.calls[0][0];
    expect(written.length).toBe(Math.trunc((WIDTH * HEIGHT * 3) / 2));
  });

  test("test_write_video_frame_rejects_non_rgb", async () => {
    const connection = makeConnection();
    const params = new SIPParams({ videoOutEnabled: true });
    const transport = new SIPTransport(connection, params);
    const output = new SIPOutputTransport(transport, connection, params);
    connection.writeVideoFrame = mock(() => true);

    const frame = new OutputImageRawFrame({
      image: new Uint8Array(16),
      size: [2, 2],
      format: "RGBA",
    });
    expect(await output.writeFrame(frame)).toBe(false);
    expect(connection.writeVideoFrame).not.toHaveBeenCalled();
  });

  test("test_write_video_frame_geometry_refusal_returns_false", async () => {
    const connection = makeConnection();
    const params = new SIPParams({
      videoOutEnabled: true,
      videoOutWidth: WIDTH,
      videoOutHeight: HEIGHT,
    });
    const transport = new SIPTransport(connection, params);
    const output = new SIPOutputTransport(transport, connection, params);
    connection.writeVideoFrame = mock(() => {
      throw new Error("expected 460800 bytes");
    });

    const frame = new OutputImageRawFrame({
      image: gradientRgb(),
      size: [WIDTH, HEIGHT],
      format: "RGB",
    });
    expect(await output.writeFrame(frame)).toBe(false);
  });

  test("test_receive_video_pushes_rgb_frames", async () => {
    const connection = makeConnection();
    const params = new SIPParams({ videoInEnabled: true });
    const transport = new SIPTransport(connection, params);
    const inputTransport: Any = new SIPInputTransport(transport, connection, params);
    inputTransport.pushVideoFrame = mock(async () => {});

    const i420 = _rgbToI420(gradientRgb(), WIDTH, HEIGHT);
    const videoFrame = { data: i420, width: WIDTH, height: HEIGHT, timestampUs: 0 };
    // One decoded frame, one empty poll (no video / nothing new), then
    // cancellation — which must escape the reader untouched.
    const cancelled = new CancelledError();
    const results: unknown[] = [videoFrame, null, cancelled];
    connection.readVideoFrame = mock(() => {
      const r = results.shift();
      if (r instanceof Error) throw r;
      return r;
    });

    await expect(inputTransport._receiveVideo()).rejects.toBeInstanceOf(CancelledError);

    const pushed = inputTransport.pushVideoFrame.mock.calls.at(-1)[0];
    expect([...pushed.size]).toEqual([WIDTH, HEIGHT]);
    expect(pushed.format).toBe("RGB");
    expect(pushed.image.length).toBe(WIDTH * HEIGHT * 3);
  });

  test("test_receive_video_surfaces_unexpected_errors", async () => {
    const connection = makeConnection();
    const params = new SIPParams({ videoInEnabled: true });
    const transport = new SIPTransport(connection, params);
    const inputTransport: Any = new SIPInputTransport(transport, connection, params);
    inputTransport.pushError = mock(async () => {});
    connection.readVideoFrame = mock(() => {
      throw new Error("runtime is dead");
    });

    await inputTransport._receiveVideo();

    expect(inputTransport.pushError).toHaveBeenCalledTimes(1);
    expect(inputTransport.pushError.mock.calls[0][0]).toContain("runtime is dead");
  });

  test("test_request_keyframe_delegates", async () => {
    const connection = makeConnection();
    const transport = new SIPTransport(connection, new SIPParams({ videoInEnabled: true }));

    await transport.requestKeyframe();

    expect(connection.requestKeyframe).toHaveBeenCalledTimes(1);
  });
});
