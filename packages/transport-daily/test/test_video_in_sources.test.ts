// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_video_in_sources.py

/** Tests for the `video_in_sources` params and the sampling of incoming video. */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { sleep } from "@pipedog/asyncio";
import { UserImageRawFrame, UserImageRequestFrame } from "@pipedog/core/frames/frames";
import {
  BaseTransport,
  TransportParams,
  VideoInSourceParams,
} from "@pipedog/core/transports/base_transport";
import { JITTER_TOLERANCE_SECS } from "@pipedog/core/transports/video_in_sampler";
import { logger } from "@pipedog/core/utils/logger";
import { LiveKitTransport } from "../../transport-livekit/src/transport";
import {
  SmallWebRTCInputTransport,
  SmallWebRTCTransport,
} from "../../transport-smallwebrtc/src/transport";
import { VonageVideoConnectorTransport } from "../../transport-vonage/src/video_connector";
import { daily } from "../src/daily";
import { DailyInputTransport, DailyParams, DailyTransport } from "../src/transport";

// Python's MagicMock: any attribute is a mock function, created on first access.
function magicMock(): any {
  const store: Record<string, any> = {};
  return new Proxy(store, {
    get(target, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (!(key in target)) target[key] = mock();
      return target[key];
    },
    set(target, key, value) {
      target[key as string] = value;
      return true;
    },
  });
}

class SamplerClock {
  now: number;
  wallTime: number;

  constructor(now: number, wallTime: number) {
    this.now = now;
    this.wallTime = wallTime;
  }

  time(): number {
    return this.wallTime;
  }

  monotonic(): number {
    return this.now;
  }
}

// The samplers read `monotonic()`, which is `performance.now()` in seconds:
// the clock a test controls stands in for it, as upstream patches the
// `time` module of `video_in_sampler`.
let clock = new SamplerClock(0.0, 0.0);

function patchClock(replacement: { monotonic(): number }): void {
  spyOn(performance, "now").mockImplementation(() => replacement.monotonic() * 1000);
}

beforeEach(() => {
  clock = new SamplerClock(0.0, 0.0);
  patchClock({ monotonic: () => clock.monotonic() });
});

afterEach(() => {
  mock.restore();
});

function imageFrame(): UserImageRawFrame {
  return new UserImageRawFrame({
    userId: "peer",
    image: new Uint8Array(0),
    size: [1, 1],
    format: "RGB",
  });
}

function dailyVideoFrame(buffer: Uint8Array = new Uint8Array(0)): any {
  return { buffer, width: 1, height: 1, colorFormat: "RGB" };
}

/** The result of the last call of an async mock, as Python's `await_args.args[0]`. */
function lastArg(callback: any): any {
  return callback.mock.lastCall[0];
}

/**
 * Mixes in what upstream's `_RecordingInput` does: it records the video frames
 * an input transport pushes and holds the tasks it creates.
 *
 * The tasks are kept as functions, so a test runs a receive loop by calling it.
 */
function recording<T extends new (...args: any[]) => any>(Base: T): T {
  return class extends (Base as any) {
    pushed: UserImageRawFrame[] = [];
    tasks: (() => Promise<unknown>)[] = [];

    createTask(coroutine: () => Promise<unknown>, _name?: string | null): any {
      this.tasks.push(coroutine);
      return {};
    }

    async pushVideoFrame(frame: UserImageRawFrame): Promise<void> {
      this.pushed.push(frame);
    }

    closeTasks(): void {
      this.tasks.length = 0;
    }
  } as unknown as T;
}

const RecordingDailyInput = recording(DailyInputTransport);
const RecordingSmallWebRTCInput = recording(SmallWebRTCInputTransport);

describe("TestVideoInSourcesParams", () => {
  test("test_defaults_to_no_sources", () => {
    expect(new TransportParams().videoInSources).toEqual({});
  });

  test("test_sources_keyed_by_source", () => {
    const params = new TransportParams({
      videoInEnabled: true,
      videoInSources: {
        camera: new VideoInSourceParams({ onRequestOnly: true }),
        screenVideo: new VideoInSourceParams({ framerate: 1 }),
      },
    });
    expect(params.videoInSources.camera!.onRequestOnly).toBe(true);
    expect(params.videoInSources.screenVideo!.framerate).toEqual(1);
  });

  test("test_source_params_from_dict", () => {
    const params = new TransportParams({ videoInEnabled: true, videoInSources: { camera: {} } });
    expect(params.videoInSources.camera).toEqual(new VideoInSourceParams());
  });

  test("test_default_framerate", () => {
    expect(new VideoInSourceParams().framerate).toEqual(30);
  });

  test("test_framerate_below_one_rejected", () => {
    expect(() => new VideoInSourceParams({ framerate: -1 })).toThrow();
  });

  test("test_zero_framerate_points_to_on_request_only", () => {
    expect(() => new VideoInSourceParams({ framerate: 0 })).toThrow(/on_request_only=True/);
  });

  test("test_framerate_with_on_request_only_rejected", () => {
    expect(() => new VideoInSourceParams({ framerate: 5, onRequestOnly: true })).toThrow();
  });

  test("test_sources_require_video_in_enabled", () => {
    expect(
      () => new TransportParams({ videoInSources: { camera: new VideoInSourceParams() } }),
    ).toThrow();
  });

  test("test_sources_survive_model_dump", () => {
    const params = new TransportParams({
      videoInEnabled: true,
      videoInSources: { screenVideo: new VideoInSourceParams() },
    });
    expect(new TransportParams({ ...params } as any)).toEqual(params);
  });
});

