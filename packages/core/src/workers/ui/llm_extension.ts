// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/workers/ui/llm_extension.py

/** The LLM extension that keeps a `UIWorker`'s LLM abreast of the screen. */

import { type Frame, LLMContextFrame } from "../../frames/frames.ts";
import { type LLMContext, LLMSpecificMessage } from "../../processors/aggregators/llm_context.ts";
import type { FrameDirection } from "../../processors/frame_processor.ts";
import { BaseLLMExtension } from "../../services/base_llm_extension.ts";
import type { BaseObjectOptions } from "../../utils/base_object.ts";

export interface UIStateLLMExtensionOptions extends BaseObjectOptions {
  /** What the extension adds to the LLM's system instruction, or null for nothing. */
  promptGuide: string | null;
  /**
   * Renders the latest snapshot as the content of the developer message
   * appended before an inference, or an empty string for no snapshot yet;
   * null appends nothing, for a worker that injects the snapshot itself.
   */
  render: (() => string) | null;
}

/**
 * Keeps a `UIWorker`'s LLM abreast of the screen.
 *
 * The worker's half of reading the UI: the wire-format guide that lets the
 * model parse the `<ui_state>` and `<ui_event>` messages goes into the
 * system instruction, and the latest `<ui_state>` snapshot is appended to
 * the context as a developer message before each inference that answers a
 * user turn, so the model answers against the screen as it is now. The
 * worker installs the extension on its LLM and renders the snapshot.
 */
export class UIStateLLMExtension extends BaseLLMExtension {
  protected _promptGuide: string | null;
  protected _render: (() => string) | null;

  /**
   * Initialize the extension.
   *
   * @param options.promptGuide What the extension adds to the LLM's system
   *   instruction, or null for nothing.
   * @param options.render Renders the latest snapshot as the content of the
   *   developer message appended before an inference, or an empty string for
   *   no snapshot yet; null appends nothing, for a worker that injects the
   *   snapshot itself.
   */
  constructor(options: UIStateLLMExtensionOptions) {
    const { promptGuide, render, ...kwargs } = options;
    super(kwargs);
    this._promptGuide = promptGuide;
    this._render = render;
  }

  /** The wire-format guide. */
  override get systemInstruction(): string | null {
    return this._promptGuide;
  }

  /**
   * Append the latest snapshot to the context of an inference that answers a user turn.
   *
   * Only a user turn's inference gets it, not the follow-up inference the
   * LLM runs after a tool result, which would stack a second snapshot
   * within the same turn.
   *
   * @param frame The frame the service processes.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, _direction: FrameDirection): Promise<void> {
    if (this._render === null || !(frame instanceof LLMContextFrame)) {
      return;
    }
    if (!_isUserTurn(frame.context)) {
      return;
    }
    const content = this._render();
    if (content) {
      frame.context.addMessage({ role: "developer", content });
    }
  }
}

/**
 * Whether the context's last message is the user's turn.
 *
 * Distinguishes a fresh user-turn inference (tail is the user message) from
 * the follow-up inference the LLM runs after a tool result (tail is the tool
 * result / assistant output).
 */
function _isUserTurn(context: LLMContext): boolean {
  const messages = context.messages;
  if (messages.length === 0) {
    return false;
  }
  const last = messages[messages.length - 1];
  return (
    typeof last === "object" &&
    last !== null &&
    !(last instanceof LLMSpecificMessage) &&
    (last as { role?: unknown }).role === "user"
  );
}
