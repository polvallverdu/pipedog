// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_user_audio.py

/**
 * Tests for user-audio streaming in OpenAIRealtimeLLMService.
 *
 * The service runs in a pipeline against a fake Realtime server, and the tests
 * check the client events it sends. They cover the manual turn-detection
 * (server-VAD-disabled) pre-roll behavior, where audio appended to the input
 * buffer is also kept in a rolling pre-roll that is replayed after an
 * interruption clears the input buffer; the server-VAD-enabled path, where no
 * pre-roll is replayed; and resampling of pipeline audio to the session's fixed
 * 24 kHz input rate.
 */

import { expect, test } from "bun:test";

import { VADParams } from "@pipedog/core/audio/vad/vad_analyzer";
import {
  type Frame,
  InputAudioRawFrame,
  InterruptionFrame,
  SpeechControlParamsFrame,
} from "@pipedog/core/frames/frames";
import { SleepFrame } from "@pipedog/core/tests/utils";

import { AudioConfiguration, AudioInput, SessionProperties } from "../src/realtime/events.ts";
import {
  AUTOSIZED_USER_AUDIO_PREROLL_MARGIN_SECS,
  OpenAIRealtimeLLMService,
} from "../src/realtime/llm.ts";
import { FakeRealtimeServer, runRealtime } from "./openai_realtime_helpers.ts";

// The session's fixed input rate.
const SAMPLE_RATE = 24000;

const APPEND = "input_audio_buffer.append";
const CLEAR = "input_audio_buffer.clear";
const CANCEL = "response.cancel";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

function b64decode(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, "base64"));
}

function repeat(pattern: number[], times: number): Uint8Array {
  const out = new Uint8Array(pattern.length * times);
  for (let i = 0; i < times; i++) out.set(pattern, i * pattern.length);
  return out;
}

function _makeService(options: {
  manualTurnDetection: boolean;
  prerollSecs?: number | null;
}): OpenAIRealtimeLLMService {
  const settings = options.manualTurnDetection
    ? new OpenAIRealtimeLLMService.Settings({
        sessionProperties: new SessionProperties({
          audio: new AudioConfiguration({ input: new AudioInput({ turnDetection: false }) }),
        }),
      })
    : null;

  return new OpenAIRealtimeLLMService({
    apiKey: "test-key",
    settings,
    userAudioPrerollSecs: options.prerollSecs ?? null,
  });
}

/** Run frames through the service and return the server it talked to. */
async function _run(
  service: OpenAIRealtimeLLMService,
  ...frames: Frame[]
): Promise<FakeRealtimeServer> {
  const server = new FakeRealtimeServer();
  await runRealtime(service, server, [...frames, new SleepFrame({ sleep: 0.05 })]);
  return server;
}

function _audioFrame(options: { sampleRate?: number; data?: Uint8Array } = {}): InputAudioRawFrame {
  return new InputAudioRawFrame({
    audio: options.data ?? repeat([0x01, 0x02], 160),
    sampleRate: options.sampleRate ?? SAMPLE_RATE,
    numChannels: 1,
  });
}

/** The audio of every append, decoded. */
function _appended(server: FakeRealtimeServer): number[][] {
  return server.events(APPEND).map((e) => Array.from(b64decode(e.audio)));
}

function _audioKinds(server: FakeRealtimeServer): string[] {
  return server.sentTypes(APPEND, CLEAR, CANCEL);
}

/** 1s of audio in 20ms frames, the way an input transport delivers it. */
function _oneSecond(sampleRate: number): Frame[] {
  const frameBytes = Math.floor((sampleRate * 2) / 50);
  return Array.from({ length: 50 }, () =>
    _audioFrame({ sampleRate, data: repeat([0x01, 0x02], Math.floor(frameBytes / 2)) }),
  );
}

// ---------------------------------------------------------------------------
// Manual turn detection: maintain and replay the pre-roll
// ---------------------------------------------------------------------------

test("test_manual_mode_appends_audio", async () => {
  // Audio is appended to the input buffer as it arrives.
  const service = _makeService({ manualTurnDetection: true });

  const server = await _run(
    service,
    _audioFrame({ data: new Uint8Array([0xaa, 0xbb]) }),
    _audioFrame({ data: new Uint8Array([0xcc, 0xdd]) }),
  );

  expect(_audioKinds(server)).toEqual([APPEND, APPEND]);
  expect(_appended(server)).toEqual([
    [0xaa, 0xbb],
    [0xcc, 0xdd],
  ]);
});

test("test_manual_mode_replays_preroll_after_interruption", async () => {
  // An interruption clears the input buffer, then replays the buffered onset.
  const service = _makeService({ manualTurnDetection: true });

  const server = await _run(
    service,
    _audioFrame({ data: new Uint8Array([0xaa, 0xbb]) }),
    _audioFrame({ data: new Uint8Array([0xcc, 0xdd]) }),
    new InterruptionFrame(),
    new InterruptionFrame(),
  );

  // Clear must come before the replay append, and the response cancel after.
  expect(_audioKinds(server)).toEqual([
    APPEND,
    APPEND,
    CLEAR,
    APPEND,
    CANCEL,
    CLEAR,
    APPEND,
    CANCEL,
  ]);
  // Each replay re-appends the full buffered onset: the pre-roll is a rolling
  // window, so a later interruption replays it again.
  expect(_appended(server).slice(2)).toEqual([
    [0xaa, 0xbb, 0xcc, 0xdd],
    [0xaa, 0xbb, 0xcc, 0xdd],
  ]);
});

