// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_amazon_connect_serializer.py

/** Tests for the Amazon Connect A2A serializer. */

import { describe, expect, spyOn, test } from "bun:test";
import * as asyncio from "@pipedog/asyncio";
import { sleep } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import {
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallFromLLM,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  FunctionCallResultProperties,
  FunctionCallsStartedFrame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  LLMContextUserTurnFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMTextFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserTurnResponseCancelFrame,
} from "@pipedog/core/frames/frames";
import {
  ConnectA2ASerializer,
  type ConnectA2ASerializerInputParamsOptions,
  EXTENSION_URI,
  errorMessage,
  finishMessage,
} from "../src/amazon_connect.ts";

type Any = any;

const EVENT = `${EXTENSION_URI}/eventType`;

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function b64d(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

function request(
  event: string | null,
  data: unknown = null,
  { rpcId = "1", parts = null }: { rpcId?: string | number; parts?: Any[] | null } = {},
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "SendMessage",
    id: rpcId,
    params: {
      message: {
        messageId: "m-1",
        contextId: "ctx-1",
        role: "ROLE_USER",
        parts: parts ?? [{ data, mediaType: "application/json" }],
        metadata: event ? { [EVENT]: event } : {},
      },
    },
  });
}

function audioConfig(rate: number): Any {
  return {
    encoding: "LINEAR_PCM",
    sampleRateHertz: rate,
    sampleSizeBits: 16,
    channelCount: 1,
  };
}

const VOICE_INIT: Any = {
  initSession: {
    instanceArn: "arn:instance",
    contactArn: "arn:contact",
    supportedFinishTypes: ["COMPLETE", "ESCALATE"],
    audioInputConfiguration: audioConfig(8000),
    audioOutputConfiguration: audioConfig(16000),
  },
};
const CHAT_INIT: Any = {
  initSession: {
    supportedFinishTypes: ["COMPLETE"],
    history: [{ messageId: "h", role: "ROLE_USER", parts: [{ text: "hi" }] }],
  },
};

/** Deserialize `data` and return its only frame, or null when it carries none. */
async function first(serializer: ConnectA2ASerializer, data: string): Promise<Any> {
  const frames = await serializer.deserialize(data);
  expect(frames.length).toBeLessThanOrEqual(1);
  return frames.length ? frames[0] : null;
}

function raw(frame: Frame | null): string | null {
  return ConnectA2ASerializer.takeRawReply(frame ? [frame] : []);
}

async function make(
  init: Any,
  {
    sampleRate = 16000,
    ...params
  }: { sampleRate?: number } & ConnectA2ASerializerInputParamsOptions = {},
): Promise<[ConnectA2ASerializer, Any]> {
  const serializer = new ConnectA2ASerializer({
    params: new ConnectA2ASerializer.InputParams(params),
  });
  (serializer as Any)._sampleRate = sampleRate;
  const reply = await first(serializer, request("INIT_SESSION", init));
  return [serializer, reply];
}

async function ready(serializer: ConnectA2ASerializer): Promise<void> {
  await first(serializer, request("CHANNEL_STATE", { channelState: { state: "READY" } }));
}

/** Serialize frames in order and return every A2A result written, in order. */
async function send(serializer: ConnectA2ASerializer, ...frames: Frame[]): Promise<Any[]> {
  const out: Any[] = [];
  for (const frame of frames) {
    out.push(...(await serializer.serialize(frame)));
  }
  return out.map((text) => JSON.parse(text as string).result);
}

function userTurn(text: string): LLMContextUserTurnFrame {
  return new LLMContextUserTurnFrame({ text, timestamp: "2026-01-01T00:00:00Z" });
}

function pcm(samples: number): Uint8Array {
  const bytes = new Uint8Array(samples * 2);
  for (let i = 0; i < samples; i++) {
    bytes[i * 2] = 1;
  }
  return bytes;
}

function audio(n = 320): OutputAudioRawFrame {
  return new OutputAudioRawFrame({ audio: pcm(n), sampleRate: 16000, numChannels: 1 });
}

function ttsText(text: string): TTSTextFrame {
  return new TTSTextFrame({ text, textType: "t" });
}

function eventOf(result: Any): string {
  for (const key of ["artifactUpdate", "statusUpdate", "message"]) {
    if (key in result) {
      const body = result[key];
      if (key === "artifactUpdate") {
        return body.artifact.metadata[EVENT];
      }
      if (key === "message") {
        return body.metadata[EVENT];
      }
      return body.status.state;
    }
  }
  throw new Error(JSON.stringify(result));
}

function call(name: string, toolId: string): FunctionCallFromLLM {
  return new FunctionCallFromLLM({
    context: null,
    toolCallId: toolId,
    functionName: name,
    arguments: {},
  });
}

function isEmptyObject(value: Any): boolean {
  return !value || Object.keys(value).length === 0;
}

function toolFrames({
  name = "lookup",
  toolId = "call-1",
  arguments: args = null,
  result = "ok",
  error = null,
  runLlm,
}: {
  name?: string;
  toolId?: string;
  arguments?: Any;
  result?: unknown;
  error?: string | null;
  runLlm?: boolean;
} = {}): Frame[] {
  // Python: `arguments = arguments or {"order": 7}`.
  const toolArguments = isEmptyObject(args) ? { order: 7 } : args;
  return [
    new FunctionCallInProgressFrame({
      functionName: name,
      toolCallId: toolId,
      arguments: toolArguments,
    }),
    new FunctionCallResultFrame({
      functionName: name,
      toolCallId: toolId,
      arguments: toolArguments,
      result,
      error,
      ...(runLlm === undefined ? {} : { runLlm }),
    }),
  ];
}

function spansOf(out: Any[]): Any[] {
  const trace = out.find((r) => "artifactUpdate" in r && eventOf(r) === "TRACING_SPAN");
  const data = trace.artifactUpdate.artifact.parts[0].data.tracingSpan;
  return data.otlp.resourceSpans[0].scopeSpans[0].spans;
}

function attrs(item: Any): Record<string, string> {
  return Object.fromEntries(item.attributes.map((a: Any) => [a.key, a.value.stringValue]));
}

function traceContents(out: Any[]): string[] {
  const [root] = spansOf(out);
  return root.events.flatMap((e: Any) =>
    e.attributes
      .filter((a: Any) => a.key === "aws.connect.span.message.content")
      .map((a: Any) => a.value.stringValue),
  );
}