/** A Daily input transport with a fake client, and a clock its samplers read. */
class DailyInputTestCase {
  participants: Record<string, any> = {};
  client: any;
  input: any;

  constructor() {
    this.client = {
      captureParticipantVideo: mock(async (..._args: any[]) => {}),
      participants: () => this.participants,
    };
    this.input = new RecordingDailyInput(
      magicMock(),
      this.client,
      new DailyParams({ videoInEnabled: true }),
    );
  }

  /** Capture a source; a framerate of 0 captures it on request only. */
  async capture(framerate: number | null, participant = "p1", videoSource = "camera") {
    if (framerate === 0) {
      await this.input.captureParticipantVideo(participant, undefined, videoSource, {
        onRequestOnly: true,
      });
    } else {
      await this.input.captureParticipantVideo(participant, framerate, videoSource);
    }
  }

  async request(participant = "p1", videoSource = "camera", kwargs: Record<string, any> = {}) {
    const request = new UserImageRequestFrame({ userId: participant, videoSource, ...kwargs });
    await this.input.requestParticipantImage(request);
    return request;
  }

  async waitingRequest(participant = "p1", videoSource = "camera") {
    const resultCallback = mock(async (_result: any) => {});
    await this.request(participant, videoSource, { resultCallback });
    expect(resultCallback).not.toHaveBeenCalled();
    return resultCallback;
  }

  /** Deliver a frame as the Daily client does, through the capture callback. */
  async videoFrame(participant = "p1", videoSource = "camera", buffer = new Uint8Array(0)) {
    const callback = this.client.captureParticipantVideo.mock.lastCall[1];
    await callback(participant, dailyVideoFrame(buffer), videoSource);
  }

  /** Deliver a frame at a time and return whether it was pushed and its request. */
  async sampleAt(
    now: number,
    wallTime: number | null = null,
    participant = "p1",
    videoSource = "camera",
  ): Promise<[boolean, UserImageRequestFrame | null]> {
    clock.now = now;
    clock.wallTime = wallTime === null ? now : wallTime;
    const pushed = this.input.pushed.length;
    await this.videoFrame(participant, videoSource);
    if (this.input.pushed.length === pushed) return [false, null];
    return [true, this.input.pushed.at(-1).request];
  }

  async passed(times: number[]): Promise<number[]> {
    const passed: number[] = [];
    for (const t of times) {
      if ((await this.sampleAt(t))[0]) passed.push(t);
    }
    return passed;
  }
}

