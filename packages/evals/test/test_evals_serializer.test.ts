// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_evals_serializer.py

/** Tests for EvalSerializer. */

import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import {
  InputAudioRawFrame,
  InputTransportMessageFrame,
  LLMMessagesUpdateFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  OutputTransportMessageUrgentFrame,
  UserImageRawFrame,
  UserImageRequestFrame,
} from "@pipedog/core/frames/frames";
import { RTVIConfigureObserverFrame } from "@pipedog/core/processors/frameworks/rtvi/frames";
import * as RTVI from "@pipedog/core/processors/frameworks/rtvi/models";
import { RTVIFunctionCallReportLevel } from "@pipedog/core/processors/frameworks/rtvi/observer";
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import {
  EVAL_BOT_AUDIO_TYPE,
  EVAL_BOT_IMAGE_TYPE,
  EVAL_CONFIGURE_MESSAGE_TYPE,
  EVAL_CONTEXT_MESSAGE_TYPE,
  EVAL_IMAGE_MESSAGE_TYPE,
  EvalClientSerializer,
  EvalConnectionFlags,
  EvalSerializer,
  evalConnectMessage,
  parseEvalConnect,
} from "../src/serializer.ts";

const MESSAGE_LABEL = RTVI.MESSAGE_LABEL;

/** Encode raw 8-bit RGB pixels as a PNG (stands in for Pillow's `Image.save`). */
function encodePng(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) raw.set(rgb, row + 1 + x * 3);
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe("TestEvalSerializerDeserialize", () => {
  const serializer = new EvalSerializer();

  test("test_send_text_wraps_as_transport_message", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "send-text",
      id: "1",
      data: { content: "hi" },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect((frame as InputTransportMessageFrame).message).toEqual(msg);
  });

  test("test_raw_audio_wraps_as_transport_message", async () => {
    // raw-audio is forwarded to the RTVIProcessor, which decodes it and
    // pushes an InputAudioRawFrame downstream into the input transport.
    const msg = {
      label: MESSAGE_LABEL,
      type: "raw-audio",
      id: "2",
      data: { base64Audio: "AAAA", sampleRate: 16000, numChannels: 1 },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect((frame as InputTransportMessageFrame).message.type).toBe("raw-audio");
  });

  test("test_other_rtvi_message_wraps_as_transport_message", async () => {
    const msg = { label: MESSAGE_LABEL, type: "client-ready", id: "3", data: {} };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
  });

  test("test_eval_context_short_circuits_to_messages_update", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "4",
      data: {
        t: EVAL_CONTEXT_MESSAGE_TYPE,
        d: { messages: [{ role: "system", content: "be terse" }] },
      },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(LLMMessagesUpdateFrame);
    expect((frame as LLMMessagesUpdateFrame).messages).toEqual([
      { role: "system", content: "be terse" },
    ]);
    expect((frame as LLMMessagesUpdateFrame).runLlm).toBe(false);
  });

  test("test_eval_configure_short_circuits_to_observer_config", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "6",
      data: {
        t: EVAL_CONFIGURE_MESSAGE_TYPE,
        d: { function_call_report_level: { "*": "full" } },
      },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(RTVIConfigureObserverFrame);
    expect((frame as RTVIConfigureObserverFrame).functionCallReportLevel).toEqual({
      "*": RTVIFunctionCallReportLevel.FULL,
    });
  });

  test("test_eval_configure_enables_vad_user_speaking", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "8",
      data: {
        t: EVAL_CONFIGURE_MESSAGE_TYPE,
        d: { vad_user_speaking: true },
      },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(RTVIConfigureObserverFrame);
    const f = frame as RTVIConfigureObserverFrame;
    expect(f.vadUserSpeakingEnabled).toBe(true);
    // Unset report level stays None, so it isn't disturbed.
    expect(f.functionCallReportLevel).toBeNull();
    expect(f.botLlmMarkerEnabled).toBeNull();
  });

  test("test_eval_configure_enables_llm_markers", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "9",
      data: {
        t: EVAL_CONFIGURE_MESSAGE_TYPE,
        d: { llm_markers: true },
      },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(RTVIConfigureObserverFrame);
    const f = frame as RTVIConfigureObserverFrame;
    expect(f.botLlmMarkerEnabled).toBe(true);
    expect(f.vadUserSpeakingEnabled).toBeNull();
  });

  test("test_eval_image_stored_and_not_forwarded", async () => {
    const img = new TextEncoder().encode("\x89PNG-fake-bytes");
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "7",
      data: {
        t: EVAL_IMAGE_MESSAGE_TYPE,
        d: { image: bytesToBase64(img), format: "image/png" },
      },
    };
    // eval-image is consumed (not forwarded) and kept for a later image request.
    expect(await serializer.deserialize(JSON.stringify(msg))).toEqual([]);
    const stored = serializer.getUserImage();
    expect(stored).not.toBeNull();
    expect(Array.from(stored![0])).toEqual(Array.from(base64ToBytes(bytesToBase64(img))));
    expect(stored![1]).toBe("image/png");
  });

  test("test_eval_connect_consumed_and_not_forwarded", async () => {
    const message = evalConnectMessage(new EvalConnectionFlags({ skipTts: true }));
    expect(await serializer.deserialize(message)).toEqual([]);
  });

  test("test_user_image_frame_decodes_the_registered_image", async () => {
    const png = encodePng(4, 3, [255, 0, 0]);
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "7",
      data: {
        t: EVAL_IMAGE_MESSAGE_TYPE,
        d: { image: bytesToBase64(png), format: "image/png" },
      },
    };
    await serializer.deserialize(JSON.stringify(msg));
    const request = new UserImageRequestFrame({ userId: "user", text: "what is this?" });

    const frame = await serializer.userImageFrame(request);

    expect(frame).toBeInstanceOf(UserImageRawFrame);
    expect(frame!.size).toEqual([4, 3]);
    expect(frame!.format).toBe("RGB");
    expect(Array.from(frame!.image.slice(0, 3))).toEqual([255, 0, 0]);
    expect(frame!.request).toBe(request);
  });

  test("test_user_image_frame_without_an_image_is_none", async () => {
    // A fresh serializer: python's setUp builds one per test.
    const fresh = new EvalSerializer();
    const request = new UserImageRequestFrame({ userId: "user" });
    expect(await fresh.userImageFrame(request)).toBeNull();
  });

  test("test_dtmf_message_forwarded_to_processor", async () => {
    // DTMF is now a first-class RTVI message handled by the RTVIProcessor, so
    // the serializer just forwards it like any other RTVI message.
    const msg = {
      label: MESSAGE_LABEL,
      type: "dtmf",
      id: "9",
      data: { button: "#" },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect((frame as InputTransportMessageFrame).message.type).toBe("dtmf");
  });

  test("test_non_context_client_message_is_forwarded", async () => {
    const msg = {
      label: MESSAGE_LABEL,
      type: "client-message",
      id: "5",
      data: { t: "something-else", d: {} },
    };
    const [frame] = await serializer.deserialize(JSON.stringify(msg));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
  });

  test("test_non_rtvi_message_dropped", async () => {
    const frame = await serializer.deserialize(JSON.stringify({ type: "send-text" }));
    expect(frame).toEqual([]);
  });

  test("test_non_json_dropped", async () => {
    expect(await serializer.deserialize("not json")).toEqual([]);
  });
});

