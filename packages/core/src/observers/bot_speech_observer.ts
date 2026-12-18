// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/observers/bot_speech_observer.py

/** Observer that reports the text the bot speaks. */

import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  InterruptionFrame,
  TTSStartedFrame,
  TTSTextFrame,
} from "../frames/frames.ts";
import { FrameDirection } from "../processors/frame_processor.ts";
import { BaseOutputTransport } from "../transports/base_output.ts";
import { TextType } from "../utils/text/base_text_aggregator.ts";
import { BaseObserver, type BaseObserverOptions, type FramePushed } from "./base_observer.ts";

export interface BotSpeechObserverOptions extends BaseObserverOptions {}

/**
 * Reports the text the bot speaks, as the TTS service produces it.
 *
 * Each `TTSTextFrame` is reported once, when the TTS service pushes it,
 * which is ahead of its playback. A TTS service that reports word timestamps
 * pushes one word per frame, with a `pts` saying when its audio is due at
 * the transport. One that doesn't pushes its text in the pieces it produces,
 * often a sentence, with no `pts`. Expression sounds and pauses are left
 * out, since the bot doesn't say them as words.
 *
 * After an interruption, the text of the cut-off reply the TTS service still
 * pushes is left out until it starts its next reply, since the transport
 * drops its audio. Uninterruptible text plays on, so it is still reported.
 *
 * Event handlers available:
 *
 * - on_bot_text: Called with each `TTSTextFrame` the bot will speak.
 * - on_bot_speech_ended: Called once after the text reported since it was
 *   last called, when the bot stops speaking or is interrupted, with whether
 *   it was interrupted. Text reported before an interrupted end may not have
 *   been heard.
 *
 * Both run in order on the observer's task, so they need to be fast.
 *
 * @example
 * const observer = new BotSpeechObserver();
 *
 * observer.eventHandler("on_bot_text", async (observer, frame: TTSTextFrame) => {
 *   // ...
 * });
 *
 * observer.eventHandler("on_bot_speech_ended", async (observer, interrupted: boolean) => {
 *   // ...
 * });
 */
export class BotSpeechObserver extends BaseObserver {
  // Whether text was reported since speech last ended.
  protected _speaking = false;
  protected _botSpeaking = false;
  // From an interruption until the TTS service starts its next reply, the
  // text it pushes belongs to the reply that was cut off.
  protected _interrupted = false;

  /**
   * Initialize the observer.
   *
   * @param options Additional arguments passed to the parent class.
   */
  constructor(options: BotSpeechObserverOptions = {}) {
    // Every push: text the transport releases tells whether it played any audio.
    super(options);

    this._registerEventHandler("on_bot_text", true);
    this._registerEventHandler("on_bot_speech_ended", true);
  }

  /**
   * Report the bot's text, and the end of its speech.
   *
   * @param data Frame push event data containing source, frame, direction, and timestamp.
   */
  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.direction !== FrameDirection.DOWNSTREAM) {
      return;
    }

    const frame = data.frame;
    if (frame instanceof InterruptionFrame) {
      if (data.firstPush) {
        // Speech ends here rather than on a BotStoppedSpeakingFrame,
        // which an interruption doesn't always produce: the transport
        // pushes none while uninterruptible audio is still playing, nor
        // when the bot hadn't started speaking yet.
        this._interrupted = true;
        await this._endSpeech({ interrupted: true });
      }
    } else if (frame instanceof TTSStartedFrame) {
      this._interrupted = false;
    } else if (
      frame instanceof TTSTextFrame &&
      frame.text.trim() &&
      BotSpeechObserver._isSpeech(frame)
    ) {
      if (this._interrupted && frame.interruptible) {
        return;
      }
      if (data.firstPush) {
        this._speaking = true;
        await this._callEventHandler("on_bot_text", frame);
      } else if (!frame.pts && data.source instanceof BaseOutputTransport && !this._botSpeaking) {
        // The transport released untimed text it played no audio for,
        // as when the TTS service failed, so no BotStoppedSpeakingFrame
        // will end it.
        await this._endSpeech({ interrupted: false });
      }
    } else if (frame instanceof BotStartedSpeakingFrame) {
      this._botSpeaking = true;
    } else if (frame instanceof BotStoppedSpeakingFrame) {
      this._botSpeaking = false;
      await this._endSpeech({ interrupted: false });
    }
  }

  /**
   * Whether the bot says this text out loud as words.
   *
   * An expression sound or pause is written into the reply by the LLM and
   * carries the pts of the word beside it, but it is not the bot's words.
   */
  protected static _isSpeech(frame: TTSTextFrame): boolean {
    return (
      frame.textType !== TextType.EXPRESSION_SOUND && frame.textType !== TextType.EXPRESSION_PAUSE
    );
  }

  protected async _endSpeech(options: { interrupted: boolean }): Promise<void> {
    if (!this._speaking) {
      return;
    }
    this._speaking = false;
    await this._callEventHandler("on_bot_speech_ended", options.interrupted);
  }
}