function statuses(out: Any[]): string[] {
  return out.filter((r) => "statusUpdate" in r).map((r) => r.statusUpdate.status.state);
}

function errorReason(frames: Frame[]): string {
  const reply = JSON.parse(ConnectA2ASerializer.takeRawReply(frames) as string);
  return reply.error.data[0].reason;
}

/** Replace `monotonic` as the serializer sees it with a controllable clock. */
function fakeClock(start: number): { now: number; restore: () => void } {
  const clock = { now: start, restore: () => {} };
  const spy = spyOn(asyncio, "monotonic").mockImplementation(() => clock.now);
  clock.restore = () => spy.mockRestore();
  return clock;
}

describe("TestSessionInit", () => {
  test("test_init_replies_with_the_request_id", async () => {
    const [, reply] = await make(VOICE_INIT);
    const message = JSON.parse(raw(reply) as string);
    expect(message.id).toBe("1");
    const body = message.result.message;
    expect(body.metadata[EVENT]).toBe("INIT_SESSION_RESPONSE");
    expect(body.extensions).toEqual([EXTENSION_URI]);
    expect(body.parts[0].data.initSessionResponse).toEqual({ statusCode: "200" });
  });

  test("test_init_records_session_details", async () => {
    const [serializer] = await make(VOICE_INIT);
    expect(serializer.contextId).toBe("ctx-1");
    expect(serializer.contactArn).toBe("arn:contact");
    expect(serializer.supportedFinishTypes).toEqual(["COMPLETE", "ESCALATE"]);
    expect(serializer.isAudioSession).toBeTruthy();
  });

  test("test_audio_rates_are_taken_from_the_proposal", async () => {
    const [serializer] = await make(VOICE_INIT);
    expect(serializer.audioInSampleRate).toBe(8000);
    expect(serializer.audioOutSampleRate).toBe(16000);
  });

  test("test_preferred_output_rate_counter_proposes_the_full_config", async () => {
    const [serializer, reply] = await make(VOICE_INIT, { preferredOutputRate: 24000 });
    const response = JSON.parse(raw(reply) as string).result.message.parts[0].data
      .initSessionResponse;
    expect(response.audioOutputConfiguration).toEqual(audioConfig(24000));
    expect(serializer.audioOutSampleRate).toBe(24000);
  });

  test("test_unsupported_rate_is_rejected", async () => {
    await expect(make(VOICE_INIT, { preferredOutputRate: 44100 })).rejects.toThrow();
  });

  test("test_chat_session_has_no_audio_and_keeps_history", async () => {
    const [serializer] = await make(CHAT_INIT);
    expect(serializer.isAudioSession).toBeFalsy();
    expect(serializer.history[0].parts[0].text).toBe("hi");
  });

  test("test_reinit_resets_readiness", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(serializer.isReady).toBeTruthy();
    await first(serializer, request("INIT_SESSION", VOICE_INIT));
    expect(serializer.isReady).toBeFalsy();
  });

  test("test_ready_event_handler_fires", async () => {
    const [serializer] = await make(VOICE_INIT);
    const fired: boolean[] = [];

    serializer.eventHandler("on_ready", async (_: unknown) => {
      fired.push(true);
    });

    await ready(serializer);
    await sleep(0.05);
    expect(fired).toEqual([true]);
  });
});

describe("TestInbound", () => {
  test("test_audio_is_resampled_to_the_pipeline_rate", async () => {
    const [serializer] = await make(VOICE_INIT, { sampleRate: 16000 });
    const samples = pcm(160); // 20 ms at 8 kHz
    const frame = await first(
      serializer,
      request(null, null, { parts: [{ raw: b64(samples), mediaType: "audio/lpcm" }] }),
    );
    expect(frame).toBeInstanceOf(InputAudioRawFrame);
    expect(frame.sampleRate).toBe(16000);
    expect(Math.abs(frame.audio.length - 640)).toBeLessThanOrEqual(64);
  });

  test("test_chat_message_becomes_a_user_message_that_runs_the_llm", async () => {
    const [serializer] = await make(CHAT_INIT);
    const frame = await first(
      serializer,
      request(null, null, { parts: [{ text: "my bill", mediaType: "text/plain" }] }),
    );
    expect(frame).toBeInstanceOf(LLMMessagesAppendFrame);
    expect(frame.messages).toEqual([{ role: "user", content: "my bill" }]);
    expect(frame.runLlm).toBe(true);
  });

  test("test_silence_becomes_the_configured_user_message", async () => {
    const serializer = new ConnectA2ASerializer({
      params: new ConnectA2ASerializer.InputParams({ silenceMessage: "(still there?)" }),
    });
    await serializer.deserialize(request("INIT_SESSION", CHAT_INIT));
    const frame = await first(
      serializer,
      request(null, null, { parts: [{ text: "<EMPTY_USER_INPUT>", mediaType: "text/plain" }] }),
    );
    expect(frame.messages).toEqual([{ role: "user", content: "(still there?)" }]);
  });

  test("test_text_event_handler_fires_for_messages_and_silence", async () => {
    const [serializer] = await make(CHAT_INIT);
    const events: [string, boolean][] = [];

    serializer.eventHandler("on_text", async (_: unknown, text: string, silence: boolean) => {
      events.push([text, silence]);
    });

    for (const text of ["my bill", "<EMPTY_USER_INPUT>"]) {
      await first(serializer, request(null, null, { parts: [{ text, mediaType: "text/plain" }] }));
    }
    await sleep(0.05);
    expect(events).toEqual([
      ["my bill", false],
      ["<EMPTY_USER_INPUT>", true],
    ]);
  });

  test("test_a_keypad_entry_becomes_one_dtmf_frame_per_key", async () => {
    const [serializer] = await make(VOICE_INIT);
    const frames = await serializer.deserialize(
      request("DTMF_INPUT_COMPLETE", {
        dtmfInputComplete: {
          inputString: "12#*",
          terminationReason: "END_CHARACTER",
        },
      }),
    );
    expect(frames.every((frame) => frame instanceof InputDTMFFrame)).toBe(true);
    expect(frames.map((frame) => (frame as InputDTMFFrame).button)).toEqual([
      KeypadEntry.ONE,
      KeypadEntry.TWO,
      KeypadEntry.POUND,
      KeypadEntry.STAR,
    ]);
  });

  test("test_fragments_are_reassembled", async () => {
    const [serializer] = await make(CHAT_INIT);
    const inner = request(null, null, {
      parts: [{ text: "split across frames", mediaType: "text/plain" }],
    });
    const payload = Buffer.from(inner).toString("base64");
    const half = Math.floor(payload.length / 2);
    const halves = [payload.slice(0, half), payload.slice(half)];

    const fragment = (number: number) =>
      request("FRAGMENT", {
        fragment: {
          fragmentId: "f-1",
          partNumber: number,
          totalParts: 2,
          payload: halves[number],
          encoding: "base64",
        },
      });

    expect(await first(serializer, fragment(1))).toBeNull();
    const frame = await first(serializer, fragment(0));
    expect(frame.messages[0].content).toBe("split across frames");
  });

  test("test_malformed_frame_gets_a_json_rpc_error", async () => {
    const [serializer] = await make(CHAT_INIT);
    const reply = JSON.parse(raw(await first(serializer, "not json")) as string);
    expect(reply.error.code).toBe(-32700);
    expect(reply.error.data[0].domain).toBe("a2a-protocol.org");
  });

  test("test_unknown_method_gets_a_json_rpc_error", async () => {
    const [serializer] = await make(CHAT_INIT);
    const frame = await first(
      serializer,
      JSON.stringify({ jsonrpc: "2.0", id: "9", method: "GetTask" }),
    );
    const reply = JSON.parse(raw(frame) as string);
    expect(reply.id).toBe("9");
    expect(reply.error.code).toBe(-32601);
  });
});

