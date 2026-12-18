// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/google/interactions/llm.py

/**
 * Google Gemini LLM service using the Interactions API.
 *
 * Porting notes:
 * - The client is `GoogleGenAI` from `@google/genai`; its `interactions`
 *   resource takes the request dict and yields the events with the same
 *   snake_case keys as the Python SDK, so the request and the event handling
 *   carry over unchanged. Requests and events are plain dicts here.
 * - Upstream checks at construction that the installed google-genai is
 *   >= 2.0.0 (`StepStart`). `@google/genai` ships the Interactions API in the
 *   version pipedog depends on, so the check is not ported.
 * - `traced_llm` decorates `process_frame` upstream. Tracing wraps a method
 *   whose first argument is the context, so here it wraps `_processContext`,
 *   as every other LLM service does.
 * - An abandoned stream is released by aborting its request (the signal
 *   `streamWithRetry` hands to `openStream`).
 * - The JS client keeps no session to close; `_closeClient` closes a client
 *   that exposes `aclose()` (e.g. an injected one).
 * - The `ClientError`'s HTTP `status_code` is read from the JS SDK's `status`.
 */

import { GoogleGenAI, type HttpOptions, type SafetySetting } from "@google/genai";
import { rethrowIfCancelled, TimeoutError } from "@pipedog/asyncio";
import {
  type BaseLLMAdapter,
  LLMContextConversionError,
} from "@pipedog/core/adapters/llm/base_llm_adapter";
import {
  type CancelFrame,
  type EndFrame,
  type Frame,
  FunctionCallFromLLM,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesAppendFrame,
  LLMThoughtEndFrame,
  LLMThoughtStartFrame,
  LLMThoughtTextFrame,
} from "@pipedog/core/frames/frames";
import { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import type { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import type { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { LLMService, type LLMServiceOptions } from "@pipedog/core/services/llm_service";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import { tracedLlm } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven } from "@pipedog/core/utils/types";
import { geminiThoughtSignatureMessage } from "../gemini_adapter.ts";
import {
  GeminiInteractionsLLMAdapter,
  type GeminiInteractionsLLMInvocationParams,
} from "../gemini_interactions_adapter.ts";
import { GoogleLLMSettings, type GoogleLLMSettingsOptions, GoogleThinkingConfig } from "../llm.ts";
import {
  _thinkingDefault,
  geminiApiHttpOptions,
  streamWithRetry,
  updateGoogleClientHttpOptions,
} from "../utils.ts";

type Dict = Record<string, unknown>;

export interface GoogleInteractionsLLMSettingsOptions extends GoogleLLMSettingsOptions {}

/**
 * Settings for GoogleInteractionsLLMService.
 *
 * The same settings as GoogleLLMSettings, so a service's settings carry over
 * between the two Gemini services. The Interactions API has no `topK`,
 * `frequencyPenalty` or `presencePenalty`, and controls thinking by level
 * only.
 *
 * - `thinking`: thinking configuration. `thinkingLevel` and `includeThoughts`
 *   apply; a `thinkingBudget` is ignored. If this is not provided, Pipecat
 *   sends the lowest thinking level Google documents for the model, for the
 *   fastest responses, and logs what it sent. Models Pipecat doesn't list,
 *   and any model when `useProviderThinkingDefault` is set, run at Google's
 *   default.
 * - `safetySettings`: content safety filters, as a list of `SafetySetting`.
 *   Each entry pairs a harm category with the threshold at which content is
 *   blocked. Categories left unspecified keep the Gemini API defaults.
 */
export class GoogleInteractionsLLMSettings extends GoogleLLMSettings {
  constructor(options: GoogleInteractionsLLMSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** The part of the GenAI client this service uses. */
export interface GoogleInteractionsClient {
  interactions: {
    create(params: Dict, options?: Dict): Promise<unknown>;
  };
}

export interface GoogleInteractionsLLMServiceOptions extends LLMServiceOptions {
  /** Google AI API key for authentication. */
  apiKey: string;
  /** Runtime-updatable settings for this service. */
  settings?: GoogleInteractionsLLMSettings | null;
  /**
   * Tools to offer the model when the context has none, in Gemini's
   * `generateContent` format or the Interactions API's.
   */
  tools?: Dict[] | null;
  /** Configuration for tool usage, in Gemini's `generateContent` format (`function_calling_config`). */
  toolConfig?: Dict | null;
  /** HTTP options for the client. */
  httpOptions?: HttpOptions | null;
  /**
   * How long to wait for the next event of a streamed response before giving
   * up on it, in seconds. Bounds the wait when the API accepts a request and
   * then stops producing without closing the stream. `null` waits
   * indefinitely. Default 20.
   */
  streamIdleTimeoutSecs?: number | null;
  /**
   * How long to wait for the first event before giving up on the request and
   * re-issuing it, in seconds, when `retryOnTimeout` is set. Default 5.
   */
  retryTimeoutSecs?: number | null;
  /**
   * Whether to re-issue the request once if the first event doesn't arrive
   * within `retryTimeoutSecs`. Default false.
   */
  retryOnTimeout?: boolean;
}

/**
 * Google Gemini LLM service using the Interactions API.
 *
 * Takes the same settings as GoogleLLMService, and the two read each other's
 * thought signatures from the context, so a conversation can move between
 * them.
 *
 * Each request carries the full context with `store=false`, so Google keeps
 * no copy of the conversation. Sending only the new turns, with
 * `previous_interaction_id`, would need `store=true`, which retains every
 * interaction on Google's servers for days; the Interactions API has no
 * connection-local alternative like the OpenAI Responses WebSocket mode.
 *
 * @example
 * ```ts
 * const llm = new GoogleInteractionsLLMService({
 *   apiKey: process.env.GOOGLE_API_KEY!,
 *   settings: new GoogleInteractionsLLMService.Settings({
 *     systemInstruction: "You are a helpful assistant.",
 *   }),
 * });
 * ```
 */
export class GoogleInteractionsLLMService extends LLMService<
  GeminiInteractionsLLMAdapter & BaseLLMAdapter
> {
  static Settings = GoogleInteractionsLLMSettings;
  declare protected _settings: GoogleInteractionsLLMSettings;

  static ThinkingConfig = GoogleThinkingConfig;

  static override adapterClass = GeminiInteractionsLLMAdapter;

  static override supportsResponseSchema = true;

  protected _apiKey: string;
  protected _httpOptions: HttpOptions;
  protected _tools: Dict[] | null;
  protected _toolConfig: Dict | null;
  protected _streamIdleTimeoutSecs: number | null;
  protected _retryTimeoutSecs: number | null;
  protected _retryOnTimeout: boolean;
  protected _warnedUnsupported: Set<string> = new Set();
  /** The model name the API reports serving the request (read by tracing). */
  protected _fullModelName = "";
  protected _client: (GoogleInteractionsClient | GoogleGenAI) | null = null;

  static {
    GoogleInteractionsLLMService.prototype._processContext = tracedLlm(
      GoogleInteractionsLLMService.prototype._processContext,
    );
  }

  /**
   * Initialize the service.
   *
   * @param options.apiKey Google AI API key for authentication.
   * @param options.settings Runtime-updatable settings for this service.
   * @param options.tools Tools to offer the model when the context has none,
   *   in Gemini's `generateContent` format or the Interactions API's.
   * @param options.toolConfig Configuration for tool usage, in Gemini's
   *   `generateContent` format (`function_calling_config`).
   * @param options.httpOptions HTTP options for the client.
   * @param options.streamIdleTimeoutSecs How long to wait for the next event
   *   of a streamed response before giving up on it. Bounds the wait when the
   *   API accepts a request and then stops producing without closing the
   *   stream. Set to `null` to wait indefinitely.
   * @param options.retryTimeoutSecs How long to wait for the first event
   *   before giving up on the request and re-issuing it, when
   *   `retryOnTimeout` is set.
   * @param options.retryOnTimeout Whether to re-issue the request once if the
   *   first event doesn't arrive within `retryTimeoutSecs`.
   *   Other options are passed to the parent class.
   */
  constructor(options: GoogleInteractionsLLMServiceOptions) {
    const defaultSettings = new GoogleInteractionsLLMSettings({
      model: "gemini-3.6-flash",
      systemInstruction: null,
      maxTokens: 4096,
      temperature: null,
      topK: null,
      topP: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: false,
      userTurnCompletionConfig: null,
      thinking: null,
      safetySettings: null,
      extra: {},
    });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({ ...options, settings: defaultSettings });

    this._apiKey = options.apiKey;
    this._httpOptions = updateGoogleClientHttpOptions(options.httpOptions ?? null) as HttpOptions;
    this._tools = options.tools ?? null;
    this._toolConfig = options.toolConfig ?? null;
    this._streamIdleTimeoutSecs =
      options.streamIdleTimeoutSecs === undefined ? 20.0 : options.streamIdleTimeoutSecs;
    this._retryTimeoutSecs =
      options.retryTimeoutSecs === undefined ? 5.0 : options.retryTimeoutSecs;
    this._retryOnTimeout = options.retryOnTimeout ?? false;

    this._client = null;
    this.createClient();
  }

  /** Create the Gemini client instance. Subclasses can override this. */
  createClient(): void {
    this._client = new GoogleGenAI({
      apiKey: this._apiKey,
      httpOptions: geminiApiHttpOptions(this._httpOptions) as HttpOptions,
    });
  }

  /**
   * Check if the service can generate usage metrics.
   *
   * @returns True, as the Interactions API reports token usage.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Whether a model can enforce a response schema.
   *
   * @param model The model name.
   */
  static override modelSupportsResponseSchema(_model: string): boolean {
    return true;
  }

  /**
   * Run a one-shot, out-of-band (i.e. out-of-pipeline) inference with the
   * given LLM context.
   *
   * @param context The LLM context containing conversation history.
   * @param options.maxTokens Optional maximum number of tokens to generate.
   *   If provided, overrides the service's default max_tokens setting.
   * @param options.systemInstruction Optional system instruction to use for
   *   this inference. If provided, overrides any system instruction in the
   *   context.
   * @param options.responseSchema Optional JSON schema the reply must follow.
   *   The service asks the provider to enforce it, so the reply is JSON text
   *   matching the schema.
   * @returns The LLM's response as a string, or null if no response is
   *   generated.
   */
  override async runInference(
    context: LLMContext,
    options: {
      maxTokens?: number | null;
      systemInstruction?: string | null;
      responseSchema?: Dict | null;
    } = {},
  ): Promise<string | null> {
    const params = (await this.getLlmAdapter().getLlmInvocationParams(context, {
      systemInstruction: options.systemInstruction || assertGiven(this._settings.systemInstruction),
    })) as GeminiInteractionsLLMInvocationParams;
    const request = this._buildRequest(params);
    if (options.maxTokens !== undefined && options.maxTokens !== null) {
      const generationConfig = (request.generation_config ?? {}) as Dict;
      request.generation_config = generationConfig;
      generationConfig.max_output_tokens = options.maxTokens;
    }

    const responseSchema = this._checkResponseSchema(options.responseSchema);
    if (responseSchema !== null) {
      request.response_format = {
        type: "text",
        mime_type: "application/json",
        schema: responseSchema,
      };
    }

    if (this._client === null) {
      throw new Error("assertion failed: client is null");
    }
    const interaction = (await (this._client as GoogleInteractionsClient).interactions.create(
      request,
    )) as Dict;

    const status = interaction.status as string | undefined | null;
    if (status !== "completed" && status !== "requires_action") {
      logger.warning(`${this}: response incomplete, the interaction ended ${status}`);
    }

    let text = "";
    for (const step of (interaction.steps as Dict[] | null | undefined) ?? []) {
      if (step.type !== "model_output") {
        continue;
      }
      for (const item of (step.content as Dict[] | null | undefined) ?? []) {
        if (item.text) {
          text += item.text as string;
        }
      }
    }
    return text || null;
  }

  /**
   * Process incoming frames and handle different frame types.
   *
   * @param frame The frame to process.
   * @param direction Direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof LLMContextFrame) {
      await this._processContext(frame.context);
    } else {
      await this.pushFrame(frame, direction);
    }
  }

  /** Override stop to gracefully close the client. */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._closeClient();
  }

  /** Override cancel to gracefully close the client. */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._closeClient();
  }

  /** Release resources held by the service. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._closeClient();
  }

  protected async _closeClient(): Promise<void> {
    if (!this._client) {
      return;
    }
    try {
      await (this._client as { aclose?: () => Promise<void> }).aclose?.();
    } catch (e) {
      rethrowIfCancelled(e);
      // Do nothing - we're shutting down anyway
    } finally {
      this._client = null;
    }
  }

  /** Build an Interactions API request from the context's invocation params. */
  protected _buildRequest(params: GeminiInteractionsLLMInvocationParams): Dict {
    const model = assertGiven(this._settings.model);
    const request: Dict = { model, input: params.input, store: false };

    if (params.system_instruction) {
      request.system_instruction = params.system_instruction;
    }

    const tools = params.tools;
    if (Array.isArray(tools) && tools.length > 0) {
      request.tools = tools;
    } else if (this._tools && this._tools.length > 0) {
      request.tools = GeminiInteractionsLLMAdapter.toInteractionsTools(this._tools);
    }

    const generationConfig: Dict = {};
    const candidates: [string, unknown][] = [
      ["temperature", this._settings.temperature],
      ["top_p", this._settings.topP],
      ["max_output_tokens", this._settings.maxTokens],
      ["seed", this._settings.seed],
    ];
    for (const [key, value] of candidates) {
      if (value !== null && value !== undefined) {
        generationConfig[key] = value;
      }
    }
    for (const [name, field] of [
      ["top_k", "topK"],
      ["frequency_penalty", "frequencyPenalty"],
      ["presence_penalty", "presencePenalty"],
    ] as const) {
      if ((this._settings as unknown as Dict)[field] !== null) {
        this._warnUnsupported(name, `the Interactions API has no ${name}`);
      }
    }

    const thinking = assertGiven(this._settings.thinking);
    if (thinking) {
      if (thinking.thinkingLevel !== null) {
        generationConfig.thinking_level = thinking.thinkingLevel;
      }
      if (thinking.includeThoughts !== null) {
        generationConfig.thinking_summaries = thinking.includeThoughts ? "auto" : "none";
      }
      if (thinking.thinkingBudget !== null) {
        this._warnUnsupported(
          "thinking_budget",
          "the Interactions API controls thinking by thinking_level only",
        );
      }
    }

    if (this._toolConfig && Object.keys(this._toolConfig).length > 0) {
      generationConfig.tool_choice = _toolChoice(this._toolConfig);
    }

    if (Object.keys(generationConfig).length > 0) {
      request.generation_config = generationConfig;
    }

    const safetySettings = assertGiven(this._settings.safetySettings);
    if (safetySettings && safetySettings.length > 0) {
      request.safety_settings = safetySettings.map((s) => _safetySetting(s));
    }

    for (const [key, value] of Object.entries(this._settings.extra ?? {})) {
      if (key === "generation_config" && isDict(value)) {
        request.generation_config = {
          ...((request.generation_config as Dict | undefined) ?? {}),
          ...value,
        };
      } else {
        request[key] = value;
      }
    }

    // Applied last, so an explicit thinking level from the settings or from
    // extra wins over the low-latency default.
    this._maybeApplyThinkingDefault(request);

    return request;
  }

  /**
   * Send the model's lowest thinking level when none is configured.
   *
   * Applies the model's entry in `_THINKING_DEFAULTS`. Gemini 2.5 models,
   * which take a budget, run at Google's default, since the Interactions API
   * takes no budget.
   *
   * @param request The request dict (modified in place).
   */
  protected _maybeApplyThinkingDefault(request: Dict): void {
    if ("thinking_level" in ((request.generation_config as Dict | undefined) ?? {})) {
      return;
    }
    const model = assertGiven(this._settings.model) || "";
    const [thinking, canThink] = _thinkingDefault(model, { levelsOnly: true });
    this._applyThinkingDefault(
      request,
      model,
      thinking !== null ? { generation_config: thinking } : null,
      {
        canThink,
        provider: "Google",
        settingsFields: "`thinking`",
      },
    );
  }

  protected _warnUnsupported(name: string, reason: string): void {
    if (this._warnedUnsupported.has(name)) {
      return;
    }
    this._warnedUnsupported.add(name);
    logger.warning(`${this}: ignoring ${name}, since ${reason}`);
  }

  /** Yield a request's stream events, re-issuing the request once if it stalls. */
  protected async *_streamEvents(request: Dict): AsyncGenerator<unknown, void, unknown> {
    if (this._client === null) {
      throw new Error("assertion failed: client is null");
    }
    const client = this._client as GoogleInteractionsClient;

    const openStream = async (signal: AbortSignal): Promise<AsyncIterator<unknown>> => {
      // With stream=true, the call returns the event stream.
      const stream = (await client.interactions.create(
        { ...request, stream: true },
        { signal },
      )) as AsyncIterable<unknown>;
      return stream[Symbol.asyncIterator]();
    };

    yield* streamWithRetry<unknown>(openStream, {
      idleTimeout: this._streamIdleTimeoutSecs,
      retryTimeout: this._retryTimeoutSecs,
      retryOnTimeout: this._retryOnTimeout,
      label: String(this),
    });
  }

  protected async _processContext(context: LLMContext): Promise<void> {
    await this.pushFrame(new LLMFullResponseStartFrame());

    let usage: Dict | null = null;
    try {
      const adapter = this.getLlmAdapter();
      const params = (await adapter.getLlmInvocationParams(context, {
        systemInstruction: assertGiven(this._settings.systemInstruction),
      })) as GeminiInteractionsLLMInvocationParams;
      this._logLlmResponse(context);
      const request = this._buildRequest(params);

      await this.startTtfbMetrics();
      const response = new _ResponseState(context);
      const events = this._streamEvents(request);
      try {
        for await (const event of events) {
          usage = (await this._handleEvent(event as Dict, response)) ?? usage;
        }
      } finally {
        await events.return(undefined);
      }
      await this.runFunctionCalls(response.functionCalls);
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof TimeoutError) {
        await this._callEventHandler("on_completion_timeout");
        await this.pushError("LLM completion timeout", { exception: e });
      } else if (e instanceof LLMContextConversionError) {
        await this.pushError(e.message, { exception: e });
        // A conversion failure (e.g. corrupt base64 data) can't reach the
        // API at all, but is just as much evidence of an invalid file as a
        // rejection from Gemini itself, so it gets the same best-effort
        // cleanup.
        context.removeInvalidFileMessage();
      } else {
        // The API rejects a bad request (unsupported MIME type, corrupt
        // bytes, etc.) with a 400 that doesn't say which field was invalid,
        // which is grounds to remove a pending file message on a best-effort
        // basis. When one is removed, the fault lay in application-supplied
        // content and the context is repaired, so the error is pushed as
        // APPLICATION.
        const removed =
          (e as { status?: unknown } | null)?.status === 400 && context.removeInvalidFileMessage();
        await this.pushError(
          `Unknown error occurred: ${e instanceof Error ? e.message : String(e)}`,
          {
            exception: e,
            category: removed ? ErrorCategory.APPLICATION : null,
          },
        );
      }
    } finally {
      await this.startLlmUsageMetrics(_tokenUsage(usage));
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }

  /** Act on one stream event. Returns the response's usage when the event carries it. */
  protected async _handleEvent(event: Dict, response: _ResponseState): Promise<Dict | null> {
    const eventType = event.event_type;

    if (eventType === "step.start") {
      // A leading lifecycle event carries no model output, so TTFB ends at
      // the first step.
      await this.stopTtfbMetrics();
      const step = event.step as Dict;
      const index = event.index as number;
      response.steps.set(index, step.type as string);
      if (step.type === "function_call") {
        // A turn that only calls tools produces no answer text, so the call
        // itself is what the caller gets and TTFAT ends here rather than
        // going unmeasured.
        await this.stopTtfatMetrics();
        response.calls.set(index, {
          id: step.id as string,
          name: step.name as string,
          arguments: "",
          initial: (step.arguments as Dict | null | undefined) || {},
        });
      }
      await this._bookmarkPendingSignature(response, index);
    } else if (eventType === "step.delta") {
      const delta = event.delta as Dict;
      const index = event.index as number;
      if (delta.type === "text") {
        response.text.set(index, (response.text.get(index) ?? "") + (delta.text as string));
        await this._pushLlmText(delta.text as string);
      } else if (delta.type === "arguments_delta") {
        const call = response.calls.get(index);
        if (call) {
          call.arguments += (delta.arguments as string | null | undefined) || "";
        }
      } else if (delta.type === "thought_summary") {
        const text = (delta.content as Dict | null | undefined)?.text as string | undefined;
        if (text) {
          // The summary arrives whole, so it is bracketed on its own.
          await this.pushFrame(new LLMThoughtStartFrame());
          await this.pushFrame(new LLMThoughtTextFrame({ text }));
          await this.pushFrame(new LLMThoughtEndFrame());
        }
      } else if (delta.type === "thought_signature" && delta.signature) {
        response.pendingSignature = delta.signature as string;
      }
    } else if (eventType === "step.stop") {
      const index = event.index as number;
      const call = response.calls.get(index) ?? null;
      response.calls.delete(index);
      if (call !== null) {
        response.functionCalls.push(this._functionCall(response.context, call));
      } else if (index === response.textBookmarkIndex) {
        await this._storeSignature(response, { text: response.text.get(index) ?? "" });
      }
    } else if (eventType === "interaction.completed") {
      const interaction = event.interaction as Dict;
      this._fullModelName = interaction.model as string;
      if (interaction.status !== "completed" && interaction.status !== "requires_action") {
        logger.warning(`${this}: response incomplete, the interaction ended ${interaction.status}`);
      } else if (
        response.functionCalls.length === 0 &&
        ![...response.text.values()].join("").trim()
      ) {
        await this._reportEmptyResponse(response);
      }
      return (interaction.usage as Dict | null | undefined) ?? null;
    } else if (eventType === "error") {
      const error = event.error as Dict | null | undefined;
      const message = (error?.message as string | undefined) || "Interactions API error";
      await this.pushError(`LLM response error: ${message}`);
    }

    return null;
  }

  /**
   * Report a completed response that produced no text and no function call.
   *
   * Nothing reaches the TTS for such a response, so the bot stays silent
   * until the user speaks again. The warning lists the steps the response
   * produced instead, and the non-fatal error lets the application react.
   */
  protected async _reportEmptyResponse(response: _ResponseState): Promise<void> {
    const steps = [...response.steps.keys()]
      .sort((a, b) => a - b)
      .map((index) => response.steps.get(index));
    logger.warning(
      `${this}: response completed with no text or function call (steps: [${steps
        .map((s) => `'${s}'`)
        .join(", ")}])`,
    );
    await this.pushError("LLM response completed with no text or function call");
  }

  /**
   * Tie a signature received in a thought step to the step that follows it.
   *
   * A function call is named by its id right away. Text is named by what it
   * says, so its signature is stored when the text step stops.
   */
  protected async _bookmarkPendingSignature(
    response: _ResponseState,
    index: number,
  ): Promise<void> {
    if (response.pendingSignature === null) {
      return;
    }
    const stepType = response.steps.get(index);
    if (stepType === "function_call") {
      await this._storeSignature(response, {
        function_call: (response.calls.get(index) as _CallState).id,
      });
    } else if (stepType === "model_output") {
      response.textBookmarkIndex = index;
    }
  }

  /** Append the pending thought signature to the context, in GoogleLLMService's form. */
  protected async _storeSignature(response: _ResponseState, bookmark: Dict): Promise<void> {
    const signature = response.pendingSignature;
    response.pendingSignature = null;
    response.textBookmarkIndex = null;
    if (signature === null || !Object.values(bookmark).some((v) => Boolean(v))) {
      return;
    }
    await this.pushFrame(
      new LLMMessagesAppendFrame({
        messages: [
          this.getLlmAdapter().createLlmSpecificMessage(
            geminiThoughtSignatureMessage(_decodeSignature(signature), bookmark),
          ),
        ],
      }),
    );
  }

  protected _functionCall(context: LLMContext, call: _CallState): FunctionCallFromLLM {
    let args: Dict = call.initial;
    if (call.arguments) {
      try {
        args = pyJsonLoads(call.arguments) as Dict;
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: Failed to parse function call arguments: ${call.arguments}`);
      }
    }
    logger.debug(`Function call: ${call.name}:${call.id}`);
    return new FunctionCallFromLLM({
      context,
      toolCallId: call.id,
      functionName: call.name,
      arguments: args,
    });
  }
}

interface _CallState {
  id: string;
  name: string;
  arguments: string;
  initial: Dict;
}

/** What one streamed response has produced so far. */
class _ResponseState {
  context: LLMContext;
  // Step index -> step type, call in progress, and text so far.
  steps: Map<number, string> = new Map();
  calls: Map<number, _CallState> = new Map();
  text: Map<number, string> = new Map();
  functionCalls: FunctionCallFromLLM[] = [];
  // A thought signature waiting for the step it belongs to.
  pendingSignature: string | null = null;
  textBookmarkIndex: number | null = null;

  constructor(context: LLMContext) {
    this.context = context;
  }
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pipecat's token usage for an interaction's usage.
 *
 * The API counts tool results fed back to the model apart from the input, and
 * thinking apart from the output, but they are input and output too.
 */
function _tokenUsage(usage: Dict | null): LLMTokenUsage {
  if (usage === null) {
    return new LLMTokenUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  }
  const num = (key: string): number => (usage[key] as number | null | undefined) || 0;
  const reasoningTokens = num("total_thought_tokens");
  const promptTokens = num("total_input_tokens") + num("total_tool_use_tokens");
  const completionTokens = num("total_output_tokens") + reasoningTokens;
  return new LLMTokenUsage({
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cacheReadInputTokens: num("total_cached_tokens"),
    reasoningTokens,
  });
}

/** A thought signature as GoogleLLMService stores it: raw bytes. */
function _decodeSignature(signature: string): Uint8Array | string {
  // Python's b64decode(validate=True): the alphabet only, correctly padded.
  if (signature.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(signature)) {
    return signature;
  }
  try {
    const binary = atob(signature);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch (e) {
    rethrowIfCancelled(e);
    return signature;
  }
}

/** The Interactions API's `tool_choice` for a `generateContent` tool config. */
function _toolChoice(toolConfig: Dict): unknown {
  const config = toolConfig.function_calling_config ?? toolConfig.functionCallingConfig;
  if (!isDict(config)) {
    return toolConfig;
  }
  const mode = String(config.mode || "auto").toLowerCase();
  const names = (config.allowed_function_names ?? config.allowedFunctionNames) as
    | string[]
    | null
    | undefined;
  if (names && names.length > 0) {
    return { allowed_tools: { mode, tools: [...names] } };
  }
  return mode;
}

/**
 * The Interactions API's form of a `generateContent` safety setting.
 *
 * `HARM_CATEGORY_HARASSMENT` becomes `harassment`, `BLOCK_ONLY_HIGH` becomes
 * `block_only_high`, and so on. A setting already in the Interactions API's
 * form (no `category`) is passed as it is.
 */
function _safetySetting(setting: SafetySetting | Dict): Dict {
  const s = setting as Dict;
  if (!("category" in s)) {
    return s;
  }
  const name = (value: unknown): string => String(value).toLowerCase();
  const category = name(s.category);
  const result: Dict = {
    type: category.startsWith("harm_category_")
      ? category.slice("harm_category_".length)
      : category,
    threshold: name(s.threshold),
  };
  if (s.method !== null && s.method !== undefined) {
    result.method = name(s.method);
  }
  return result;
}
