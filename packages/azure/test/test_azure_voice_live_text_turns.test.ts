// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_voice_live_text_turns.py

/**
 * Tests for text-injected user turns in AzureVoiceLiveLLMService.
 *
 * These tests push context frames to a service on a fake connection and assert
 * on the client events it sends. An audio turn reaches Voice Live as audio and
 * gets a response for it; a turn that only appears in the context has to be sent.
 */

import { expect, test } from "bun:test";

import { LLMContextFrame, UserStoppedSpeakingFrame } from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";

import * as events from "../src/voice_live/events.ts";
import {
  connected,
  responseCreated,
  responseDone,
  transcriptionCompleted,
  type VoiceLive,
  voiceLiveService,
} from "./azure_voice_live_helpers.ts";

/** A service that has had its first context and finished the response it asked for. */
async function _started(
  context: LLMContext,
  body: (live: VoiceLive) => Promise<void>,
  session: events.SessionProperties | null = null,
): Promise<void> {
  await connected(voiceLiveService(session), {}, async (live) => {
    await live.startConversation(context);
    await body(live);
  });
}

async function _push(live: VoiceLive, context: LLMContext): Promise<void> {
  await live.send(new LLMContextFrame({ context }));
}

async function _transcriptionCompleted(live: VoiceLive, transcript: string): Promise<void> {
  await live.socket.feed(transcriptionCompleted(transcript));
}

function _context(): LLMContext {
  return new LLMContext({ messages: [{ role: "developer", content: "Be brief." }] });
}

test("test_a_text_user_turn_is_sent_and_answered", async () => {
  // Nothing else carries the turn to the service when there is no audio.
  const context = _context();
  await _started(context, async (live) => {
    context.addMessage({ role: "user", content: "What is the capital of France?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["What is the capital of France?"]);
    expect(live.socket.kinds()).toContain("response.create");
  });
});

test("test_a_text_turn_during_a_response_is_answered_when_it_finishes", async () => {
  // Voice Live rejects a second response while one is running.
  const context = _context();
  await _started(context, async (live) => {
    await live.socket.feed(responseCreated());

    context.addMessage({ role: "user", content: "What is the capital of Japan?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["What is the capital of Japan?"]);
    expect(live.socket.kinds()).not.toContain("response.create");

    await live.socket.feed(responseDone());
    expect(live.socket.kinds()).toContain("response.create");
  });
});

test("test_a_server_vad_turn_is_not_sent_again", async () => {
  // Server VAD already has the audio and created its own response.
  const context = _context();
  await _started(context, async (live) => {
    // The service pushes the transcript; it lands in the context after.
    await _transcriptionCompleted(live, "What is the capital of France?");
    context.addMessage({ role: "user", content: "What is the capital of France?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual([]);
    expect(live.socket.kinds()).not.toContain("response.create");
  });
});

test("test_a_tool_result_landing_first_does_not_release_the_server_vad_turn", async () => {
  // The transcript is written after the response starts, so a tool result can land first.
  const context = _context();
  await _started(context, async (live) => {
    await _transcriptionCompleted(live, "What's the weather?");

    // The spoken turn's tool call completes before its transcript is written.
    context.addMessage({
      role: "assistant",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_current_weather", arguments: "{}" },
        },
      ],
    });
    context.addMessage({ role: "tool", tool_call_id: "call_1", content: '{"temp": 75}' });
    await _push(live, context);
    await live.socket.feed(responseCreated(), responseDone());

    live.socket.sent.length = 0;
    context.addMessage({ role: "user", content: "What's the weather?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual([]);
    expect(live.socket.kinds()).not.toContain("response.create");

    context.addMessage({ role: "user", content: "typed turn" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["typed turn"]);
  });
});

test("test_a_manual_turn_is_not_sent_again_when_its_transcript_lands", async () => {
  // A manual turn commits the caller's audio, so Voice Live already has the turn.
  const session = new events.SessionProperties({
    turnDetection: null,
    inputAudioTranscription: new events.InputAudioTranscription({ model: "azure-speech" }),
  });
  const context = _context();
  await _started(
    context,
    async (live) => {
      await live.send(new UserStoppedSpeakingFrame());
      await _transcriptionCompleted(live, "What is the capital of France?");
      await live.socket.feed(responseCreated(), responseDone());
      live.socket.sent.length = 0;

      context.addMessage({ role: "user", content: "What is the capital of France?" });
      await _push(live, context);

      expect(live.socket.userTexts()).toEqual([]);
      expect(live.socket.kinds()).not.toContain("response.create");
    },
    session,
  );
});

test("test_an_assistant_message_does_not_create_a_turn", async () => {
  const context = _context();
  await _started(context, async (live) => {
    context.addMessage({ role: "assistant", content: "Paris." });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual([]);
    expect(live.socket.kinds()).not.toContain("response.create");
  });
});

test("test_an_empty_repeat_transcription_does_not_release_the_claim", async () => {
  // Voice Live reports an empty transcript for an item again once the next audio commits.
  const context = _context();
  await _started(context, async (live) => {
    await _transcriptionCompleted(live, "What is the capital of France?");
    await _transcriptionCompleted(live, "");

    context.addMessage({ role: "user", content: "What is the capital of France?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual([]);
    expect(live.socket.kinds()).not.toContain("response.create");
  });
});

/** Replace a long history with a short one, in place or with a new context. */
function _shorten(context: LLMContext, replaceObject: boolean): LLMContext {
  const short = [{ role: "developer", content: "Be brief." }];
  if (replaceObject) {
    return new LLMContext({ messages: short });
  }
  context.setMessages(short);
  return context;
}

test.each([
  ["set-messages", false],
  ["new-context", true],
])("test_a_text_turn_after_the_context_shrinks_is_sent[%s]", async (_id, replaceObject) => {
  // New messages are counted from a shorter context's length, not the old one's.
  let context = _context();
  await _started(context, async (live) => {
    for (let i = 0; i < 5; i++) {
      context.addMessage({ role: "user", content: `Question ${i}` });
      context.addMessage({ role: "assistant", content: `Answer ${i}` });
    }
    await _push(live, context);

    context = _shorten(context, replaceObject);
    await _push(live, context);
    live.socket.sent.length = 0;

    context.addMessage({ role: "user", content: "What is the capital of Spain?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["What is the capital of Spain?"]);
    expect(live.socket.kinds()).toContain("response.create");
  });
});

test("test_a_transcript_awaited_across_a_shrink_does_not_swallow_a_text_turn", async () => {
  const context = _context();
  await _started(context, async (live) => {
    // The caller's transcript is pushed, but the context is replaced before it lands.
    await _transcriptionCompleted(live, "What is the capital of France?");
    context.setMessages([]);
    await _push(live, context);

    context.addMessage({ role: "user", content: "What is the capital of Spain?" });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["What is the capital of Spain?"]);
  });
});

test("test_list_content_is_flattened_to_text", async () => {
  const context = _context();
  await _started(context, async (live) => {
    context.addMessage({
      role: "user",
      content: [
        { type: "text", text: "What is" },
        { type: "text", text: "the time?" },
      ],
    });
    await _push(live, context);

    expect(live.socket.userTexts()).toEqual(["What is the time?"]);
  });
});
