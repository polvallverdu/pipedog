// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Tests for user-audio streaming in GeminiLiveLLMService.
 *
 * These tests run the service in a pipeline against a fake Live session and
 * assert on the `sendRealtimeInput` calls the session records.
 * They cover the server-VAD-disabled activity-window contract (audio is buffered
 * while the user isn't in a turn and the pre-roll is replayed after activityStart)
 * and the server-VAD-enabled path (audio is streamed continuously).
 */

import { expect, test } from "bun:test";
import { VADParams } from "@pipedog/core/audio/vad/vad_analyzer";
import {
  InputAudioRawFrame,
  LLMContextFrame,
  SpeechControlParamsFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import {
  AUTOSIZED_USER_AUDIO_PREROLL_MARGIN_SECS,
  GeminiLiveLLMService,
  GeminiVADParams,
} from "../src/gemini_live/llm.ts";
import { FakeLiveAPI, type FakeLiveSession, LivePipeline } from "./gemini_live_helpers.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** The JS SDK carries audio as base64; decode it back to bytes. */
function _audioPayloads(session: FakeLiveSession): Uint8Array[] {
  return session
    .realtimeInputs()
    .filter((c) => "audio" in c)
    .map((c) => new Uint8Array(Buffer.from((c.audio as { data: string }).data, "base64")));
}

/** Ordered list of realtime input kinds: 'audio', 'activity_start', 'activity_end'. */
function _kinds(session: FakeLiveSession): string[] {
  const kinds: string[] = [];
  for (const c of session.realtimeInputs()) {
    if ("audio" in c) {
      kinds.push("audio");
    } else if ("activityStart" in c) {
      kinds.push("activity_start");
    } else if ("activityEnd" in c) {
      kinds.push("activity_end");
    }
  }
  return kinds;
}

/**
 * Run a service connected to a fake session and ready for realtime input.
 *
 * The service takes realtime input once its first context has been handled;
 * an empty context leaves nothing to seed the session with.
 */
async function _running(
  options: { vadDisabled: boolean; prerollSecs?: number | null },
  body: (pipeline: LivePipeline, session: FakeLiveSession) => Promise<void>,
): Promise<void> {
  const live = new FakeLiveAPI();
  const vad = options.vadDisabled ? new GeminiVADParams({ disabled: true }) : null;
  const service = live.service({
    settings: new GeminiLiveLLMService.Settings({ vad }),
    userAudioPrerollSecs: options.prerollSecs ?? null,
  });
  const pipeline = new LivePipeline(service);
  await pipeline.running(async () => {
    await live.connected();
    await pipeline.send(new LLMContextFrame({ context: new LLMContext() }));
    await body(pipeline, live.session);
  });
}

function _audioFrame(options: { sampleRate?: number; data?: Uint8Array } = {}): InputAudioRawFrame {
  const data = options.data ?? new Uint8Array(320).map((_, i) => (i % 2 === 0 ? 0x01 : 0x02));
  return new InputAudioRawFrame({
    audio: data,
    sampleRate: options.sampleRate ?? 16000,
    numChannels: 1,
  });
}

const b = (...bytes: number[]) => new Uint8Array(bytes);
const totalLen = (payloads: Uint8Array[]) => payloads.reduce((n, p) => n + p.length, 0);

// ---------------------------------------------------------------------------
// Manual-VAD mode: honor the activity-window contract
// ---------------------------------------------------------------------------

test("test_manual_vad_buffers_audio_until_turn_starts", async () => {
  // While idle, audio is buffered as pre-roll and not streamed to the service.
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    await pipeline.send(_audioFrame({ data: b(0xaa, 0xbb) }), _audioFrame({ data: b(0xcc, 0xdd) }));

    expect(_kinds(session)).toEqual([]); // idle audio must be buffered, not sent
  });
});

test("test_manual_vad_flushes_preroll_after_activity_start", async () => {
  // activity_start is followed by a replay of the buffered pre-roll audio.
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    await pipeline.send(_audioFrame({ data: b(0xaa, 0xbb) }), _audioFrame({ data: b(0xcc, 0xdd) }));
    await pipeline.send(new UserStartedSpeakingFrame());

    // activity_start must come first, immediately followed by the pre-roll audio.
    expect(_kinds(session)).toEqual(["activity_start", "audio"]);
    // pre-roll must replay buffered onset
    expect(_audioPayloads(session)).toEqual([b(0xaa, 0xbb, 0xcc, 0xdd)]);
  });
});

