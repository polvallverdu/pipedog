// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_telephony_serializer_rates.py

/** Tests for the wire sample rates of the telephony serializers. */

import { beforeEach, describe, expect, test } from "bun:test";

import { ulawToPcm } from "@pipedog/core/audio/g711";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  InputAudioRawFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { FrameSerializer } from "@pipedog/core/serializers/base_serializer";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";

import { GenesysAudioHookSerializer } from "../../serializer-genesys/src/genesys.ts";
import { PlivoFrameSerializer } from "../../serializer-plivo/src/plivo.ts";
import { TelnyxFrameSerializer } from "../../serializer-telnyx/src/telnyx.ts";
import { TwilioFrameSerializer } from "../../serializer-twilio/src/twilio.ts";
import { VonageFrameSerializer } from "../../serializer-vonage/src/vonage.ts";
import { ExotelFrameSerializer } from "../src/exotel.ts";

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

// Each serializer and its default wire rate. Upstream also lists the deprecated
// per-provider rate field (`twilio_sample_rate`, ...), which is not ported.
const PROVIDERS: [
  { name: string; InputParams: new () => FrameSerializerInputParamsLike },
  number,
][] = [
  [TwilioFrameSerializer, 8000],
  [TelnyxFrameSerializer, 8000],
  [PlivoFrameSerializer, 8000],
  [ExotelFrameSerializer, 8000],
  [GenesysAudioHookSerializer, 8000],
  [VonageFrameSerializer, 16000],
];

interface FrameSerializerInputParamsLike {
  audioInSampleRate: number | null;
  audioOutSampleRate: number | null;
}

describe("TestWireRates", () => {
  test("test_each_serializer_states_its_wire_rate", () => {
    for (const [cls, rate] of PROVIDERS) {
      const params = new cls.InputParams();
      expect(params.audioInSampleRate).toEqual(rate);
      expect(params.audioOutSampleRate).toEqual(rate);
    }
  });

  test("test_a_serializer_without_a_fixed_rate_states_none", () => {
    // A wire format that carries the rate leaves the transport's rate alone.
    const params = new FrameSerializer.InputParams();
    expect(params.audioInSampleRate).toBeNull();
    expect(params.audioOutSampleRate).toBeNull();
  });
});

describe("TestDeprecatedRateFields", () => {
  // Deprecated upstream APIs are not ported (docs/CONVENTIONS.md): the per-provider
  // `*_sample_rate` fields, `sample_rate` and `resampler_clear_after_secs` do not exist.
  test.skip("test_the_provider_rate_sets_both_wire_rates", () => {
    // Skipped: only exercises the deprecated `<provider>_sample_rate` fields.
  });

  test.skip("test_a_wire_rate_given_alongside_wins", () => {
    // Skipped: only exercises the deprecated `twilio_sample_rate` field.
  });

  test.skip("test_sample_rate_warns", () => {
    // Skipped: only exercises the deprecated `sample_rate` field and its warning.
  });

  test.skip("test_resampler_clear_after_secs_warns", () => {
    // Skipped: only exercises the deprecated `resampler_clear_after_secs` field.
  });

  test.skip("test_warnings_name_the_line_that_sets_the_field", () => {
    // Skipped: only exercises deprecation warnings of deprecated fields.
  });
});

/** Twilio stands in for the serializers whose base class converts their audio. */
describe("TestTwilioWireAudio", () => {
  const CHUNKS = 60;
  let serializer: TwilioFrameSerializer;

  beforeEach(async () => {
    serializer = new TwilioFrameSerializer({
      streamSid: "stream-sid",
      params: new TwilioFrameSerializer.InputParams({ autoHangUp: false }),
    });
    await serializer.setup(frameProcessorSetup(null, { audioInSampleRate: 16000 }));
  });

  /** μ-law bytes sent for `CHUNKS` copies of `frame`: one per 8 kHz sample. */
  async function payloadBytes(frame: OutputAudioRawFrame): Promise<number> {
    let total = 0;
    for (let i = 0; i < CHUNKS; i++) {
      for (const message of await serializer.serialize(frame)) {
        total += base64ToBytes(JSON.parse(message as string).media.payload).length;
      }
    }
    return total;
  }

  function pcm(lo: number, hi: number, n: number): Uint8Array {
    const out = new Uint8Array(2 * n);
    for (let i = 0; i < n; i++) {
      out[2 * i] = lo;
      out[2 * i + 1] = hi;
    }
    return out;
  }

  test("test_audio_at_the_wire_rate_is_encoded_as_is", async () => {
    const frame = new OutputAudioRawFrame({
      audio: pcm(0x00, 0x10, 160),
      sampleRate: 8000,
      numChannels: 1,
    });

    expect(await payloadBytes(frame)).toEqual(CHUNKS * 160);
  });

  test("test_audio_at_another_rate_is_converted_to_the_wire_rate", async () => {
    const frame = new OutputAudioRawFrame({
      audio: pcm(0x00, 0x10, 480),
      sampleRate: 24000,
      numChannels: 1,
    });

    const sent = await payloadBytes(frame);

    // 480 samples at 24 kHz are 160 at 8 kHz, less what the resampler still holds.
    expect(sent).toBeGreaterThan(0.9 * CHUNKS * 160);
    expect(sent).toBeLessThanOrEqual(CHUNKS * 160);
  });

  test("test_incoming_audio_is_converted_to_the_pipeline_rate", async () => {
    const payload = bytesToBase64(new Uint8Array(160).fill(0x7f));
    const message = JSON.stringify({ event: "media", media: { payload } });

    const frames = [];
    for (let i = 0; i < CHUNKS; i++) {
      frames.push(...(await serializer.deserialize(message)));
    }

    expect(frames.length).toBeGreaterThan(0);
    expect(new Set(frames.map((f) => (f as InputAudioRawFrame).sampleRate))).toEqual(
      new Set([16000]),
    );
    const received = frames.reduce(
      (sum, f) => sum + Math.floor((f as InputAudioRawFrame).audio.length / 2),
      0,
    );
    expect(received).toBeGreaterThan(0.9 * CHUNKS * 320);
    expect(received).toBeLessThanOrEqual(CHUNKS * 320);
  });

  test("test_input_audio_is_not_sent", async () => {
    const frame = new InputAudioRawFrame({
      audio: pcm(0, 0, 160),
      sampleRate: 16000,
      numChannels: 1,
    });
    expect(await serializer.serialize(frame)).toEqual([]);
  });

  test("test_an_interruption_discards_the_cut_off_audio", async () => {
    const loud = new OutputAudioRawFrame({
      audio: pcm(0x00, 0x40, 480),
      sampleRate: 24000,
      numChannels: 1,
    });
    await payloadBytes(loud);

    await serializer.serialize(new InterruptionFrame());

    const silence = new OutputAudioRawFrame({
      audio: pcm(0, 0, 480),
      sampleRate: 24000,
      numChannels: 1,
    });
    let messages: Awaited<ReturnType<typeof serializer.serialize>> = [];
    while (messages.length === 0) {
      messages = await serializer.serialize(silence);
    }
    expect(messages).toHaveLength(1);
    const decoded = ulawToPcm(base64ToBytes(JSON.parse(messages[0] as string).media.payload));
    const samples = new Int16Array(decoded.buffer, decoded.byteOffset, decoded.length >> 1);
    let max = 0;
    for (const s of samples) max = Math.max(max, Math.abs(s));
    expect(max).toBeLessThan(100);
  });
});
