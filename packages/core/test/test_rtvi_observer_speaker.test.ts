// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_observer_speaker.py

/** Tests for the diarization speaker in RTVIObserver's transcription messages. */

import { describe, expect, mock, test } from "bun:test";
import {
  type Frame,
  InterimTranscriptionFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
} from "../src/frames/frames.ts";
import { FramePushed } from "../src/observers/base_observer.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import * as RTVI from "../src/processors/frameworks/rtvi/models.ts";
import { RTVIObserver, RTVIObserverParams } from "../src/processors/frameworks/rtvi/observer.ts";
import { BaseOutputTransport } from "../src/transports/base_output.ts";
import { TransportParams } from "../src/transports/base_transport.ts";

const SPEAKER = new TranscriptionSpeaker({ label: "B", number: 2 });

// Messages are inspected loosely, as upstream does.
type SentMessage = any;

/** `model_dump(include=...)`: the dump restricted to the given wire keys. */
function dumpIncluding(model: RTVI.BaseModel, include: string[]): Record<string, unknown> {
  const dump = model.modelDump();
  return Object.fromEntries(include.filter((k) => k in dump).map((k) => [k, dump[k]]));
}

describe("TestRTVIObserverSpeaker", () => {
  async function _messagesFor(frame: Frame): Promise<SentMessage[]> {
    const observer: any = new RTVIObserver(null, {
      params: new RTVIObserverParams({ sttRawTextEnabled: true }),
    });
    const sendRtviMessage = mock(async (_m: SentMessage) => {});
    observer.sendRtviMessage = sendRtviMessage;
    const transport = new BaseOutputTransport(new TransportParams());
    await observer.onPushFrame(
      new FramePushed({
        source: transport,
        destination: transport,
        frame,
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
      }),
    );
    return sendRtviMessage.mock.calls
      .map((call) => call[0])
      .filter((m) => m instanceof RTVI.UserInputMessage || m instanceof RTVI.STTRawTextMessage);
  }

  test("test_a_diarized_transcription_carries_its_speaker", async () => {
    const messages = await _messagesFor(
      new TranscriptionFrame({
        text: "Mine is the banana.",
        userId: "",
        timestamp: "now",
        speaker: SPEAKER,
      }),
    );

    expect(messages.map((m) => dumpIncluding(m.data, ["speaker"]))).toEqual(
      Array(2).fill({ speaker: { label: "B", number: 2 } }),
    );
  });

  test("test_an_interim_transcription_carries_its_speaker", async () => {
    const messages = await _messagesFor(
      new InterimTranscriptionFrame({
        text: "Mine is",
        userId: "",
        timestamp: "now",
        speaker: SPEAKER,
      }),
    );

    expect(messages.map((m) => [m.data.final, m.data.speaker])).toEqual(
      Array(2).fill([false, SPEAKER]),
    );
  });

  test("test_a_transcription_without_a_speaker_sends_none", async () => {
    const messages = await _messagesFor(
      new TranscriptionFrame({ text: "Hello.", userId: "", timestamp: "now" }),
    );

    expect(messages.length).toEqual(2);
    for (const message of messages) {
      expect(message.data.speaker).toBeNull();
      expect(message.modelDump({ excludeNone: true }).data).not.toHaveProperty("speaker");
    }
  });
});
