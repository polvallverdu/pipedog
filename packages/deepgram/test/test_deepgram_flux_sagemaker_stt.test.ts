// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_sagemaker_stt.py

/**
 * Session handling of Deepgram Flux STT on SageMaker against a fake BiDi client.
 *
 * Porting notes:
 * - Upstream monkeypatches `SageMakerBidiClient` in the service module. The TypeScript
 *   service builds its `SageMakerBidiClient` with the `client` option, so the fake sits one
 *   level down, at the `SageMakerRuntimeHTTP2ClientLike` seam: the bidi client is the real
 *   one. Audio chunks arrive with `DataType: "BINARY"`, JSON messages with `"UTF8"`.
 */

import { expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import type {
  RequestStreamEvent,
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  type Frame,
  InputAudioRawFrame,
  ProposedUserStoppedSpeakingFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { DeepgramFluxSageMakerSTTService } from "../src/flux/sagemaker/stt.ts";

const FRAME_SECONDS = 0.02;

/**
 * A SageMaker BiDi client backed by a fake Flux STT endpoint.
 *
 * Confirms the session with `Connected` and, after `openTurnAfter` audio
 * chunks, opens a turn with StartOfTurn and an Update. With `endMidTurn`
 * the session then ends on its own; otherwise it ends when the service sends
 * CloseStream.
 */
class FakeBidiClient implements SageMakerRuntimeHTTP2ClientLike {
  openTurnAfter: number | null = null;
  endMidTurn = false;
  audioChunks = 0;
  #responses: Array<ResponseStreamEvent | null> = [];
  #waiters: Array<(event: ResponseStreamEvent | null) => void> = [];

  async invokeEndpointWithBidirectionalStream(): Promise<SageMakerBidiStream> {
    this.#send({ type: "Connected", request_id: "test" });
    return {
      inputStream: {
        send: async (event: RequestStreamEvent) => {
          const part = event.PayloadPart;
          if (part.DataType === "BINARY") {
            this.audioChunks += 1;
            if (this.audioChunks === this.openTurnAfter) {
              for (const [ev, transcript] of [
                ["StartOfTurn", "hello"],
                ["Update", "hello there"],
              ]) {
                this.#send({ type: "TurnInfo", event: ev, transcript });
              }
              if (this.endMidTurn) {
                this.#end();
              }
            }
          } else {
            const data = JSON.parse(new TextDecoder().decode(part.Bytes));
            if (data.type === "CloseStream") {
              this.#end();
            }
          }
        },
        close: async () => {
          this.#end();
        },
      },
      awaitOutput: async () => [
        null,
        {
          receive: () => {
            if (this.#responses.length > 0) {
              return Promise.resolve(this.#responses.shift() as ResponseStreamEvent | null);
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

  #push(event: ResponseStreamEvent | null): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(event);
    } else {
      this.#responses.push(event);
    }
  }

  #send(message: Record<string, unknown>): void {
    const payload = new TextEncoder().encode(JSON.stringify(message));
    this.#push({ PayloadPart: { Bytes: payload } });
  }

  // The endpoint closing its stream; the client stays active until
  // closeSession(), as SageMakerBidiClient does.
  #end(): void {
    this.#push(null);
  }
}

async function _run(client: FakeBidiClient, seconds: number): Promise<Frame[]> {
  const service = new DeepgramFluxSageMakerSTTService({
    endpointName: "test-endpoint",
    region: "us-east-2",
    client,
    awsAccessKeyId: "key",
    awsSecretAccessKey: "secret",
  });
  const frames: Frame[] = [];
  for (let i = 0; i < Math.floor(seconds / FRAME_SECONDS); i++) {
    frames.push(
      new InputAudioRawFrame({
        audio: new Uint8Array(640),
        sampleRate: 16000,
        numChannels: 1,
      }),
    );
    frames.push(new SleepFrame({ sleep: FRAME_SECONDS }));
  }
  const [down] = await runTest(service, { framesToSend: frames });
  return down;
}

/** The transcriptions pushed and the positions of proposed turn stops. */
function _turnEnds(down: Frame[]): [Array<[string, boolean]>, number[]] {
  const transcripts = down
    .filter((f): f is TranscriptionFrame => f instanceof TranscriptionFrame)
    .map((f): [string, boolean] => [f.text, f.finalized]);
  const stops: number[] = [];
  down.forEach((f, i) => {
    if (f instanceof ProposedUserStoppedSpeakingFrame) stops.push(i);
  });
  return [transcripts, stops];
}

test("test_a_turn_cut_short_by_the_session_ending_ends_with_its_transcript_so_far", async () => {
  const client = new FakeBidiClient();
  client.openTurnAfter = 5;
  client.endMidTurn = true;

  const down = await _run(client, 0.4);

  const [transcripts, stops] = _turnEnds(down);
  expect(transcripts).toEqual([["hello there", false]]);
  expect(stops.length).toBe(1);
  const firstTranscript = down.findIndex((f) => f instanceof TranscriptionFrame);
  expect(firstTranscript).toBeLessThan(stops[0] as number);
});

test("test_stopping_mid_turn_does_not_end_the_turn", async () => {
  const client = new FakeBidiClient();
  client.openTurnAfter = 5;

  const down = await _run(client, 0.4);

  const [transcripts, stops] = _turnEnds(down);
  expect(transcripts).toEqual([]);
  expect(stops).toEqual([]);
});