describe("TestEvalSerializerSerialize", () => {
  const serializer = new EvalSerializer();

  test("test_rtvi_server_message_serialized_to_json", async () => {
    const message = new RTVI.BotLLMStartedMessage().modelDump();
    const frame = new OutputTransportMessageUrgentFrame({ message });
    const [payload] = await serializer.serialize(frame);
    expect(JSON.parse(payload as string).type).toBe("bot-llm-started");
  });

  test("test_non_rtvi_transport_message_dropped", async () => {
    const frame = new OutputTransportMessageUrgentFrame({
      message: { label: "other", type: "x" },
    });
    expect(await serializer.serialize(frame)).toEqual([]);
  });

  test("test_audio_frame_dropped", async () => {
    const frame = new OutputAudioRawFrame({
      audio: new Uint8Array([0, 0]),
      sampleRate: 16000,
      numChannels: 1,
    });
    expect(await serializer.serialize(frame)).toEqual([]);
  });
});

describe("TestEvalClientSerializer", () => {
  /** The client-side serializer the harness pipeline uses to talk to the bot. */
  const serializer = new EvalClientSerializer();

  const server = (msgType: string, data: Record<string, unknown> | null = null): string =>
    JSON.stringify({ label: MESSAGE_LABEL, type: msgType, data });

  test("test_eval_bot_audio_becomes_input_audio", async () => {
    // Already at the harness STT rate (16 kHz): passes through unchanged.
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const [frame] = await serializer.deserialize(
      server(EVAL_BOT_AUDIO_TYPE, { audio: bytesToBase64(pcm), sampleRate: 16000 }),
    );
    expect(frame).toBeInstanceOf(InputAudioRawFrame);
    const f = frame as InputAudioRawFrame;
    expect(Array.from(f.audio)).toEqual(Array.from(pcm));
    expect(f.sampleRate).toBe(16000);
    expect(f.numChannels).toBe(1);
  });

  test("test_eval_bot_audio_resampled_to_harness_rate", async () => {
    // A different rate is resampled to the harness STT rate for the pipeline VAD/STT.
    const pcm = new Uint8Array(960); // 20ms @ 24kHz
    const [frame] = await serializer.deserialize(
      server(EVAL_BOT_AUDIO_TYPE, { audio: bytesToBase64(pcm), sampleRate: 24000 }),
    );
    expect(frame).toBeInstanceOf(InputAudioRawFrame);
    expect((frame as InputAudioRawFrame).sampleRate).toBe(16000);
  });

  test("test_user_transcription_stays_a_raw_message", async () => {
    // Not a TranscriptionFrame, which in the harness is its STT's
    // transcription of the bot's audio.
    const data = { text: "hello", user_id: "u", final: true };
    const [frame] = await serializer.deserialize(server("user-transcription", data));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
  });

  test("test_bot_output_and_user_input_stay_raw_messages", async () => {
    // Kept as raw messages (not a TranscriptionFrame) so the sink can tell the
    // user's transcriptions apart from the STT's transcription of the bot's
    // audio, and find the backchannels.
    for (const msgType of ["bot-output", "user-input"]) {
      const [frame] = await serializer.deserialize(server(msgType, { text: "mhm" }));
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect((frame as InputTransportMessageFrame).message.type).toBe(msgType);
    }
  });

  test("test_metrics_stay_a_raw_message", async () => {
    // The base serializer drops metrics; the harness reports them as sent.
    const data = { ttfb: [{ processor: "DeepgramSTTService#0", value: 0.31 }] };
    const [frame] = await serializer.deserialize(server("metrics", data));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    const f = frame as InputTransportMessageFrame;
    expect(f.message.type).toBe("metrics");
    expect(f.message.data).toEqual(data);
  });

  test("test_server_message_stays_a_raw_message", async () => {
    // The base serializer drops it; the harness reports the bot's own data.
    const data = { done: true, transcript: "hello" };
    const [frame] = await serializer.deserialize(server("server-message", data));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    const f = frame as InputTransportMessageFrame;
    expect(f.message.type).toBe("server-message");
    expect(f.message.data).toEqual(data);
  });

  test("test_flow_node_entered_stays_a_raw_message", async () => {
    const data = { node: "verify.ask", previous_node: "start", parent: "verify" };
    const [frame] = await serializer.deserialize(server("flow-node-entered", data));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    const f = frame as InputTransportMessageFrame;
    expect(f.message.type).toBe("flow-node-entered");
    expect(f.message.data).toEqual(data);
  });

  test("test_function_calls_are_kept_like_the_bots_other_reports", async () => {
    // The same kind of frame as the bot's other reports, so none can
    // overtake another: they reach the harness in the order the bot sent them.
    for (const cancelled of [true, false]) {
      const [frame] = await serializer.deserialize(
        server("llm-function-call-stopped", {
          function_name: "write_report",
          tool_call_id: "call_1",
          cancelled,
        }),
      );
      expect(frame).toBeInstanceOf(InputTransportMessageFrame);
      expect((frame as InputTransportMessageFrame).message.data.cancelled).toBe(cancelled);
    }
  });

  test("test_generic_messages_delegate_to_base", async () => {
    // Non-eval RTVI messages keep the base RTVIClientSerializer mapping.
    let [frame] = await serializer.deserialize(server("bot-llm-started"));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect((frame as InputTransportMessageFrame).message.type).toBe("bot-llm-started");
    [frame] = await serializer.deserialize(server("bot-ready"));
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect(await serializer.deserialize("not json")).toEqual([]);
  });
});