describe("TestVoiceOutput", () => {
  test("test_audio_is_held_until_the_channel_is_ready", async () => {
    const [serializer] = await make(VOICE_INIT);
    expect(await send(serializer, audio())).toEqual([]);
  });

  test("test_response_is_one_artifact_then_trace_then_status", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      userTurn("hello"),
      audio(),
      audio(),
      ttsText("hi"),
      ttsText("there"),
      new TTSStoppedFrame(),
    );
    expect(out.map(eventOf)).toEqual([
      "AUDIO_RESPONSE_CHUNK",
      "AUDIO_RESPONSE_CHUNK",
      "AUDIO_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);
    const chunks = out.slice(0, 3).map((r) => r.artifactUpdate);
    expect(chunks.map((c) => c.append)).toEqual([false, true, true]);
    expect(chunks.map((c) => c.lastChunk)).toEqual([false, false, true]);
    expect(new Set(chunks.map((c) => c.artifact.artifactId)).size).toBe(1);
    expect(new Set(out.map((r) => (r.artifactUpdate ?? r.statusUpdate).taskId)).size).toBe(1);
    expect(traceContents(out)).toEqual(["hello", "hi there"]);
  });

  test("test_output_audio_is_resampled_to_the_wire_rate", async () => {
    const [serializer] = await make(VOICE_INIT, { preferredOutputRate: 8000 });
    await ready(serializer);
    const out = await send(serializer, audio(640));
    const decoded = b64d(out[0].artifactUpdate.artifact.parts[0].raw);
    expect(Math.abs(decoded.length - 640)).toBeLessThanOrEqual(64);
  });

  test("test_large_audio_is_split_into_independent_chunks", async () => {
    const [serializer] = await make(VOICE_INIT, { maxAudioChunkBytes: 1000 });
    await ready(serializer);
    const out = await send(serializer, audio(1500));
    const sizes = out.map((r) => b64d(r.artifactUpdate.artifact.parts[0].raw).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
  });

  test("test_trace_carries_required_fields", async () => {
    const [serializer] = await make(VOICE_INIT, { agentName: "bot", model: "m" });
    serializer.setTraceContext("00-550e8400e29b41d4a716446655440000-6ba7b8109dad11d1-01");
    await ready(serializer);
    const out = await send(serializer, userTurn("q"), audio(), ttsText("a"), new TTSStoppedFrame());
    const trace = out.find((r) => "artifactUpdate" in r && eventOf(r) === "TRACING_SPAN");
    expect(trace.artifactUpdate.taskId).toBe(out[0].artifactUpdate.taskId);
    const span = spansOf(out)[0];
    expect(span.traceId).toBe("550e8400e29b41d4a716446655440000");
    expect(span.parentSpanId).toBe("6ba7b8109dad11d1");
    expect(span.name).toBe("invoke_agent bot");
    expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true);
    expect(BigInt(span.startTimeUnixNano) > 0n).toBe(true);
    expect(traceContents(out)).toEqual(["q", "a"]);
  });

  test("test_interruption_flushes_playback_and_closes_the_task_without_last_chunk", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, audio());
    const out = await send(serializer, new InterruptionFrame());
    expect(out.map(eventOf)).toEqual(["INTERRUPTION", "TRACING_SPAN", "TASK_STATE_COMPLETED"]);
  });

  test("test_interruption_flushes_audio_still_playing_after_the_task_closed", async () => {
    const clock = fakeClock(1000.0);
    try {
      const [serializer] = await make(VOICE_INIT);
      await ready(serializer);
      await send(serializer, audio(), new TTSStoppedFrame()); // 20 ms of audio
      clock.now += 0.01;
      const out = await send(serializer, new InterruptionFrame());
      expect(out.map(eventOf)).toEqual(["INTERRUPTION"]);

      await send(serializer, audio(), new TTSStoppedFrame());
      clock.now += 0.05; // The audio has finished playing.
      expect(await send(serializer, new InterruptionFrame())).toEqual([]);
    } finally {
      clock.restore();
    }
  });

  test("test_idle_interruption_sends_nothing", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(await send(serializer, new InterruptionFrame())).toEqual([]);
  });

  test("test_the_end_of_the_llm_response_does_not_close_a_voice_response", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(serializer, audio(), ttsText("Hi"), new LLMFullResponseEndFrame());
    expect(out.map(eventOf)).toEqual(["AUDIO_RESPONSE_CHUNK"]);
  });

  test("test_a_speech_stop_with_no_open_response_sends_nothing", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(await send(serializer, new TTSStoppedFrame())).toEqual([]);
  });

  test("test_an_interrupted_response_does_not_leak_its_text_into_the_next_trace", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, audio(), ttsText("cut off"), new InterruptionFrame());
    const out = await send(serializer, audio(), ttsText("fresh"), new TTSStoppedFrame());
    expect(traceContents(out).at(-1)).toBe("fresh");
  });
});

