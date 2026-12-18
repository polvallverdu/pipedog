// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_bot_speech_observer.py

import { expect, test } from "bun:test";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  type Frame,
  InterruptionFrame,
  TTSStartedFrame,
  TTSTextFrame,
} from "../src/frames/frames.ts";
import { FramePushed } from "../src/observers/base_observer.ts";
import { BotSpeechObserver } from "../src/observers/bot_speech_observer.ts";
import { IdentityFilter } from "../src/processors/filters/identity_filter.ts";
import { FrameDirection, type FrameProcessor } from "../src/processors/frame_processor.ts";
import { BaseOutputTransport } from "../src/transports/base_output.ts";
import { TransportParams } from "../src/transports/base_transport.ts";
import { TextType } from "../src/utils/text/base_text_aggregator.ts";

type Event = string | [string, boolean];

/** An observer, and the events it reported: each frame's text, and each end. */
function _observer(): [BotSpeechObserver, Event[]] {
  const observer = new BotSpeechObserver();
  const events: Event[] = [];

  observer.eventHandler("on_bot_text", async (_observer: unknown, frame: TTSTextFrame) => {
    events.push(frame.text);
  });

  observer.eventHandler("on_bot_speech_ended", async (_observer: unknown, interrupted: boolean) => {
    events.push(["ended", interrupted]);
  });

  return [observer, events];
}

function _pushed(
  frame: Frame,
  options: { source?: FrameProcessor; direction?: FrameDirection; firstPush?: boolean } = {},
): FramePushed {
  return new FramePushed({
    // The TTS service, unless a test says otherwise.
    source: options.source ?? new IdentityFilter(),
    destination: new IdentityFilter(),
    frame,
    direction: options.direction ?? FrameDirection.DOWNSTREAM,
    timestamp: 0,
    firstPush: options.firstPush ?? true,
  });
}

function _word(
  text: string,
  options: { pts?: number | null; textType?: string; interruptible?: boolean } = {},
): TTSTextFrame {
  // A pts of 0 is how the rest of the framework says "untimed", so a timed
  // word in a test needs a real one.
  const frame = new TTSTextFrame({ text, textType: options.textType ?? TextType.WORD });
  frame.pts = options.pts === undefined ? 1 : options.pts;
  frame.interruptible = options.interruptible ?? true;
  return frame;
}

function _transport(): BaseOutputTransport {
  return new BaseOutputTransport(new TransportParams());
}

test("test_reports_the_bots_words_and_the_end_of_its_speech", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(_word("Hello")));
  await observer.onPushFrame(_pushed(_word("there.")));
  await observer.onPushFrame(_pushed(new BotStoppedSpeakingFrame()));
  await observer.onPushFrame(_pushed(_word("Again")));

  expect(events).toEqual(["Hello", "there.", ["ended", false], "Again"]);
});

test("test_reports_a_word_once_however_many_processors_pass_it_on", async () => {
  const [observer, events] = _observer();

  const word = _word("Hello");
  await observer.onPushFrame(_pushed(word));
  await observer.onPushFrame(_pushed(word, { source: _transport(), firstPush: false }));

  expect(events).toEqual(["Hello"]);
});

test("test_ignores_frames_going_upstream", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(_word("Hello"), { direction: FrameDirection.UPSTREAM }));
  await observer.onPushFrame(
    _pushed(new BotStoppedSpeakingFrame(), { direction: FrameDirection.UPSTREAM }),
  );

  expect(events).toEqual([]);
});

test("test_leaves_out_what_the_bot_does_not_say_as_words", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(_word("Hello")));
  await observer.onPushFrame(_pushed(_word("laugh", { textType: TextType.EXPRESSION_SOUND })));
  await observer.onPushFrame(_pushed(_word("400", { textType: TextType.EXPRESSION_PAUSE })));
  await observer.onPushFrame(_pushed(_word(" ")));
  await observer.onPushFrame(_pushed(_word("there.")));

  expect(events).toEqual(["Hello", "there."]);
});

test("test_does_not_end_speech_that_reported_no_text", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(new BotStoppedSpeakingFrame()));
  await observer.onPushFrame(_pushed(new InterruptionFrame()));

  expect(events).toEqual([]);
});

test("test_ends_speech_once_on_an_interruption", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(_word("Hello")));
  await observer.onPushFrame(_pushed(new InterruptionFrame()));
  await observer.onPushFrame(_pushed(new InterruptionFrame(), { firstPush: false }));
  await observer.onPushFrame(_pushed(new BotStoppedSpeakingFrame()));

  expect(events).toEqual(["Hello", ["ended", true]]);
});

test("test_leaves_out_words_of_the_cut_off_reply_pushed_after_the_interruption", async () => {
  const [observer, events] = _observer();

  await observer.onPushFrame(_pushed(_word("Hello")));
  await observer.onPushFrame(_pushed(new InterruptionFrame()));
  // The TTS service had not dropped the reply yet.
  await observer.onPushFrame(_pushed(_word("there.")));
  await observer.onPushFrame(_pushed(_word("Still on.", { interruptible: false })));
  await observer.onPushFrame(_pushed(new TTSStartedFrame()));
  await observer.onPushFrame(_pushed(_word("Next.")));

  expect(events).toEqual(["Hello", ["ended", true], "Still on.", "Next."]);
});

test("test_reports_untimed_text_when_the_tts_service_pushes_it", async () => {
  const [observer, events] = _observer();

  const sentence = _word("A whole sentence.", { pts: null });
  await observer.onPushFrame(_pushed(sentence));
  await observer.onPushFrame(_pushed(new BotStartedSpeakingFrame(), { source: _transport() }));
  await observer.onPushFrame(_pushed(sentence, { source: _transport(), firstPush: false }));

  expect(events).toEqual(["A whole sentence."]);
});

test("test_ends_speech_of_text_the_transport_played_no_audio_for", async () => {
  const [observer, events] = _observer();

  // The TTS service failed, so its text reaches the transport with no audio
  // and the bot never starts speaking.
  const sentence = _word("A whole sentence.", { pts: null });
  await observer.onPushFrame(_pushed(sentence));
  await observer.onPushFrame(_pushed(sentence, { source: _transport(), firstPush: false }));

  expect(events).toEqual(["A whole sentence.", ["ended", false]]);
});

test("test_keeps_speech_going_when_a_timed_word_beats_the_bot_speaking", async () => {
  const [observer, events] = _observer();

  // The transport's clock releases the first word before its audio task says
  // the bot started speaking.
  const word = _word("Hello");
  await observer.onPushFrame(_pushed(word));
  await observer.onPushFrame(_pushed(word, { source: _transport(), firstPush: false }));
  await observer.onPushFrame(_pushed(new BotStartedSpeakingFrame(), { source: _transport() }));
  await observer.onPushFrame(_pushed(_word("there.")));

  expect(events).toEqual(["Hello", "there."]);
});
