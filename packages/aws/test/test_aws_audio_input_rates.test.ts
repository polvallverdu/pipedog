// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aws_audio_input_rates.py

/** Tests for the rate the AWS speech services send the user's audio at. */

import { describe, expect, mock, test } from "bun:test";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import { InputAudioRawFrame } from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { State } from "@pipedog/core/services/websocket_service";
import { AWSNovaSonicLLMService } from "../src/nova_sonic/llm.ts";
import { AWSTranscribeSTTService } from "../src/stt.ts";
import { buildEventMessage } from "../src/utils.ts";

function tone(rate: number, samples: number): Uint8Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.trunc(Math.sin(2 * Math.PI * 220 * (i / rate)) * 8000);
  }
  return new Uint8Array(out.buffer);
}

async function resampled(audio: Uint8Array, inRate: number, outRate: number): Promise<Uint8Array> {
  return await createStreamResampler().resample(audio, inRate, outRate);
}

/** Returns the audio chunks the service handed to the event-stream builder. */
async function transcribeSends(sampleRate: number, audio: Uint8Array): Promise<Uint8Array[]> {
  const sent: Uint8Array[] = [];
  const service = new AWSTranscribeSTTService({ apiKey: "secret", awsAccessKeyId: "key" });
  const s = service as any;
  s._sampleRate = sampleRate;
  s._websocket = {
    state: State.OPEN,
    send: mock(async (message: Uint8Array) => {
      sent.push(message);
    }),
  };
  const frame = new InputAudioRawFrame({ audio, sampleRate, numChannels: 1 });
  await service.processAudioFrame(frame, FrameDirection.DOWNSTREAM);
  return sent;
}

function wrapped(chunk: Uint8Array): Uint8Array {
  return buildEventMessage(chunk);
}

function newNovaSonic() {
  const service = new AWSNovaSonicLLMService({
    secretAccessKey: "test",
    accessKeyId: "test",
    region: "us-east-1",
  });
  const s = service as any;
  s._sendUserAudioEvent = mock(async (_audio: Uint8Array) => {});
  return { service, s };
}

describe("test_aws_audio_input_rates", () => {
  test("test_transcribe_resamples_a_rate_it_does_not_take_to_16_khz", async () => {
    const clip = tone(24000, 4800);

    const sent = await transcribeSends(24000, clip);

    expect(sent).toEqual([wrapped(await resampled(clip, 24000, 16000))]);
  });

  for (const rate of [8000, 16000]) {
    test(`test_transcribe_sends_8_and_16_khz_as_is[${rate}]`, async () => {
      const clip = tone(rate, rate / 10);

      const sent = await transcribeSends(rate, clip);

      expect(sent).toEqual([wrapped(clip)]);
    });
  }

  test("test_nova_sonic_sends_user_audio_at_the_declared_input_rate", async () => {
    const { s } = newNovaSonic();
    const clip = tone(24000, 4800);

    await s._handleInputAudioFrame(
      new InputAudioRawFrame({ audio: clip, sampleRate: 24000, numChannels: 1 }),
    );

    expect(s._sendUserAudioEvent).toHaveBeenCalledTimes(1);
    expect(s._sendUserAudioEvent).toHaveBeenCalledWith(await resampled(clip, 24000, 16000));
  });

  test("test_nova_sonic_user_audio_after_the_trigger_is_a_new_stream", async () => {
    const { service, s } = newNovaSonic();
    s._isAssistantResponseTriggerNeeded = () => true;
    const before = tone(24000, 4800);
    const after = tone(24000, 4800);

    await s._handleInputAudioFrame(
      new InputAudioRawFrame({ audio: before, sampleRate: 24000, numChannels: 1 }),
    );
    await service.triggerAssistantResponse();
    s._triggeringAssistantResponse = false; // the trigger audio has played
    await s._handleInputAudioFrame(
      new InputAudioRawFrame({ audio: after, sampleRate: 24000, numChannels: 1 }),
    );

    const calls = s._sendUserAudioEvent.mock.calls;
    expect(calls[calls.length - 1]).toEqual([await resampled(after, 24000, 16000)]);
  });
});
