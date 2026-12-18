// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/adapters/llm/services/gemini_interactions_adapter.py

/**
 * Gemini Interactions API adapter for Pipecat.
 *
 * Porting notes:
 * - Steps and tools are plain objects in the Interactions API's wire form
 *   (snake_case keys), as upstream builds them; the invocation params keep
 *   upstream's `system_instruction`, `input` and `tools` keys.
 * - Thought signatures stored as raw bytes (`Uint8Array`) are base64-encoded
 *   for the wire; strings are already base64.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  BaseLLMAdapter,
  LLMContextConversionError,
} from "@pipedog/core/adapters/llm/base_llm_adapter";
import { AdapterType, type ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  type LLMContext,
  type LLMContextMessage,
  LLMSpecificMessage,
  type NotGiven,
} from "@pipedog/core/processors/aggregators/llm_context";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import {
  GEMINI_PLACEHOLDER_THOUGHT_SIGNATURE,
  geminiFunctionDeclarations,
  geminiSupportsFileUrl,
  geminiTextBookmarkMatches,
} from "./gemini_adapter.ts";

type Dict = Record<string, any>;

const MODEL_STEP_TYPES = ["model_output", "function_call", "thought"];

const STEP_TYPES = ["user_input", "function_result", ...MODEL_STEP_TYPES];

// GEMINI_PLACEHOLDER_THOUGHT_SIGNATURE is already base64 text.
const PLACEHOLDER_SIGNATURE = GEMINI_PLACEHOLDER_THOUGHT_SIGNATURE;

/** Context-based parameters for invoking the Gemini Interactions API. */
export interface GeminiInteractionsLLMInvocationParams {
  system_instruction: string | null;
  input: Dict[];
  tools: Dict[] | NotGiven;
}

/** Options for `GeminiInteractionsLLMAdapter.getLlmInvocationParams()`. */
export interface GeminiInteractionsLLMInvocationParamsOptions {
  /** Optional system instruction from service settings or `runInference`. */
  systemInstruction?: string | null;
}

/** The Interactions content type for a MIME type. */
function mediaType(mimeType: string): string {
  for (const media of ["image", "audio", "video"]) {
    if (mimeType.startsWith(`${media}/`)) {
      return media;
    }
  }
  return "document";
}

/** A content item for a base64 data URL (`data:<mime>;base64,<data>`). */
function dataUrlItem(url: string, mimeType: string | null = null): Dict {
  const comma = url.indexOf(",");
  if (comma < 0) {
    throw new RangeError("not enough values to unpack (expected 2, got 1)");
  }
  const header = url.slice(0, comma);
  const data = url.slice(comma + 1);
  let resolvedMime = mimeType;
  if (!resolvedMime) {
    const colon = header.indexOf(":");
    if (colon < 0) {
      throw new RangeError("list index out of range");
    }
    resolvedMime = header.slice(colon + 1).split(";", 1)[0] as string;
  }
  return { type: mediaType(resolvedMime), mime_type: resolvedMime, data };
}

/** A tool message's content as a function result: a JSON object, or text. */
function functionResult(content: unknown): Dict | string {
  const isDict = (v: unknown): v is Dict =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (isDict(content)) {
    return content;
  }
  if (typeof content !== "string") {
    return pyJsonDumps(content);
  }
  let decoded: unknown;
  try {
    decoded = pyJsonLoads(content);
  } catch (e) {
    rethrowIfCancelled(e);
    return content;
  }
  return isDict(decoded) ? (decoded as Dict) : content;
}

/**
 * Encode a thought signature for the wire.
 *
 * Signatures are stored as raw bytes; a string is already in the base64 form
 * the API takes.
 */
function encodeSignature(signature: Uint8Array | string): string {
  if (signature instanceof Uint8Array) {
    return bytesToBase64(signature);
  }
  return signature;
}

