// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_protobuf_serializer.py

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  BotStartedSpeakingFrame,
  type Frame,
  type InputAudioRawFrame,
  InterruptionFrame,
  LLMTextFrame,
  OutputAudioRawFrame,
  TextFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import * as frame_protos from "@pipedog/core/frames/protobufs/frames_pb2";
import { logger } from "@pipedog/core/utils/logger";
import { ProtobufFrameSerializer } from "../src/protobuf.ts";

describe("TestProtobufFrameSerializer", () => {
  let serializer: ProtobufFrameSerializer;

  beforeEach(() => {
    serializer = new ProtobufFrameSerializer();
  });

  async function roundtrip(frame: Frame): Promise<Frame> {
    const [data] = await serializer.serialize(frame);
    const [out] = await serializer.deserialize(data as Uint8Array);
    return out as Frame;
  }

  test("test_roundtrip", async () => {
    const textFrame = new TextFrame({ text: "hello world" });
    let frame = await roundtrip(textFrame);
    expect((frame as TextFrame).text).toEqual(textFrame.text);

    const transcriptionFrame = new TranscriptionFrame({
      text: "Hello there!",
      userId: "123",
      timestamp: "2021-01-01",
    });
    frame = await roundtrip(transcriptionFrame);
    expect((frame as TranscriptionFrame).text).toEqual(transcriptionFrame.text);
    expect((frame as TranscriptionFrame).userId).toEqual(transcriptionFrame.userId);
    expect((frame as TranscriptionFrame).timestamp).toEqual(transcriptionFrame.timestamp);

    const audioFrame = new OutputAudioRawFrame({
      audio: new TextEncoder().encode("1234567890"),
      sampleRate: 16000,
      numChannels: 1,
    });
    frame = await roundtrip(audioFrame);
    expect((frame as InputAudioRawFrame).audio).toEqual(audioFrame.audio);
    expect((frame as InputAudioRawFrame).sampleRate).toEqual(audioFrame.sampleRate);
    expect((frame as InputAudioRawFrame).numChannels).toEqual(audioFrame.numChannels);
  });

  test("test_frames_it_does_not_serialize_are_skipped_quietly", async () => {
    const warning = spyOn(logger, "warning").mockImplementation(() => {});
    try {
      for (const frame of [new BotStartedSpeakingFrame(), new LLMTextFrame({ text: "hello" })]) {
        expect(await serializer.serialize(frame)).toEqual([]);
      }
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test("test_interruption_frame_roundtrip", async () => {
    const interruptionFrame = new InterruptionFrame();
    const frame = await roundtrip(interruptionFrame);
    expect(frame).toBeInstanceOf(InterruptionFrame);
  });

  test("test_malformed_message_does_not_prevent_next_frame", async () => {
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      for (const data of [
        Uint8Array.of(0x80),
        Uint8Array.of(0x0a, 0x05, 0x78),
        Uint8Array.of(0x00),
      ]) {
        expect(await serializer.deserialize(data)).toEqual([]);

        const textFrame = new TextFrame({ text: "Still connected" });
        const frame = await roundtrip(textFrame);
        expect(frame).toBeInstanceOf(TextFrame);
        expect((frame as TextFrame).text).toEqual(textFrame.text);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("test_audio_timestamp_serialization", async () => {
    for (const pts of [null, 0, 123456789]) {
      const frame = new OutputAudioRawFrame({
        audio: Uint8Array.of(0, 0),
        sampleRate: 16000,
        numChannels: 1,
      });
      frame.pts = pts;

      const [data] = await serializer.serialize(frame);
      const wireFrame = frame_protos.Frame.fromString(data as Uint8Array);

      expect(wireFrame.audio.hasField("pts")).toEqual(pts !== null);
      if (pts !== null) {
        expect(wireFrame.audio.pts).toEqual(pts);
      }
    }
  });

  test("test_audio_timestamp_deserialization", async () => {
    for (const pts of [null, 0, 123456789]) {
      // Python auto-creates `wire_frame.audio` on first access; here it is built explicitly.
      const wireFrame = new frame_protos.Frame();
      const audio = new frame_protos.AudioRawFrame();
      audio.audio = Uint8Array.of(0, 0);
      audio.sampleRate = 16000;
      audio.numChannels = 1;
      if (pts !== null) {
        audio.pts = pts;
      }
      wireFrame.audio = audio;

      const [frame] = await serializer.deserialize(wireFrame.serializeToString());

      expect((frame as Frame).pts).toEqual(pts);
    }
  });
});
