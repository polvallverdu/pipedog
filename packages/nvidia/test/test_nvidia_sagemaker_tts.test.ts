// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_nvidia_sagemaker_tts.py

/**
 * Tests for NvidiaSageMakerTTSService.
 *
 * Porting notes:
 * - Upstream monkeypatches `SageMakerBidiClient` in the service module with a fake. The
 *   TypeScript service builds its `SageMakerBidiClient` with the `client` option, so the
 *   fake sits one level down, at the `SageMakerRuntimeHTTP2ClientLike` seam: the bidi client
 *   is the real one, and the fake stream answers each committed text with half a second of
 *   16 kHz audio.
 */

import { describe, expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import type {
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  ErrorFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { NvidiaSageMakerTTSService } from "../src/sagemaker/tts.ts";

/** Answers each committed text with half a second of 16 kHz audio. */
class FakeBidiClient implements SageMakerRuntimeHTTP2ClientLike {
  #responses: ResponseStreamEvent[] = [];
  #waiters: Array<(event: ResponseStreamEvent | null) => void> = [];

  async invokeEndpointWithBidirectionalStream(): Promise<SageMakerBidiStream> {
    return {
      inputStream: {
        send: async (event) => {
          const data = JSON.parse(new TextDecoder().decode(event.PayloadPart.Bytes));
          if (data.type === "input_text.commit") {
            const audio = new Uint8Array(16000);
            for (let i = 0; i < audio.length; i += 2) {
              audio[i + 1] = 1;
            }
            this.#respond({ type: "conversation.item.speech.data", audio: bytesToBase64(audio) });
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
            // abortable(): cancelling the receive task interrupts the wait, like
            // cancelling `asyncio.Queue.get()` upstream.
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

  #respond(msg: Record<string, unknown>): void {
    const event: ResponseStreamEvent = {
      PayloadPart: { Bytes: new TextEncoder().encode(JSON.stringify(msg)) },
    };
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(event);
    } else {
      this.#responses.push(event);
    }
  }
}

describe("test_nvidia_sagemaker_tts", () => {
  test("test_audio_plays_in_its_audio_context", async () => {
    // Each request's audio plays between its started and stopped frames, without errors.
    const service = new NvidiaSageMakerTTSService({
      endpointName: "endpoint",
      region: "us-west-2",
      sampleRate: 16000,
      stopFrameTimeoutS: 0.2,
      client: new FakeBidiClient(),
      awsAccessKeyId: "key",
      awsSecretAccessKey: "secret",
    });

    const [down, up] = await Promise.race([
      runTest(service, {
        framesToSend: [
          new TTSSpeakFrame({ text: "One." }),
          new TTSSpeakFrame({ text: "Two." }),
          new TTSSpeakFrame({ text: "Three." }),
          new SleepFrame({ sleep: 0.5 }),
        ],
        expectedUpFrames: null,
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
    ]);

    const isRelevant = (f: unknown) =>
      f instanceof TTSStartedFrame || f instanceof TTSAudioRawFrame || f instanceof TTSStoppedFrame;
    const names = down.filter(isRelevant).map((f) => f.constructor);
    expect(names).toEqual([
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
      TTSStartedFrame,
      TTSAudioRawFrame,
      TTSStoppedFrame,
    ]);
    expect(up.filter((f) => f instanceof ErrorFrame)).toEqual([]);
    expect(service.isUsable).toBe(true);
  }, 10000);
});
