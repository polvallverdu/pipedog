// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/llm_with_backend/llm_extension.py

/** The LLM extension that pairs an `LLMWithBackend` frontend with its backend. */

import type { FunctionSchema } from "../../adapters/llm/schemas/function_schema.ts";
import { BaseLLMExtension, LLMExtensionTool } from "../../services/base_llm_extension.ts";
import type { FunctionCallRegistryItem } from "../../services/llm_service.ts";
import type { BaseObjectOptions } from "../../utils/base_object.ts";

export interface BackendPairingLLMExtensionOptions extends BaseObjectOptions {
  /**
   * What the pairing adds to the frontend's system instruction, or null for
   * nothing.
   */
  instruction: string | null;
  /**
   * The tools delegation goes through, each carrying its handler. They run as
   * asynchronous tools: a delegation returns at once, and the backend's answer
   * arrives later.
   */
  tools: readonly FunctionSchema[];
}

/**
 * Pairs the frontend of an `LLMWithBackend` with its backend.
 *
 * The frontend's half of the pairing: the instruction that says when and how
 * to delegate and what to do with what the backend sends back, and the tools
 * delegation goes through, `delegate` first of all. The composite builds both
 * from its `BackendConnector` and installs the extension on the frontend; the
 * connector runs the session the tools feed.
 */
export class BackendPairingLLMExtension extends BaseLLMExtension {
  protected _instruction: string | null;
  protected _tools: LLMExtensionTool[];

  /**
   * Initialize the extension.
   *
   * @param options See `BackendPairingLLMExtensionOptions`.
   */
  constructor(options: BackendPairingLLMExtensionOptions) {
    super(options);
    this._instruction = options.instruction;
    // A delegation is announced when it starts, as a call of the
    // application's own tools is: the application may speak on it, and the
    // pipeline counts it among the calls in progress.
    this._tools = options.tools.map(
      (tool) =>
        new LLMExtensionTool({
          schema: tool,
          cancelOnInterruption: false,
          announceCallStart: true,
        }),
    );
  }

  /** The pairing instruction. */
  override get systemInstruction(): string | null {
    return this._instruction;
  }

  /**
   * The delegation tools, whatever is registered.
   *
   * @param _registered The service's registered tools by name.
   * @returns The tools.
   */
  override builtinTools(
    _registered: ReadonlyMap<string | null, FunctionCallRegistryItem>,
  ): LLMExtensionTool[] {
    return this._tools;
  }
}
