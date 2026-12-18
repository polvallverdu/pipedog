// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_simli_video_service.py

/**
 * Tests for SimliVideoService: Trinity-2 framing and the audio it animates from.
 *
 * Upstream stubs `av` and `simli` (optional extras) in `sys.modules`: the av
 * fakes pass audio through unchanged, and the fake Simli client echoes the
 * audio it is sent back as the avatar's voice. Here there is no SDK to stub:
 * the service takes its Simli client from the `createClient` option, so the
 * fake client (with a `_SimliConfig` mirroring the SDK's) is built there, and
 * the service's stream resamplers, which stand in for av's, are replaced with
 * pass-through ones.
 */

import { describe, expect, test } from "bun:test";
import { Event, Queue } from "@pipedog/asyncio";
import type { SimliAudioFrame, SimliVideoFrame } from "../../simli/src/video.ts";
import * as simliVideoModule from "../../simli/src/video.ts";
import {
  type Frame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  SpeechOutputAudioRawFrame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
  UserStartedSpeakingFrame,
} from "../src/frames/frames.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";

type AnyModule = any;

/** `test`: the service module is ported (packages/simli). */
const testWithSimli = test;

/** 160 int16 samples of 1000, little-endian. */
const SPEECH = (() => {
  const samples = new Int16Array(160).fill(1000);
  return new Uint8Array(samples.buffer);
})();
const SILENCE = new Uint8Array(320);

/** Passes audio through unchanged, like upstream's av resampler stub. */
const _identityResampler = {
  async resample(audio: Uint8Array): Promise<Uint8Array> {
    return audio;
  },
};

interface FakeSimliClientOptions {
  apiKey: string;
  config: Record<string, any>;
  simliURL: string;
  enableSFU: boolean;
}

/** Records what the service sends and echoes its audio back. */
class _FakeSimliClient {
  config: _SimliConfig;
  sent: Uint8Array[] = [];
  sentImmediately: Uint8Array[] = [];
  bufferClears = 0;
  _echo = new Queue<Uint8Array>();

  constructor(options: FakeSimliClientOptions) {
    // The service's session request, through the SDK's SimliConfig.
    const { camera, ...rest } = options.config;
    this.config = new _SimliConfig({
      ...(rest as _SimliConfigOptions),
      camera: camera ? new _CameraSetting(camera) : null,
    });
  }

  async start(): Promise<this> {
    return this;
  }

  async stop(): Promise<void> {}

  async sendSilence(): Promise<void> {}

  async send(data: Uint8Array): Promise<void> {
    this.sent.push(data);
    this._echo.putNowait(data);
  }

  async sendImmediate(data: Uint8Array): Promise<void> {
    this.sentImmediately.push(data);
    this._echo.putNowait(data);
  }

  async clearBuffer(): Promise<void> {
    this.bufferClears += 1;
  }

  async *getAudioStreamIterator(): AsyncGenerator<SimliAudioFrame> {
    while (true) {
      const data = await this._echo.get();
      yield { data, sampleRate: 24000, numChannels: 1 };
    }
  }

  async *getVideoStreamIterator(_targetFormat = "rgb24"): AsyncGenerator<SimliVideoFrame> {
    await new Event().wait();
    yield _videoFrame();
  }
}

/** simli-ai 2.1's CameraSetting: neutral by default. */
class _CameraSetting {
  pos_x_off = 0.0;
  pos_y_off = 0.0;
  pos_z_off = 0.0;
  rot_x_off = 0.0;
  rot_y_off = 0.0;
  rot_z_off = 0.0;
  zoom = 1.0;
  orbit_x_off = 0.0;
  orbit_y_off = 0.0;

  constructor(options: Partial<Record<keyof _CameraSetting, number>> = {}) {
    Object.assign(this, options);
  }
}

/** dataclasses.asdict */
function asdict(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = value !== null && typeof value === "object" ? asdict(value) : value;
  }
  return out;
}

interface _SimliConfigOptions {
  faceId: string;
  handleSilence?: boolean;
  maxSessionLength?: number;
  maxIdleTime?: number;
  model?: string;
  streaming_width?: number | null;
  streaming_height?: number | null;
  avatar_position_x?: number | null;
  avatar_position_y?: number | null;
  camera?: _CameraSetting | null;
  background_id?: string | null;
  foreground_id?: string | null;
}

/** simli-ai 2.1's SimliConfig: the request leaves out the fields left as None. */
class _SimliConfig {
  faceId: string;
  handleSilence: boolean;
  maxSessionLength: number;
  maxIdleTime: number;
  model: string;
  streaming_width: number | null;
  streaming_height: number | null;
  avatar_position_x: number | null;
  avatar_position_y: number | null;
  camera: _CameraSetting | null;
  background_id: string | null;
  foreground_id: string | null;

