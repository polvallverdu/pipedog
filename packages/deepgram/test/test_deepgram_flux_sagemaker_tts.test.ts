// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_sagemaker_tts.py

/**
 * Tests for DeepgramFluxSageMakerTTSService.
 *
 * Porting notes:
 * - Upstream monkeypatches `SageMakerBidiClient` in the service module. The TypeScript
 *   service builds its `SageMakerBidiClient` with the `client` option, so the fake sits one
 *   level down, at the `SageMakerRuntimeHTTP2ClientLike` seam: the bidi client is the real
 *   one. Each invoked stream is one upstream `FakeBidiClient` instance (`FakeEndpoint.instances`);
 *   the endpoint name, region and invocation path are read from the invocation input.
 */

import { describe, expect, test } from "bun:test";
import { abortable } from "@pipedog/asyncio";
import type {
  InvokeEndpointWithBidirectionalStreamInput,
  RequestStreamEvent,
  ResponseStreamEvent,
  SageMakerBidiStream,
  SageMakerRuntimeHTTP2ClientLike,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  BotStoppedSpeakingFrame,
  ErrorFrame,
  InterruptionFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { DeepgramFluxSageMakerTTSService } from "../src/flux/sagemaker/tts.ts";

type Dict = Record<string, any>;

function repeat(bytes: number[], times: number): Uint8Array {
  const out = new Uint8Array(bytes.length * times);
  for (let i = 0; i < times; i++) {
    out.set(bytes, i * bytes.length);
  }
  return out;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const AUDIO_CHUNK_1 = repeat([0x00, 0x01], 512);
const AUDIO_CHUNK_2 = repeat([0x02, 0x03], 512);

/**
 * A fake Flux TTS endpoint; each invoked stream is one fake BiDi session.
 *
 * Answers the Flux turn flow the way the service expects it: a Speak opens the
 * turn, a Flush produces the turn's audio and its closing SpeechMetadata.
 */
class FakeBidiClient implements SageMakerRuntimeHTTP2ClientLike {
  /** Every session opened during a test, in construction order. */
  instances: FakeSession[] = [];

  /**
   * Whether payload parts are labelled with a data type. Endpoints that leave
   * them unset exercise the service's decode-and-parse fallback.
   */
  tagDataType = true;

  /**
   * Whether a flushed turn is closed with SpeechMetadata. False leaves the
   * turn open, the way it is while Flux is still synthesizing audio.
   */
  endTurn = true;

  async invokeEndpointWithBidirectionalStream(
    input: InvokeEndpointWithBidirectionalStreamInput,
  ): Promise<SageMakerBidiStream> {
    const session = new FakeSession(this, input);
    this.instances.push(session);
    return session.stream();
  }
}

class FakeSession {
  endpointName: string;
  modelInvocationPath: string | null | undefined;
  modelQueryString: string | null | undefined;
  messages: Dict[] = [];
  #owner: FakeBidiClient;
  #responses: Array<ResponseStreamEvent | null> = [];
  #waiters: Array<(event: ResponseStreamEvent | null) => void> = [];
  #speechStarted = false;

  constructor(owner: FakeBidiClient, input: InvokeEndpointWithBidirectionalStreamInput) {
    this.#owner = owner;
    this.endpointName = input.endpointName;
    this.modelInvocationPath = input.modelInvocationPath;
    this.modelQueryString = input.modelQueryString;
  }

  stream(): SageMakerBidiStream {
    return {
      inputStream: {
        send: async (event: RequestStreamEvent) => {
          this.#handle(JSON.parse(new TextDecoder().decode(event.PayloadPart.Bytes)));
        },
        close: async () => {
          this.#push(null);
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

  #handle(data: Dict): void {
    this.messages.push(data);
    const msgType = data.type;

    if (msgType === "Speak" && !this.#speechStarted) {
      this.#speechStarted = true;
      this.#sendJsonResponse({
        type: "Connected",
        request_id: "test-request",
        model_name: "flux-alexis-en",
      });
      this.#sendJsonResponse({ type: "SpeechStarted", speech_id: "dg_sp_test" });
    } else if (msgType === "Flush") {
      // Flux sends the flush ack before the turn's remaining audio;
      // SpeechMetadata arrives only after all audio.
      this.#sendAudioResponse(AUDIO_CHUNK_1);
      this.#sendJsonResponse({ type: "Flushed", speech_id: "dg_sp_test" });
      this.#sendAudioResponse(AUDIO_CHUNK_2);
      if (this.#owner.endTurn) {
        this.#sendJsonResponse({
          type: "SpeechMetadata",
          speech_id: "dg_sp_test",
          audio_duration_ms: 100,
          input_character_count: 17,
          billable_character_count: 17,
        });
      }
    } else if (msgType === "Interrupt") {
      this.#sendJsonResponse({
        type: "SpeechInterrupted",
        speech_id: "dg_sp_test",
        audio_played_ms: 40,
      });
    } else if (msgType === "Configure") {
      this.#sendJsonResponse({ type: "ConfigureSuccess", applied: data });
    }
  }

  #sendJsonResponse(message: Dict): void {
    this.#sendResponse(
      new TextEncoder().encode(JSON.stringify(message)),
      this.#owner.tagDataType ? "UTF8" : undefined,
    );
  }

  #sendAudioResponse(audio: Uint8Array): void {
    this.#sendResponse(audio, this.#owner.tagDataType ? "BINARY" : undefined);
  }

  #sendResponse(payload: Uint8Array, dataType: string | undefined): void {
    const part: { Bytes: Uint8Array; DataType?: string } = { Bytes: payload };
    if (dataType !== undefined) {
      part.DataType = dataType;
    }
    this.#push({ PayloadPart: part });
  }

  #push(event: ResponseStreamEvent | null): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(event);
    } else {
      this.#responses.push(event);
    }
  }
}

