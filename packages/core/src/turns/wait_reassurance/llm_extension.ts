// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/turns/wait_reassurance/llm_extension.py

/**
 * The LLM extension that has the model say a brief word while the user waits on background work.
 *
 * The instruction and the prompt below are what the model reads: the
 * instruction once, in its system instruction, and the prompt each time the
 * conversation has gone quiet with background work in progress. A small
 * change in wording can change what a model says, or whether it stays silent,
 * in ways no unit test catches. Before and after changing either, run the
 * checks in upstream's `scripts/llm-with-backend/tuning/README.md` and record
 * their results in `RESULTS.md` beside it.
 */

import {
  type Frame,
  InterruptionFrame,
  LLMFullResponseStartFrame,
  LLMMarkerResponseFrame,
  LLMMessagesAppendFrame,
  LLMTextFrame,
  StartFrame,
  UserWaitingFrame,
  UserWaitingTimeoutUpdateFrame,
} from "../../frames/frames.ts";
import { FrameDirection } from "../../processors/frame_processor.ts";
import { BaseLLMExtension } from "../../services/base_llm_extension.ts";
import type { BaseObjectOptions } from "../../utils/base_object.ts";
import { logger } from "../../utils/logger.ts";

/** What the model answers with to say nothing. */
export const WAIT_REASSURANCE_SILENT_MARK = "∅";

/**
 * Standing guidance on the waiting message, composed into the LLM's system
 * instruction: what the message is, how to answer it with silence, and what
 * to say otherwise. `{mark}` is the silent mark.
 */
export const WAIT_REASSURANCE_INSTRUCTION =
  "While background work you started on the user's behalf is in flight and the conversation has " +
  'gone quiet, a developer message beginning "The user is waiting on background work you started ' +
  'on their behalf" will say so. That message asks one thing: to reassure the user, if needed, ' +
  "that the work is still underway. Answer that message with exactly {mark} to " +
  "respond with silence (after any marker your instructions require). Otherwise, say one short " +
  "sentence, in your own voice and with wording that varies from previous reassurances about the " +
  "same work, that makes clear the work has been going on since the user asked and is " +
  'continuing: a "still", not a start. Keep it general, naming at most the kind of step under ' +
  "way, unless the user asked for detail: then name the step, drawing on the notes the work has " +
  "produced. Never report a result or a finding, never say the work is done, and ask no " +
  "questions and make no offers or promises, not even to keep the user posted. {mark} is only " +
  "ever the answer to that message. Whatever the user says, answer them, and when the work " +
  "reports back, tell the user, however often you have chosen silence before.";

/**
 * The developer message appended to the conversation each time the user has
 * waited quietly on background work: the facts of the moment, the ask, and
 * what to weigh in answering it. `{quiet_secs}` is how long nothing has been
 * said. Its opening is what the instruction names it by.
 */
export const WAIT_REASSURANCE_PROMPT =
  "The user is waiting on background work you started on their behalf, and nothing has been said " +
  "for about {quiet_secs} seconds. Reassure them, if needed, that the work is still underway. " +
  "When deciding what to say (or in some cases, whether to say anything at all), consider the " +
  "user's preferences (for example, they may have asked for only the final result of the work " +
  "and no progress updates along the way) as well as what would now sound natural and " +
  "reassuring in the conversation.";

/**
 * Python's `template.format(**values)` for the plain named fields these
 * templates use: `{name}` is replaced, `{{` and `}}` are literal braces.
 * Throws, as Python does, on an unknown field or a stray brace.
 */
function formatTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{|\}\}|\{([^{}]*)\}|[{}]/g, (match, name: string | undefined) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    if (name === undefined) {
      throw new Error(`Single '${match}' encountered in format string`);
    }
    if (!Object.hasOwn(values, name)) {
      throw new Error(`KeyError: '${name}'`);
    }
    return String(values[name]);
  });
}

/** Python's `round(x)`: nearest integer, ties to even. */
function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

export interface WaitReassuranceLLMExtensionOptions extends BaseObjectOptions {
  /**
   * Seconds the conversation stays quiet, with background work in progress,
   * before the LLM is asked whether to say something. Defaults to 10.
   */
  intervalSecs?: number;
  /**
   * The standing guidance added to the LLM's system instruction, a template
   * with `{mark}` (so any other brace in it is doubled).
   * `WAIT_REASSURANCE_INSTRUCTION` unless given.
   */
  instruction?: string;
  /**
   * The developer message appended each time, a template with `{quiet_secs}`
   * and, if it wants it, `{mark}`. `WAIT_REASSURANCE_PROMPT` unless given.
   */
  prompt?: string;
  /**
   * What the model answers with to say nothing.
   * `WAIT_REASSURANCE_SILENT_MARK` unless given.
   */
  silentMark?: string;
}

