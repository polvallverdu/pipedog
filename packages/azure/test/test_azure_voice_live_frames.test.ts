// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_voice_live_frames.py

/**
 * Tests for frame emission in AzureVoiceLiveLLMService.
 *
 * These tests feed scripted Voice Live server events through a fake connection
 * and assert on the frames the service pushes and the client events it sends,
 * using the event names and payload shapes the live service sends.
 */

import { expect, spyOn, test } from "bun:test";

import { VADParams } from "@pipedog/core/audio/vad/vad_analyzer";
import {
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  ProposedUserStartedSpeakingFrame,
  ProposedUserStoppedSpeakingFrame,
  SpeechControlParamsFrame,
  TranscriptionFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { base64ToBytes } from "@pipedog/core/utils/base64";

import * as events from "../src/voice_live/events.ts";
import {
  assistantItemAdded,
  audioDelta,
  audioDone,
  connected,
  ITEM_ID,
  RESPONSE_ID,
  responseCreated,
  responseDone,
  type VoiceLive,
  voiceLiveService,
} from "./azure_voice_live_helpers.ts";

type Dict = Record<string, any>;

function _manualSession(): events.SessionProperties {
  return new events.SessionProperties({ turnDetection: null });
}

function _transcriptDelta(delta: string): Dict {
  return {
    type: "response.audio_transcript.delta",
    event_id: "ev_transcript",
    response_id: RESPONSE_ID,
    item_id: ITEM_ID,
    output_index: 0,
    content_index: 0,
    delta,
  };
}

function _inputTranscriptionDelta(delta: string): Dict {
  return {
    type: "conversation.item.input_audio_transcription.delta",
    event_id: "ev_input_delta",
    item_id: "item_u",
    content_index: 0,
    delta,
  };
}

function _toolResult(context: LLMContext, callId = "call_1"): LLMContextFrame {
  context.addMessage({ role: "tool", tool_call_id: callId, content: "{}" });
  return new LLMContextFrame({ context });
}

function _context(): LLMContext {
  return new LLMContext({ messages: [{ role: "user", content: "hi" }] });
}

test("test_audio_deltas_are_bracketed_by_tts_frames", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(audioDelta(), audioDelta(), audioDone(), responseDone());

    const started = live.ofTypes(TTSStartedFrame);
    const stopped = live.ofTypes(TTSStoppedFrame);
    const audio = live.ofTypes(TTSAudioRawFrame);

    expect(started).toHaveLength(1);
    expect(stopped).toHaveLength(1);
    expect(audio).toHaveLength(2);

    const startedIdx = live.frames.indexOf(started[0]!);
    const stoppedIdx = live.frames.indexOf(stopped[0]!);
    expect(
      audio.every(
        (f) => startedIdx < live.frames.indexOf(f) && live.frames.indexOf(f) < stoppedIdx,
      ),
    ).toBe(true);
  });
});

test("test_a_second_audio_item_stays_in_the_open_tts_turn", async () => {
  // A new item that starts before the previous one reports done opens no second turn.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      audioDelta(),
      audioDelta(undefined, { itemId: "msg_2" }),
      audioDone("msg_2"),
      responseDone(),
    );

    expect(live.ofTypes(TTSStartedFrame)).toHaveLength(1);
    expect(live.ofTypes(TTSStoppedFrame)).toHaveLength(1);

    // An interruption truncates the newest item.
    await live.send(new InterruptionFrame());
    const truncates = live.socket.ofType("conversation.item.truncate");
    expect(truncates).toHaveLength(1);
    expect(truncates[0]!.item_id).toBe("msg_2");
  });
});

test("test_audio_items_in_one_response_share_one_tts_turn", async () => {
  // An item that starts after the previous one reports done opens no second turn.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      audioDelta(),
      audioDone(),
      audioDelta(undefined, { itemId: "msg_2" }),
      audioDone("msg_2"),
      responseDone(),
    );

    expect(live.ofTypes(TTSStartedFrame, TTSStoppedFrame).map((f) => f.constructor)).toEqual([
      TTSStartedFrame,
      TTSStoppedFrame,
    ]);
    const stoppedIdx = live.frames.indexOf(live.ofTypes(TTSStoppedFrame)[0]!);
    expect(live.ofTypes(TTSAudioRawFrame).every((f) => live.frames.indexOf(f) < stoppedIdx)).toBe(
      true,
    );
  });
});