describe("TestVideoInSampling", () => {
  // Which frames of a video source an input transport passes on.
  let t: DailyInputTestCase;
  beforeEach(() => {
    t = new DailyInputTestCase();
  });

  test("test_none_passes_every_frame", async () => {
    await t.capture(null);
    expect(await t.passed([1.0, 1.01, 1.02])).toEqual([1.0, 1.01, 1.02]);
  });

  test("test_zero_passes_only_requested_frames", async () => {
    await t.capture(0);
    expect((await t.sampleAt(1.0))[0]).toBe(false);
    const request = await t.request();
    expect(await t.sampleAt(1.1)).toEqual([true, request]);
    expect((await t.sampleAt(1.2))[0]).toBe(false);
  });

  test("test_wall_clock_rollback_does_not_delay_frames", async () => {
    await t.capture(1);
    expect(await t.sampleAt(100.0, 1000.0)).toEqual([true, null]);
    expect(await t.sampleAt(101.0, 901.0)).toEqual([true, null]);
    expect(await t.sampleAt(101.2, 901.2)).toEqual([false, null]);
    expect(await t.sampleAt(102.0, 902.0)).toEqual([true, null]);
  });

  test("test_wall_clock_forward_jump_does_not_release_early_frame", async () => {
    await t.capture(1);
    expect(await t.sampleAt(100.0, 1000.0)).toEqual([true, null]);
    expect(await t.sampleAt(100.2, 2000.0)).toEqual([false, null]);
    expect(await t.sampleAt(101.0, 2000.8)).toEqual([true, null]);
  });

  test("test_request_after_wall_clock_rollback_restarts_schedule", async () => {
    await t.capture(1);
    expect((await t.sampleAt(100.0, 1000.0))[0]).toBe(true);
    const request = await t.request();
    expect(await t.sampleAt(100.2, 900.2)).toEqual([true, request]);
    expect(await t.sampleAt(101.0, 1901.0)).toEqual([false, null]);
    expect(await t.sampleAt(101.2, 801.2)).toEqual([true, null]);
  });

  test("test_nonperiodic_modes_do_not_read_a_clock", async () => {
    const throwing = {
      monotonic: () => {
        throw new Error("monotonic clock read");
      },
    };
    mock.restore();
    patchClock(throwing);
    for (const [participant, framerate] of [
      ["p1", null],
      ["p2", 0],
    ] as [string, number | null][]) {
      // subTest(framerate=framerate)
      await t.capture(framerate, participant);
      const pushed = framerate === null ? 1 : 0;
      await t.videoFrame(participant);
      expect(t.input.pushed.length).toEqual(pushed);
      const request = await t.request(participant);
      await t.videoFrame(participant);
      expect(t.input.pushed.at(-1).request).toBe(request);
      t.input.pushed.length = 0;
      await t.videoFrame(participant);
      expect(t.input.pushed.length).toEqual(pushed);
      t.input.pushed.length = 0;
    }
  });

  test("test_early_frames_do_not_accumulate_schedule_drift", async () => {
    await t.capture(1);
    expect((await t.sampleAt(100.0))[0]).toBe(true);
    for (let i = 1; i < 101; i++) {
      expect((await t.sampleAt(100 + i - 0.08))[0]).toBe(false);
      expect((await t.sampleAt(100 + i - 0.04))[0]).toBe(true);
    }
  });

  test("test_framerate_below_input_rate", async () => {
    // A 30 fps stream sampled at 5 fps for ten seconds.
    await t.capture(5);
    const times = Array.from({ length: 300 }, (_, i) => 10 + i / 30);
    const passed = await t.passed(times);
    expect(Math.abs(passed.length / 10 - 5)).toBeLessThanOrEqual(0.1);
    // Every gap after the first is within a stream frame of the interval.
    const gaps = passed.slice(2).map((b, i) => b - passed[i + 1]!);
    expect(gaps.every((gap) => Math.abs(gap - 0.2) < 1 / 30)).toBe(true);
  });

  test("test_framerate_at_input_rate_passes_every_frame", async () => {
    // A slightly slow 30 fps stream with jitter, sampled at 30 fps.
    await t.capture(30);
    const times: number[] = [];
    let time = 10.0;
    for (let i = 0; i < 90; i++) {
      time += (1 / 29.5) * (i % 2 ? 0.8 : 1.2);
      times.push(time);
    }
    expect(await t.passed(times)).toEqual(times);
  });

  test("test_next_frame_one_interval_after_the_first", async () => {
    await t.capture(1);
    const times = Array.from({ length: 45 }, (_, i) => 10 + i / 30);
    const passed = await t.passed(times);
    expect(passed[1]! - passed[0]!).toBeGreaterThanOrEqual(1.0 - JITTER_TOLERANCE_SECS);
  });

  test("test_no_close_frames_after_a_late_frame", async () => {
    // At 1 fps, the stream pauses for 1.2 s after a frame is passed on, so
    // the next frame arrives late but not long enough for a stall.
    await t.capture(1);
    const times = [
      ...Array.from({ length: 31 }, (_, i) => 10 + i / 30),
      ...Array.from({ length: 60 }, (_, i) => 11.2 + i / 30),
    ];
    const passed = await t.passed(times);
    const gaps = passed.slice(1).map((b, i) => b - passed[i]!);
    expect(gaps.every((gap) => gap >= 1.0 - JITTER_TOLERANCE_SECS)).toBe(true);
  });

  test("test_request_answered_between_due_frames", async () => {
    await t.capture(1);
    await t.sampleAt(10.0);
    const request = await t.request();
    expect(await t.sampleAt(10.2)).toEqual([true, request]);
    // The schedule restarts from the request: nothing until a second later.
    expect((await t.sampleAt(11.0))[0]).toBe(false);
    expect((await t.sampleAt(11.2))[0]).toBe(true);
  });

  test("test_no_burst_after_a_stall", async () => {
    await t.capture(1);
    const times = [
      ...Array.from({ length: 30 }, (_, i) => 10 + i / 30),
      ...Array.from({ length: 30 }, (_, i) => 20 + i / 30),
    ];
    const passed = await t.passed(times);
    // One frame when the stream resumes, then the next an interval later.
    expect(passed.filter((time) => time >= 20 && time < 20.9).length).toEqual(1);
  });

  test("test_requests_answered_in_order", async () => {
    await t.capture(0);
    const first = await t.request();
    const second = await t.request();
    expect((await t.sampleAt(1.0))[1]).toBe(first);
    expect((await t.sampleAt(1.1))[1]).toBe(second);
  });

  test("test_framerate_can_change", async () => {
    await t.capture(null);
    await t.capture(0);
    expect((await t.sampleAt(1.0))[0]).toBe(false);
  });
});

