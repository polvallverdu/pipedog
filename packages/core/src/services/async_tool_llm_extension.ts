// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/async_tool_llm_extension.py

/** The LLM extension that teaches the model about its asynchronous tools and lets it cancel them. */

import { FunctionCallResultProperties } from "../frames/frames.ts";
import { ASYNC_TOOL_INSTRUCTIONS } from "../processors/aggregators/async_tool_messages.ts";
import {
  ASYNC_TOOL_CANCELLATION_INSTRUCTIONS,
  buildCancelToolSchema,
  CANCEL_TOOL_PREFIX,
  cancelToolName,
} from "../utils/async_tool_cancellation.ts";
import type { BaseObjectOptions } from "../utils/base_object.ts";
import { logger } from "../utils/logger.ts";
import { pyJsonDumps } from "../utils/py_json.ts";
import { BaseLLMExtension, LLMExtensionTool } from "./base_llm_extension.ts";
import type {
  FunctionCallHandler,
  FunctionCallParams,
  FunctionCallRegistryItem,
  FunctionCallRunnerItem,
} from "./llm_service.ts";

/**
 * Teaches the model about its asynchronous tools, and gives it a cancel tool
 * for each it may stop.
 *
 * An asynchronous tool (`cancelOnInterruption: false`) keeps running after the
 * model has replied, and its result arrives later. While any is registered,
 * the extension adds the guidance on such tools to the system instruction. A
 * tool registered with `cancellableByLlm: true` gets a built-in cancel tool
 * named for it (`cancel_<name>`), with the guidance on cancelling, so the
 * model can drop work whose result is no longer wanted.
 *
 * Every `LLMService` has one, from construction; it contributes nothing until
 * a tool is registered that calls for it, and follows the registered tools as
 * they come and go.
 */
export class AsyncToolLLMExtension extends BaseLLMExtension {
  // After the extensions an application attaches, whose instructions come
  // first, as the tool guidance closes the system instruction.
  override order = 1;

  protected _hasAsyncTools = false;
  // The cancel tools advertised, by name.
  protected _cancelToolNames = new Set<string>();
  // Cancel-tool names that collide with a user's own tool, warned about once.
  protected _warnedCollisions = new Set<string>();

  // Bound, so every cancel tool built carries the same handler.
  readonly #cancel: FunctionCallHandler = (params) => this._cancel(params);

  /**
   * Initialize the extension.
   *
   * @param options Additional options passed to the parent class.
   */
  constructor(options: BaseObjectOptions = {}) {
    super(options);
  }

  /**
   * The cancellation guidance while a cancel tool is advertised, and the
   * async-tool guidance while an async tool is registered.
   */
  override get systemInstruction(): string | null {
    const parts: string[] = [];
    if (this._cancelToolNames.size > 0) {
      parts.push(ASYNC_TOOL_CANCELLATION_INSTRUCTIONS);
    }
    if (this._hasAsyncTools) {
      parts.push(ASYNC_TOOL_INSTRUCTIONS);
    }
    return parts.join("\n\n") || null;
  }

  /**
   * One cancel tool per cancellable tool, named for it.
   *
   * Reconciled from a single reading of the registry, so the advertised set
   * can never drift from what is actually cancellable. A tool that never
   * opted in has no cancel tool at all, so there is nothing for the model to
   * call against it.
   *
   * @param registered The service's registered tools by name.
   * @returns The cancel tools.
   */
  override builtinTools(
    registered: ReadonlyMap<string | null, FunctionCallRegistryItem>,
  ): LLMExtensionTool[] {
    this._hasAsyncTools = false;
    for (const [name, item] of registered) {
      if (!(name !== null && this._cancelToolNames.has(name)) && !item.cancelOnInterruption) {
        this._hasAsyncTools = true;
        break;
      }
    }
    const wanted = new Map<string, string>();
    for (const [name, item] of registered) {
      if (name && item.cancellableByLlm) {
        wanted.set(cancelToolName(name), name);
      }
    }
    const tools: LLMExtensionTool[] = [];
    for (const [name, target] of wanted) {
      if (registered.has(name) && !this._cancelToolNames.has(name)) {
        // Once per name: this runs before every inference, and the collision
        // persists for as long as both tools are registered.
        if (!this._warnedCollisions.has(name)) {
          this._warnedCollisions.add(name);
          logger.warning(
            `${this}: '${target}' is cancellable but its cancel tool can't be ` +
              `advertised — '${name}' is already registered as a tool of its own. ` +
              `Rename one of them, or the LLM has no way to stop ${target}.`,
          );
        }
        continue;
      }
      tools.push(new LLMExtensionTool({ schema: buildCancelToolSchema(target, this.#cancel) }));
    }
    this._cancelToolNames = new Set(tools.map((tool) => tool.schema.name));
    return tools;
  }

  /**
   * Handle a `cancel_<tool>` call from the model.
   *
   * Which work to stop comes from the tool the model called, so the common
   * case takes no arguments at all. `tool_call_id` only has to be given to
   * choose between several running calls of the same tool.
   */
  protected async _cancel(params: FunctionCallParams): Promise<void> {
    const target = (params.functionName || "").slice(CANCEL_TOOL_PREFIX.length);
    const toolCallId = (params.arguments.tool_call_id as string | null | undefined) ?? null;

    const refuse = async (reason: string, extra: Record<string, unknown> = {}): Promise<void> => {
      logger.debug(`${this}: declining to cancel ${target} — ${reason}`);
      await params.resultCallback(
        { cancelled: null, reason, ...extra },
        { properties: new FunctionCallResultProperties({ runLlm: true }) },
      );
    };

    const candidates = params.llm
      .runningFunctionCalls()
      .filter((call) => call.functionName === target && call.registryItem.cancellableByLlm);
    if (candidates.length === 0) {
      await refuse(`no ${target} call is running`);
      return;
    }
    let match: FunctionCallRunnerItem;
    if (toolCallId) {
      const found = candidates.find((c) => c.toolCallId === toolCallId);
      if (found === undefined) {
        await refuse(`no running ${target} call has that tool_call_id`);
        return;
      }
      match = found;
    } else if (candidates.length > 1) {
      // Several calls of the one tool: the model has to say which, so the
      // refusal carries the ids to say it with. Spell the choices out in the
      // reason itself: a model reading a refusal acts on what it says far
      // more readily than on a field beside it.
      const choices = candidates
        .map(
          (c) => `${c.toolCallId} (called with ${pyJsonDumps(c.arguments, { default: String })})`,
        )
        .join("; ");
      await refuse(
        `${candidates.length} ${target} calls are running: ${choices}. Call ` +
          `${params.functionName} again with tool_call_id set to the one to stop.`,
        {
          running: candidates.map((c) => ({ tool_call_id: c.toolCallId, arguments: c.arguments })),
        },
      );
      return;
    } else {
      match = candidates[0] as FunctionCallRunnerItem;
    }

    logger.debug(`${this}: cancelling [${match.functionName}:${match.toolCallId}]`);
    await params.llm.cancelFunctionCall(match.toolCallId, { reason: "User request" });
    await params.resultCallback(
      { cancelled: match.toolCallId, function_name: match.functionName },
      { properties: new FunctionCallResultProperties({ runLlm: true }) },
    );
  }
}