test("test_audio_frames_carry_the_configured_output_rate", async () => {
  await connected(
    voiceLiveService(),
    { audioInSampleRate: 16000, audioOutSampleRate: 16000 },
    async (live) => {
      await live.socket.feed(audioDelta());

      const audio = live.ofTypes(TTSAudioRawFrame);
      expect(audio[0]!.sampleRate).toBe(16000);
      expect(audio[0]!.numChannels).toBe(1);
    },
  );
});

test("test_assistant_item_opens_and_response_done_closes_the_llm_response", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(assistantItemAdded(), responseDone());

    expect(live.ofTypes(LLMFullResponseStartFrame)).toHaveLength(1);
    expect(live.ofTypes(LLMFullResponseEndFrame)).toHaveLength(1);
  });
});

test.each([
  ["audio", ["text", "audio"], true],
  ["text-only", ["text"], false],
])(
  "test_an_interruption_reports_a_tts_stop_only_when_one_started[%s]",
  async (_id, modalities, expectTtsStop) => {
    // A text-only session never opens a TTS turn, so it has no stop to report.
    const service = voiceLiveService(new events.SessionProperties({ modalities }));
    await connected(service, {}, async (live) => {
      await live.socket.feed(assistantItemAdded());
      if (expectTtsStop) {
        await live.socket.feed(audioDelta());
      }
      live.frames.length = 0;

      await live.send(new InterruptionFrame());

      expect(live.ofTypes(TTSStoppedFrame).length > 0).toBe(expectTtsStop);
      expect(live.ofTypes(LLMFullResponseEndFrame)).toHaveLength(1);
    });
  },
);

test.each([
  ["mid-audio", false],
  ["after-audio-done", true],
])(
  "test_a_server_vad_interruption_closes_the_tts_turn_exactly_once[%s]",
  async (_id, audioDoneFirst) => {
    // speech_started truncates, and so clears the audio tracking, before the interruption.
    await connected(voiceLiveService(), {}, async (live) => {
      await live.socket.feed(assistantItemAdded(), audioDelta());
      if (audioDoneFirst) {
        await live.socket.feed(audioDone());
      }
      await live.socket.feed({ type: "input_audio_buffer.speech_started", event_id: "e2" });

      await live.send(new InterruptionFrame());

      expect(live.ofTypes(TTSStartedFrame)).toHaveLength(1);
      expect(live.ofTypes(TTSStoppedFrame)).toHaveLength(1);
    });
  },
);

test.each([
  ["server-vad", false],
  ["manual", true],
])(
  "test_an_interruption_cancels_the_response_and_drops_what_it_still_streams[%s]",
  async (_id, manual) => {
    // A cancelled response streams what it generated until response.done.
    const session = manual ? _manualSession() : new events.SessionProperties();
    await connected(voiceLiveService(session), {}, async (live) => {
      await live.socket.feed(responseCreated(), audioDelta());
      await live.send(new InterruptionFrame());
      expect(live.socket.kinds()).toContain("response.cancel");

      live.frames.length = 0;
      await live.socket.feed(
        audioDelta(),
        _transcriptDelta("three, four"),
        responseDone("cancelled"),
        responseCreated("resp_2"),
        audioDelta(undefined, { itemId: "msg_2", responseId: "resp_2" }),
      );

      expect(live.ofTypes(TTSTextFrame)).toHaveLength(0);
      expect(live.ofTypes(TTSAudioRawFrame)).toHaveLength(1);
    });
  },
);

test("test_a_response_interrupted_before_it_is_announced_is_still_dropped", async () => {
  // A split utterance can interrupt a response Voice Live hasn't announced yet.
  await connected(voiceLiveService(_manualSession()), {}, async (live) => {
    await live.startConversation(_context());

    await live.send(new UserStoppedSpeakingFrame());
    await live.send(new InterruptionFrame());
    expect(live.socket.kinds()).toContain("response.cancel");

    // The caller stops again before the cancelled response has finished.
    await live.send(new UserStoppedSpeakingFrame());
    expect(live.socket.ofType("response.create")).toHaveLength(1);

    await live.socket.feed(responseCreated(), audioDelta(), responseDone("cancelled"));

    expect(live.ofTypes(TTSAudioRawFrame)).toHaveLength(0);
    expect(live.socket.ofType("response.create")).toHaveLength(2);
  });
});

test("test_an_interruption_with_no_response_running_sends_no_cancel", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.send(new InterruptionFrame());

    expect(live.socket.kinds()).not.toContain("response.cancel");
  });
});