describe("TestChatOutput", () => {
  test("test_text_response_marks_only_the_final_chunk_last", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    await first(
      serializer,
      request(null, null, { parts: [{ text: "why", mediaType: "text/plain" }] }),
    );
    const out = await send(
      serializer,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Your bill " }),
      new LLMTextFrame({ text: "went up " }),
      new LLMTextFrame({ text: "by $4." }),
      new LLMFullResponseEndFrame(),
    );
    expect(out.map(eventOf)).toEqual([
      "TEXT_RESPONSE_CHUNK",
      "TEXT_RESPONSE_CHUNK",
      "TEXT_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);
    const chunks = out.slice(0, 3).map((r) => r.artifactUpdate);
    expect(chunks.map((c) => c.artifact.parts[0].text).join("")).toBe("Your bill went up by $4.");
    expect(chunks.map((c) => c.lastChunk)).toEqual([false, false, true]);
    expect(chunks.map((c) => c.append)).toEqual([false, true, true]);
    expect(traceContents(out)).toEqual(["why", "Your bill went up by $4."]);
  });

  test("test_text_is_held_until_the_channel_is_ready", async () => {
    const [serializer] = await make(CHAT_INIT);
    expect(await send(serializer, new LLMTextFrame({ text: "hi" }))).toEqual([]);
  });

  test("test_audio_frames_are_ignored_in_a_chat_session", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    expect(await send(serializer, audio())).toEqual([]);
  });

  test("test_the_silence_marker_is_not_recorded_as_customer_text", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    await first(
      serializer,
      request(null, null, { parts: [{ text: "<EMPTY_USER_INPUT>", mediaType: "text/plain" }] }),
    );
    const out = await send(
      serializer,
      new LLMTextFrame({ text: "Still there?" }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)).toEqual(["(no transcript)", "Still there?"]);
  });
});

describe("TestFinishAndFailure", () => {
  test("test_finish_carries_type_and_reason_then_silences_the_session", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(serializer, finishMessage("ESCALATE", "wants a person"));
    const message = out.at(-1).statusUpdate.status.message;
    expect(out.at(-1).statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
    expect(message.metadata[EVENT]).toBe("FINISH");
    expect(message.parts[0].data.finish).toEqual({
      type: "ESCALATE",
      reason: "wants a person",
    });
    expect(await send(serializer, audio())).toEqual([]);
  });

  test("test_finish_type_must_be_supported", async () => {
    const [serializer] = await make(CHAT_INIT); // supports COMPLETE only
    await ready(serializer);
    expect(await send(serializer, finishMessage("ESCALATE", "x"))).toEqual([]);
  });

  test("test_finish_closes_an_open_response_first", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(serializer, audio(), finishMessage("COMPLETE", "done"));
    expect(out.map(eventOf)).toEqual([
      "AUDIO_RESPONSE_CHUNK",
      "AUDIO_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);
    const status = out.at(-1).statusUpdate;
    expect(status.status.message.parts[0].data.finish).toEqual({
      type: "COMPLETE",
      reason: "done",
    });
    expect(new Set(out.map((r) => (r.artifactUpdate ?? r.statusUpdate).taskId)).size).toBe(1);
  });

  test("test_failure_sends_a_structured_error_and_ends_the_session", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(serializer, errorMessage(424, "lookup timed out", "DEPENDENCY_FAILURE"));
    const status = out.at(-1).statusUpdate.status;
    expect(status.state).toBe("TASK_STATE_FAILED");
    expect(status.message.parts[0].data.error).toEqual({
      errorCode: 424,
      errorReason: "lookup timed out",
      errorCategory: "DEPENDENCY_FAILURE",
    });
    expect(await send(serializer, audio())).toEqual([]);
  });

  test("test_a_failed_turn_is_traced_with_the_error_before_the_status", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(serializer, errorMessage(424, "lookup timed out", "DEPENDENCY_FAILURE"));

    expect(out.map(eventOf)).toEqual(["TRACING_SPAN", "TASK_STATE_FAILED"]);
    const [root] = spansOf(out);
    expect(root.status).toEqual({ code: 2, message: "lookup timed out" });
    expect(attrs(root)["aws.connect.error.type"]).toBe("DEPENDENCY_FAILURE");
  });
});

describe("TestToolSpans", () => {
  async function respond(toolCalls: Frame[][], init: Any = VOICE_INIT): Promise<Any[]> {
    const [serializer] = await make(init);
    await ready(serializer);
    const frames: Frame[] = [audio(), ttsText("a")];
    for (const tool of toolCalls) {
      frames.push(...tool);
    }
    return await send(serializer, ...frames, new TTSStoppedFrame());
  }

  test("test_each_tool_call_is_a_child_span_with_input_and_result", async () => {
    const spans = spansOf(await respond([toolFrames()]));

    const [root, tool] = spans;
    expect(tool.name).toBe("execute_tool lookup");
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(tool.traceId).toBe(root.traceId);
    expect(BigInt(tool.endTimeUnixNano) >= BigInt(tool.startTimeUnixNano)).toBe(true);
    expect(BigInt(tool.startTimeUnixNano) > 0n).toBe(true);
    expect(attrs(tool)["aws.connect.span.message.tool_id"]).toBe("call-1");
    expect(attrs(tool)["gen_ai.tool.name"]).toBe("lookup");
    expect(tool.status).toEqual({ code: 1 });
    const roles: Record<string, Any> = {};
    for (const e of tool.events) {
      roles[attrs(e)["aws.connect.span.message.role"] as string] = e;
    }
    expect(JSON.parse(attrs(roles.input)["aws.connect.span.message.content"] as string)).toEqual({
      order: 7,
    });
    expect(attrs(roles.output)["aws.connect.span.message.content"]).toBe("ok");
  });

  test("test_a_failed_tool_call_marks_its_span_as_an_error", async () => {
    const spans = spansOf(await respond([toolFrames({ error: "timed out" })]));

    expect(spans[1].status).toEqual({ code: 2, message: "timed out" });
    expect(attrs(spans[1])["aws.connect.error.type"]).toBe("TOOL_ERROR");
  });

  test("test_a_response_without_tool_calls_has_only_the_root_span", async () => {
    expect(spansOf(await respond([])).length).toBe(1);
  });

  test("test_a_result_without_its_start_still_produces_a_span", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      audio(),
      new FunctionCallResultFrame({
        functionName: "lookup",
        toolCallId: "c1",
        arguments: {},
        result: "ok",
      }),
      new TTSStoppedFrame(),
    );
    expect(spansOf(out)[1].name).toBe("execute_tool lookup");
  });

  test("test_chat_responses_carry_tool_spans_too", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      new LLMTextFrame({ text: "hi" }),
      ...toolFrames({ runLlm: false }),
      new LLMFullResponseEndFrame(),
    );
    expect(spansOf(out).length).toBe(2);
  });

  test("test_finish_is_traced_before_its_status", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      userTurn("bye"),
      ...toolFrames({
        name: "end_call",
        toolId: "c9",
        arguments: {},
        result: { status: "handing back" },
        runLlm: false,
      }),
      finishMessage("COMPLETE", "done"),
    );

    expect(out.map(eventOf)).toEqual(["TRACING_SPAN", "TASK_STATE_COMPLETED"]);
    expect(out[0].artifactUpdate.taskId).toBe(out[1].statusUpdate.taskId);
    expect(spansOf(out)[1].name).toBe("execute_tool end_call");
    expect(traceContents(out)[0]).toBe("bye");
  });

  test("test_a_cancelled_tool_call_is_not_traced", async () => {
    const spans = spansOf(
      await respond([
        [
          new FunctionCallInProgressFrame({
            functionName: "slow",
            toolCallId: "c1",
            arguments: {},
          }),
          new FunctionCallCancelFrame({ functionName: "slow", toolCallId: "c1" }),
        ],
      ]),
    );
    expect(spans.length).toBe(1);
  });

  test("test_an_intermediate_async_result_is_not_a_finished_call", async () => {
    const spans = spansOf(
      await respond([
        [
          new FunctionCallInProgressFrame({
            functionName: "slow",
            toolCallId: "c1",
            arguments: {},
          }),
          new FunctionCallResultFrame({
            functionName: "slow",
            toolCallId: "c1",
            arguments: {},
            result: "working",
            properties: new FunctionCallResultProperties({ isFinal: false }),
          }),
        ],
      ]),
    );
    expect(spans.length).toBe(1);
  });
});