describe("TestVideoInSamplingBySource", () => {
  // Each participant's video sources are sampled on their own.
  let t: DailyInputTestCase;
  beforeEach(() => {
    t = new DailyInputTestCase();
  });

  test("test_periodic_schedules_are_isolated_by_participant_and_source", async () => {
    await t.capture(1, "p1", "camera");
    await t.capture(2, "p1", "screenVideo");
    await t.capture(1, "p2", "camera");

    expect(await t.sampleAt(100.0, 1000.0, "p1", "camera")).toEqual([true, null]);
    expect(await t.sampleAt(100.2, 1000.2, "p1", "screenVideo")).toEqual([true, null]);
    expect(await t.sampleAt(100.2, 1000.2, "p2", "camera")).toEqual([true, null]);

    const request = await t.request("p1", "camera");
    expect(await t.sampleAt(100.7, 900.7, "p1", "screenVideo")).toEqual([true, null]);
    expect(await t.sampleAt(100.7, 900.7, "p2", "camera")).toEqual([false, null]);
    expect(await t.sampleAt(100.7, 900.7, "p1", "camera")).toEqual([true, request]);

    expect(await t.sampleAt(101.2, 1901.2, "p1", "camera")).toEqual([false, null]);
    expect(await t.sampleAt(101.2, 1901.2, "p1", "screenVideo")).toEqual([true, null]);
    expect(await t.sampleAt(101.2, 1901.2, "p2", "camera")).toEqual([true, null]);
    expect(await t.sampleAt(101.7, 801.7, "p1", "camera")).toEqual([true, null]);
  });

  test("test_uncaptured_source_is_never_passed_on", async () => {
    await t.capture(null, "p1", "camera");
    expect(await t.sampleAt(1.0, null, "p1", "screenVideo")).toEqual([false, null]);
    expect(await t.sampleAt(1.0, null, "p2", "camera")).toEqual([false, null]);
  });

  test("test_request_for_an_uncaptured_source_is_answered_with_an_error", async () => {
    await t.capture(0, "p1", "camera");
    const resultCallback = mock(async (_result: any) => {});

    await t.request("p1", "screenVideo", { resultCallback });

    expect(Object.keys(lastArg(resultCallback))).toContain("error");
  });

  test("test_stopped_source_answers_only_its_requests_and_stays_captured", async () => {
    await t.capture(0, "p1", "camera");
    await t.capture(0, "p1", "screenVideo");
    const camera = await t.waitingRequest("p1", "camera");
    const screen = await t.waitingRequest("p1", "screenVideo");

    const stopped = { camera: { state: "playable" }, screenVideo: { state: "off" } };
    await t.input.updateParticipantVideo({ id: "p1", media: stopped });

    expect(lastArg(screen).error).toContain("stopped");
    expect(camera).not.toHaveBeenCalled();
    // The screen share is still captured, so a new request waits for a frame.
    await t.waitingRequest("p1", "screenVideo");
  });

  test("test_participant_leaving_and_bot_leaving_answer_waiting_requests", async () => {
    await t.capture(0, "p1", "camera");
    await t.capture(0, "p2", "camera");
    const first = await t.waitingRequest("p1");
    const second = await t.waitingRequest("p2");

    await t.input.removeParticipantVideo("p1");
    expect(lastArg(first).error).toContain("left");
    expect(second).not.toHaveBeenCalled();

    await t.input.removeAllVideo();
    expect(lastArg(second).error).toContain("left the room");

    // No source is captured any more.
    const resultCallback = mock(async (_result: any) => {});
    await t.request("p2", "camera", { resultCallback });
    expect(lastArg(resultCallback).error).toContain("No camera video");
  });

  test("test_capturing_again_keeps_waiting_requests", async () => {
    await t.capture(0);
    const request = await t.request();

    await t.capture(1);

    expect(await t.sampleAt(1.0)).toEqual([true, request]);
  });

  test("test_removing_a_participant_stops_sampling_their_sources", async () => {
    await t.capture(null, "p1", "camera");
    await t.capture(null, "p1", "screenVideo");
    await t.capture(null, "p2", "camera");

    await t.input.removeParticipantVideo("p1");

    expect(await t.sampleAt(1.0, null, "p1", "camera")).toEqual([false, null]);
    expect(await t.sampleAt(1.0, null, "p1", "screenVideo")).toEqual([false, null]);
    expect((await t.sampleAt(1.0, null, "p2", "camera"))[0]).toBe(true);
  });
});

