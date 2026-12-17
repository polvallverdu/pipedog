// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/realtime/_adapter.py

/** Universal text history and tool conversion for Rime Prism. */

import { BaseLLMAdapter } from "@pipedog/core/adapters/llm/base_llm_adapter";
import type { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { isGiven } from "@pipedog/core/utils/types";
import type { HistoryItem, ToolDefinition } from "../_sdk.ts";
import { ValueError } from "../_sdk.ts";

export { ValueError };

type Dict = Record<string, any>;

function isDict(value: unknown): value is Dict {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Python's truthiness for the values history messages hold. */
function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

/** `value.encode("utf-8")`: lone surrogates cannot be encoded. */
function checkUtf8(value: string): void {
  if (/\p{Surrogate}/u.test(value)) {
    throw new ValueError("'utf-8' codec can't encode character: surrogates not allowed");
  }
}

function _text(value: unknown): string {
  let text: string;
  if (typeof value !== "string") {
    if (!Array.isArray(value) || value.some((part) => !isDict(part) || part.type !== "text")) {
      throw new ValueError("Prism history supports text content only");
    }
    text = value.map((part) => part.text).join("");
  } else {
    text = value;
  }
  checkUtf8(text);
  return text;
}

/**
 * Validate a complete history, including completed, ordered tool pairs.
 *
 * @param messages The universal context messages.
 * @returns The history items to write.
 */
export function historyItems(messages: readonly unknown[]): HistoryItem[] {
  const result: HistoryItem[] = [];
  const calls = new Set<string>();
  const pending = new Set<string>();
  for (const message of messages) {
    if (!isDict(message)) {
      throw new ValueError("Prism does not support opaque provider history");
    }
    let role = message.role;
    if (role === "developer") {
      role = "system";
    }
    if (role === "user" || role === "assistant" || role === "system") {
      const content = message.content;
      const toolCalls = message.tool_calls;
      if (content !== undefined && content !== null && (truthy(content) || !truthy(toolCalls))) {
        result.push({ type: "message", role, text: _text(content) });
      } else if (!truthy(toolCalls)) {
        throw new ValueError("Prism history messages require text");
      }
      if (toolCalls !== undefined && !Array.isArray(toolCalls)) {
        throw new TypeError("'NoneType' object is not iterable");
      }
      for (const call of toolCalls ?? []) {
        if (role !== "assistant" || ("type" in call ? call.type : "function") !== "function") {
          throw new ValueError("Prism supports assistant function calls only");
        }
        const callId = call.id;
        if (typeof callId !== "string" || !callId || calls.has(callId)) {
          throw new ValueError("Imported calls require unique call IDs");
        }
        const fn = call.function;
        const args = "arguments" in fn ? fn.arguments : "{}";
        const name = fn.name;
        if (typeof name !== "string" || !name || typeof args !== "string") {
          throw new ValueError("Imported calls require a name and string arguments");
        }
        for (const value of [callId, name, args]) {
          checkUtf8(value);
        }
        result.push({ type: "function_call", callId, name, arguments: args });
        calls.add(callId);
        pending.add(callId);
      }
    } else if (role === "tool") {
      if (!pending.has(message.tool_call_id)) {
        throw new ValueError("Imported results must follow their calls exactly once");
      }
      pending.delete(message.tool_call_id);
      result.push({
        type: "function_call_result",
        callId: message.tool_call_id,
        output: _text(message.content),
      });
    } else {
      throw new ValueError(
        `Prism does not support history role ${role == null ? "None" : typeof role === "string" ? `'${role}'` : String(role)}`,
      );
    }
  }
  if (pending.size > 0) {
    throw new ValueError("Cannot import pending tool calls into Prism");
  }
  return result;
}

/** Convert universal context without submitting live turns or executing tools. */
export class RimeRealtimeLLMAdapter extends BaseLLMAdapter<{
  messages: HistoryItem[];
  tools: ToolDefinition[];
}> {
  /** Provider identity for context filtering. */
  get idForLlmSpecificMessages(): string {
    return "rime-realtime";
  }

  /** Return text history with large values shortened. */
  getMessagesForLogging(context: LLMContext): Record<string, unknown>[] {
    return this.getMessages(context, { truncateLargeValues: true }) as Record<string, unknown>[];
  }

  /** Return validated history and the advertised tools. */
  async getLlmInvocationParams(
    context: LLMContext,
    _options?: object,
  ): Promise<{ messages: HistoryItem[]; tools: ToolDefinition[] }> {
    const toolChoice = context.toolChoice;
    if (
      isGiven(toolChoice) &&
      toolChoice !== "auto" &&
      toolChoice !== "none" &&
      toolChoice !== null
    ) {
      throw new ValueError("Prism supports automatic or disabled tool selection");
    }
    return {
      messages: historyItems(context.getMessages()),
      tools: this.tools(context.tools),
    };
  }

  /** Convert standard function definitions to SDK values. */
  toProviderToolsFormat(toolsSchema: ToolsSchema): ToolDefinition[] {
    const custom = toolsSchema.customTools;
    if (custom && Object.keys(custom).length > 0) {
      throw new ValueError("Prism does not support provider-native tool overrides");
    }
    return toolsSchema.standardTools.map(
      (tool) => tool.toDefaultDict() as unknown as ToolDefinition,
    );
  }

  /** Normalize tools and include the service's built-in definitions. */
  tools(tools: unknown): ToolDefinition[] {
    const normalized = LLMContext._normalizeAndValidateTools((tools ?? []) as any);
    const values = isGiven(normalized) ? this.toProviderToolsFormat(normalized) : [];
    const names = new Set(values.map((value) => value.name));
    for (const [name, tool] of Object.entries(this.builtinTools)) {
      if (!names.has(name)) {
        values.push(tool.toDefaultDict() as unknown as ToolDefinition);
      }
    }
    if (new Set(values.map((value) => value.name)).size !== values.length) {
      throw new ValueError("Prism tool names must be unique");
    }
    return values;
  }
}