  constructor(options: _SimliConfigOptions) {
    this.faceId = options.faceId;
    this.handleSilence = options.handleSilence ?? true;
    this.maxSessionLength = options.maxSessionLength ?? 600;
    this.maxIdleTime = options.maxIdleTime ?? 30;
    this.model = options.model ?? "fasttalk";
    this.streaming_width = options.streaming_width ?? null;
    this.streaming_height = options.streaming_height ?? null;
    this.avatar_position_x = options.avatar_position_x ?? null;
    this.avatar_position_y = options.avatar_position_y ?? null;
    this.camera = options.camera ?? null;
    this.background_id = options.background_id ?? null;
    this.foreground_id = options.foreground_id ?? null;
  }

  toRequest(): Record<string, unknown> {
    return Object.fromEntries(Object.entries(asdict(this)).filter(([, value]) => value !== null));
  }
}

function _videoFrame(): SimliVideoFrame {
  return { data: new Uint8Array(12), width: 2, height: 2, pts: 0 };
}

/** Like Simli with handleSilence: idle video and silence from the moment it connects. */
class _IdleStreamingSimliClient extends _FakeSimliClient {
  constructor(options: FakeSimliClientOptions) {
    super(options);
    for (let i = 0; i < 3; i++) {
      this._echo.putNowait(SILENCE);
    }
  }

  override async *getVideoStreamIterator(_targetFormat = "rgb24"): AsyncGenerator<SimliVideoFrame> {
    for (let i = 0; i < 3; i++) {
      yield _videoFrame();
    }
    await new Event().wait();
  }
}

/** The `simli_video` fixture: builds services with the fake Simli client. */
function simliVideo(clientClass: typeof _FakeSimliClient = _FakeSimliClient) {
  const module = simliVideoModule as AnyModule;
  return {
    SimliVideoService: module.SimliVideoService,
    create(options: Record<string, unknown>): AnyModule {
      const service = new module.SimliVideoService({
        ...options,
        createClient: (clientOptions: FakeSimliClientOptions) => new clientClass(clientOptions),
      });
      service._simliResampler = _identityResampler;
      service._pipecatResampler = _identityResampler;
      return service;
    },
  };
}

function _framing(): AnyModule {
  const { SimliVideoService } = simliVideo();
  return new SimliVideoService.Framing({
    streamingWidth: 1366,
    streamingHeight: 768,
    avatarPositionX: 0.25,
    avatarPositionY: 1.0,
    camera: new SimliVideoService.Camera({ zoom: 1.2, orbitYOff: 15 }),
  });
}

function _audioFrames(
  frames: Frame[],
  frameType: abstract new (...args: never[]) => Frame,
): Frame[] {
  return frames.filter((f) => f.constructor === frameType);
}

function audioOf(frames: Frame[]): Uint8Array[] {
  return frames.map((f) => (f as OutputAudioRawFrame).audio);
}

//
// Framing
//

testWithSimli("test_framing_goes_into_session_request", () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face", framing: _framing() });

  const request = service._simliClient.config.toRequest();

  expect(request.faceId).toBe("face");
  expect(request.streaming_width).toBe(1366);
  expect(request.streaming_height).toBe(768);
  expect(request.avatar_position_x).toBe(0.25);
  expect(request.avatar_position_y).toBe(1.0);
  // The SDK's CameraSetting: the fields that were set, the rest neutral.
  expect(request.camera).toEqual(asdict(new _CameraSetting({ zoom: 1.2, orbit_y_off: 15 })));
  // Unset fields keep Simli's defaults.
  expect("background_id" in request).toBe(false);
  expect("foreground_id" in request).toBe(false);
});

testWithSimli("test_background_and_foreground_ids", () => {
  const { SimliVideoService } = simliVideo();
  const framing = new SimliVideoService.Framing({ backgroundId: "bg-id", foregroundId: "fg-id" });
  const service = simliVideo().create({ apiKey: "key", faceId: "face", framing });

  const request = service._simliClient.config.toRequest();

  expect(request.background_id).toBe("bg-id");
  expect(request.foreground_id).toBe("fg-id");
  expect("streaming_width" in request).toBe(false);
});

testWithSimli("test_no_framing_leaves_session_request_unchanged", () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  expect(service._simliClient.config.toRequest()).toEqual({
    faceId: "face",
    handleSilence: true,
    maxSessionLength: 605,
    maxIdleTime: 35,
    model: "fasttalk",
  });
});

describe("test_framing_rejects_out_of_range_values", () => {
  const cases: [string, Record<string, number>][] = [
    ["fields0", { streamingWidth: 256, streamingHeight: 768 }],
    ["fields1", { avatarPositionX: 1.5 }],
    ["fields2", { avatarPositionY: -0.1 }],
  ];
  for (const [id, fields] of cases) {
    testWithSimli(`test_framing_rejects_out_of_range_values[${id}]`, () => {
      const { SimliVideoService } = simliVideo();
      // pydantic.ValidationError
      expect(() => new SimliVideoService.Framing(fields)).toThrow();
    });
  }
});

