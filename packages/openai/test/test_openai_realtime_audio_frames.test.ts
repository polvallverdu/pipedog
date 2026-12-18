// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_openai_realtime_audio_frames.py

/**
 * Tests for audio frame emission in OpenAIRealtimeLLMService.
 *
 * These tests run the service against a fake Realtime server that sends
 * scripted server events, and assert on the frames pushed downstream and the
 * truncation sent on an interruption. They cover single-item responses (the
 * common case) and multi-item responses (the `gpt-realtime-2` pattern), in
 * both overlapping and non-overlapping orderings of
 * `response.output_audio.done` events.
 */

import { expect, test } from "bun:test";
import {
  type Frame,
  InterruptionFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import { SleepFrame } from "@pipedog/core/tests/utils";
import { bytesToBase64 } from "@pipedog/core/utils/base64";

import { OpenAIRealtimeLLMService } from "../src/realtime/llm.ts";
import { FakeRealtimeServer, runRealtime, ServerEventFrame } from "./openai_realtime_helpers.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** Build a `response.output_audio.delta` event dict. */
function _audioDelta(options: {
  responseId: string;
  itemId: string;
  outputIndex: number;
  content_index?: number;
  audioBytes?: Uint8Array;
}): Record<string, unknown> {
  const audioBytes = options.audioBytes ?? new Uint8Array(480);
  return {
    type: "response.output_audio.delta",
    event_id: `evt_delta_${options.itemId}_${audioBytes.length}`,
    response_id: options.responseId,
    item_id: options.itemId,
    output_index: options.outputIndex,
    content_index: options.content_index ?? 0,
    delta: bytesToBase64(audioBytes),
  };
}

/** Build a `response.output_audio.done` event dict. */
function _audioDone(options: {
  responseId: string;
  itemId: string;
  outputIndex: number;
  content_index?: number;
}): Record<string, unknown> {
  return {
    type: "response.output_audio.done",
    event_id: `evt_done_${options.itemId}`,
    response_id: options.responseId,
    item_id: options.itemId,
    output_index: options.outputIndex,
    content_index: options.content_index ?? 0,
  };
}

/** Build a `response.done` event dict with minimal valid usage stats. */
function _responseDone(options: { responseId: string }): Record<string, unknown> {
  return {
    type: "response.done",
    event_id: `evt_response_done_${options.responseId}`,
    response: {
      id: options.responseId,
      object: "realtime.response",
      status: "completed",
      status_details: null,
      output: [],
      usage: {
        total_tokens: 10,
        input_tokens: 5,
        output_tokens: 5,
        input_token_details: {
          cached_tokens: 0,
          text_tokens: 5,
          audio_tokens: 0,
        },
        output_token_details: {
          text_tokens: 5,
          audio_tokens: 0,
        },
      },
    },
  };
}

/**
 * Have the server send scripted events, then interrupt the bot.
 *
 * The interruption truncates the audio item the service is tracking.
 * Returns the frames the service pushed downstream and the server.
 */
async function _drive(scripted: Record<string, unknown>[]): Promise<[Frame[], FakeRealtimeServer]> {
  const frames: Frame[] = scripted.map((event) => new ServerEventFrame(event as any));
  frames.push(
    new SleepFrame({ sleep: 0.1 }),
    new InterruptionFrame(),
    new SleepFrame({ sleep: 0.05 }),
  );
  const server = new FakeRealtimeServer();
  const [down] = await runRealtime(
    new OpenAIRealtimeLLMService({ apiKey: "test-key" }),
    server,
    frames,
  );
  return [down, server];
}

function _ofTypes(
  frames: Frame[],
  ...types: Array<abstract new (...args: any[]) => Frame>
): Frame[] {
  return frames.filter((f) => types.some((t) => f instanceof t));
}

function _truncates(server: FakeRealtimeServer): Record<string, any>[] {
  return server.events("conversation.item.truncate") as Record<string, any>[];
}

// ---------------------------------------------------------------------------
// Single-item happy path
// ---------------------------------------------------------------------------

test("test_single_item_response_unchanged", async () => {
  // A 1-item response emits exactly one Started/Stopped pair around audio.
  const responseId = "resp_single";
  const itemA = "item_A";

  const scripted = [
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDone({ responseId, itemId: itemA, outputIndex: 0 }),
    _responseDone({ responseId }),
  ];
  const [frames, server] = await _drive(scripted);

  const started = _ofTypes(frames, TTSStartedFrame);
  const stopped = _ofTypes(frames, TTSStoppedFrame);
  const audio = _ofTypes(frames, TTSAudioRawFrame);

  expect(started.length).toBe(1); // single-item should push exactly one TTSStartedFrame
  expect(stopped.length).toBe(1); // single-item should push exactly one TTSStoppedFrame
  expect(audio.length).toBe(2); // should push one TTSAudioRawFrame per delta

  // Started precedes all audio; Stopped follows all audio.
  const startedIdx = frames.indexOf(started[0]!);
  const stoppedIdx = frames.indexOf(stopped[0]!);
  expect(audio.every((f) => startedIdx < frames.indexOf(f) && frames.indexOf(f) < stoppedIdx)).toBe(
    true,
  );

  // Tracking points at the single item.
  expect(_truncates(server).map((t) => t.item_id)).toEqual([itemA]);
});

// ---------------------------------------------------------------------------
// Single-item interrupt
// ---------------------------------------------------------------------------

test("test_interrupt_during_single_item_truncates_against_that_item", async () => {
  // Interrupting mid-stream sends a truncate event for the active item.
  const responseId = "resp_single_interrupt";
  const itemA = "item_A";

  // Interrupt mid-stream (before audio.done / response.done).
  const scripted = [
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
  ];
  const [, server] = await _drive(scripted);

  const truncates = _truncates(server);
  expect(truncates.length).toBe(1); // interrupt should send exactly one truncate event
  expect(truncates[0]!.item_id).toBe(itemA);
  expect(truncates[0]!.content_index).toBe(0);
  expect(truncates[0]!.audio_end_ms).toBeGreaterThanOrEqual(0);
});

// ---------------------------------------------------------------------------
// Multi-item: overlapping audio.done (matches gpt-realtime-2 reproductions)
// ---------------------------------------------------------------------------

test("test_multi_item_response_overlapping_emits_single_tts_turn", async () => {
  // Both audio.done events arrive after item B has started: one TTS pair.
  const responseId = "resp_multi_overlap";
  const itemA = "item_A";
  const itemB = "item_B";

  const scripted = [
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    // item B begins before item A's audio.done arrives
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
    _audioDone({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDone({ responseId, itemId: itemB, outputIndex: 1 }),
    _responseDone({ responseId }),
  ];
  const [frames, server] = await _drive(scripted);

  const started = _ofTypes(frames, TTSStartedFrame);
  const stopped = _ofTypes(frames, TTSStoppedFrame);
  const audio = _ofTypes(frames, TTSAudioRawFrame);

  expect(started.length).toBe(1); // multi-item turn should emit exactly one TTSStartedFrame
  expect(stopped.length).toBe(1); // multi-item turn should emit exactly one TTSStoppedFrame
  expect(audio.length).toBe(4); // all four audio deltas should be forwarded in order

  // Stopped is pushed on response.done, after both audio.done events.
  const lastAudioIdx = Math.max(
    ...frames.flatMap((f, i) => (f instanceof TTSAudioRawFrame ? [i] : [])),
  );
  const stoppedIdx = frames.indexOf(stopped[0]!);
  // TTSStoppedFrame should be pushed at response.done, after all audio frames
  expect(stoppedIdx).toBeGreaterThan(lastAudioIdx);

  // All audio frames fall strictly between the bracketing pair.
  const startedIdx = frames.indexOf(started[0]!);
  expect(audio.every((f) => startedIdx < frames.indexOf(f) && frames.indexOf(f) < stoppedIdx)).toBe(
    true,
  );

  // Last-item-wins truncation tracking.
  expect(_truncates(server).map((t) => t.item_id)).toEqual([itemB]);
});

// ---------------------------------------------------------------------------
// Multi-item: non-overlapping audio.done (theoretical future-proofing)
// ---------------------------------------------------------------------------

test("test_multi_item_response_non_overlapping_emits_single_tts_turn", async () => {
  // audio.done A arrives before item B begins: still one TTS pair.
  const responseId = "resp_multi_seq";
  const itemA = "item_A";
  const itemB = "item_B";

  const scripted = [
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDone({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
    _audioDone({ responseId, itemId: itemB, outputIndex: 1 }),
    _responseDone({ responseId }),
  ];
  const [frames, server] = await _drive(scripted);

  const started = _ofTypes(frames, TTSStartedFrame);
  const stopped = _ofTypes(frames, TTSStoppedFrame);
  const audio = _ofTypes(frames, TTSAudioRawFrame);

  expect(started.length).toBe(1); // even with non-overlapping done events, only one Started
  expect(stopped.length).toBe(1); // even with non-overlapping done events, only one Stopped
  expect(audio.length).toBe(4);

  const startedIdx = frames.indexOf(started[0]!);
  const stoppedIdx = frames.indexOf(stopped[0]!);
  expect(audio.every((f) => startedIdx < frames.indexOf(f) && frames.indexOf(f) < stoppedIdx)).toBe(
    true,
  );

  expect(_truncates(server).map((t) => t.item_id)).toEqual([itemB]);
});

// ---------------------------------------------------------------------------
// Multi-item interrupt: truncates against the active (latest) item
// ---------------------------------------------------------------------------

test("test_interrupt_during_second_item_truncates_against_second_item", async () => {
  // Interrupt during item B's audio sends truncate for item B (last-item-wins).
  const responseId = "resp_multi_interrupt";
  const itemA = "item_A";
  const itemB = "item_B";

  const scripted = [
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemA, outputIndex: 0 }),
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
    _audioDelta({ responseId, itemId: itemB, outputIndex: 1 }),
  ];
  const [, server] = await _drive(scripted);

  const truncates = _truncates(server);
  expect(truncates.length).toBe(1);
  expect(truncates[0]!.item_id).toBe(itemB); // must truncate the active (latest) item
  expect(truncates[0]!.content_index).toBe(0);
});