test("test_manual_mode_interruption_with_empty_buffer_skips_replay", async () => {
  // With nothing buffered, the interruption clears and cancels but replays nothing.
  const service = _makeService({ manualTurnDetection: true });

  const server = await _run(service, new InterruptionFrame());

  expect(_audioKinds(server)).toEqual([CLEAR, CANCEL]);
});

test("test_manual_mode_preroll_capped_to_default_window", async () => {
  // Before VAD params are known, the pre-roll keeps DEFAULT_USER_AUDIO_PREROLL_SECS.
  const service = _makeService({ manualTurnDetection: true });

  // 1s at 24kHz mono / 16-bit = 48000 bytes; the replay should hold the most
  // recent 0.5s = 24000 bytes.
  const server = await _run(
    service,
    _audioFrame({ data: new Uint8Array(48000) }),
    new InterruptionFrame(),
  );

  expect(_appended(server).at(-1)!.length).toEqual(24000);
});

test("test_manual_mode_preroll_sized_from_vad_start_secs", async () => {
  // A SpeechControlParamsFrame sizes the pre-roll to start_secs + margin.
  const service = _makeService({ manualTurnDetection: true });

  const startSecs = 0.5;
  // Send 2s of audio, comfortably more than the window, so the replay is
  // capped to (start_secs + margin), not limited by how much we sent.
  const server = await _run(
    service,
    new SpeechControlParamsFrame({ vadParams: new VADParams({ startSecs }) }),
    _audioFrame({ data: new Uint8Array(96000) }),
    new InterruptionFrame(),
  );

  // 24kHz mono / 16-bit = 2 bytes/sample.
  const expected = Math.trunc(
    24000 * 1 * 2 * (startSecs + AUTOSIZED_USER_AUDIO_PREROLL_MARGIN_SECS),
  );
  expect(_appended(server).at(-1)!.length).toEqual(expected);
});

test("test_manual_mode_preroll_override_pins_value_and_ignores_vad_params", async () => {
  // An explicit userAudioPrerollSecs pins the pre-roll; VAD params don't resize it.
  const service = _makeService({ manualTurnDetection: true, prerollSecs: 0.1 });

  const server = await _run(
    service,
    new SpeechControlParamsFrame({ vadParams: new VADParams({ startSecs: 0.5 }) }),
    _audioFrame({ data: new Uint8Array(48000) }),
    new InterruptionFrame(),
  );

  // 0.1s at 24kHz mono / 16-bit = 4800 bytes.
  expect(_appended(server).at(-1)!.length).toEqual(4800);
});

// ---------------------------------------------------------------------------
// Server-side turn detection: no clear/replay on interruption
// ---------------------------------------------------------------------------

test("test_server_mode_appends_audio", async () => {
  // With server-side turn detection, audio is appended to the input buffer.
  const service = _makeService({ manualTurnDetection: false });

  const server = await _run(
    service,
    _audioFrame({ data: new Uint8Array([0xaa, 0xbb]) }),
    _audioFrame({ data: new Uint8Array([0xcc, 0xdd]) }),
  );

  expect(_audioKinds(server)).toEqual([APPEND, APPEND]);
  expect(_appended(server)).toEqual([
    [0xaa, 0xbb],
    [0xcc, 0xdd],
  ]);
});

test("test_server_mode_interruption_does_not_clear_or_replay", async () => {
  // With server-side turn detection, an interruption doesn't touch the input buffer.
  const service = _makeService({ manualTurnDetection: false });

  const server = await _run(
    service,
    _audioFrame({ data: new Uint8Array([0xaa, 0xbb]) }),
    new InterruptionFrame(),
  );

  expect(_audioKinds(server)).toEqual([APPEND]);
});

// ---------------------------------------------------------------------------
// Resampling to the session's 24 kHz input rate
// ---------------------------------------------------------------------------

test("test_pipeline_audio_is_resampled_to_24khz", async () => {
  // 16 kHz pipeline audio reaches the input buffer as 24 kHz audio.
  const service = _makeService({ manualTurnDetection: false });

  const server = await _run(service, ..._oneSecond(16000));

  const sent = _appended(server).reduce((n, audio) => n + audio.length, 0);
  // 1s at 24kHz is 48000 bytes, less what the streaming resampler still holds.
  expect(sent).toBeGreaterThanOrEqual(46000);
  expect(sent).toBeLessThanOrEqual(48000);
});

test("test_preroll_holds_resampled_audio", async () => {
  // The pre-roll holds 24 kHz audio, sized at 24 kHz, whatever the pipeline rate.
  const service = _makeService({ manualTurnDetection: true });

  const server = await _run(service, ..._oneSecond(16000), new InterruptionFrame());

  // The default 0.5s window at 24kHz mono / 16-bit.
  expect(_appended(server).at(-1)!.length).toEqual(24000);
});
