// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_heygen_video.py

// Tests for the audio HeyGen receives from the video service and the transport.

import { describe, expect, mock, test } from "bun:test";
import { Queue, sleep } from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  BotStoppedSpeakingFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  SpeechOutputAudioRawFrame,
  TTSAudioRawFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { runTest } from "@pipedog/core/tests/utils";
import { HeyGenOutputTransport, HeyGenParams } from "../../transport-heygen/src/transport.ts";
import { HEY_GEN_SAMPLE_RATE } from "../src/client.ts";
import * as heygenVideo from "../src/video.ts";
import { HeyGenVideoService } from "../src/video.ts";

function tone(rate: number, samples: number): Uint8Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.trunc(Math.sin(2 * Math.PI * 220 * (i / rate)) * 8000);
  }
  return new Uint8Array(out.buffer);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Resample a whole clip in one go, the audio HeyGen should receive. */
async function resampled(clip: Uint8Array, inRate: number): Promise<Uint8Array> {
  const resampler = createStreamResampler({ clearAfterSecs: null });
  return concat([
    await resampler.resample(clip, inRate, HEY_GEN_SAMPLE_RATE),
    await resampler.flush(),
  ]);
}

// biome-ignore lint/suspicious/noExplicitAny: a test double standing in for HeyGenClient
function fakeClient(): { client: any; spoken: Uint8Array[] } {
  const spoken: Uint8Array[] = [];
  const client = {
    outSampleRate: HEY_GEN_SAMPLE_RATE,
    agentSpeak: mock(async (audio: Uint8Array, _eventId: string) => {
      spoken.push(audio);
    }),
    agentSpeakEnd: mock(async () => {}),
    interrupt: mock(async () => {}),
    startAgentListening: mock(async () => {}),
    transportReady: mock(() => {}),
  };
  return { client, spoken };
}

// biome-ignore lint/suspicious/noExplicitAny: tests reach into protected members
type AnyService = any;

function videoService(): { service: AnyService; client: AnyService; spoken: Uint8Array[] } {
  const service: AnyService = new HeyGenVideoService({
    apiKey: "key",
    fetch: mock(async () => new Response()) as unknown as typeof fetch,
  });
  const { client, spoken } = fakeClient();
  service._client = client;
  service._firstChunkSize = 4800;
  service._chunkSize = 4800;
  service._queue = new Queue();
  return { service, client, spoken };
}

async function waitForSpeakEnd(client: AnyService, timeoutSecs: number): Promise<void> {
  const deadline = Date.now() + timeoutSecs * 1000;
  while (!client.agentSpeakEnd.mock.calls.length) {
    if (Date.now() > deadline) {
      throw new Error("utterance never ended");
    }
    await sleep(0.05);
  }
}

describe("test_heygen_video", () => {
  test("test_a_pause_in_a_reply_leaves_no_gap_in_the_avatar_audio", async () => {
    // DIVERGENCE: ES module exports are read-only, so AVATAR_VAD_STOP_SECS cannot be
    // patched to 1.0. The pause below (0.1 s) is shorter than the real value
    // (0.35 s) instead, so it still doesn't end the utterance.
    expect(heygenVideo.AVATAR_VAD_STOP_SECS).toBeGreaterThan(0.1);
    const { service, client, spoken } = videoService();
    const clip = tone(16000, 8000);
    const half = clip.length / 2;
    const task = service._sendTaskHandler();
    task.catch(() => {});

    await service._queue.put(
      new TTSAudioRawFrame({ audio: clip.slice(0, half), sampleRate: 16000, numChannels: 1 }),
    );
    await sleep(0.1);
    await service._queue.put(
      new TTSAudioRawFrame({ audio: clip.slice(half), sampleRate: 16000, numChannels: 1 }),
    );
    await waitForSpeakEnd(client, 5);
    service._isInterrupting = true;

    expect(concat(spoken)).toEqual(await resampled(clip, 16000));
  });

  test("test_an_interruption_drops_the_audio_the_video_resampler_holds", async () => {
    const { service } = videoService();
    service._cancelSendTask = mock(async () => {});
    service._createSendTask = mock(async () => {});
    await service._resampler.resample(tone(16000, 1600), 16000, HEY_GEN_SAMPLE_RATE);

    await service._handleUserStartedSpeaking();

    expect(await service._resampler.flush()).toEqual(new Uint8Array(0));
  });

  test("test_the_transport_sends_the_resampler_tail_before_ending_the_speech", async () => {
    const { client, spoken } = fakeClient();
    const transport = new HeyGenOutputTransport(client, new HeyGenParams());
    const clip = tone(16000, 1600);
    // biome-ignore lint/suspicious/noExplicitAny: tests reach into protected members
    (transport as any)._eventId = "event";
    await transport.writeFrame(
      new OutputAudioRawFrame({ audio: clip, sampleRate: 16000, numChannels: 1 }),
    );

    // DIVERGENCE: the tail sender is a `#private` method here, so end the bot's
    // speech through the transport, which sends the tail before ending it.
    await transport.pushFrame(new BotStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM);

    expect(concat(spoken)).toEqual(await resampled(clip, 16000));
    expect(client.agentSpeakEnd.mock.calls.length).toBe(1);
  });

  for (const frameType of [TTSAudioRawFrame, SpeechOutputAudioRawFrame]) {
    test(`test_the_bot_voice_reaches_the_avatar_instead_of_downstream[${frameType.name}]`, async () => {
      const { service, client, spoken } = videoService();
      const pushFrame = mock(async () => {});
      service.pushFrame = pushFrame;
      const clip = tone(HEY_GEN_SAMPLE_RATE, 4800);
      const task = service._sendTaskHandler();
      task.catch(() => {});

      await service.processFrame(
        new frameType({ audio: clip, sampleRate: HEY_GEN_SAMPLE_RATE, numChannels: 1 }),
        FrameDirection.DOWNSTREAM,
      );

      await waitForSpeakEnd(client, 2);
      service._isInterrupting = true;

      expect(concat(spoken)).toEqual(await resampled(clip, HEY_GEN_SAMPLE_RATE));
      expect(pushFrame).not.toHaveBeenCalled();
    });
  }

  test("test_the_transport_pushes_user_and_interruption_frames_once", async () => {
    const { client } = fakeClient();
    client.setup = mock(async () => {});
    client.stop = mock(async () => {});
    client.stopAgentListening = mock(async () => {});
    const transport = new HeyGenOutputTransport(client, new HeyGenParams());

    await runTest(transport, {
      framesToSend: [
        new InterruptionFrame(),
        new UserStartedSpeakingFrame(),
        new UserStoppedSpeakingFrame(),
      ],
      expectedDownFrames: [InterruptionFrame, UserStartedSpeakingFrame, UserStoppedSpeakingFrame],
    });

    expect(client.startAgentListening.mock.calls.length).toBe(1);
    expect(client.stopAgentListening.mock.calls.length).toBe(1);
  });
});