describe("TestToolCallFollowUp", () => {
  test("test_chat_response_stays_open_for_the_answer_after_a_tool_call", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Checking." }),
      new FunctionCallsStartedFrame({ functionCalls: [call("weather", "c1")] }),
      new FunctionCallInProgressFrame({
        functionName: "weather",
        toolCallId: "c1",
        arguments: { city: "Seattle" },
      }),
      new LLMFullResponseEndFrame(),
      new FunctionCallResultFrame({
        functionName: "weather",
        toolCallId: "c1",
        arguments: { city: "Seattle" },
        result: "sunny",
        runLlm: true,
      }),
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "It is sunny." }),
      new LLMFullResponseEndFrame(),
    );

    expect(out.map(eventOf).filter((e) => e === "TASK_STATE_COMPLETED").length).toBe(1);
    expect(traceContents(out).at(-1)).toBe("Checking. It is sunny.");
    expect(spansOf(out).map((s) => s.name)).toEqual([
      "invoke_agent pipecat-agent",
      "execute_tool weather",
    ]);
  });

  test("test_chat_response_closes_when_the_tool_result_needs_no_answer", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    let out = await send(
      serializer,
      new LLMTextFrame({ text: "Bye." }),
      new FunctionCallsStartedFrame({ functionCalls: [call("end_call", "c1")] }),
      new FunctionCallInProgressFrame({
        functionName: "end_call",
        toolCallId: "c1",
        arguments: {},
      }),
      new LLMFullResponseEndFrame(),
    );
    expect(out.map(eventOf)).not.toContain("TASK_STATE_COMPLETED");

    out = await send(
      serializer,
      new FunctionCallResultFrame({
        functionName: "end_call",
        toolCallId: "c1",
        arguments: {},
        result: "ok",
        runLlm: false,
      }),
    );
    expect(out.map(eventOf)).toEqual([
      "TEXT_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);
    expect(traceContents(out).at(-1)).toBe("Bye. ");
  });
});

describe("TestUserText", () => {
  async function close(serializer: ConnectA2ASerializer, agentText: string): Promise<string> {
    const out = await send(serializer, audio(), ttsText(agentText), new TTSStoppedFrame());
    return traceContents(out)[0] as string;
  }

  test("test_the_trace_records_the_latest_user_turn", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, userTurn("first"));
    await send(serializer, userTurn("what is my balance"));
    expect(await close(serializer, "Ten dollars.")).toBe("what is my balance");
  });

  test("test_a_repeated_message_is_reported_every_time", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, userTurn("yes"));
    expect(await close(serializer, "Done.")).toBe("yes");
    await send(serializer, userTurn("yes"));
    expect(await close(serializer, "Again.")).toBe("yes");
  });

  test("test_without_a_turn_there_is_no_transcript", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(await close(serializer, "Hello.")).toBe("(no transcript)");
  });
});

describe("TestFollowUpAfterToolCall", () => {
  test("test_the_answer_to_a_tool_result_reports_the_customers_last_message", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);

    const firstOut = await send(
      serializer,
      userTurn("weather in Seattle"),
      audio(),
      ...toolFrames({ name: "weather", toolId: "c1" }),
      ttsText("Checking."),
      new TTSStoppedFrame(),
    );
    expect(traceContents(firstOut)[0]).toBe("weather in Seattle");

    const second = await send(serializer, audio(), ttsText("Sunny."), new TTSStoppedFrame());
    expect(traceContents(second)[0]).toBe("weather in Seattle");

    const third = await send(serializer, audio(), ttsText("Anything else?"), new TTSStoppedFrame());
    expect(traceContents(third)[0]).toBe("(no transcript)");
  });
});