const _credentials = { awsAccessKeyId: "key", awsSecretAccessKey: "secret" };

function makeService(
  client: FakeBidiClient,
  settings?: InstanceType<typeof DeepgramFluxSageMakerTTSService.Settings>,
): DeepgramFluxSageMakerTTSService {
  return new DeepgramFluxSageMakerTTSService({
    endpointName: "test-endpoint",
    region: "us-east-2",
    sampleRate: 24000,
    client,
    ..._credentials,
    ...(settings ? { settings } : {}),
  });
}

function parseQs(qs: string | null | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of new URLSearchParams(qs ?? "")) {
    const list = out[k] ?? [];
    list.push(v);
    out[k] = list;
  }
  return out;
}

async function runSettingsUpdate(
  client: FakeBidiClient,
  delta: InstanceType<typeof DeepgramFluxSageMakerTTSService.Settings>,
): Promise<DeepgramFluxSageMakerTTSService> {
  // Open a session on the fake endpoint and apply a settings update.
  const ttsService = makeService(client);

  await runTest(ttsService, {
    framesToSend: [
      new SleepFrame({ sleep: 0.1 }),
      new TTSUpdateSettingsFrame({ delta }),
      new SleepFrame({ sleep: 0.2 }),
    ],
  });

  return ttsService;
}