describe("TestDailyVideoInSampling", () => {
  let t: DailyInputTestCase;
  beforeEach(() => {
    t = new DailyInputTestCase();
  });

  test("test_periodic_video_callback_ignores_wall_clock_jumps", async () => {
    await t.capture(1);
    const pixels = new TextEncoder().encode("pixels");
    for (const [now, wallTime, pushed] of [
      [100.0, 1000.0, 1],
      [100.2, 2000.0, 1],
      [101.0, 901.0, 2],
      [101.2, 901.2, 2],
    ] as [number, number, number][]) {
      clock.now = now;
      clock.wallTime = wallTime;
      await t.videoFrame("p1", "camera", pixels);
      expect(t.input.pushed.length).toEqual(pushed);
    }
    for (const frame of t.input.pushed) {
      expect(frame.image).toEqual(pixels);
      expect(frame.userId).toEqual("p1");
      expect(frame.transportSource).toEqual("camera");
    }
  });

  test("test_request_answered_by_next_frame", async () => {
    await t.capture(0);

    await t.videoFrame();
    expect(t.input.pushed).toEqual([]);

    const request = await t.request("p1", "camera", { text: "what's this?" });
    await t.videoFrame();

    expect(t.input.pushed.length).toEqual(1);
    const [frame] = t.input.pushed;
    expect(frame.request).toBe(request);
    expect(frame.text).toEqual("what's this?");
    expect(frame.transportSource).toEqual("camera");
  });

  test("test_request_for_uncaptured_participant_is_answered_with_an_error", async () => {
    await t.capture(0);
    const resultCallback = mock(async (_result: any) => {});

    await t.request("p2", "camera", { resultCallback });

    expect(resultCallback).toHaveBeenCalledTimes(1);
    expect(Object.keys(lastArg(resultCallback))).toContain("error");
  });

  test("test_request_for_a_camera_that_is_off", async () => {
    t.participants.p1 = { id: "p1", media: { camera: { state: "off" } } };
    await t.capture(0);
    const resultCallback = mock(async (_result: any) => {});

    await t.request("p1", "camera", { resultCallback });

    expect(lastArg(resultCallback).error).toContain("isn't sending");
  });

  test("test_waiting_request_when_the_camera_turns_off", async () => {
    const participant = { id: "p1", media: { camera: { state: "playable" } } };
    t.participants.p1 = participant;
    await t.capture(0);
    const resultCallback = await t.waitingRequest();

    participant.media.camera.state = "off";
    await t.input.updateParticipantVideo(participant);

    expect(lastArg(resultCallback).error).toContain("stopped");
    // The camera stays captured: once it is back on, a request is answered.
    participant.media.camera.state = "playable";
    const request = await t.request();
    await t.videoFrame();
    expect(t.input.pushed.at(-1).request).toBe(request);
  });
});

/** A Daily transport whose client is a fake, with its callbacks at hand. */
class DailyTransportTestCase {
  client: any;
  captured: any[][] = [];

  // The callbacks the transport hands its client are its own `_on...` methods.
  callbacks!: {
    onParticipantJoined: (participant: any) => Promise<void>;
    onParticipantLeft: (participant: any, reason: string) => Promise<void>;
    onCallStateUpdated: (state: string) => Promise<void>;
  };

  dailyTransport(params: DailyParams): DailyTransport {
    // The SDK is only mocked while the transport is built, as upstream's `patch(...)`.
    const originalInit = daily.Daily.init;
    const originalCallClient = daily.CallClient;
    daily.Daily.init = mock(() => {});
    // biome-ignore lint/complexity/useArrowFunction: it is called with `new`.
    daily.CallClient = function () {
      return magicMock();
    } as any;
    let transport: any;
    try {
      transport = new DailyTransport({
        roomUrl: "https://example.daily.co/room",
        token: null,
        botName: "bot",
        params,
      });
    } finally {
      daily.Daily.init = originalInit;
      daily.CallClient = originalCallClient;
    }
    this.callbacks = {
      onParticipantJoined: (participant) => transport._onParticipantJoined(participant),
      onParticipantLeft: (participant, reason) => transport._onParticipantLeft(participant, reason),
      onCallStateUpdated: (state) => transport._onCallStateUpdated(state),
    };
    this.client = {
      participants: mock(() => ({})),
      // The real client awaits a subscription update before it captures.
      captureParticipantVideo: mock(async (...args: any[]) => {
        await sleep(0);
        this.captured.push(args);
      }),
    };
    transport._client = this.client;
    transport.input();
    return transport;
  }
}

