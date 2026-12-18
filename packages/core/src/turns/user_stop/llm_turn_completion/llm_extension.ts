// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/turns/user_stop/llm_turn_completion/llm_extension.py

/** The LLM extension that reads the turn-completion marker opening each response. */

import { perceptionTurnCompletionInstructions } from "../../../expressive/instructions.ts";
import type { PerceptionCapabilities } from "../../../expressive/perception.ts";
import {
  type Frame,
  FunctionCallsStartedFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMarkerFrame,
  LLMMarkerResponseFrame,
  LLMTextFrame,
  PerceptionMetadataFrame,
  UserTurnCompletionFrame,
  UserTurnInferenceCompletedFrame,
} from "../../../frames/frames.ts";
import { FrameDirection, type FrameProcessorSetup } from "../../../processors/frame_processor.ts";
import { BaseLLMExtension } from "../../../services/base_llm_extension.ts";
import type { BaseObjectOptions } from "../../../utils/base_object.ts";
import { logger } from "../../../utils/logger.ts";
import {
  IncompleteType,
  TurnMarker,
  UserTurnCompletionConfig,
} from "../../user_turn_completion.ts";

export interface LLMTurnCompletionLLMExtensionOptions extends BaseObjectOptions {
  /**
   * The turn completion configuration: the markers, the instructions, the
   * re-prompts and their timeouts. Defaults when omitted.
   */
  config?: UserTurnCompletionConfig | null;
}

/**
 * Reads the turn-completion marker that opens each of the model's responses.
 *
 * Each response starts with a marker: ● (the turn is complete), ◐ (the user
 * will continue shortly) or ○ (the user needs more time). The extension
 * strips the marker from the spoken text and reports it:
 *
 * - upstream, once per inference, as a `UserTurnCompletionFrame` for the
 *   `LLMTurnCompletionUserTurnStopStrategy` to decide on. A tool call before
 *   any marker reports a complete turn, and a response without a marker
 *   reports no kind (`null`);
 * - in both directions as a `UserTurnInferenceCompletedFrame` when the turn
 *   is complete;
 * - downstream as an `LLMMarkerFrame`, which the assistant aggregator writes
 *   to the context.
 *
 * Text after ◐ or ○ is not spoken: the marker is the whole response. When the
 * response ends, its raw text and marker are reported downstream as an
 * `LLMMarkerResponseFrame`.
 *
 * The extension contributes the turn-completion instructions to the system
 * instruction, with a note that a reading of how the user spoke doesn't
 * decide the turn when the LLM is taught one (expressive conversation).
 *
 * NOT for an application to attach: on its own, the extension is half the
 * feature. The strategy installs it, acts on its reports and sends the
 * re-prompts, and `userTurnStrategies: new FilterIncompleteUserTurnStrategies()`
 * on the user aggregator is how an application turns turn completion on.
 */
export class LLMTurnCompletionLLMExtension extends BaseLLMExtension {
  // "Closer" to the service than any other reader of the model's output, so
  // it filters the output first: the marker opens the response, and what
  // follows it reads differently once it is stripped.
  override order = -1;

  protected _config: UserTurnCompletionConfig;
  protected _expressive = false;
  // With expressive conversation on, the signals perceived of how the user
  // spoke, from the latest PerceptionMetadataFrame.
  protected _perception: PerceptionCapabilities | null = null;
  // The LLMContextFrame that started the current inference, and whether its
  // turn-completion judgment has been reported upstream yet.
  protected _contextFrameId: number | null = null;
  protected _turnCompletionReported = false;
  protected _turnTextBuffer = "";
  // The current response as the LLM produced it, and the marker read from
  // it, reported together when the response ends.
  protected _responseRaw = "";
  protected _responseMarker: [string, string] | null = null;
  // Completion verdict for the current LLM response, set when a marker is
  // detected in the text stream. `null` means no marker yet, so keep
  // buffering text until one appears. `INCOMPLETE` also doubles as a safety
  // latch: the prompt tells the LLM to emit only the marker, but if it
  // disobeys and streams more text we keep suppressing it.
  protected _turnMarker: TurnMarker | null = null;