describe("TestEvalSerializerBotImages", () => {
  /** The bot reports its output images by size and format, only when asked. */
  const image = () =>
    new OutputImageRawFrame({ image: new Uint8Array(12), size: [2, 2], format: "RGB" });

  test("test_image_dropped_by_default", async () => {
    expect(await new EvalSerializer().serialize(image())).toEqual([]);
  });

  test("test_image_reported_when_captured", async () => {
    const serializer = new EvalSerializer();
    serializer.setCaptureImages(true);
    const [payload] = await serializer.serialize(image());
    const message = JSON.parse(payload as string);
    expect(message.type).toBe(EVAL_BOT_IMAGE_TYPE);
    expect(message.data).toEqual({ width: 2, height: 2, format: "RGB" });
  });
});

describe("TestEvalClientSerializerBotImages", () => {
  /** The bot's image reports reach the harness as raw messages. */
  test("test_bot_image_stays_a_raw_message", async () => {
    const [frame] = await new EvalClientSerializer().deserialize(
      JSON.stringify({
        label: MESSAGE_LABEL,
        type: EVAL_BOT_IMAGE_TYPE,
        data: { width: 2, height: 2 },
      }),
    );
    expect(frame).toBeInstanceOf(InputTransportMessageFrame);
    expect((frame as InputTransportMessageFrame).message.type).toBe(EVAL_BOT_IMAGE_TYPE);
  });
});