/** The decoded size of base64 text, as `len(base64.b64decode(...))`. */
function base64DecodedLength(data: string): number {
  const stripped = data.replace(/=+$/, "");
  return Math.floor((stripped.length * 3) / 4);
}

/** The byte length of a blob's data, which is raw bytes or base64 text. */
function blobLength(data: unknown): number | null {
  if (data instanceof Uint8Array) {
    return data.length;
  }
  if (typeof data === "string") {
    return base64DecodedLength(data);
  }
  return null;
}

/** Whether a thought signature's bookmark names this step. */
function bookmarkMatches(bookmark: Dict, step: Dict): boolean {
  const callId = bookmark.function_call;
  if (callId) {
    return step.type === "function_call" && step.id === callId;
  }
  if (step.type !== "model_output") {
    return false;
  }
  const text = bookmark.text;
  if (text) {
    const stepText = (step.content as Dict[]).map((item) => item.text ?? "").join("");
    return geminiTextBookmarkMatches(text, stepText);
  }
  const inlineData = bookmark.inline_data;
  if (inlineData != null) {
    const length = blobLength((inlineData as Dict).data);
    // Matching in conversation order, the size is enough to tell images apart.
    return (
      length !== null &&
      (step.content as Dict[]).some(
        (item) => "data" in item && base64DecodedLength(item.data) === length,
      )
    );
  }
  return false;
}

/**
 * Gemini Interactions API adapter for Pipecat.
 *
 * Converts an LLM context into the Interactions API's list of steps:
 *
 * - user messages become `user_input` steps, and tool results
 *   `function_result` steps
 * - assistant messages become `model_output` and `function_call` steps
 * - a stored thought signature becomes a `thought` step ahead of the step
 *   it belongs to
 *
 * Thought signatures are read in the form `GoogleLLMService` stores them,
 * so a context carries them between the two Gemini services.
 */
export class GeminiInteractionsLLMAdapter extends BaseLLMAdapter<GeminiInteractionsLLMInvocationParams> {
  // (adaptation, tool name) pairs already reported, so a tool set needing
  // them warns once rather than on every inference.
  protected _warnedSchemaAdaptations = new Set<string>();
  protected _warnedUnsupportedSpecificMessage = false;

  /**
   * The identifier used in LLMSpecificMessage instances for Google.
   *
   * Shared with `GeminiLLMAdapter`, so the thought signatures either Gemini
   * service stores serve both.
   */
  get idForLlmSpecificMessages(): string {
    return "google";
  }

  /** The Gemini developer API consumes its own Files API URIs; other URLs must be inlined. */
  override supportsFileUrl(url: string, _mimeType: string): boolean {
    return geminiSupportsFileUrl(url);
  }

  /**
   * Get Interactions API invocation parameters from a universal LLM context.
   *
   * The steps always end on the user's side: the API rejects an input that
   * ends with a model turn.
   *
   * @param context The LLM context containing messages, tools, etc.
   * @param options.systemInstruction Optional system instruction from service
   *   settings or `runInference`.
   * @returns Parameters for the Interactions API.
   */
  async getLlmInvocationParams(
    context: LLMContext,
    options: GeminiInteractionsLLMInvocationParamsOptions = {},
  ): Promise<GeminiInteractionsLLMInvocationParams> {
    const systemInstruction = options.systemInstruction ?? null;
    await this.prepareFileContent(context);

    const messages = [...this.getMessages(context)];
    let contextSystem: string | null = null;
    if (messages.length > 0 && !(messages[0] instanceof LLMSpecificMessage)) {
      contextSystem = this._extractInitialSystem(messages as Dict[], { systemInstruction });
    }

    let steps: Dict[];
    try {
      steps = this._toSteps(messages);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new LLMContextConversionError(e);
    }
    if (steps.length === 0 || MODEL_STEP_TYPES.includes(steps[steps.length - 1]?.type)) {
      steps.push({ type: "user_input", content: [{ type: "text", text: "." }] });
    }

    return {
      system_instruction: this._resolveSystemInstruction(contextSystem, systemInstruction, {
        discardContextSystem: true,
      }),
      input: steps,
      // NOTE: LLMContext's tools are guaranteed to be a ToolsSchema (or NOT_GIVEN)
      tools: this.fromStandardTools(context.tools) as Dict[] | NotGiven,
    };
  }

