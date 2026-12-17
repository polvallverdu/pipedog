// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/llm.py

/**
 * Deepgram LLM service, backed by Deepgram's OpenAI-compatible `/v1/think` endpoint.
 *
 * Porting notes:
 * - DIVERGENCE: upstream reroutes `/chat/completions` to `/think` with an httpx request event
 *   hook. The OpenAI JS client takes a custom `fetch` instead, which rewrites the URL the same
 *   way.
 * - Upstream sets httpx connection limits (`connection_limits(...)`); `fetch` has no equivalent,
 *   so the runtime's own pooling applies.
 */

import { version as pipecatVersion } from "@pipedog/core";
import type { OpenAILLMInvocationParams } from "@pipedog/core/adapters/llm/services/open_ai_adapter";
import type { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { logger } from "@pipedog/core/utils/logger";
import { isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import {
  type OpenAIClientOptions,
  OpenAILLMSettings,
  type OpenAILLMSettingsOptions,
} from "@pipedog/openai/base_llm";
import { OpenAILLMService, type OpenAILLMServiceOptions } from "@pipedog/openai/llm";
import OpenAI from "openai";

const USER_AGENT = `pipecat/${pipecatVersion()}`;

/**
 * Settings with no `/v1/think` request field, as `[settings field, request
 * field]`. The endpoint rejects any field it doesn't accept, so these are
 * left out of the request.
 */
const _UNSUPPORTED_SETTINGS = [
  ["frequencyPenalty", "frequency_penalty"],
  ["presencePenalty", "presence_penalty"],
  ["seed", "seed"],
  ["topP", "top_p"],
  ["maxTokens", "max_tokens"],
  ["maxCompletionTokens", "max_completion_tokens"],
] as const;

export type DeepgramReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface DeepgramLLMSettingsOptions extends OpenAILLMSettingsOptions {
  /** How much the model reasons before answering. */
  reasoningEffort?: DeepgramReasoningEffort | null | NotGiven;
}

/**
 * Settings for DeepgramLLMService.
 *
 * - `reasoningEffort`: how much the model reasons before answering. Values
 *   other than "none" add reasoning tokens and latency, so leave it unset or
 *   "none" for `think-fast`. When unset, Deepgram's default applies.
 */
export class DeepgramLLMSettings extends OpenAILLMSettings {
  reasoningEffort: DeepgramReasoningEffort | null | NotGiven = NOT_GIVEN;

  constructor(options: DeepgramLLMSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

function _isSet(value: unknown): boolean {
  // The OpenAI settings defaults use the OpenAI client's own "not given"
  // sentinel, which is `undefined` here.
  return isGiven(value) && value !== null && value !== undefined;
}

/**
 * A `fetch` that routes the OpenAI SDK's hardcoded `/chat/completions` to
 * Deepgram's `/think`, which serves the same body.
 */
function _routeToThink(base: typeof fetch): typeof fetch {
  const suffix = "/chat/completions";
  const rewrite = (raw: string): string => {
    const url = new URL(raw);
    if (url.pathname.endsWith(suffix)) {
      url.pathname = `${url.pathname.slice(0, -suffix.length)}/think`;
    }
    return url.toString();
  };
  return (input, init) => {
    if (typeof input === "string") {
      return base(rewrite(input), init);
    }
    if (input instanceof URL) {
      return base(rewrite(input.toString()), init);
    }
    return base(new Request(rewrite(input.url), input), init);
  };
}

export interface DeepgramLLMServiceOptions
  extends Omit<OpenAILLMServiceOptions, "settings" | "apiKey" | "baseUrl"> {
  /** Deepgram API key. */
  apiKey: string;
  /** Deepgram API base URL. Defaults to "https://api.deepgram.com/v1". */
  baseUrl?: string;
  /**
   * Opt out of the Deepgram Model Improvement Program. See
   * https://dpgr.am/deepgram-mip for pricing impacts before setting to true.
   * `think-fast` is always in the program and rejects true.
   */
  mipOptOut?: boolean | null;
  /** Runtime-updatable settings. */
  settings?: DeepgramLLMSettings | null;
}

/**
 * LLM service for Deepgram-hosted models via `/v1/think`.
 *
 * `/v1/think` takes an OpenAI chat-completions request with
 * `Authorization: Token <key>` and rejects any field it doesn't accept. Of
 * the settings, `model`, `temperature` and `reasoningEffort` reach it;
 * `maxTokens`, `maxCompletionTokens`, `topP`, `seed` and the penalties are
 * left out with a warning, as are a context's `tool_choice` and a
 * `responseSchema`. Message content must be plain text (no images or
 * content-part arrays), and every tool needs a description.
 */
export class DeepgramLLMService extends OpenAILLMService {
  static override Settings: typeof DeepgramLLMSettings = DeepgramLLMSettings;
  declare protected _settings: DeepgramLLMSettings;

  /** `think-fast` rejects the "developer" role. */
  static override supportsDeveloperRole = false;
  static override supportsResponseSchema = false;
  static override _requiresApiKey = true;

  protected _mipOptOut: boolean | null;
  protected _warnedUnsupported: Set<string> = new Set();

  /**
   * Initialize the Deepgram LLM service.
   *
   * @param options.apiKey Deepgram API key.
   * @param options.baseUrl Deepgram API base URL. Defaults to
   *   "https://api.deepgram.com/v1".
   * @param options.mipOptOut Opt out of the Deepgram Model Improvement
   *   Program. See https://dpgr.am/deepgram-mip for pricing impacts before
   *   setting to true. `think-fast` is always in the program and rejects
   *   true.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to OpenAILLMService.
   */
  constructor(options: DeepgramLLMServiceOptions) {
    const cls = new.target as typeof DeepgramLLMService;
    const defaultSettings = new cls.Settings({ model: "think-fast", reasoningEffort: null });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      baseUrl: options.baseUrl ?? "https://api.deepgram.com/v1",
      settings: defaultSettings,
    });

    this._mipOptOut = options.mipOptOut ?? null;
  }

  /**
   * Create an OpenAI client that speaks Deepgram's path and auth scheme.
   *
   * @param options.apiKey Deepgram API key.
   * @param options.baseUrl Deepgram API base URL.
   * @param options.defaultHeaders Additional HTTP headers.
   *   Other options are ignored; `organization` and `project` are OpenAI-only.
   * @returns Configured OpenAI client instance.
   */
  override createClient(options: OpenAIClientOptions = {}): OpenAI {
    logger.debug(`Creating Deepgram client with api ${options.baseUrl}`);
    return new OpenAI({
      apiKey: options.apiKey ?? undefined,
      baseURL: options.baseUrl ?? undefined,
      fetch: _routeToThink((input, init) => fetch(input, init)),
      defaultHeaders: {
        "User-Agent": USER_AGENT,
        ...(options.defaultHeaders ?? {}),
        Authorization: `Token ${options.apiKey}`,
      },
    });
  }

  /**
   * Build parameters for a Deepgram `/v1/think` request.
   *
   * @param paramsFromContext Parameters, derived from the LLM context, to use
   *   for the chat completion. Contains messages, tools, and tool choice.
   * @returns Dictionary of parameters for the chat completion request.
   */
  override buildChatCompletionParams(
    paramsFromContext: OpenAILLMInvocationParams,
  ): Record<string, any> {
    for (const [field, name] of _UNSUPPORTED_SETTINGS) {
      if (_isSet(this._settings[field])) {
        this._warnUnsupported(name);
      }
    }
    if (this._serviceTier !== null) {
      this._warnUnsupported("service_tier");
    }
    if (_isSet(paramsFromContext.tool_choice)) {
      this._warnUnsupported("tool_choice");
    }

    const params: Record<string, any> = {
      model: this._settings.model,
      stream: true,
      stream_options: { include_usage: true },
      temperature: this._settings.temperature,
      messages: paramsFromContext.messages,
      tools: paramsFromContext.tools,
    };

    if (_isSet(this._settings.reasoningEffort)) {
      params.reasoning_effort = this._settings.reasoningEffort;
    }

    Object.assign(params, this._settings.extra);

    // The OpenAI client has no `mip_opt_out` argument, so it travels in the body.
    DeepgramLLMService._mergeExtraBody(params, { mip_opt_out: this._mipOptOut });

    return params;
  }

  /**
   * Run a one-shot, out-of-band (i.e. out-of-pipeline) inference with the
   * given LLM context.
   *
   * @param context The LLM context containing conversation history.
   * @param options.maxTokens Ignored with a warning; `/v1/think` has no
   *   output limit.
   * @param options.systemInstruction Optional system instruction to use for
   *   this inference. If provided, overrides any system instruction in the
   *   context.
   * @param options.responseSchema Ignored with a warning; `/v1/think` can't
   *   enforce one.
   * @returns The LLM's response as a string, or null if no response is
   *   generated.
   */
  override async runInference(
    context: LLMContext,
    options: {
      maxTokens?: number | null;
      systemInstruction?: string | null;
      responseSchema?: Record<string, unknown> | null;
    } = {},
  ): Promise<string | null> {
    if (options.maxTokens !== undefined && options.maxTokens !== null) {
      this._warnUnsupported("max_tokens");
    }
    return await super.runInference(context, {
      systemInstruction: options.systemInstruction,
      responseSchema: options.responseSchema,
    });
  }

  protected _warnUnsupported(name: string): void {
    if (!this._warnedUnsupported.has(name)) {
      logger.warning(`${this}: Deepgram /v1/think does not support ${name}; ignoring`);
      this._warnedUnsupported.add(name);
    }
  }
}
