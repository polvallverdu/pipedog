// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_client_serializer.py

/** Tests for `RTVIClientSerializer`. */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  InputTransportMessageFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
} from "@pipedog/core/frames/frames";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { RTVIClientSerializer } from "../src/rtvi_client.ts";

function _server(msgType: string, data: Record<string, unknown> | null = null): string {
  return JSON.stringify({ label: RTVI.MESSAGE_LABEL, type: msgType, data });
}

function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

describe("TestRTVIClientDeserialize", () => {
  let s: RTVIClientSerializer;

  beforeEach(() => {
    s = new RTVIClientSerializer();
  });

  test("test_llm_reports_stay_raw_messages", async () => {
    // Reports about the bot's own LLM: this pipeline's LLM frames would be
    // about its own.
    const cases: [string, Record<string, unknown> | null][] = [
      ["bot-llm-started", null],
      ["bot-llm-text", { text: "Paris" }],
      ["bot-llm-marker", { text: "◐", kind: "short", raw: "◐ wait" }],
      ["bot-llm-stopped", null],
    ];
    for (const [msgType, data] of cases) {
      const frames = await s.deserialize(_server(msgType, data));
      expect(frames).toHaveLength(1);
      const frame = frames[0] as InputTransportMessageFrame;
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect(frame.message.type).toEqual(msgType);
      expect(frame.message.data).toEqual(data);
    }
  });

  test("test_tts_text_stays_a_raw_message", async () => {
    const frames = await s.deserialize(_server("bot-tts-text", { text: "Hello there!" }));
    expect(frames).toHaveLength(1);
    const frame = frames[0] as InputTransportMessageFrame;
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect(frame.message.data.text).toEqual("Hello there!");
  });

  test("test_speaking_and_interruption_stay_raw_messages", async () => {
    // Reports about the bot's own output: this pipeline's speaking frames and
    // interruptions would be about its own.
    for (const msgType of ["bot-started-speaking", "bot-stopped-speaking", "bot-interrupted"]) {
      const frames = await s.deserialize(_server(msgType));
      expect(frames).toHaveLength(1);
      const frame = frames[0] as InputTransportMessageFrame;
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect(frame.message.type).toEqual(msgType);
    }
  });

  test("test_user_transcription_stays_a_raw_message", async () => {
    // The bot's transcription of this pipeline's speech: a TranscriptionFrame
    // would pass it off as this pipeline's own.
    for (const data of [
      { text: "hello", user_id: "u", timestamp: "t", final: true },
      { text: "hel", final: false },
    ]) {
      const frames = await s.deserialize(_server("user-transcription", data));
      expect(frames).toHaveLength(1);
      const frame = frames[0] as InputTransportMessageFrame;
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect(frame.message.data).toEqual(data);
    }
  });

  test("test_function_calls_stay_raw_messages", async () => {
    // Reports about the bot's own function calls: this pipeline's function
    // call frames would be about its own.
    const cases: [string, Record<string, unknown>][] = [
      [
        "llm-function-call-in-progress",
        { function_name: "get_weather", tool_call_id: "c1", arguments: { city: "Paris" } },
      ],
      [
        "llm-function-call-stopped",
        { function_name: "get_weather", tool_call_id: "c1", cancelled: true },
      ],
    ];
    for (const [msgType, data] of cases) {
      const frames = await s.deserialize(_server(msgType, data));
      expect(frames).toHaveLength(1);
      const frame = frames[0] as InputTransportMessageFrame;
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect(frame.message.type).toEqual(msgType);
      expect(frame.message.data).toEqual(data);
    }
  });

  test("test_every_rtvi_message_stays_raw", async () => {
    for (const msgType of ["bot-ready", "metrics", "server-message"]) {
      const frames = await s.deserialize(_server(msgType, {}));
      expect(frames).toHaveLength(1);
      const frame = frames[0] as InputTransportMessageFrame;
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect(frame.message.type).toEqual(msgType);
    }
  });

  test("test_non_rtvi_dropped", async () => {
    expect(await s.deserialize(JSON.stringify({ type: "bot-llm-text" }))).toEqual([]); // no label
    expect(await s.deserialize("not json")).toEqual([]);
  });
});

describe("TestRTVIClientSerialize", () => {
  let s: RTVIClientSerializer;

  beforeEach(() => {
    s = new RTVIClientSerializer();
  });

  test("test_output_audio_becomes_raw_audio", async () => {
    const frame = new OutputAudioRawFrame({
      audio: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
      sampleRate: 16000,
      numChannels: 1,
    });
    const payloads = await s.serialize(frame);
    expect(payloads).toHaveLength(1);
    const out = JSON.parse(payloads[0] as string);
    expect(out.label).toEqual(RTVI.MESSAGE_LABEL);
    expect(out.type).toEqual("raw-audio");
    expect(out.data.sampleRate).toEqual(16000);
    expect(out.data.numChannels).toEqual(1);
    expect(b64decode(out.data.base64Audio)).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  });

  test("test_client_message_passthrough", async () => {
    const msg = {
      label: RTVI.MESSAGE_LABEL,
      type: "send-text",
      id: "1",
      data: { content: "hi", options: { run_immediately: true } },
    };
    const payloads = await s.serialize(new OutputTransportMessageFrame({ message: msg }));
    expect(payloads).toHaveLength(1);
    const out = JSON.parse(payloads[0] as string);
    expect(out).toEqual(msg);
  });

  test("test_non_rtvi_transport_message_dropped", async () => {
    const out = await s.serialize(new OutputTransportMessageFrame({ message: { foo: "bar" } }));
    expect(out).toEqual([]);
  });
});
