// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_jambonz_serializer.py

/** Tests for JambonzFrameSerializer wire format. */

import { beforeEach, describe, expect, test } from "bun:test";

import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CancelFrame,
  EndFrame,
  type Frame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  TTSStartedFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import {
  JambonzFrameSerializer,
  JambonzFrameSerializerInputParams,
  type JambonzFrameSerializerInputParamsOptions,
} from "../src/jambonz.ts";

/**
 * Build a setup configuration for a processor used outside a pipeline.
 *
 * Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`.
 */
function frameProcessorSetup(
  taskManager: BaseTaskManager | null = null,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager: taskManager as BaseTaskManager,
  });
}

// The preamble jambonz sends before any audio, with identifiers anonymized.
const PREAMBLE = JSON.stringify({
  sampleRate: 16000,
  mixType: "mono",
  callSid: "3e5d869a-0000-0000-0000-000000000000",
  direction: "inbound",
  from: "alice",
  to: "1234",
  callId: "94682bcc-0000-0000-0000-000000000000",
  sipStatus: 200,
  sipReason: "OK",
  callStatus: "in-progress",
  accountSid: "00000000-0000-0000-0000-000000000000",
  traceId: "00000000000000000000000000000000",
});

const JAMBONZ_RATE = 16000;
const PIPELINE_RATE = 24000; // deliberately different, so resampling has to happen
const FRAME_BYTES = 640; // 20 ms of 16-bit mono at 16 kHz, the size jambonz sends

// The stream resampler buffers and flushes in bursts rather than returning one
// chunk per chunk, so these tests drive a run of frames and assert on the total.
const PUMP = 20;

function audio(numBytes: number): Uint8Array {
  const out = new Uint8Array(Math.floor(numBytes / 2) * 2);
  for (let i = 0; i < out.length; i += 2) {
    out[i] = 1;
    out[i + 1] = 2;
  }
  return out;
}

/** The preamble with fields replaced, for the cases jambonz can negotiate. */
function preambleWith(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(PREAMBLE), ...overrides });
}