describe("TestResponseBookkeeping", () => {
  test("test_a_timed_out_tool_call_keeps_the_answer_in_the_same_response", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Checking." }),
      new FunctionCallsStartedFrame({ functionCalls: [call("slow", "c1")] }),
      new FunctionCallInProgressFrame({ functionName: "slow", toolCallId: "c1", arguments: {} }),
      new LLMFullResponseEndFrame(),
      new FunctionCallCancelFrame({ functionName: "slow", toolCallId: "c1", runLlm: true }),
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "It timed out." }),
      new LLMFullResponseEndFrame(),
    );
    expect(out.map(eventOf).filter((e) => e === "TASK_STATE_COMPLETED").length).toBe(1);
    const toolSpan = spansOf(out)[1];
    expect(toolSpan.name).toBe("execute_tool slow");
    expect(toolSpan.status.code).toBe(2);
    expect(traceContents(out).at(-1)).toBe("Checking. It timed out.");
  });

  test("test_a_keypad_entry_is_the_user_text_of_the_next_trace", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, userTurn("my account number"));
    await send(serializer, audio(), new TTSStoppedFrame());
    await serializer.deserialize(
      request("DTMF_INPUT_COMPLETE", { dtmfInputComplete: { inputString: "1234" } }),
    );
    const out = await send(serializer, audio(), ttsText("Thanks."), new TTSStoppedFrame());
    expect(traceContents(out)[0]).toBe("1234");
  });

  test("test_text_written_before_ready_is_not_reported_after_it", async () => {
    const [serializer] = await make(CHAT_INIT);
    await send(serializer, new LLMTextFrame({ text: "Too early." }), new LLMFullResponseEndFrame());
    await ready(serializer);
    const out = await send(
      serializer,
      new LLMTextFrame({ text: "Hello." }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)[1]).toBe("Hello.");
  });

  test("test_a_cancelled_tool_call_lets_the_deferred_response_end", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    let out = await send(
      serializer,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Checking." }),
      new FunctionCallsStartedFrame({ functionCalls: [call("slow", "c1")] }),
      new FunctionCallInProgressFrame({ functionName: "slow", toolCallId: "c1", arguments: {} }),
      new LLMFullResponseEndFrame(),
    );
    expect(out.map(eventOf)).not.toContain("TASK_STATE_COMPLETED");

    out = await send(
      serializer,
      new FunctionCallCancelFrame({ functionName: "slow", toolCallId: "c1" }),
    );
    expect(out.map(eventOf)).toEqual([
      "TEXT_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);

    const later = await send(
      serializer,
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: "Hi." }),
      new LLMFullResponseEndFrame(),
    );
    expect(eventOf(later.at(-1))).toBe("TASK_STATE_COMPLETED");
  });

  test("test_words_that_trail_the_end_of_the_speech_do_not_reach_the_next_trace", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const firstOut = await send(
      serializer,
      audio(),
      ttsText("Hello"),
      new TTSStoppedFrame(),
      ttsText("there."),
    );
    expect(traceContents(firstOut)[1]).toBe("Hello");

    const second = await send(serializer, audio(), ttsText("Bye."), new TTSStoppedFrame());
    expect(traceContents(second)[1]).toBe("Bye.");
  });
});

const DELEGATE_INIT: Any = {
  initSession: { interactionMode: "DELEGATE", subscribeToTracingEvents: true },
};

describe("TestDelegatedSession", () => {
  test("test_the_mode_is_read_from_init_session", async () => {
    const [delegated] = await make(DELEGATE_INIT);
    const [handedOff] = await make({ initSession: { interactionMode: "HANDOFF" } });
    const [unspecified] = await make(CHAT_INIT);

    expect(delegated.isDelegated && delegated.interactionMode === "DELEGATE").toBe(true);
    expect(!handedOff.isDelegated && handedOff.interactionMode === "HANDOFF").toBe(true);
    expect(unspecified.interactionMode).toBe("HANDOFF");
  });

  test("test_a_delegated_session_needs_no_ready_event", async () => {
    const [serializer] = await make(DELEGATE_INIT);
    expect(serializer.isReady).toBeTruthy();

    const out = await send(
      serializer,
      new LLMTextFrame({ text: "Approved." }),
      new LLMFullResponseEndFrame(),
    );

    expect(out.map(eventOf)).toEqual([
      "TEXT_RESPONSE_CHUNK",
      "TRACING_SPAN",
      "TASK_STATE_COMPLETED",
    ]);
    expect(traceContents(out).at(-1)).toBe("Approved.");
  });

  test("test_a_handoff_session_still_waits_for_ready", async () => {
    const [serializer] = await make({ initSession: { interactionMode: "HANDOFF" } });
    expect(serializer.isReady).toBeFalsy();
    expect(
      await send(serializer, new LLMTextFrame({ text: "Early." }), new LLMFullResponseEndFrame()),
    ).toEqual([]);
  });

  test("test_the_request_text_reaches_the_pipeline", async () => {
    const [serializer] = await make(DELEGATE_INIT);
    const frame = await first(serializer, request(null, null, { parts: [{ text: "12345" }] }));

    expect(frame).toBeInstanceOf(LLMMessagesAppendFrame);
    expect(frame.messages[0].content).toBe("12345");
  });

  test("test_finish_is_not_sent", async () => {
    const [serializer] = await make(DELEGATE_INIT);
    expect(await send(serializer, finishMessage("COMPLETE", "done"))).toEqual([]);
  });

  test("test_a_new_init_session_changes_the_mode", async () => {
    const [serializer] = await make(DELEGATE_INIT);
    await first(serializer, request("INIT_SESSION", { initSession: {} }));
    expect(!serializer.isDelegated && !serializer.isReady).toBe(true);
  });
});

describe("TestSessionAccessors", () => {
  test("test_init_details_are_exposed", async () => {
    const init = {
      initSession: {
        ...VOICE_INIT.initSession,
        contactContext: { channel: "VOICE" },
        history: [{ messageId: "h", role: "ROLE_USER", parts: [{ text: "hi" }] }],
      },
    };
    const [serializer] = await make(init);

    expect(serializer.instanceArn).toBe("arn:instance");
    expect(serializer.contactContext).toEqual({ channel: "VOICE" });
    expect(serializer.history[0].messageId).toBe("h");
  });
});