describe("TestDailyVideoInSourcesCapture", () => {
  let t: DailyTransportTestCase;
  beforeEach(() => {
    t = new DailyTransportTestCase();
  });

  const dailyParams = (options: Record<string, any> = {}) =>
    new DailyParams({ videoInEnabled: true, ...options });

  test("test_captures_configured_sources_on_join", async () => {
    t.dailyTransport(
      dailyParams({
        videoInSources: {
          camera: new VideoInSourceParams({ onRequestOnly: true }),
          screenVideo: new VideoInSourceParams({ framerate: 1 }),
        },
      }),
    );

    await t.callbacks.onParticipantJoined({ id: "p1" });

    expect(t.client.captureParticipantVideo.mock.calls).toEqual([
      ["p1", expect.anything(), 0, "camera", "RGB"],
      ["p1", expect.anything(), 1, "screenVideo", "RGB"],
    ]);
  });

  test("test_captures_before_event_handlers", async () => {
    const transport = t.dailyTransport(
      dailyParams({ videoInSources: { camera: new VideoInSourceParams() } }),
    );
    let setResult!: (value: any[][]) => void;
    const seenByHandler = new Promise<any[][]>((resolve) => {
      setResult = resolve;
    });

    transport.eventHandler(
      "on_first_participant_joined",
      async (_transport: unknown, _participant: unknown) => {
        setResult([...t.captured]);
      },
    );

    await t.callbacks.onParticipantJoined({ id: "p1" });

    const seen = await Promise.race([
      seenByHandler,
      sleep(1).then(() => {
        throw new Error("timeout");
      }),
    ]);
    expect(seen.map((args) => args[3])).toEqual(["camera"]);
  });

  test("test_no_sources_captures_nothing", async () => {
    t.dailyTransport(dailyParams());

    await t.callbacks.onParticipantJoined({ id: "p1" });

    expect(t.client.captureParticipantVideo).not.toHaveBeenCalled();
  });

  test("test_participant_leaving_stops_sampling_their_video", async () => {
    const transport = t.dailyTransport(dailyParams());
    await transport.captureParticipantVideo("p1", undefined, undefined, { onRequestOnly: true });
    const resultCallback = mock(async (_result: any) => {});
    await transport
      .input()
      .requestParticipantImage(new UserImageRequestFrame({ userId: "p1", resultCallback }));
    expect(resultCallback).not.toHaveBeenCalled();

    await t.callbacks.onParticipantLeft({ id: "p1" }, "leftCall");

    expect(lastArg(resultCallback).error).toContain("p1 left");
  });

  test("test_waiting_requests_when_the_bot_leaves", async () => {
    const transport = t.dailyTransport(dailyParams());
    await transport.captureParticipantVideo("p1", undefined, undefined, { onRequestOnly: true });
    const resultCallback = mock(async (_result: any) => {});
    await transport
      .input()
      .requestParticipantImage(new UserImageRequestFrame({ userId: "p1", resultCallback }));

    await t.callbacks.onCallStateUpdated("left");

    expect(lastArg(resultCallback).error).toContain("left the room");
  });
});

/** A SmallWebRTC input transport whose client is a fake. */
class SmallWebRTCTestCase {
  videoTimes: number[] = [];
  inputs: any[] = [];

  smallwebrtcInput(params: TransportParams | null = null, enabled = true): any {
    this.videoTimes = [];
    clock = new SamplerClock(0.0, 0.0);
    patchClock({ monotonic: () => clock.monotonic() });
    const self = this;

    const client = {
      async *readVideoFrame(_videoSource: string) {
        for (const now of self.videoTimes) {
          clock.now = clock.wallTime = now;
          yield imageFrame();
        }
      },
      videoSourceEnabled: (_videoSource: string) => enabled,
    };
    const input = new RecordingSmallWebRTCInput(
      client,
      params ?? new TransportParams({ videoInEnabled: true }),
    ) as any;
    this.inputs.push(input);
    return input;
  }

  /** Run the input's receive task over frames arriving at the given times. */
  async receiveVideo(input: any, times: number[]): Promise<void> {
    expect(input.tasks.length).toEqual(1);
    const [task] = input.tasks;
    this.videoTimes = [...times];
    await task();
  }

  cleanup(): void {
    for (const input of this.inputs) input.closeTasks();
  }
}

describe("TestSmallWebRTCVideoInSampling", () => {
  let t: SmallWebRTCTestCase;
  beforeEach(() => {
    t = new SmallWebRTCTestCase();
  });
  afterEach(() => t.cleanup());

  test("test_unthrottled_source_passes_every_frame", async () => {
    const input = t.smallwebrtcInput();
    await input.captureParticipantMedia({ source: "camera", framerate: null });

    await t.receiveVideo(input, [1.0, 1.1, 1.2]);

    expect(input.pushed.length).toEqual(3);
  });

  test("test_request_rides_on_the_pushed_frame", async () => {
    const input = t.smallwebrtcInput();
    await input.captureParticipantMedia({ source: "camera", framerate: 0 });
    const request = new UserImageRequestFrame({
      userId: "requester",
      text: "describe",
      appendToContext: true,
    });
    await input.requestParticipantImage(request);

    await t.receiveVideo(input, [1.0, 1.1]);

    expect(input.pushed.length).toEqual(1);
    const [frame] = input.pushed;
    expect(frame.request).toBe(request);
    expect(frame.text).toEqual("describe");
    expect(frame.appendToContext).toBe(true);
    expect(frame.userId).toEqual("peer");
  });

  test("test_waiting_requests_answered_by_successive_frames", async () => {
    const input = t.smallwebrtcInput();
    await input.captureParticipantMedia({ source: "camera", framerate: 0 });
    const requests = [
      new UserImageRequestFrame({ userId: "a" }),
      new UserImageRequestFrame({ userId: "b" }),
    ];
    for (const request of requests) await input.requestParticipantImage(request);

    await t.receiveVideo(input, [1.0, 1.1]);

    expect(input.pushed.map((f: UserImageRawFrame) => f.request)).toEqual(requests);
  });

  test("test_request_starts_an_uncaptured_source", async () => {
    const input = t.smallwebrtcInput();
    const request = new UserImageRequestFrame({ userId: "requester" });

    await input.requestParticipantImage(request);

    // The request starts receiving the camera, passing on every frame.
    await t.receiveVideo(input, [1.0, 1.1, 1.2]);
    expect(input.pushed.map((f: UserImageRawFrame) => f.request)).toEqual([request, null, null]);
  });

  test("test_capture_sets_framerate_without_dropping_requests", async () => {
    const input = t.smallwebrtcInput();
    const request = new UserImageRequestFrame({ userId: "requester" });

    await input.requestParticipantImage(request);
    await input.captureParticipantMedia({ source: "camera", framerate: 1 });

    await t.receiveVideo(input, [10.0, 10.1, 10.2]);
    expect(input.pushed.map((f: UserImageRawFrame) => f.request)).toEqual([request]);
  });
});