/**
 * A brief remark from the LLM, in its own words, while the user waits on background work.
 *
 * Background work is what a `BackgroundWorkStartedFrame` announced, e.g. an
 * asynchronous function call or a task delegated to an `LLMWithBackend`
 * backend. Once nothing has been said for `intervalSecs` with such work in
 * progress, the user aggregator broadcasts a `UserWaitingFrame`, on which the
 * extension appends `prompt` to the conversation as a developer message and
 * runs the LLM. The model decides what to say, with the user's wishes and
 * what it knows of the work in view, or that nothing should be said, by
 * answering with `silentMark`.
 *
 * The extension's convention with the model has two halves. `instruction`
 * goes into the service's system instruction and explains the prompt and the
 * mark once. A reply opening with the mark is dropped unspoken, reaching
 * neither the TTS nor the context, and the decision is broadcast as an
 * `LLMMarkerResponseFrame` of kind `"silent"`, on which the user aggregator
 * starts the interval over. A spoken remark starts it over through the bot's
 * speech, so a long wait gets a fresh decision every interval.
 *
 * At start, the extension sets the user aggregator's waiting timeout to
 * `intervalSecs` with a `UserWaitingTimeoutUpdateFrame`, so the interval is
 * configured here alone. The extension belongs on a text LLM: a
 * speech-to-speech service's audio carries no mark to read. An app that wants
 * to answer the wait in its own way (a canned phrase, music) uses the user
 * aggregator's `userWaitingTimeout` and `on_user_waiting` instead.
 *
 * @example
 * ```ts
 * const llm = new OpenAILLMService({
 *   ...,
 *   settings: new OpenAILLMService.Settings({ extensions: [new WaitReassuranceLLMExtension()] }),
 * });
 * ```
 */
export class WaitReassuranceLLMExtension extends BaseLLMExtension {
  protected _intervalSecs: number;
  protected _instruction: string;
  protected _prompt: string;
  protected _silentMark: string;
  // The reply being read for the silent mark: its text so far, held until
  // the first character decides it, and whether the rest is dropped.
  protected _replyOpening = "";
  protected _replyDecided = false;
  protected _replySilent = false;

  /**
   * Initialize the extension.
   *
   * @param options The interval, instruction, prompt and silent mark, and
   *   additional options passed to the parent class.
   */
  constructor(options: WaitReassuranceLLMExtensionOptions = {}) {
    super(options);
    this._intervalSecs = options.intervalSecs ?? 10.0;
    this._instruction = options.instruction ?? WAIT_REASSURANCE_INSTRUCTION;
    this._prompt = options.prompt ?? WAIT_REASSURANCE_PROMPT;
    this._silentMark = options.silentMark ?? WAIT_REASSURANCE_SILENT_MARK;
  }

  /** The standing guidance, with the silent mark in place. */
  override get systemInstruction(): string {
    return formatTemplate(this._instruction, { mark: this._silentMark });
  }

  /**
   * Configure the wait at start, and ask the model once the user has waited.
   *
   * @param frame The frame the service processes.
   * @param _direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
    if (frame instanceof StartFrame) {
      await this.pushFrame(
        new UserWaitingTimeoutUpdateFrame({ timeout: this._intervalSecs }),
        FrameDirection.UPSTREAM,
      );
    } else if (frame instanceof UserWaitingFrame) {
      const quietSecs = pyRound(frame.quietSecs);
      logger.debug(`${this}: asking the model whether to reassure the user (${quietSecs}s quiet)`);
      await this.pushFrame(
        new LLMMessagesAppendFrame({
          messages: [
            {
              role: "developer",
              content: formatTemplate(this._prompt, {
                quiet_secs: quietSecs,
                mark: this._silentMark,
              }),
            },
          ],
          runLlm: true,
        }),
      );
    } else if (frame instanceof InterruptionFrame) {
      this._resetReading();
    }
  }

  /**
   * Drop a reply that opens with the silent mark, and report it.
   *
   * @param frame The frame the service is pushing.
   * @param direction The direction of frame pushing.
   * @returns The frames to push on: the reply's text once its opening shows
   *   it is not the mark, nothing while the opening is held or the reply is
   *   being dropped.
   */
  override async filterPushFrame(frame: Frame, direction: FrameDirection): Promise<Frame[]> {
    if (frame instanceof LLMFullResponseStartFrame) {
      this._resetReading();
    } else if (frame instanceof LLMTextFrame && direction === FrameDirection.DOWNSTREAM) {
      return await this._readOpening(frame);
    }
    return [frame];
  }

  /**
   * Hold a reply's opening until its first character shows whether the reply is the mark.
   *
   * A silent reply is reported as soon as the mark is read, and the rest of
   * it is dropped unread. The turn-completion extension sits "closer" to the
   * service, so a reply of a turn marker followed by the mark is read as
   * silent too.
   */
  protected async _readOpening(frame: LLMTextFrame): Promise<Frame[]> {
    if (this._replySilent) {
      return [];
    }
    if (this._replyDecided) {
      return [frame];
    }
    const held = this._replyOpening;
    this._replyOpening += frame.text;
    const text = this._replyOpening.trimStart();
    if (!text) {
      return [];
    }
    if (text.startsWith(this._silentMark)) {
      logger.debug(`${this}: the model chose to say nothing`);
      this._replyDecided = true;
      this._replySilent = true;
      await this.broadcastFrame(LLMMarkerResponseFrame, {
        raw: this._replyOpening,
        marker: this._silentMark,
        kind: "silent",
        markers: [this._silentMark],
      });
      return [];
    }
    if (this._silentMark.startsWith(text)) {
      // The mark so far, with more of it possibly to come.
      return [];
    }
    this._replyDecided = true;
    return [!held ? frame : new LLMTextFrame({ text: this._replyOpening })];
  }

  protected _resetReading(): void {
    this._replyOpening = "";
    this._replyDecided = false;
    this._replySilent = false;
  }
}
