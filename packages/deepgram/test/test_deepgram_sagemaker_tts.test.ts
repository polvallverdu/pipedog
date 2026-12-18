// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_sagemaker_tts.py

/**
 * Tests for DeepgramSageMakerTTSService.
 *
 * Porting notes:
 * - Upstream monkeypatches `SageMakerBidiClient` in the service module with a fake. The
 *   TypeScript service builds its `SageMakerBidiClient` with the `client` option, so the
 *   fake sits one level down, at the `SageMakerRuntimeHTTP2ClientLike` seam: the bidi client
 *   is the real one. The fake answers each Speak message with audio and each Flush with Flushed.
 */

import { describe, expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import type {
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  MetricsFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import { TTSUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { PipelineParams } from "@pipedog/core/pipeline/worker";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import { runTest } from "@pipedog/core/tests/utils";
import { DeepgramSageMakerTTSService } from "../src/sagemaker/tts.ts";

/** Answers each Speak message with audio and each Flush with Flushed. */
class _FakeBidiClient implements SageMakerRuntimeHTTP2ClientLike {
  #responses: ResponseStreamEvent[] = [];
  #waiters: Array<(event: ResponseStreamEvent | null) => void> = [];

  async invokeEndpointWithBidirectionalStream(): Promise<SageMakerBidiStream> {
    return {
      inputStream: {
        send: async (event) => {
          const data = JSON.parse(new TextDecoder().decode(event.PayloadPart.Bytes));
          if (data.type === "Speak") {
            const audio = new Uint8Array(3200);
            for (let i = 0; i < audio.length; i += 2) {
              audio[i + 1] = 1;
            }
            this.#respond(audio);
          } else if (data.type === "Flush") {
            this.#respond(
              new TextEncoder().encode(JSON.stringify({ type: "Flushed", sequence_id: 0 })),
            );
          }
        },
        close: async () => {
          for (const waiter of this.#waiters.splice(0)) {
            waiter(null);
          }
        },
      },
      awaitOutput: async () => [
        null,
        {
          receive: () => {
            const next = this.#responses.shift();
            if (next) {
              return Promise.resolve(next);
            }
            return abortable(
              new Promise<ResponseStreamEvent | null>((resolve) => {
                this.#waiters.push(resolve);
              }),
            );
          },
        },
      ],
    };
  }

  #respond(payload: Uint8Array): void {
    const event: ResponseStreamEvent = { PayloadPart: { Bytes: payload } };
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(event);
    } else {
      this.#responses.push(event);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

const _credentials = { awsAccessKeyId: "key", awsSecretAccessKey: "secret" };

describe("test_deepgram_sagemaker_tts", () => {
  test("test_flushed_ends_the_audio_context", async () => {
    // Each context ends when Deepgram reports its flush, before the stop frame timeout.
    const service = new DeepgramSageMakerTTSService({
      endpointName: "endpoint",
      region: "us-east-2",
      sampleRate: 16000,
      stopFrameTimeoutS: 10,
      client: new _FakeBidiClient(),
      ..._credentials,
    });

    const [down] = await withTimeout(
      runTest(service, {
        framesToSend: [new TTSSpeakFrame({ text: "Hello." }), new TTSSpeakFrame({ text: "Bye." })],
      }),
      5000,
    );

    const isRelevant = (f: Frame) =>
      f instanceof TTSStartedFrame || f instanceof TTSAudioRawFrame || f instanceof TTSStoppedFrame;
    expect(down.filter(isRelevant).map((f) => f.constructor)).toEqual([
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
    ]);
  }, 10000);

  const cases: Array<[string, TextAggregationMode, number[]]> = [
    ["SENTENCE", TextAggregationMode.SENTENCE, [7, 9]],
    ["TOKEN", TextAggregationMode.TOKEN, [12]],
  ];
  for (const [label, mode, expectedUsage] of cases) {
    test(`test_deepgram_sagemaker_reports_tts_usage[${label}]`, async () => {
      const service = new DeepgramSageMakerTTSService({
        endpointName: "endpoint",
        region: "us-east-2",
        sampleRate: 16000,
        textAggregationMode: mode,
        client: new _FakeBidiClient(),
        ..._credentials,
      });
      const frames: Frame[] =
        mode === TextAggregationMode.SENTENCE
          ? [new TTSSpeakFrame({ text: "Hello." }), new TTSSpeakFrame({ text: "Goodbye." })]
          : [
              new LLMFullResponseStartFrame(),
              new LLMTextFrame({ text: "Hello" }),
              new LLMTextFrame({ text: " there." }),
              new LLMFullResponseEndFrame(),
            ];

      const [down] = await withTimeout(
        runTest(service, {
          framesToSend: frames,
          pipelineParams: new PipelineParams({ enableUsageMetrics: true }),
        }),
        8000,
      );

      expect(down.some((frame) => frame instanceof TTSAudioRawFrame)).toBe(true);
      const values: number[] = [];
      for (const frame of down) {
        if (frame instanceof MetricsFrame) {
          for (const item of frame.data) {
            if (item instanceof TTSUsageMetricsData) values.push(item.value);
          }
        }
      }
      expect(values).toEqual(expectedUsage);
    }, 12000);
  }
});