test.each([
  ["manual", true],
  ["server-vad", false],
])(
  "test_a_manual_interruption_replays_the_speech_onset_after_clearing[%s]",
  async (_id, manual) => {
    // Local VAD confirms speech after its onset was sent, and the clear would discard it.
    const session = manual ? _manualSession() : new events.SessionProperties();
    await connected(voiceLiveService(session), {}, async (live) => {
      await live.send(
        new SpeechControlParamsFrame({ vadParams: new VADParams({ startSecs: 0.4 }) }),
      );

      // One second of 16 kHz audio in 20 ms frames, each frame holding its index.
      for (let i = 0; i < 50; i++) {
        const audio = new Uint8Array(640);
        for (let j = 0; j < 320; j++) {
          audio[2 * j] = i;
        }
        await live.send(new InputAudioRawFrame({ audio, sampleRate: 16000, numChannels: 1 }));
      }
      live.socket.sent.length = 0;

      await live.send(new InterruptionFrame());

      const sent = live.socket.sent;
      const kinds = live.socket.kinds();
      if (!manual) {
        expect(kinds).not.toContain("input_audio_buffer.clear");
        return;
      }
      expect(kinds.slice(0, 2)).toEqual(["input_audio_buffer.clear", "input_audio_buffer.append"]);
      const replayed = base64ToBytes(sent[1]!.audio);
      // start_secs plus the margin, ending with the last frame sent.
      expect(replayed.length).toBe(Math.trunc(16000 * 2 * 0.7));
      expect(Array.from(replayed.slice(-2))).toEqual([49, 0]);
    });
  },
);

test("test_truncation_never_passes_the_audio_received", async () => {
  // Playback lags generation, and Voice Live rejects a truncation beyond the audio.
  await connected(voiceLiveService(), {}, async (live) => {
    const real = performance.now();
    let now = real;
    const spy = spyOn(performance, "now").mockImplementation(() => now);
    try {
      // 100 ms of 24 kHz mono PCM16.
      await live.socket.feed(audioDelta(new Uint8Array(4800)));

      now = real + 30_000;
      await live.send(new InterruptionFrame());
    } finally {
      spy.mockRestore();
    }

    const truncates = live.socket.ofType("conversation.item.truncate");
    expect(truncates.map((t) => t.audio_end_ms)).toEqual([100]);
  });
});

test("test_audio_transcript_delta_pushes_tts_text", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(_transcriptDelta("Hello"));

    expect(live.ofTypes(TTSTextFrame).map((f) => f.text)).toEqual(["Hello"]);
  });
});

test("test_input_transcription_deltas_accumulate_then_finalize", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      _inputTranscriptionDelta("what's the "),
      _inputTranscriptionDelta("weather"),
      {
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "e3",
        item_id: "item_u",
        content_index: 0,
        transcript: "What's the weather?",
      },
    );

    const interim = live.ofTypes(InterimTranscriptionFrame);
    const final = live.ofTypes(TranscriptionFrame);

    expect(interim.map((f) => f.text)).toEqual(["what's the ", "what's the weather"]);
    expect(final.map((f) => f.text)).toEqual(["What's the weather?"]);

    // The next turn's partial transcript starts afresh.
    await live.socket.feed(_inputTranscriptionDelta("and "));
    const interims = live.ofTypes(InterimTranscriptionFrame);
    expect(interims[interims.length - 1]!.text).toBe("and ");
  });
});

test("test_server_vad_speech_events_propose_user_turns", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      { type: "input_audio_buffer.speech_started", event_id: "e1", audio_start_ms: 100 },
      { type: "input_audio_buffer.speech_stopped", event_id: "e2", audio_end_ms: 900 },
    );

    // Each is broadcast, upstream and downstream.
    const proposed = live.ofTypes(
      ProposedUserStartedSpeakingFrame,
      ProposedUserStoppedSpeakingFrame,
    );
    expect(proposed.map((f) => f.constructor)).toEqual([
      ProposedUserStartedSpeakingFrame,
      ProposedUserStartedSpeakingFrame,
      ProposedUserStoppedSpeakingFrame,
      ProposedUserStoppedSpeakingFrame,
    ]);
  });
});

test("test_manual_turn_detection_suppresses_proposed_turn_frames", async () => {
  // With server VAD off, the caller's own strategy drives turn frames.
  await connected(voiceLiveService(_manualSession()), {}, async (live) => {
    await live.socket.feed(
      { type: "input_audio_buffer.speech_started", event_id: "e1", audio_start_ms: 100 },
      { type: "input_audio_buffer.speech_stopped", event_id: "e2", audio_end_ms: 900 },
    );

    expect(
      live.ofTypes(ProposedUserStartedSpeakingFrame, ProposedUserStoppedSpeakingFrame),
    ).toHaveLength(0);
  });
});