  /**
   * Initialize the extension.
   *
   * @param options The turn completion configuration, and additional options
   *   passed to the parent class.
   */
  constructor(options: LLMTurnCompletionLLMExtensionOptions = {}) {
    super(options);
    this._config = options.config ?? new UserTurnCompletionConfig();
  }

  /** The turn completion configuration. */
  get config(): UserTurnCompletionConfig {
    return this._config;
  }

  set config(config: UserTurnCompletionConfig) {
    this._config = config;
  }

  /**
   * Set up the extension.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup | unknown): Promise<void> {
    await super.setup(setup);
    this._expressive = (setup as FrameProcessorSetup).enableExpressiveConversation ?? false;
  }

  /**
   * The turn-completion instructions, with the perception note when the LLM
   * is taught a reading.
   */
  override get systemInstruction(): string {
    const parts = [this._config.completionInstructions];
    if (this._perception && this._perception.signals.length > 0) {
      parts.push(perceptionTurnCompletionInstructions(...this._config.markers));
    }
    return parts.join("\n\n");
  }

  /**
   * Follow the inference the service runs, and reset on an interruption.
   *
   * @param frame The frame the service processes.
   * @param _direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
    if (frame instanceof InterruptionFrame) {
      for (const text of this._resetTurn()) {
        await this.pushFrame(text);
      }
    } else if (frame instanceof LLMContextFrame) {
      this._contextFrameId = frame.id;
      this._turnCompletionReported = false;
    } else if (frame instanceof PerceptionMetadataFrame && this._expressive) {
      this._perception = frame.perception;
    }
  }

  /**
   * Read the marker from the response's text, and report it.
   *
   * @param frame The frame the service is pushing.
   * @param _direction The direction of frame pushing.
   * @returns The frames to push on: the text held back until the marker is
   *   read, the marker frame, and the response's report at its end.
   */
  override async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
    if (frame instanceof FunctionCallsStartedFrame) {
      // A tool call is the LLM judging the turn complete. Reported before the
      // function dispatches, so the turn can end before its result reaches
      // the assistant aggregator.
      await this._reportTurnCompletion(TurnMarker.COMPLETE, null);
    } else if (frame instanceof LLMFullResponseStartFrame) {
      this._responseRaw = "";
      this._responseMarker = null;
    } else if (frame instanceof LLMFullResponseEndFrame) {
      // A response that ends without a marker or a tool call carries no judgment.
      await this._reportTurnCompletion(null, null);
      const frames: Frame[] = [];
      const report = this._responseReport();
      if (report) {
        frames.push(report);
      }
      frames.push(...this._resetTurn());
      frames.push(frame);
      return frames;
    } else if (frame instanceof LLMTextFrame) {
      return await this._filterText(frame);
    }
    return [frame];
  }

  /**
   * Hold the response's text until its marker is read, then let it through.
   *
   * - Until a marker appears, the text is buffered.
   * - ◐ or ○ is the whole response: the marker is reported and pushed, and
   *   the rest of the response is dropped.
   * - After ●, the text after it is pushed, and all later text flows through
   *   as it comes.
   */
  protected async _filterText(frame: LLMTextFrame): Promise<Frame[]> {
    this._responseRaw += frame.text;

    // The prompt tells the LLM to emit only the marker; if it disobeys and
    // streams more text (e.g. "◐ Please continue..."), keep suppressing it.
    if (this._turnMarker === TurnMarker.INCOMPLETE) {
      return [];
    }

    if (this._turnMarker === TurnMarker.COMPLETE) {
      return [frame];
    }

    const config = this._config;
    this._turnTextBuffer += frame.text;

    // ◐ (short) or ○ (long): the user was cut off or needs time, and the
    // marker is the whole response.
    let incompleteType: IncompleteType | null = null;
    if (this._turnTextBuffer.includes(config.incompleteShortMarker)) {
      incompleteType = IncompleteType.SHORT;
    } else if (this._turnTextBuffer.includes(config.incompleteLongMarker)) {
      incompleteType = IncompleteType.LONG;
    }

    if (incompleteType) {
      const marker =
        incompleteType === IncompleteType.SHORT
          ? config.incompleteShortMarker
          : config.incompleteLongMarker;
      logger.debug(
        `INCOMPLETE ${incompleteType.toUpperCase()} (${marker}) detected, suppressing text`,
      );
      this._turnMarker = TurnMarker.INCOMPLETE;
      this._turnTextBuffer = "";
      // The bot produces no spoken output for an incomplete turn, so the
      // marker is the whole context entry: a stand-alone assistant message.
      return [await this._mark(marker, incompleteType)];
    }

    if (this._turnTextBuffer.includes(config.completeMarker)) {
      logger.debug(`COMPLETE (${config.completeMarker}) detected, pushing buffered text`);
      // The assistant aggregator prepends the marker to the aggregated text
      // that follows, so the context message is "● <response>".
      const frames: Frame[] = [await this._mark(config.completeMarker, TurnMarker.COMPLETE)];

      // The marker and text can arrive in one chunk ("● Hello!"), so split
      // the buffer at the marker.
      const markerEnd =
        this._turnTextBuffer.indexOf(config.completeMarker) + config.completeMarker.length;
      let remainingText = this._turnTextBuffer.slice(markerEnd);
      if (remainingText.startsWith(" ")) {
        remainingText = remainingText.slice(1);
      }
      if (remainingText) {
        frames.push(new LLMTextFrame({ text: remainingText }));
      }

      this._turnTextBuffer = "";
      this._turnMarker = TurnMarker.COMPLETE;
      return frames;
    }

    return [];
  }

  /** Report the marker read from the response, and return its frame for the context. */
  protected async _mark(marker: string, kind: string): Promise<LLMMarkerFrame> {
    this._responseMarker = [marker, kind];
    await this._reportTurnCompletion(kind, marker);
    // Only a complete turn's marker belongs to the response that follows.
    return new LLMMarkerFrame({ marker, appendToContextImmediately: kind !== "complete" });
  }

  /**
   * Push the turn-completion judgment upstream, once per inference.
   *
   * A complete turn is also broadcast as a `UserTurnInferenceCompletedFrame`.
   */
  protected async _reportTurnCompletion(kind: string | null, marker: string | null): Promise<void> {
    if (this._turnCompletionReported) {
      return;
    }
    this._turnCompletionReported = true;
    await this.pushFrame(
      new UserTurnCompletionFrame({ kind, marker, contextFrameId: this._contextFrameId }),
      FrameDirection.UPSTREAM,
    );
    if (kind === TurnMarker.COMPLETE) {
      await this.broadcastFrame(UserTurnInferenceCompletedFrame);
    }
  }

  /** The response's raw text and marker, once there was a response to read. */
  protected _responseReport(): LLMMarkerResponseFrame | null {
    if (!this._responseRaw && this._responseMarker === null) {
      return null;
    }
    const [marker, kind] = this._responseMarker ?? [null, null];
    const report = new LLMMarkerResponseFrame({
      raw: this._responseRaw,
      marker,
      kind,
      markers: [...this._config.markers],
    });
    this._responseRaw = "";
    this._responseMarker = null;
    return report;
  }

  /**
   * Reset the turn's state between responses.
   *
   * @returns The text buffered without a marker ever appearing, as a frame to
   *   push so it is not lost; empty otherwise.
   */
  protected _resetTurn(): Frame[] {
    const frames: Frame[] = [];
    if (this._turnMarker === null && this._turnTextBuffer) {
      logger.warning(
        `${this}: the LLM response did not contain a turn completion marker ` +
          `(${this._config.markers.join("/")}). Pushing its text anyway. The system ` +
          "prompt may be missing the turn completion instructions.",
      );
      frames.push(new LLMTextFrame({ text: this._turnTextBuffer }));
    }
    this._turnTextBuffer = "";
    this._turnMarker = null;
    return frames;
  }
}