test("test_manual_vad_streams_audio_during_turn", async () => {
  // Once the turn has started, audio is streamed in-band.
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    await pipeline.send(new UserStartedSpeakingFrame());
    // No pre-roll buffered yet, so only activity_start was sent.
    expect(_kinds(session)).toEqual(["activity_start"]);

    await pipeline.send(_audioFrame({ data: b(0x11, 0x22) }), _audioFrame({ data: b(0x33, 0x44) }));

    expect(_kinds(session)).toEqual(["activity_start", "audio", "audio"]);
    expect(_audioPayloads(session)).toEqual([b(0x11, 0x22), b(0x33, 0x44)]);
  });
});

test("test_manual_vad_sends_activity_end_on_turn_stop", async () => {
  // Turn stop sends activity_end.
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    await pipeline.send(
      new UserStartedSpeakingFrame(),
      _audioFrame({ data: b(0x11, 0x22) }),
      new UserStoppedSpeakingFrame(),
    );

    expect(_kinds(session)).toEqual(["activity_start", "audio", "activity_end"]);
  });
});

test("test_manual_vad_preroll_capped_to_default_window", async () => {
  // Before VAD params are known, the pre-roll keeps DEFAULT_USER_AUDIO_PREROLL_SECS.
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    // One full second of audio at 16kHz mono / 16-bit = 32000 bytes; the
    // pre-roll keeps only the most recent DEFAULT_USER_AUDIO_PREROLL_SECS
    // (0.5s) = 16000 bytes.
    const oneSecond = new Uint8Array(32000);
    await pipeline.send(_audioFrame({ sampleRate: 16000, data: oneSecond }));
    await pipeline.send(new UserStartedSpeakingFrame());

    expect(totalLen(_audioPayloads(session))).toEqual(16000);
  });
});

test("test_manual_vad_preroll_sized_from_vad_start_secs", async () => {
  // A SpeechControlParamsFrame sizes the pre-roll to start_secs + margin.
  const startSecs = 0.5;
  await _running({ vadDisabled: true }, async (pipeline, session) => {
    await pipeline.send(new SpeechControlParamsFrame({ vadParams: new VADParams({ startSecs }) }));

    // Send 2s of audio, comfortably more than the window, so the pre-roll
    // is capped to (startSecs + margin), not limited by how much we sent.
    await pipeline.send(_audioFrame({ sampleRate: 16000, data: new Uint8Array(64000) }));
    await pipeline.send(new UserStartedSpeakingFrame());

    // 16kHz mono / 16-bit = 2 bytes/sample.
    const expected = Math.trunc(
      16000 * 1 * 2 * (startSecs + AUTOSIZED_USER_AUDIO_PREROLL_MARGIN_SECS),
    );
    expect(totalLen(_audioPayloads(session))).toEqual(expected);
  });
});

test("test_manual_vad_preroll_override_pins_value_and_ignores_vad_params", async () => {
  // An explicit userAudioPrerollSecs pins the pre-roll; VAD params don't resize it.
  //
  // This is the escape hatch for setups using a non-default turn-start strategy,
  // where the onset-to-turn-start gap isn't governed by VAD startSecs.
  await _running({ vadDisabled: true, prerollSecs: 0.1 }, async (pipeline, session) => {
    // The override must win over an incoming SpeechControlParamsFrame.
    await pipeline.send(
      new SpeechControlParamsFrame({ vadParams: new VADParams({ startSecs: 0.5 }) }),
    );

    const oneSecond = new Uint8Array(32000);
    await pipeline.send(_audioFrame({ sampleRate: 16000, data: oneSecond }));
    await pipeline.send(new UserStartedSpeakingFrame());

    // 0.1s at 16kHz mono / 16-bit = trunc(16000 * 1 * 2 * 0.1) = 3200 bytes.
    expect(totalLen(_audioPayloads(session))).toEqual(3200);
  });
});

// ---------------------------------------------------------------------------
// Server-VAD mode: stream continuously
// ---------------------------------------------------------------------------

test("test_server_vad_streams_audio_when_idle", async () => {
  // With server-side VAD, audio is streamed continuously, even while idle.
  await _running({ vadDisabled: false }, async (pipeline, session) => {
    await pipeline.send(_audioFrame({ data: b(0xaa, 0xbb) }), _audioFrame({ data: b(0xcc, 0xdd) }));

    expect(_kinds(session)).toEqual(["audio", "audio"]);
    expect(_audioPayloads(session)).toEqual([b(0xaa, 0xbb), b(0xcc, 0xdd)]);
  });
});

test("test_server_vad_does_not_send_activity_markers", async () => {
  // With server-side VAD, the client doesn't send activity_start/_end.
  await _running({ vadDisabled: false }, async (pipeline, session) => {
    await pipeline.send(new UserStartedSpeakingFrame(), new UserStoppedSpeakingFrame());

    expect(_kinds(session)).not.toContain("activity_start");
    expect(_kinds(session)).not.toContain("activity_end");
  });
});