  /**
   * Convert tool schemas to the Interactions API's tool format.
   *
   * Each standard tool becomes a `function` tool, with its schema adapted to
   * the subset Gemini accepts, and custom Gemini tools are included.
   *
   * @param toolsSchema The tools schema containing standard and custom tool definitions.
   * @returns List of tool definitions formatted for the Interactions API.
   */
  toProviderToolsFormat(toolsSchema: ToolsSchema): Dict[] {
    const tools: Dict[] = geminiFunctionDeclarations(
      toolsSchema.standardTools,
      this._warnedSchemaAdaptations,
    ).map((declaration) => ({ type: "function", ...declaration }));
    if (toolsSchema.customTools) {
      tools.push(
        ...GeminiInteractionsLLMAdapter.toInteractionsTools(
          toolsSchema.customTools[AdapterType.GEMINI] ?? [],
        ),
      );
    }
    return tools;
  }

  /**
   * Convert tools in Gemini's `generateContent` format to the Interactions API's.
   *
   * A `function_declarations` entry becomes one `function` tool per
   * declaration, and a built-in tool keyed by its name, such as
   * `{ google_search: {} }`, becomes that tool's `type`. A tool already
   * carrying a `type` passes through as it is.
   *
   * @param tools Tools in Gemini's `generateContent` format, as dicts.
   * @returns The same tools in the Interactions API's format.
   */
  static toInteractionsTools(tools: unknown[]): Dict[] {
    const converted: Dict[] = [];
    for (const tool of tools) {
      if (tool === null || typeof tool !== "object" || Array.isArray(tool) || "type" in tool) {
        converted.push(tool as Dict);
      } else if ("function_declarations" in tool) {
        for (const declaration of (tool as Dict).function_declarations as Dict[]) {
          converted.push({ type: "function", ...declaration });
        }
      } else {
        for (const [name, config] of Object.entries(tool as Dict)) {
          converted.push({ type: name, ...(config || {}) });
        }
      }
    }
    return converted;
  }

  /**
   * Get the context's steps in a format ready for logging.
   *
   * Media data and thought signatures are replaced with `"..."`.
   *
   * @param context The LLM context containing messages.
   * @returns List of steps in a format ready for logging.
   */
  getMessagesForLogging(context: LLMContext): Record<string, unknown>[] {
    const steps: Dict[] = structuredClone(
      this._toSteps(this.getMessages(context), { resolveFiles: false }),
    );
    for (const step of steps) {
      if ("signature" in step) {
        step.signature = "...";
      }
      for (const item of (step.content ?? []) as Dict[]) {
        if ("data" in item) {
          item.data = "...";
        }
      }
    }
    return steps;
  }

  /** Convert context messages to steps, thought signatures included. */
  protected _toSteps(
    messages: LLMContextMessage[],
    options: { resolveFiles?: boolean } = {},
  ): Dict[] {
    const resolveFiles = options.resolveFiles ?? true;
    let steps: Dict[] = [];
    const signatures: Dict[] = [];
    const toolNames: Record<string, string> = {};

    for (const message of messages) {
      if (message instanceof LLMSpecificMessage) {
        const specific = message.message as unknown;
        const isDict =
          specific !== null && typeof specific === "object" && !Array.isArray(specific);
        if (isDict && (specific as Dict).type === "thought_signature") {
          signatures.push(specific as Dict);
        } else if (isDict && STEP_TYPES.includes((specific as Dict).type)) {
          steps.push(specific as Dict);
        } else {
          this._warnUnsupportedSpecificMessage();
        }
        continue;
      }
      steps.push(...this._messageSteps(message, toolNames, resolveFiles));
    }

    steps = GeminiInteractionsLLMAdapter._insertThoughtSteps(steps, signatures);
    steps = GeminiInteractionsLLMAdapter._regroupParallelCalls(steps);
    return GeminiInteractionsLLMAdapter._startModelTurnsWithThoughts(steps);
  }