test.each([
  // Routine during turn-taking, including re-truncating what `auto_truncate` cut.
  ["response_cancel_not_active", false],
  ["conversation_already_has_active_response", false],
  ["item_already_truncated", false],
  ["item_not_found", true],
  ["invalid_value", true],
])("test_an_error_event_is_reported_and_the_session_continues[%s]", async (code, reported) => {
  // An error event rejects one request; a session-ending error closes the connection.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      {
        type: "error",
        event_id: "e1",
        error: { type: "invalid_request_error", code, message: "rejected" },
      },
      audioDelta(),
    );

    expect(live.errors).toHaveLength(reported ? 1 : 0);
    expect(live.service.isUsable).toBeTruthy();
    expect(live.ofTypes(TTSAudioRawFrame).length).toBeGreaterThan(0);
  });
});

test("test_an_assistant_item_opens_the_response_only_once", async () => {
  // The same item is announced by both conversation.item.created and
  // response.output_item.added.
  const service = voiceLiveService();
  const created: string[] = [];

  service.addEventHandler("on_conversation_item_created", async (_service, itemId: string) => {
    created.push(itemId);
  });

  await connected(service, {}, async (live) => {
    const added = assistantItemAdded();
    await live.socket.feed(
      {
        type: "conversation.item.created",
        event_id: "e1",
        previous_item_id: "",
        item: added.item,
      },
      added,
      responseDone(),
    );
    await live.waitFor(() => created.length > 0);

    expect(live.ofTypes(LLMFullResponseStartFrame)).toHaveLength(1);
    expect(live.ofTypes(LLMFullResponseEndFrame)).toHaveLength(1);
    expect(created).toEqual([ITEM_ID]);
  });
});

test("test_caller_audio_streams_before_the_first_context", async () => {
  // Server VAD can hear the caller before the app sends its first context.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.send(
      new InputAudioRawFrame({ audio: new Uint8Array(320), sampleRate: 16000, numChannels: 1 }),
    );

    expect(live.socket.kinds()).toEqual(["input_audio_buffer.append"]);
  });
});

test("test_a_manual_turn_before_the_first_context_creates_no_response", async () => {
  await connected(voiceLiveService(_manualSession()), {}, async (live) => {
    await live.send(new UserStoppedSpeakingFrame());

    expect(live.socket.sent).toEqual([]);
  });
});

test("test_interruption_closes_the_turn_only_once", async () => {
  // A cancelled response still reports done after the turn was closed.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(assistantItemAdded(), audioDelta());

    await live.send(new InterruptionFrame());
    await live.socket.feed(responseDone("cancelled"));

    expect(live.ofTypes(LLMFullResponseStartFrame)).toHaveLength(1);
    expect(live.ofTypes(LLMFullResponseEndFrame)).toHaveLength(1);
  });
});

test("test_a_response_asked_for_mid_flight_waits_for_response_done", async () => {
  // Voice Live rejects a second response while one is running.
  await connected(voiceLiveService(), {}, async (live) => {
    const context = _context();
    await live.startConversation(context);

    // A response is running.
    await live.socket.feed(responseCreated());

    // A tool result asks for the follow-up before that response finished.
    await live.send(_toolResult(context));
    expect(live.socket.ofType("response.create")).toEqual([]);

    // It goes out once the running response reports done.
    await live.socket.feed(responseDone());
    expect(live.socket.ofType("response.create")).toHaveLength(1);
  });
});

test("test_a_response_takes_the_session_modalities", async () => {
  // Native-audio voices reject ["text", "audio"] as a per-response override.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.send(new LLMContextFrame({ context: _context() }));

    const creates = live.socket.ofType("response.create");
    expect(creates).toHaveLength(1);
    expect("response" in creates[0]!).toBe(false);
  });
});

test("test_a_deferred_response_survives_a_failed_response", async () => {
  // A tool result owed a response still gets one when the response it waited on fails.
  await connected(voiceLiveService(), {}, async (live) => {
    const context = _context();
    await live.startConversation(context);

    await live.socket.feed(responseCreated());
    await live.send(_toolResult(context));
    expect(live.socket.ofType("response.create")).toEqual([]);

    await live.socket.feed(responseDone("failed"));

    expect(live.socket.ofType("response.create")).toHaveLength(1);
    expect(live.errors).toHaveLength(1);
  });
});