describe("TestEvalConnectMessage", () => {
  test("test_round_trips_its_flags", () => {
    const flags = new EvalConnectionFlags({ skipTts: true, captureBotImages: true });
    const parsed = parseEvalConnect(JSON.parse(evalConnectMessage(flags)));
    expect(parsed).toEqual(flags);
  });

  test("test_is_an_rtvi_client_message", () => {
    const message = JSON.parse(evalConnectMessage(new EvalConnectionFlags()));
    expect(message.label).toBe(MESSAGE_LABEL);
    expect(message.type).toBe("client-message");
  });

  test("test_missing_flags_default_off", () => {
    const message = JSON.parse(evalConnectMessage(new EvalConnectionFlags()));
    delete message.data.d;
    expect(parseEvalConnect(message)).toEqual(new EvalConnectionFlags());
  });

  test("test_other_messages_are_not_eval_connect", () => {
    expect(parseEvalConnect({ label: MESSAGE_LABEL, type: "client-ready" })).toBeNull();
    expect(
      parseEvalConnect({
        label: MESSAGE_LABEL,
        type: "client-message",
        data: { t: EVAL_CONTEXT_MESSAGE_TYPE, d: {} },
      }),
    ).toBeNull();
    expect(parseEvalConnect({ event: "start" })).toBeNull();
    expect(parseEvalConnect("not a dict")).toBeNull();
  });
});