describe("TestInboundEdgeCases", () => {
  test("test_interruption_and_error_events_reach_their_handlers", async () => {
    const [serializer] = await make(VOICE_INIT);
    const seen: [string, string | number][] = [];

    serializer.eventHandler("on_interruption", async (_: unknown, interruption: Any) => {
      seen.push(["interruption", interruption.type]);
    });

    serializer.eventHandler("on_error", async (_: unknown, error: Any) => {
      seen.push(["error", error.error.errorCode]);
    });

    await first(
      serializer,
      request("INTERRUPTION", { interruption: { type: "DTMF_INPUT", reason: "keypress" } }),
    );
    await first(
      serializer,
      request("ERROR", { error: { errorCode: 408, errorCategory: "TIMEOUT" } }),
    );
    await sleep(0.05);

    expect([...seen].sort((a, b) => (a[0] < b[0] ? -1 : 1))).toEqual([
      ["error", 408],
      ["interruption", "DTMF_INPUT"],
    ]);
  });

  test("test_a_json_value_that_is_not_an_object_gets_a_parse_error", async () => {
    const [serializer] = await make(CHAT_INIT);
    const reply = JSON.parse(raw(await first(serializer, "[1, 2]")) as string);
    expect(reply.error.code).toBe(-32700);
  });

  test("test_a_json_rpc_error_from_connect_is_not_answered", async () => {
    const [serializer] = await make(CHAT_INIT);
    const error = JSON.stringify({ jsonrpc: "2.0", id: "1", error: { code: -1, message: "x" } });
    expect(await first(serializer, error)).toBeNull();
  });

  test("test_a_message_without_content_is_ignored", async () => {
    const [serializer] = await make(CHAT_INIT);
    expect(
      await first(serializer, request(null, null, { parts: [{ mediaType: "x" }] })),
    ).toBeNull();
  });

  test("test_empty_caller_audio_produces_no_frame", async () => {
    const [serializer] = await make(VOICE_INIT);
    const empty = request(null, null, { parts: [{ raw: "", mediaType: "audio/lpcm" }] });
    expect(await first(serializer, empty)).toBeNull();
  });

  test("test_take_raw_reply_ignores_other_frames", () => {
    expect(ConnectA2ASerializer.takeRawReply([])).toBeNull();
    expect(ConnectA2ASerializer.takeRawReply([new InterruptionFrame()])).toBeNull();
  });
});

describe("TestOutboundEdgeCases", () => {
  test("test_unrelated_transport_messages_produce_nothing", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(await send(serializer, new OutputTransportMessageFrame({ message: { x: 1 } }))).toEqual(
      [],
    );
    expect(await send(serializer, new OutputTransportMessageFrame({ message: "text" }))).toEqual(
      [],
    );
  });

  test("test_protocol_replies_pass_through_even_after_a_finish", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, finishMessage("COMPLETE", "done"));
    const reply = new OutputTransportMessageFrame({ message: { connect_a2a_raw: "{}" } });
    expect(await serializer.serialize(reply)).toEqual(["{}"]);
  });

  test("test_a_frame_that_becomes_several_messages_returns_them_in_order", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const payloads = await serializer.serialize(audio(20000));
    expect(Array.isArray(payloads)).toBe(true);
    expect(payloads.length).toBeGreaterThan(1);
  });

  test("test_silent_audio_after_a_resample_to_nothing_is_dropped", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    expect(
      await send(
        serializer,
        new OutputAudioRawFrame({ audio: new Uint8Array(0), sampleRate: 16000, numChannels: 1 }),
      ),
    ).toEqual([]);
  });

  test("test_other_frames_are_ignored", async () => {
    const [serializer] = await make(VOICE_INIT);
    expect(
      await send(
        serializer,
        new InputAudioRawFrame({
          audio: new Uint8Array([0, 0]),
          sampleRate: 16000,
          numChannels: 1,
        }),
      ),
    ).toEqual([]);
  });
});

