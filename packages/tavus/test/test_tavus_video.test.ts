// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tavus_video.py

/**
 * Tests for the Tavus video service.
 *
 * PORTING NOTES:
 * - Upstream swaps `service._client` for a MagicMock. `#client` is private
 *   here, so the service is set up normally (`TavusVideoService.setup` and
 *   everything else) and the methods of `TavusTransportClient.prototype` are
 *   stubbed with `spyOn`; the service's own client then runs against the stubs.
 * - `service._cancel_emotion_task()` is private; `service.stop(EndFrame)`
 *   cancels the emotion task (and calls the stubbed `client.stop`).
 * - `patch("...TavusTransportClient", fake)` → the same prototype stubs.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import { ExpressionDelivery } from "@pipedog/core/expressive/expression";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  EndFrame,
  InterruptionFrame,
  SpeechOutputAudioRawFrame,
  StartFrame,
  TextType,
  TTSAudioRawFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { runTest } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { secondsToNanoseconds } from "@pipedog/core/utils/time";
import { TavusTransportClient } from "@pipedog/transport-tavus/transport";
import { TavusVideoService } from "../src/video.ts";

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

type ClientMocks = Record<
  "startSendTask" | "cancelSendTask" | "sendInterruptMessage" | "updateEmotion" | "stop",
  ReturnType<typeof mock>
> & { queueTtsFrame: ReturnType<typeof mock> };

/** Stub the Tavus client methods that would talk to Tavus. */
function stubClient(names: string[]): Record<string, ReturnType<typeof mock>> {
  const proto = TavusTransportClient.prototype as any;
  const mocks: Record<string, ReturnType<typeof mock>> = {};
  for (const name of names) {
    const fn = mock(async () => undefined);
    spyOn(proto, name).mockImplementation(fn as any);
    mocks[name] = fn;
  }
  return mocks;
}

async function makeService(): Promise<[TavusVideoService, ClientMocks]> {
  const service = new TavusVideoService({ apiKey: "test-key", replicaId: "replica" });
  const client = stubClient([
    "setup",
    "join",
    "cleanup",
    "startSendTask",
    "cancelSendTask",
    "sendInterruptMessage",
    "updateEmotion",
    "stop",
    "queueTtsFrame",
  ]) as ClientMocks;
  // Skip creating a Tavus conversation (the stubbed setup and join).
  await service.setup(frameProcessorSetup(new TaskManager()));
  service.pushFrame = mock(async () => undefined) as any;
  await service.start(new StartFrame());
  return [service, client];
}

/** Stop the service, which cancels its emotion task (`_cancel_emotion_task`). */
async function cancelEmotionTask(service: TavusVideoService): Promise<void> {
  await service.stop(new EndFrame());
}

function word(
  text: string,
  delivery: string[],
  delaySecs: number,
  service: TavusVideoService,
): TTSTextFrame {
  const frame = new TTSTextFrame({ text, textType: TextType.WORD, delivery });
  frame.pts = service.getClock().getTime() + secondsToNanoseconds(delaySecs);
  return frame;
}

/** b"\x00\x01" * 160 */
function pcm(): Uint8Array {
  return Uint8Array.from({ length: 320 }, (_, i) => i % 2);
}

afterEach(() => {
  mock.restore();
});

describe("TavusVideoService", () => {
  test("test_the_emotion_changes_when_the_word_is_heard", async () => {
    const [service, client] = await makeService();

    await service.processFrame(
      word("Wow", [ExpressionDelivery.SURPRISED], 0.2, service),
      FrameDirection.DOWNSTREAM,
    );
    await sleep(0.1);
    expect(client.updateEmotion).not.toHaveBeenCalled();

    await sleep(0.2);
    expect(client.updateEmotion).toHaveBeenCalledTimes(1);
    expect(client.updateEmotion).toHaveBeenCalledWith([ExpressionDelivery.SURPRISED]);
    await cancelEmotionTask(service);
  });

  test("test_an_interruption_drops_the_emotion_of_words_not_yet_heard", async () => {
    const [service, client] = await makeService();

    await service.processFrame(
      word("Wow", [ExpressionDelivery.SURPRISED], 0.2, service),
      FrameDirection.DOWNSTREAM,
    );
    await service.processFrame(new InterruptionFrame(), FrameDirection.DOWNSTREAM);
    await sleep(0.3);

    expect(client.updateEmotion).not.toHaveBeenCalled();
    await cancelEmotionTask(service);
  });

  for (const [name, makeFrame] of [
    [
      "TTSAudioRawFrame",
      () =>
        new TTSAudioRawFrame({
          audio: pcm(),
          sampleRate: 16000,
          numChannels: 1,
        }),
    ],
    [
      "SpeechOutputAudioRawFrame",
      () =>
        new SpeechOutputAudioRawFrame({
          audio: pcm(),
          sampleRate: 16000,
          numChannels: 1,
        }),
    ],
  ] as const) {
    test(`test_the_bot_voice_goes_to_the_replica_instead_of_downstream[${name}]`, async () => {
      const [service, client] = await makeService();
      client.queueTtsFrame.mockImplementation(async () => true);
      const frame = makeFrame();

      await service.processFrame(frame, FrameDirection.DOWNSTREAM);

      expect(client.queueTtsFrame).toHaveBeenCalledTimes(1);
      expect(client.queueTtsFrame).toHaveBeenCalledWith(frame);
      expect(service.pushFrame).not.toHaveBeenCalled();
      await cancelEmotionTask(service);
    });
  }

  test("test_bot_speaking_frames_pass_upstream", async () => {
    stubClient(["setup", "join", "cleanup", "startSendTask", "cancelSendTask", "stop"]);
    const service = new TavusVideoService({ apiKey: "key", replicaId: "replica" });
    await runTest(service, {
      framesToSend: [new BotStartedSpeakingFrame(), new BotStoppedSpeakingFrame()],
      framesToSendDirection: FrameDirection.UPSTREAM,
      expectedUpFrames: [BotStartedSpeakingFrame, BotStoppedSpeakingFrame],
    });
  });
});