/**
 * A SmallWebRTC transport whose client is a fake, with its callbacks at hand.
 *
 * Its input records the captures the transport asks for.
 */
class SmallWebRTCTransportTestCase extends SmallWebRTCTestCase {
  captured: Record<string, unknown>[] = [];
  callbacks!: {
    onClientConnected: (client: any) => Promise<void>;
    onTrackStatus: (source: string, enabled: boolean) => Promise<void>;
  };

  smallwebrtcTransport(params: TransportParams): [SmallWebRTCTransport, any] {
    const captured = this.captured;

    class CapturingInput extends (RecordingSmallWebRTCInput as any) {
      async captureParticipantMedia(options: { source?: string; framerate?: number | null } = {}) {
        // Capturing a source awaits, as starting to receive it would.
        await sleep(0);
        captured.push({ source: options.source ?? "camera", framerate: options.framerate ?? null });
      }
    }

    const transport: any = new SmallWebRTCTransport(magicMock(), params);
    transport._client.videoSourceEnabled = (_videoSource: string) => true;
    const input = new CapturingInput(transport._client, params);
    transport._input = input;
    this.inputs.push(input);
    this.callbacks = {
      onClientConnected: (client) => transport._onClientConnected(client),
      onTrackStatus: (source, enabled) => transport._onTrackStatus(source, enabled),
    };
    return [transport, input];
  }
}

describe("TestSmallWebRTCVideoInSourcesCapture", () => {
  let t: SmallWebRTCTransportTestCase;
  beforeEach(() => {
    t = new SmallWebRTCTransportTestCase();
  });
  afterEach(() => t.cleanup());

  test("test_captures_configured_sources_on_connect", async () => {
    const params = new TransportParams({
      videoInEnabled: true,
      videoInSources: {
        camera: new VideoInSourceParams({ onRequestOnly: true }),
        screenVideo: new VideoInSourceParams({ framerate: 1 }),
      },
    });
    const [transport] = t.smallwebrtcTransport(params);
    let setResult!: (value: any[]) => void;
    const seenByHandler = new Promise<any[]>((resolve) => {
      setResult = resolve;
    });

    transport.eventHandler("on_client_connected", async (_transport: unknown, _client: unknown) => {
      setResult([...t.captured]);
    });

    await t.callbacks.onClientConnected(magicMock());

    const expected = [
      { source: "camera", framerate: 0 },
      { source: "screenVideo", framerate: 1 },
    ];
    expect(t.captured).toEqual(expected);
    // The sources are captured before the event handlers run.
    const seen = await Promise.race([
      seenByHandler,
      sleep(1).then(() => {
        throw new Error("timeout");
      }),
    ]);
    expect(seen).toEqual(expected);
  });

  test("test_unsupported_source_warned_and_not_captured", async () => {
    const params = new TransportParams({
      videoInEnabled: true,
      videoInSources: { camera: new VideoInSourceParams(), microphone: new VideoInSourceParams() },
    });
    const warning = spyOn(logger, "warning");
    t.smallwebrtcTransport(params);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]![0]).toContain("microphone");
    warning.mockRestore();

    await t.callbacks.onClientConnected(magicMock());
    expect(t.captured).toEqual([{ source: "camera", framerate: 30 }]);
  });

  test("test_no_sources_captures_nothing", async () => {
    t.smallwebrtcTransport(new TransportParams({ videoInEnabled: true }));

    await t.callbacks.onClientConnected(magicMock());

    expect(t.captured).toEqual([]);
  });
});

describe("TestSmallWebRTCImageRequestsWithoutVideo", () => {
  // Image requests that no frame will answer are answered with an error.
  let t: SmallWebRTCTestCase;
  beforeEach(() => {
    t = new SmallWebRTCTestCase();
  });
  afterEach(() => t.cleanup());

  async function waitingRequest(input: any, videoSource = "camera") {
    const resultCallback = mock(async (_result: any) => {});
    const request = new UserImageRequestFrame({ userId: "p1", videoSource, resultCallback });
    await input.requestParticipantImage(request);
    return resultCallback;
  }

  test("test_request_for_a_source_that_is_off", async () => {
    const input = t.smallwebrtcInput(null, false);

    const resultCallback = await waitingRequest(input, "screenVideo");

    expect(lastArg(resultCallback).error).toContain("isn't sending");
  });

  test("test_waiting_request_when_the_source_turns_off", async () => {
    const input = t.smallwebrtcInput();
    const resultCallback = await waitingRequest(input, "screenVideo");
    expect(resultCallback).not.toHaveBeenCalled();

    await input.stopVideo("screenVideo");

    expect(lastArg(resultCallback).error).toContain("turned off");
    // The screen share stays captured, so its frames are still passed on.
    await t.receiveVideo(input, [1.0]);
    expect(input.pushed.map((f: UserImageRawFrame) => f.request)).toEqual([null]);
  });

  test("test_waiting_requests_when_the_peer_disconnects", async () => {
    const input = t.smallwebrtcInput();
    const resultCallback = await waitingRequest(input);

    await input.removeAllVideo();

    expect(lastArg(resultCallback).error).toContain("disconnected");
  });
});