  /** Convert one standard context message to steps. */
  protected _messageSteps(
    message: unknown,
    toolNames: Record<string, string>,
    resolveFiles: boolean,
  ): Dict[] {
    const msg = message as Dict;
    const role = msg.role;
    const content = msg.content;

    if (role === "tool") {
      const callId: string = msg.tool_call_id || "";
      const step: Dict = {
        type: "function_result",
        call_id: callId,
        result: functionResult(content),
      };
      if (Object.hasOwn(toolNames, callId)) {
        step.name = toolNames[callId];
      }
      return [step];
    }

    const items = this._contentItems(content, resolveFiles);

    if (role === "assistant") {
      const steps: Dict[] = items.length > 0 ? [{ type: "model_output", content: items }] : [];
      for (const call of (msg.tool_calls || []) as Dict[]) {
        const fn = call.function;
        toolNames[call.id] = fn.name;
        steps.push({
          type: "function_call",
          id: call.id,
          name: fn.name,
          arguments: pyJsonLoads(fn.arguments || "{}"),
        });
      }
      return steps;
    }

    // The Interactions API has no other roles; a non-initial system or
    // developer message speaks for the user.
    return items.length > 0 ? [{ type: "user_input", content: items }] : [];
  }

  /** Convert a message's content to Interactions content items. */
  protected _contentItems(content: unknown, resolveFiles: boolean): Dict[] {
    if (content === null || content === undefined) {
      return [];
    }
    if (typeof content === "string") {
      return content ? [{ type: "text", text: content }] : [];
    }

    const items: Dict[] = [];
    for (const c of content as Dict[]) {
      const kind = c.type;
      if (kind === "text") {
        if (c.text) {
          items.push({ type: "text", text: c.text });
        }
      } else if (kind === "image_url") {
        const url: string = c.image_url.url;
        if (url.startsWith("data:")) {
          items.push(dataUrlItem(url));
        } else {
          items.push({ type: "image", uri: url });
        }
      } else if (kind === "input_audio") {
        items.push({ type: "audio", mime_type: "audio/wav", data: c.input_audio.data });
      } else if (kind === "file_base64") {
        items.push(dataUrlItem(c.file.file_data, c.file.mime_type));
      } else if (kind === "file_url") {
        const file = c.file;
        const resolved = resolveFiles ? this.inlinedFileContent(file) : null;
        if (resolved === null) {
          items.push({
            type: mediaType(file.mime_type),
            mime_type: file.mime_type,
            uri: file.url,
          });
        } else {
          // Base64 adapters cache the data URL form.
          items.push(dataUrlItem(resolved as string, file.mime_type));
        }
      } else if (kind === "file_data") {
        const file = c.file_data;
        const mimeType: string = file.mime_type || "";
        const item: Dict = { type: mediaType(mimeType), uri: file.file_uri ?? null };
        if (mimeType) {
          item.mime_type = mimeType;
        }
        items.push(item);
      }
    }
    return items;
  }

  /**
   * Put each stored signature, as a thought step, ahead of the step it belongs to.
   *
   * A signature's bookmark names the function call, text or image it was
   * received with. Signatures are stored in conversation order, so each one is
   * matched among the model steps after the previous match.
   */
  protected static _insertThoughtSteps(steps: Dict[], signatures: Dict[]): Dict[] {
    const thoughts = new Map<number, string>();
    let start = 0;
    for (const entry of signatures) {
      const signature = entry.signature;
      const bookmark = entry.bookmark;
      // Python truthiness: empty bytes, strings and dicts are falsy.
      if (
        !signature ||
        (signature instanceof Uint8Array && signature.length === 0) ||
        !bookmark ||
        Object.keys(bookmark).length === 0
      ) {
        continue;
      }
      for (let i = start; i < steps.length; i++) {
        const step = steps[i] as Dict;
        if (MODEL_STEP_TYPES.includes(step.type) && bookmarkMatches(bookmark, step)) {
          thoughts.set(i, encodeSignature(signature));
          start = i + 1;
          break;
        }
      }
    }

    if (thoughts.size === 0) {
      return steps;
    }
    const result: Dict[] = [];
    steps.forEach((step, i) => {
      const thought = thoughts.get(i);
      if (thought !== undefined) {
        result.push({ type: "thought", signature: thought });
      }
      result.push(step);
    });
    return result;
  }