describe("TestReviewFindings", () => {
  for (const size of [0, -2, 3]) {
    test(`test_the_audio_chunk_limit_must_be_a_positive_even_number[${size}]`, () => {
      expect(() => new ConnectA2ASerializer.InputParams({ maxAudioChunkBytes: size })).toThrow();
    });
  }

  test("test_a_split_audio_write_keeps_its_order", async () => {
    const [serializer] = await make(VOICE_INIT, { maxAudioChunkBytes: 4 });
    await ready(serializer);
    const samples = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const out = await send(
      serializer,
      new OutputAudioRawFrame({ audio: samples, sampleRate: 16000, numChannels: 1 }),
    );
    const chunks = out.map((r) => r.artifactUpdate);
    expect(chunks[0].append).toBe(false);
    expect(chunks.slice(1).every((chunk) => chunk.append)).toBe(true);
    const decoded = chunks.map((chunk) => b64d(chunk.artifact.parts[0].raw));
    expect(decoded.every((part) => part.length === 4)).toBe(true);
    expect(Buffer.concat(decoded).equals(Buffer.from(samples))).toBe(true);
  });

  test("test_sessions_do_not_share_negotiated_rates", async () => {
    const params = new ConnectA2ASerializer.InputParams();
    const firstSerializer = new ConnectA2ASerializer({ params });
    const second = new ConnectA2ASerializer({ params });
    await firstSerializer.deserialize(request("INIT_SESSION", VOICE_INIT));
    const other: Any = { initSession: { ...VOICE_INIT.initSession } };
    other.initSession.audioInputConfiguration = audioConfig(16000);
    await second.deserialize(request("INIT_SESSION", other));
    expect(firstSerializer.audioInSampleRate).toBe(8000);
    expect(second.audioInSampleRate).toBe(16000);
    expect(params.audioInSampleRate).toBeNull();
  });

  const resultKwargs: [string, Any][] = [
    ["result_kwargs0", { result: null }],
    [
      "result_kwargs1",
      { result: "ok", properties: new FunctionCallResultProperties({ runLlm: false }) },
    ],
  ];
  for (const [id, kwargs] of resultKwargs) {
    test(`test_a_chat_response_closes_when_the_tool_result_runs_no_inference[${id}]`, async () => {
      const [serializer] = await make(CHAT_INIT);
      await ready(serializer);
      const out = await send(
        serializer,
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Checking." }),
        new FunctionCallsStartedFrame({
          functionCalls: [
            new FunctionCallFromLLM({
              functionName: "lookup",
              toolCallId: "c1",
              arguments: {},
              context: null,
            }),
          ],
        }),
        new FunctionCallInProgressFrame({
          functionName: "lookup",
          toolCallId: "c1",
          arguments: {},
        }),
        new LLMFullResponseEndFrame(),
        new FunctionCallResultFrame({
          functionName: "lookup",
          toolCallId: "c1",
          arguments: {},
          ...kwargs,
        }),
      );
      expect(statuses(out)).toEqual(["TASK_STATE_COMPLETED"]);
    });
  }

  test("test_silence_after_a_tool_turn_has_no_transcript", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    await send(serializer, userTurn("order status?"));
    await send(
      serializer,
      new LLMTextFrame({ text: "Checking." }),
      ...toolFrames({ result: null }),
    );
    await send(serializer, new LLMFullResponseEndFrame());
    await first(
      serializer,
      request(null, null, { parts: [{ text: "<EMPTY_USER_INPUT>", mediaType: "text/plain" }] }),
    );
    const out = await send(
      serializer,
      new LLMTextFrame({ text: "Still there?" }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)[0]).toBe("(no transcript)");
  });

  test("test_a_late_barge_in_interrupts_audio_still_queued_for_playback", async () => {
    const clock = fakeClock(1000.0);
    try {
      const [serializer] = await make(VOICE_INIT);
      await ready(serializer);
      await send(serializer, audio(32000), new TTSStoppedFrame()); // 2 s of audio, sent at once
      clock.now += 1.5; // Past a fixed one-second window, before the audio has played.
      const out = await send(serializer, new InterruptionFrame());
      expect(out.map(eventOf)).toEqual(["INTERRUPTION"]);
      await send(serializer, audio(32000), new TTSStoppedFrame());
      clock.now += 2.5; // The audio has finished playing.
      expect(await send(serializer, new InterruptionFrame())).toEqual([]);
    } finally {
      clock.restore();
    }
  });

  test("test_a_malformed_request_is_answered_and_the_next_one_is_handled", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    const bad = '{"jsonrpc": "2.0", "id": 3, "method": "SendMessage", "params": [1]}';
    expect(errorReason(await serializer.deserialize(bad))).toBe("INVALID_PARAMS");
    const frame = await first(serializer, request(null, null, { parts: [{ text: "hi" }] }));
    expect(frame.messages[0].content).toBe("hi");
  });

  test("test_a_new_input_rate_after_reinitialization_converts_audio", async () => {
    const [serializer] = await make(VOICE_INIT, { sampleRate: 16000 });
    const samples = b64(new Uint8Array(320));
    const chunk = request(null, null, { parts: [{ raw: samples, mediaType: "audio/lpcm" }] });
    expect((await serializer.deserialize(chunk)).length).toBeGreaterThan(0);
    const other: Any = { initSession: { ...VOICE_INIT.initSession } };
    other.initSession.audioInputConfiguration = audioConfig(24000);
    await serializer.deserialize(request("INIT_SESSION", other));
    expect((await serializer.deserialize(chunk)).length).toBeGreaterThan(0);
  });

  test("test_a_reassembled_request_is_checked_like_a_direct_one", async () => {
    const [serializer] = await make(CHAT_INIT);
    const inner = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "GetTask", params: {} });
    const payload = Buffer.from(inner).toString("base64");
    const fragment = request("FRAGMENT", {
      fragment: { fragmentId: "f", partNumber: 0, totalParts: 1, payload },
    });
    expect(errorReason(await serializer.deserialize(fragment))).toBe("METHOD_NOT_FOUND");
    const broken = request("FRAGMENT", {
      fragment: { fragmentId: "g", partNumber: 0, totalParts: 1, payload: "***" },
    });
    expect(errorReason(await serializer.deserialize(broken))).toBe("PARSE_ERROR");
  });

  test("test_a_request_id_of_zero_is_echoed", async () => {
    const serializer = new ConnectA2ASerializer();
    const reply = await first(serializer, request("INIT_SESSION", CHAT_INIT, { rpcId: 0 }));
    expect(JSON.parse(raw(reply) as string).id).toBe(0);
  });

  test("test_malformed_audio_padding_is_answered_with_invalid_params", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const bad = request(null, null, { parts: [{ raw: "abc", mediaType: "audio/lpcm" }] });
    expect(errorReason(await serializer.deserialize(bad))).toBe("INVALID_PARAMS");
  });

  test("test_non_ascii_audio_is_answered_with_invalid_params_and_the_next_frame_works", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    const bad = request(null, null, { parts: [{ raw: "é", mediaType: "audio/lpcm" }] });
    expect(errorReason(await serializer.deserialize(bad))).toBe("INVALID_PARAMS");
    const samples = b64(new Uint8Array(320));
    const good = request(null, null, { parts: [{ raw: samples, mediaType: "audio/lpcm" }] });
    expect(await first(serializer, good)).toBeInstanceOf(InputAudioRawFrame);
  });

  test("test_a_withdrawn_eager_turn_is_not_reported_as_the_customer_input", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    await send(serializer, userTurn("speculative words"), new UserTurnResponseCancelFrame());
    const out = await send(
      serializer,
      new LLMTextFrame({ text: "Still there?" }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)[0]).toBe("(no transcript)");
  });

  test("test_an_eager_turn_written_after_its_cancel_is_not_reported", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    // The cancel overtakes the eager turn that waits in the output queue.
    const eager = new LLMContextUserTurnFrame({
      text: "speculative words",
      timestamp: "2026-01-01T00:00:00Z",
      speculation: true,
    });
    const cancel = new UserTurnResponseCancelFrame();
    await send(serializer, cancel, eager);
    let out = await send(
      serializer,
      new LLMTextFrame({ text: "Still there?" }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)[0]).toBe("(no transcript)");

    // A turn that follows the cancel is reported.
    const newer = new LLMContextUserTurnFrame({
      text: "real words",
      timestamp: "2026-01-01T00:00:00Z",
      speculation: true,
    });
    await send(serializer, newer);
    out = await send(
      serializer,
      new LLMTextFrame({ text: "Hello" }),
      new LLMFullResponseEndFrame(),
    );
    expect(traceContents(out)[0]).toBe("real words");
  });

  test("test_an_interrupted_response_trace_keeps_the_customer_input", async () => {
    const [serializer] = await make(VOICE_INIT);
    await ready(serializer);
    await send(serializer, userTurn("my bill"), audio());
    let out = await send(serializer, new InterruptionFrame());
    expect(traceContents(out)[0]).toBe("my bill");
    // The input belongs to the interrupted turn only.
    await send(serializer, audio());
    out = await send(serializer, new InterruptionFrame());
    expect(traceContents(out)[0]).toBe("(no transcript)");
  });

  test("test_a_chat_turn_of_tool_calls_without_text_gets_a_trace_and_status", async () => {
    const [serializer] = await make(CHAT_INIT);
    await ready(serializer);
    const out = await send(
      serializer,
      userTurn("hang up"),
      new LLMFullResponseStartFrame(),
      new FunctionCallsStartedFrame({ functionCalls: [call("end_call", "c1")] }),
      new FunctionCallInProgressFrame({
        functionName: "end_call",
        toolCallId: "c1",
        arguments: {},
      }),
      new LLMFullResponseEndFrame(),
      new FunctionCallResultFrame({
        functionName: "end_call",
        toolCallId: "c1",
        arguments: {},
        result: "ok",
        runLlm: false,
      }),
    );
    expect(out.map(eventOf)).toEqual(["TRACING_SPAN", "TASK_STATE_COMPLETED"]);
    expect(spansOf(out)[1].name).toBe("execute_tool end_call");
  });
});