//
// Audio
//

/**
 * A speech stream (e.g. OpenAILiveLLMService) reaches Simli, and the avatar's
 * voice goes on as a speech stream.
 */
testWithSimli("test_speech_output_audio_animates_avatar", async () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  const [down] = await runTest(service, {
    framesToSend: [
      new SpeechOutputAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new SpeechOutputAudioRawFrame({ audio: SILENCE, sampleRate: 24000, numChannels: 1 }),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliClient.sent).toEqual([SPEECH, SILENCE]);
  const voice = _audioFrames(down, SpeechOutputAudioRawFrame) as SpeechOutputAudioRawFrame[];
  expect(audioOf(voice)).toEqual([SPEECH]);
  expect(voice[0]!.sampleRate).toBe(24000);
  // Only the avatar's voice goes on: the bot's isn't also pushed.
  expect(down.filter((f) => f instanceof OutputAudioRawFrame).length).toBe(1);
});

/**
 * TTS audio goes to Simli once, and the avatar's voice comes back as TTS audio
 * with silence left out, as before.
 */
testWithSimli("test_tts_audio_animates_avatar", async () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  const [down] = await runTest(service, {
    framesToSend: [
      new TTSAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new TTSAudioRawFrame({ audio: SILENCE, sampleRate: 24000, numChannels: 1 }),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliClient.sent).toEqual([SPEECH, SILENCE]);
  expect(audioOf(_audioFrames(down, TTSAudioRawFrame))).toEqual([SPEECH]);
  expect(_audioFrames(down, SpeechOutputAudioRawFrame).length).toBe(0);
});

/**
 * Nothing is held back until TTSStoppedFrame, which isn't pushed on: the
 * avatar's voice comes back from Simli after it.
 */
testWithSimli("test_audio_goes_to_simli_as_it_arrives", async () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  const [down] = await runTest(service, {
    framesToSend: [
      new TTSAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new TTSAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new TTSStoppedFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliClient.sent).toEqual([SPEECH, SPEECH]);
  expect(service._simliClient.sentImmediately).toEqual([]);
  expect(down.some((f) => f instanceof TTSStoppedFrame)).toBe(false);
});

testWithSimli("test_every_interruption_clears_simli_buffer", async () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  await runTest(service, {
    framesToSend: [
      new SpeechOutputAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliClient.bufferClears).toBe(2);
});

testWithSimli("test_an_interruption_starts_a_new_simli_resampler", async () => {
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });
  const resampler = service._simliResampler;

  await runTest(service, {
    framesToSend: [
      new SpeechOutputAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new SleepFrame({ sleep: 0.1 }),
      new InterruptionFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliResampler).not.toBe(resampler);
});

testWithSimli("test_user_turn_without_interruption_keeps_simli_buffer", async () => {
  // With interruptions disabled, as with OpenAILiveLLMService, a user turn starts
  // without an InterruptionFrame and the bot may keep talking.
  const service = simliVideo().create({ apiKey: "key", faceId: "face" });

  await runTest(service, {
    framesToSend: [
      new SpeechOutputAudioRawFrame({ audio: SPEECH, sampleRate: 24000, numChannels: 1 }),
      new SleepFrame({ sleep: 0.1 }),
      new UserStartedSpeakingFrame(),
      new SleepFrame({ sleep: 0.1 }),
    ],
  });

  expect(service._simliClient.bufferClears).toBe(0);
});

// Skipped: `is_trinity_avatar` is deprecated upstream (since 1.16.0, removed in
// 2.0.0) and deprecated parameters are not ported; this test only exercises its
// deprecation warning and that it is ignored.
test.skip("test_is_trinity_avatar_is_deprecated_and_ignored", () => {});

//
// Before the bot speaks
//

/** The avatar shows as soon as Simli is connected, not from the bot's first audio. */
testWithSimli("test_idle_video_streams_before_the_bot_speaks", async () => {
  const service = simliVideo(_IdleStreamingSimliClient).create({ apiKey: "key", faceId: "face" });

  const [down] = await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.1 })] });

  expect(down.filter((f) => f instanceof OutputImageRawFrame).length).toBe(3);
});

/**
 * Simli's idle silence is read as it comes, so none of it waits to be read
 * when the bot first speaks, and none of it goes on.
 */
testWithSimli("test_idle_audio_is_read_but_not_pushed", async () => {
  const service = simliVideo(_IdleStreamingSimliClient).create({ apiKey: "key", faceId: "face" });

  const [down] = await runTest(service, { framesToSend: [new SleepFrame({ sleep: 0.1 })] });

  expect(service._simliClient._echo.empty()).toBe(true);
  expect(down.filter((f) => f instanceof OutputAudioRawFrame).length).toBe(0);
});