  /**
   * Put a batch of parallel calls back together, ahead of their results.
   *
   * The context stores each call with its result right after it, while the
   * model made the batch's calls in one turn and signed only the first. So a
   * signed call starts a batch, the unsigned calls and the results that follow
   * it belong to it, and the next thought step ends it.
   */
  protected static _regroupParallelCalls(steps: Dict[]): Dict[] {
    const result: Dict[] = [];
    let i = 0;
    while (i < steps.length) {
      const step = steps[i] as Dict;
      if (
        !(step.type === "thought" && i + 1 < steps.length && steps[i + 1]?.type === "function_call")
      ) {
        result.push(step);
        i += 1;
        continue;
      }
      const calls: Dict[] = [step];
      const results: Dict[] = [];
      i += 1;
      while (
        i < steps.length &&
        ((steps[i] as Dict).type === "function_call" ||
          (steps[i] as Dict).type === "function_result")
      ) {
        ((steps[i] as Dict).type === "function_call" ? calls : results).push(steps[i] as Dict);
        i += 1;
      }
      result.push(...calls, ...results);
    }
    return result;
  }

  /**
   * Open each model turn that needs a thought step with one.
   *
   * A model turn is a run of steps between the user's. The API rejects a model
   * turn holding a thought step that doesn't open with one, which a context
   * produces when it stores a model's text and its function calls as separate
   * messages, so that turn's first thought step moves to its start. It also
   * rejects function calls with no thought step, which is how calls from
   * another provider or the application look, so those turns open with the
   * placeholder signature Google documents for them.
   */
  protected static _startModelTurnsWithThoughts(steps: Dict[]): Dict[] {
    const result: Dict[] = [];
    let turn: Dict[] = [];

    const flush = () => {
      const index = turn.findIndex((s) => s.type === "thought");
      if (index >= 0) {
        const [thought] = turn.splice(index, 1);
        turn.unshift(thought as Dict);
      } else if (turn.some((s) => s.type === "function_call")) {
        turn.unshift({ type: "thought", signature: PLACEHOLDER_SIGNATURE });
      }
      result.push(...turn);
      turn = [];
    };

    for (const step of steps) {
      if (MODEL_STEP_TYPES.includes(step.type)) {
        turn.push(step);
      } else {
        flush();
        result.push(step);
      }
    }
    flush();
    return result;
  }

  protected _warnUnsupportedSpecificMessage(): void {
    if (this._warnedUnsupportedSpecificMessage) {
      return;
    }
    this._warnedUnsupportedSpecificMessage = true;
    logger.warning(
      "Skipping Google-specific context messages the Interactions API can't take. " +
        "Only thought signatures and Interactions steps are sent.",
    );
  }
}

/**
 * Gemini Interactions API adapter for Vertex AI.
 *
 * Identical to `GeminiInteractionsLLMAdapter` except for file URL support:
 * Vertex reads `gs://` URIs directly through its own IAM.
 */
export class GeminiInteractionsVertexLLMAdapter extends GeminiInteractionsLLMAdapter {
  /** Vertex additionally consumes `gs://` URIs directly. */
  override supportsFileUrl(url: string, mimeType: string): boolean {
    return url.startsWith("gs://") || super.supportsFileUrl(url, mimeType);
  }
}