describe("TestSmallWebRTCTrackStatus", () => {
  let t: SmallWebRTCTransportTestCase;
  beforeEach(() => {
    t = new SmallWebRTCTransportTestCase();
  });
  afterEach(() => t.cleanup());

  test("test_transport_answers_only_when_video_turns_off", async () => {
    const [, input] = t.smallwebrtcTransport(new TransportParams({ videoInEnabled: true }));
    const callbacks: Record<string, any> = {};
    for (const videoSource of ["camera", "screenVideo"]) {
      callbacks[videoSource] = mock(async (_result: any) => {});
      await input.requestParticipantImage(
        new UserImageRequestFrame({
          userId: "p1",
          videoSource,
          resultCallback: callbacks[videoSource],
        }),
      );
    }

    await t.callbacks.onTrackStatus("camera", true);
    await t.callbacks.onTrackStatus("microphone", false);
    expect(callbacks.camera).not.toHaveBeenCalled();
    expect(callbacks.screenVideo).not.toHaveBeenCalled();

    await t.callbacks.onTrackStatus("screenVideo", false);
    expect(callbacks.camera).not.toHaveBeenCalled();
    expect(lastArg(callbacks.screenVideo).error).toContain("turned off");
  });
});

describe("TestCaptureParticipantVideo", () => {
  // capture_participant_video() takes the same arguments on every transport.
  let t: SmallWebRTCTransportTestCase;
  beforeEach(() => {
    t = new SmallWebRTCTransportTestCase();
  });
  afterEach(() => t.cleanup());

  test("test_unsupported_transport_warns", async () => {
    class AudioOnlyTransport extends BaseTransport {
      input(): any {
        return magicMock();
      }

      output(): any {
        return magicMock();
      }
    }

    const warning = spyOn(logger, "warning");
    await new AudioOnlyTransport().captureParticipantVideo("p1");
    expect(warning).toHaveBeenCalledTimes(1);
  });

  test("test_smallwebrtc_takes_the_standard_arguments", async () => {
    const [transport] = t.smallwebrtcTransport(new TransportParams({ videoInEnabled: true }));

    await transport.captureParticipantVideo("pc-1", undefined, "screenVideo");
    await transport.captureParticipantVideo("pc-1", 1, "camera");

    expect(t.captured).toEqual([
      { source: "screenVideo", framerate: 30 },
      { source: "camera", framerate: 1 },
    ]);
  });

  test.skip("test_on_request_only_and_deprecated_framerate_zero", () => {
    // Deprecated: asserts the DeprecationWarning of a `framerate` of 0; the
    // deprecation warnings are not ported.
  });

  test.skip("test_daily_on_request_only", () => {
    // Deprecated: asserts the DeprecationWarning of a `framerate` of 0; the
    // deprecation warnings are not ported.
  });

  test.skip("test_livekit_on_request_only", () => {
    // Deprecated: asserts the DeprecationWarning of a `framerate` of 0; the
    // deprecation warnings are not ported.
  });

  test.skip("test_smallwebrtc_calls_without_a_participant_keep_their_meaning", () => {
    // Deprecated: the calls without a participant id are deprecated upstream
    // and not ported.
  });
});

describe("TestGetClientId", () => {
  // Each transport gets a client's id from the client its events pass.
  test("test_daily_and_livekit_use_the_client_id", () => {
    for (const cls of [DailyTransport, LiveKitTransport]) {
      expect(cls.prototype.getClientId.call(magicMock(), { id: "User-1234" })).toEqual("User-1234");
    }
  });

  test("test_smallwebrtc_uses_the_peer_connection_id", () => {
    const client = { pcId: "SmallWebRTCConnection#0-1234" };
    expect(SmallWebRTCTransport.prototype.getClientId.call(magicMock(), client)).toEqual(
      "SmallWebRTCConnection#0-1234",
    );
  });

  test("test_vonage_uses_the_stream_id", () => {
    expect(
      VonageVideoConnectorTransport.prototype.getClientId.call(magicMock(), {
        streamId: "stream-1",
      }),
    ).toEqual("stream-1");
  });

  test("test_unsupported_transport_warns", () => {
    class AudioOnlyTransport extends BaseTransport {
      input(): any {
        return magicMock();
      }

      output(): any {
        return magicMock();
      }
    }

    const warning = spyOn(logger, "warning");
    const clientId = new AudioOnlyTransport().getClientId({ id: "User-1234" });
    expect(clientId).toEqual("");
    expect(warning).toHaveBeenCalledTimes(1);
  });
});