function silenceBytes(n: number): Uint8Array {
  return new Uint8Array(n * 2);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function totalLength(chunks: Array<string | Uint8Array>): number {
  return chunks.reduce((n, c) => n + c.length, 0);
}

async function pumpIn(serializer: JambonzFrameSerializer): Promise<Frame[]> {
  const frames: Frame[] = [];
  for (let i = 0; i < PUMP; i++) frames.push(...(await serializer.deserialize(audio(FRAME_BYTES))));
  return frames;
}

async function pumpOut(
  serializer: JambonzFrameSerializer,
  frame: OutputAudioRawFrame,
  times: number,
): Promise<Array<string | Uint8Array>> {
  const out: Array<string | Uint8Array> = [];
  for (let i = 0; i < times; i++) out.push(...(await serializer.serialize(frame)));
  return out;
}

function makeSerializer(
  params: JambonzFrameSerializerInputParamsOptions | null = null,
): JambonzFrameSerializer {
  return params === null
    ? new JambonzFrameSerializer()
    : new JambonzFrameSerializer({ params: new JambonzFrameSerializerInputParams(params) });
}

async function setupSerializer(
  serializer: JambonzFrameSerializer,
  preamble: string | null = PREAMBLE,
): Promise<JambonzFrameSerializer> {
  await serializer.setup(frameProcessorSetup(null, { audioInSampleRate: PIPELINE_RATE }));
  if (preamble !== null) await serializer.deserialize(preamble);
  return serializer;
}

function parse(sent: string | Uint8Array | undefined): unknown {
  return JSON.parse(sent as string);
}

function botAudio(): OutputAudioRawFrame {
  // 960 bytes is 20 ms at the pipeline rate.
  return new OutputAudioRawFrame({
    audio: audio(960),
    sampleRate: PIPELINE_RATE,
    numChannels: 1,
  });
}

describe("TestJambonzDisconnect", () => {
  // Ending the pipeline should end the call.
  async function serializerWith(params: JambonzFrameSerializerInputParamsOptions = {}) {
    return setupSerializer(makeSerializer(params));
  }

  test("test_the_pipeline_ending_ends_the_call", async () => {
    for (const frame of [new EndFrame(), new CancelFrame()]) {
      const serializer = await serializerWith();
      const sent = await serializer.serialize(frame);
      expect(sent).toHaveLength(1);
      expect(parse(sent[0])).toEqual({ type: "disconnect" });
    }
  });

  test("test_disconnect_is_sent_once", async () => {
    // Both frames can arrive on one shutdown, and the second would be
    // written to a socket jambonz has already closed.
    const serializer = await serializerWith();

    expect(await serializer.serialize(new EndFrame())).toHaveLength(1);
    expect(await serializer.serialize(new CancelFrame())).toEqual([]);
    expect(await serializer.serialize(new EndFrame())).toEqual([]);
  });

  test("test_disconnect_can_be_turned_off", async () => {
    // For an application that ends the verb itself, or wants the call to
    // outlive the pipeline.
    const serializer = await serializerWith({ disconnectOnEnd: false });

    expect(await serializer.serialize(new EndFrame())).toEqual([]);
    expect(await serializer.serialize(new CancelFrame())).toEqual([]);
  });
});

describe("TestJambonzTextFrames", () => {
  // The socket is not binary-only after the preamble.
  let serializer: JambonzFrameSerializer;
  let callSid: string | null;
  let traceId: string | null;

  beforeEach(async () => {
    serializer = await setupSerializer(new JambonzFrameSerializer());
    callSid = serializer.callSid;
    traceId = serializer.traceId;
  });

  function assertCallSurvived() {
    expect(serializer.callSid).toEqual(callSid);
    expect(serializer.traceId).toEqual(traceId);
    expect(serializer.audioInSampleRate).toEqual(JAMBONZ_RATE);
  }

  test("test_a_dtmf_digit_becomes_a_frame_and_keeps_the_call", async () => {
    const frames = await serializer.deserialize(
      JSON.stringify({ event: "dtmf", dtmf: "5", duration: "1600" }),
    );

    expect(frames).toHaveLength(1);
    const frame = frames[0];
    expect(frame).toBeInstanceOf(InputDTMFFrame);
    expect((frame as InputDTMFFrame).button).toEqual(KeypadEntry.FIVE);
    assertCallSurvived();
  });

  test("test_every_keypad_entry_is_recognised", async () => {
    for (const digit of "0123456789*#") {
      const frames = await serializer.deserialize(JSON.stringify({ event: "dtmf", dtmf: digit }));
      expect(frames).toHaveLength(1);
      expect(frames[0]).toBeInstanceOf(InputDTMFFrame);
      expect((frames[0] as InputDTMFFrame).button).toEqual(digit as KeypadEntry);
    }
  });

  test("test_a_digit_that_is_not_on_a_keypad_is_ignored", async () => {
    // Dropping it beats raising inside the transport's read loop.
    expect(await serializer.deserialize(JSON.stringify({ event: "dtmf", dtmf: "A" }))).toEqual([]);
    assertCallSurvived();
  });

  test("test_mark_and_play_done_replies_are_ignored", async () => {
    for (const event of [
      { type: "mark", data: { name: "my-mark-1", event: "playout" } },
      { type: "mark", data: { name: "my-mark-1", event: "cleared" } },
      { type: "playDone" },
    ]) {
      expect(await serializer.deserialize(JSON.stringify(event))).toEqual([]);
      assertCallSurvived();
    }
  });

  test("test_only_the_first_text_frame_is_the_preamble", async () => {
    // A second preamble-shaped frame is an event, not a renegotiation.
    await serializer.deserialize(
      preambleWith({ sampleRate: 8000, callSid: "other", traceId: "other" }),
    );

    assertCallSurvived();
  });

  test("test_an_undecodable_event_is_ignored", async () => {
    expect(await serializer.deserialize("not json")).toEqual([]);
    assertCallSurvived();
  });

  test("test_audio_still_arrives_after_an_event", async () => {
    // The regression that mattered: a digit left the rate unusable, so
    // every audio frame after it was dropped.
    await serializer.deserialize(JSON.stringify({ event: "dtmf", dtmf: "1" }));

    const frames = await pumpIn(serializer);
    expect(frames.length).toBeGreaterThan(0);
  });
});

describe("TestJambonzMixType", () => {
  // Only mono is interpretable; the other two layouts carry two channels.
  async function serializerFor(mixType: string) {
    return setupSerializer(new JambonzFrameSerializer(), preambleWith({ mixType }));
  }

  test("test_a_mono_call_is_interpreted", async () => {
    const serializer = await serializerFor("mono");
    expect(serializer.mixType).toEqual("mono");

    const frames = await pumpIn(serializer);
    expect(frames.length).toBeGreaterThan(0);
  });

  test("test_stereo_is_dropped_rather_than_misread", async () => {
    // Two interleaved channels read as mono play at double speed with the
    // channels alternating, which is worse than no audio at all.
    const serializer = await serializerFor("stereo");
    expect(serializer.mixType).toEqual("stereo");

    expect(await pumpIn(serializer)).toEqual([]);
  });

  test("test_mixed_is_dropped_even_though_it_would_decode", async () => {
    // `mixed` is a single channel, so it would be interpreted correctly.
    // It is refused because it is both legs summed, so the bot would be fed
    // its own audio -- a different reason from stereo, and the one that is
    // easy to get wrong.
    const serializer = await serializerFor("mixed");
    expect(serializer.mixType).toEqual("mixed");

    expect(await pumpIn(serializer)).toEqual([]);
  });
});

describe("TestJambonzDeserialize", () => {
  let serializer: JambonzFrameSerializer;

  beforeEach(async () => {
    serializer = await setupSerializer(new JambonzFrameSerializer());
  });

  test("test_sample_rate_is_read_from_the_preamble", () => {
    expect(serializer.audioInSampleRate).toEqual(JAMBONZ_RATE);
  });

  test("test_call_identifiers_are_kept", () => {
    expect(serializer.callSid).toEqual("3e5d869a-0000-0000-0000-000000000000");
    expect(serializer.traceId).toEqual("00000000000000000000000000000000");
  });

  test("test_audio_becomes_input_frames_at_the_pipeline_rate", async () => {
    const received = await pumpIn(serializer);

    expect(received.length).toBeGreaterThan(0);
    for (const frame of received) {
      expect(frame).toBeInstanceOf(InputAudioRawFrame);
      expect((frame as InputAudioRawFrame).sampleRate).toEqual(PIPELINE_RATE);
      expect((frame as InputAudioRawFrame).numChannels).toEqual(1);
    }

    const ideal = Math.floor((PUMP * FRAME_BYTES * PIPELINE_RATE) / JAMBONZ_RATE);
    const got = received.reduce((n, f) => n + (f as InputAudioRawFrame).audio.length, 0);
    expect(got).toBeGreaterThanOrEqual(0.7 * ideal);
    expect(got).toBeLessThanOrEqual(1.05 * ideal);
  });

  test("test_an_undecodable_text_frame_is_ignored", async () => {
    expect(await serializer.deserialize("not json")).toEqual([]);
    expect(serializer.audioInSampleRate).toEqual(JAMBONZ_RATE);
  });
});

describe("TestJambonzPreambleHandling", () => {
  test("test_a_narrowband_call_is_followed", async () => {
    // 8 kHz is valid for narrowband SIP and must need no configuration.
    const serializer = await setupSerializer(
      new JambonzFrameSerializer(),
      JSON.stringify({ ...JSON.parse(PREAMBLE), sampleRate: 8000 }),
    );

    expect(serializer.audioInSampleRate).toEqual(8000);
  });

  test("test_audio_before_the_preamble_is_dropped", async () => {
    const serializer = await setupSerializer(new JambonzFrameSerializer(), null);

    expect(await serializer.deserialize(audio(FRAME_BYTES))).toEqual([]);
  });

  test("test_a_configured_rate_is_not_overridden_by_the_preamble", async () => {
    const serializer = await setupSerializer(makeSerializer({ audioInSampleRate: 8000 }));

    expect(serializer.audioInSampleRate).toEqual(8000);
  });

  test("test_a_text_frame_that_is_not_an_object_is_ignored", async () => {
    const serializer = await setupSerializer(new JambonzFrameSerializer(), null);

    expect(await serializer.deserialize("[1, 2, 3]")).toEqual([]);
    expect(serializer.audioInSampleRate).toBeNull();
  });

  test("test_the_whole_preamble_is_available", async () => {
    const serializer = await setupSerializer(new JambonzFrameSerializer());

    expect(serializer.callMeta.sipReason).toEqual("OK");
    // A copy, so a caller cannot edit the serializer's own record of the call.
    serializer.callMeta.sipReason = "edited";
    expect(serializer.callMeta.sipReason).toEqual("OK");
  });

  test("test_outgoing_audio_before_the_preamble_is_dropped", async () => {
    const serializer = await setupSerializer(new JambonzFrameSerializer(), null);

    const frame = new OutputAudioRawFrame({
      audio: audio(960),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    expect(await serializer.serialize(frame)).toEqual([]);
  });
});

describe("TestJambonzSerializeWireFormat", () => {
  let serializer: JambonzFrameSerializer;

  beforeEach(async () => {
    serializer = await setupSerializer(new JambonzFrameSerializer());
  });

  test("test_audio_is_sent_as_raw_bytes", async () => {
    const written = await pumpOut(serializer, botAudio(), PUMP);

    expect(written.length).toBeGreaterThan(0);
    for (const chunk of written) {
      expect(chunk).toBeInstanceOf(Uint8Array);
    }

    const ideal = Math.floor((PUMP * 960 * JAMBONZ_RATE) / PIPELINE_RATE);
    const got = totalLength(written);
    expect(got).toBeGreaterThanOrEqual(0.7 * ideal);
    expect(got).toBeLessThanOrEqual(1.05 * ideal);
  });

  test("test_interruption_becomes_kill_audio", async () => {
    const messages = await serializer.serialize(new InterruptionFrame());
    expect(messages).toHaveLength(1);
    expect(parse(messages[0])).toEqual({ type: "killAudio" });
  });

  test("test_transport_messages_are_forwarded_as_json", async () => {
    const frame = new OutputTransportMessageFrame({ message: { type: "custom", value: 1 } });

    const messages = await serializer.serialize(frame);
    expect(messages).toHaveLength(1);
    expect(parse(messages[0])).toEqual({ type: "custom", value: 1 });
  });

  test("test_rtvi_messages_are_not_forwarded", async () => {
    // RTVI is a browser protocol; jambonz would read it as a command.
    const frame = new OutputTransportMessageFrame({
      message: { label: "rtvi-ai", type: "bot-ready" },
    });

    expect(await serializer.serialize(frame)).toEqual([]);
  });

  test("test_an_unhandled_frame_produces_nothing", async () => {
    expect(await serializer.serialize(new TTSStartedFrame())).toEqual([]);
  });

  test("test_audio_keeps_flowing_after_kill_audio", async () => {
    // jambonz reads the socket on one loop, so frames sent after killAudio
    // are queued rather than racing the flush, and Pipecat's transport drops
    // its own queued output on an interruption. Withholding audio here would
    // add latency to every barge-in recovery for no reason.
    await serializer.serialize(new InterruptionFrame());

    const after = await pumpOut(serializer, botAudio(), PUMP);
    expect(after.length).toBeGreaterThan(0);
  });
});

describe("TestJambonzOutputBetweenUtterances", () => {
  // The end of one bot utterance must not play at the start of the next.
  const CHUNK = 480; // 20 ms at the pipeline rate

  function tone(): Uint8Array {
    const out = new Uint8Array(CHUNK * 2);
    const view = new DataView(out.buffer);
    for (let n = 0; n < CHUNK; n++) {
      view.setInt16(
        n * 2,
        Math.trunc(8000 * Math.sin((2 * Math.PI * 440 * n) / PIPELINE_RATE)),
        true,
      );
    }
    return out;
  }

  function maxAbs(written: Uint8Array): number {
    const view = new DataView(written.buffer, written.byteOffset, written.byteLength);
    let max = 0;
    for (let i = 0; i + 1 < written.length; i += 2) {
      max = Math.max(max, Math.abs(view.getInt16(i, true)));
    }
    return max;
  }

  async function drainSilence(serializer: JambonzFrameSerializer, silence: OutputAudioRawFrame) {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < PUMP; i++) {
      for (const c of await serializer.serialize(silence)) chunks.push(c as Uint8Array);
    }
    return concat(chunks);
  }

  test("test_previous_utterance_does_not_leak_into_the_next", async () => {
    const serializer = await setupSerializer(new JambonzFrameSerializer());

    const toneFrame = new OutputAudioRawFrame({
      audio: tone(),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    for (let i = 0; i < PUMP; i++) await serializer.serialize(toneFrame);
    const silence = new OutputAudioRawFrame({
      audio: silenceBytes(CHUNK),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    // The silence the output transport ends an utterance with.
    await serializer.serialize(silence);

    const written = await drainSilence(serializer, silence);

    expect(written.length).toBeGreaterThan(0);
    expect(maxAbs(written)).toBeLessThan(100);
  });

  test("test_an_interruption_discards_the_cut_off_speech", async () => {
    // No pause is needed: the next reply can start right after killAudio.
    const serializer = await setupSerializer(new JambonzFrameSerializer());

    const toneFrame = new OutputAudioRawFrame({
      audio: tone(),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    for (let i = 0; i < PUMP; i++) await serializer.serialize(toneFrame);

    await serializer.serialize(new InterruptionFrame());

    const silence = new OutputAudioRawFrame({
      audio: silenceBytes(CHUNK),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    const written = await drainSilence(serializer, silence);

    expect(written.length).toBeGreaterThan(0);
    expect(maxAbs(written)).toBeLessThan(100);
  });
});

describe("TestJambonzReturnRate", () => {
  // jambonz reads the bot's audio at `bidirectionalAudio.sampleRate`, which
  // the preamble doesn't state, so it's the preamble's rate unless configured.
  const CHUNKS = PUMP * 3;

  async function sentSamples(
    params: JambonzFrameSerializerInputParamsOptions = {},
  ): Promise<[JambonzFrameSerializer, number]> {
    const serializer = await setupSerializer(makeSerializer(params));
    const frame = new OutputAudioRawFrame({
      audio: audio(960),
      sampleRate: PIPELINE_RATE,
      numChannels: 1,
    });
    const sent = await pumpOut(serializer, frame, CHUNKS);
    return [serializer, Math.floor(totalLength(sent) / 2)];
  }

  test("test_audio_goes_out_at_the_preamble_rate_by_default", async () => {
    const [serializer, samples] = await sentSamples();

    expect(serializer.audioOutSampleRate).toEqual(JAMBONZ_RATE);
    const ideal = Math.floor((CHUNKS * 480 * JAMBONZ_RATE) / PIPELINE_RATE);
    expect(samples).toBeGreaterThanOrEqual(0.7 * ideal);
    expect(samples).toBeLessThanOrEqual(1.05 * ideal);
  });

  test("test_a_configured_return_rate_is_used", async () => {
    const [serializer, samples] = await sentSamples({ audioOutSampleRate: 8000 });

    expect(serializer.audioOutSampleRate).toEqual(8000);
    const ideal = Math.floor((CHUNKS * 480 * 8000) / PIPELINE_RATE);
    expect(samples).toBeGreaterThanOrEqual(0.7 * ideal);
    expect(samples).toBeLessThanOrEqual(1.05 * ideal);
  });
});