describe("test_deepgram_flux_sagemaker_tts", () => {
  test("test_flux_sagemaker_tts_protocol_roundtrip", async () => {
    // Speak/Flush are sent, and audio (including post-Flushed audio) is emitted.
    const fakeClient = new FakeBidiClient();
    const ttsService = makeService(
      fakeClient,
      new DeepgramFluxSageMakerTTSService.Settings({ voice: "flux-alexis-en" }),
    );

    const [downFrames, upFrames] = await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.3 }),
        // The output transport sends this once playback ends; runTest
        // has no transport.
        new BotStoppedSpeakingFrame(),
      ],
    });

    const frameTypes = downFrames.map((f) => f.constructor);
    expect(frameTypes).toContain(TTSStartedFrame);
    expect(frameTypes).toContain(TTSAudioRawFrame);
    expect(frameTypes).toContain(TTSStoppedFrame);
    expect([...downFrames, ...upFrames].some((f) => f instanceof ErrorFrame)).toBe(false);

    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(audioFrames.every((f) => f.sampleRate === 24000)).toBe(true);
    expect(audioFrames.every((f) => f.numChannels === 1)).toBe(true);
    // Audio sent after Flushed but before SpeechMetadata must not be dropped.
    expect(concat(audioFrames.map((f) => f.audio))).toEqual(concat([AUDIO_CHUNK_1, AUDIO_CHUNK_2]));

    const client = fakeClient.instances[0]!;
    expect(client.endpointName).toBe("test-endpoint");
    expect(client.modelInvocationPath).toBe("v2/speak");

    const query = parseQs(client.modelQueryString);
    expect(query.model).toEqual(["flux-alexis-en"]);
    expect(query.encoding).toEqual(["linear16"]);
    expect(query.sample_rate).toEqual(["24000"]);
    expect("speed" in query).toBe(false);
    expect("expressivity" in query).toBe(false);
    expect("normalize_volume" in query).toBe(false);

    const typesSent = client.messages.map((m) => m.type);
    expect(typesSent).toContain("Flush");
    const speakMsg = client.messages.find((m) => m.type === "Speak")!;
    // In the default token streaming mode, text is sent verbatim.
    expect(speakMsg.text).toBe("Hello from Flux.");
  });

  test("test_flux_sagemaker_tts_untagged_payloads_are_routed_by_content", async () => {
    // Payload parts with no data type are routed by whether they parse as JSON.
    const fakeClient = new FakeBidiClient();
    fakeClient.tagDataType = false;

    const ttsService = makeService(fakeClient);

    const [downFrames, upFrames] = await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });

    expect([...downFrames, ...upFrames].some((f) => f instanceof ErrorFrame)).toBe(false);
    // TTSStoppedFrame comes from SpeechMetadata, so the JSON messages were
    // recognized as well as the audio.
    expect(downFrames.some((f) => f instanceof TTSStoppedFrame)).toBe(true);

    const audioFrames = downFrames.filter((f) => f instanceof TTSAudioRawFrame);
    expect(concat(audioFrames.map((f) => f.audio))).toEqual(concat([AUDIO_CHUNK_1, AUDIO_CHUNK_2]));
  });

  test("test_flux_sagemaker_tts_interruption_sends_interrupt", async () => {
    // On barge-in the service sends Interrupt and keeps the session open.
    const fakeClient = new FakeBidiClient();
    fakeClient.endTurn = false;

    const ttsService = makeService(fakeClient);

    await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });

    // A single session serves the whole conversation: a barge-in cancels the
    // turn without reconnecting, so the cross-turn acoustic state survives it.
    expect(fakeClient.instances.length).toBe(1);
    expect(fakeClient.instances[0]!.messages.some((m) => m.type === "Interrupt")).toBe(true);
    expect(ttsService.getActiveAudioContextId()).toBeNull();
    expect(ttsService.getAudioContexts().length).toBe(0);
  });

  test("test_flux_sagemaker_tts_speed_update_sends_configure", async () => {
    // A speed change is applied on the open session, without reconnecting.
    const fakeClient = new FakeBidiClient();
    const ttsService = await runSettingsUpdate(
      fakeClient,
      new DeepgramFluxSageMakerTTSService.Settings({ speed: 1.1 }),
    );

    expect(fakeClient.instances.length).toBe(1);
    expect(fakeClient.instances[0]!.messages).toEqual([{ type: "Configure", speed: 1.1 }]);
    expect(ttsService.settings.speed).toBe(1.1);
  });

  test("test_flux_sagemaker_tts_voice_update_reconnects", async () => {
    // The voice is a query parameter, so a change reconnects.
    const fakeClient = new FakeBidiClient();
    const ttsService = await runSettingsUpdate(
      fakeClient,
      new DeepgramFluxSageMakerTTSService.Settings({ voice: "flux-alexis-en" }),
    );

    expect(fakeClient.instances.length).toBe(2);
    const [first, second] = fakeClient.instances as [FakeSession, FakeSession];
    expect(first.messages.length).toBe(0);
    expect(parseQs(first.modelQueryString).model).toEqual(["flux-heather-en"]);
    expect(parseQs(second.modelQueryString).model).toEqual(["flux-alexis-en"]);
    // Deepgram passes the voice as its model, so metrics follow the voice.
    expect(ttsService.settings.model).toBe("flux-alexis-en");
  });
});
