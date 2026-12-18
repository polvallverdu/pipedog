// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_tts.py

/** Tests for OpenAITTSService. */

import { expect, test } from "bun:test";

import { TTSAudioRawFrame, TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { runTest } from "@pipedog/core/tests/utils";

import { OpenAITTSService } from "../src/tts.ts";

/** Stands in for the SDK's streamed speech response. */
class SpeechResponse {
  status = 200;
  body: ReadableStream<Uint8Array>;

  constructor(audio: Uint8Array) {
    this.body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(audio);
        controller.close();
      },
    });
  }

  async text(): Promise<string> {
    return "";
  }
}

test("test_audio_is_resampled_to_a_pipeline_rate_other_than_24khz", async () => {
  // OpenAI always returns 24 kHz PCM. In a 16 kHz pipeline it must be resampled,
  // not labeled 16 kHz and played slow.
  // 0.1s of 24 kHz audio.
  const audio24k = new Uint8Array(2 * 2400);
  const service = new OpenAITTSService({ apiKey: "test-key" });
  // Upstream patches the SDK client class; here the constructed client is replaced.
  (service as unknown as { _client: unknown })._client = {
    audio: { speech: { create: async () => new SpeechResponse(audio24k) } },
  };

  const [down] = await runTest(service, {
    framesToSend: [new TTSSpeakFrame({ text: "Hello there." })],
    pipelineParams: new PipelineParams({ audioOutSampleRate: 16000 }),
  });

  const audioFrames = down.filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame);
  expect(audioFrames.length).toBeGreaterThan(0);
  expect(audioFrames.every((f) => f.sampleRate === 16000)).toBe(true);
  // 0.1s at 16 kHz is 3200 bytes (plus the resampler's tail); unresampled
  // 24 kHz audio would be 4800.
  const total = audioFrames.reduce((n, f) => n + f.audio.length, 0);
  expect(Math.abs(total - 3200)).toBeLessThanOrEqual(3200 * 0.1);
});