function _errorFor(eventId: string | null, code: string): Dict {
  return {
    type: "error",
    event_id: "server_evt",
    error: {
      type: "invalid_request_error",
      code,
      message: "rejected",
      event_id: eventId,
    },
  };
}

/** A started conversation where each typed user turn asks for a response. */
class _ResponseRequests {
  readonly live: VoiceLive;
  readonly context: LLMContext;

  constructor(live: VoiceLive, context: LLMContext) {
    this.live = live;
    this.context = context;
  }

  async ask(): Promise<void> {
    this.context.addMessage({ role: "user", content: "And now?" });
    await this.live.send(new LLMContextFrame({ context: this.context }));
  }

  creates(): Dict[] {
    return this.live.socket.ofType("response.create");
  }
}

async function _responseRequests(live: VoiceLive): Promise<_ResponseRequests> {
  const context = _context();
  await live.startConversation(context);
  return new _ResponseRequests(live, context);
}

test("test_a_rejected_response_request_frees_the_next_one", async () => {
  // No response.done follows a rejected request, so the error itself clears it.
  await connected(voiceLiveService(), {}, async (live) => {
    const requests = await _responseRequests(live);

    await requests.ask();
    const request = requests.creates()[0]!;
    await live.socket.feed(_errorFor(request.event_id, "invalid_value"));

    await requests.ask();
    expect(requests.creates()).toHaveLength(2);
  });
});

test("test_a_rejected_response_request_releases_the_deferred_response", async () => {
  await connected(voiceLiveService(), {}, async (live) => {
    const requests = await _responseRequests(live);

    await requests.ask();
    const request = requests.creates()[0]!;
    // Another turn asks for a response before the request is answered.
    await requests.ask();
    expect(requests.creates()).toHaveLength(1);

    await live.socket.feed(_errorFor(request.event_id, "invalid_value"));

    expect(requests.creates()).toHaveLength(2);
  });
});

test.each([
  // Voice Live is already running a response of its own; its response.done clears it.
  ["request", "conversation_already_has_active_response"],
  // The error is about some other client event.
  ["other", "invalid_value"],
  [null, "invalid_value"],
])("test_other_errors_leave_the_response_request_running[%s-%s]", async (eventId, code) => {
  await connected(voiceLiveService(), {}, async (live) => {
    const requests = await _responseRequests(live);

    await requests.ask();
    const request = requests.creates()[0]!;
    const id = eventId === "request" ? request.event_id : eventId;
    await live.socket.feed(_errorFor(id, code));

    // A response asked for now waits for the running one.
    await requests.ask();
    expect(requests.creates()).toHaveLength(1);
  });
});

test("test_text_deltas_push_llm_text_when_audio_is_off", async () => {
  // A text-only session reports its response through response.text.delta.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      {
        type: "response.text.delta",
        event_id: "e1",
        response_id: RESPONSE_ID,
        item_id: ITEM_ID,
        output_index: 0,
        content_index: 0,
        delta: "Hello",
      },
      responseDone(),
    );

    expect(live.ofTypes(LLMTextFrame).map((f) => f.text)).toEqual(["Hello"]);
  });
});

test("test_an_interruption_drops_a_deferred_response", async () => {
  // The interrupting turn asks for its own response.
  await connected(voiceLiveService(), {}, async (live) => {
    const context = _context();
    await live.startConversation(context);
    await live.socket.feed(responseCreated());
    await live.send(_toolResult(context));

    await live.send(new InterruptionFrame());
    await live.socket.feed(responseDone("cancelled"));

    expect(live.socket.ofType("response.create")).toEqual([]);
  });
});

test("test_a_failed_transcription_clears_the_interim_text", async () => {
  // Only a completed transcription clears it, so a failure would carry over.
  await connected(voiceLiveService(), {}, async (live) => {
    await live.socket.feed(
      _inputTranscriptionDelta("what's the "),
      {
        type: "conversation.item.input_audio_transcription.failed",
        event_id: "e2",
        item_id: "item_u",
        content_index: 0,
        error: { type: "server_error", message: "audio was unintelligible" },
      },
      _inputTranscriptionDelta("and "),
    );

    const interims = live.ofTypes(InterimTranscriptionFrame);
    expect(interims[interims.length - 1]!.text).toBe("and ");
    expect(live.errors).toHaveLength(1);
    expect(live.errors[0]!.error).toContain("unintelligible");
  });
});
