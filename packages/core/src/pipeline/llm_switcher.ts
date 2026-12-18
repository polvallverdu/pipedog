// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/llm_switcher.py

/** LLM switcher for switching between different LLMs at runtime, with different switching strategies. */

import {
  CancelFrame,
  EndFrame,
  type Frame,
  FunctionCallsStartedFrame,
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMTextFrame,
  OutputAudioRawFrame,
  UserTurnResponseCancelFrame,
} from "../frames/frames.ts";
import type { LLMContext } from "../processors/aggregators/llm_context.ts";
import { FrameDirection, type FrameProcessor } from "../processors/frame_processor.ts";
import type { FunctionCallHandler, LLMService } from "../services/llm_service.ts";
import { logger } from "../utils/logger.ts";
import {
  ServiceSwitcher,
  type ServiceSwitcherOptions,
  type ServiceSwitcherStrategy,
  type ServiceSwitcherStrategyManual,
} from "./service_switcher.ts";
import {
  type _ServiceSwitcherRequest,
  _ServiceSwitcherRequestTracker,
} from "./service_switcher_request_tracker.ts";

type AnyLLMService = LLMService<any>;

/** Options forwarded to the active LLM's `runInference()`. */
export type LLMSwitcherRunInferenceOptions = Parameters<AnyLLMService["runInference"]>[1];

export interface LLMSwitcherOptions<S extends ServiceSwitcherStrategy>
  extends ServiceSwitcherOptions<S> {
  /**
   * Whether to send a request again to the LLM the switcher fails over to,
   * when the LLM that failed hadn't produced text, audio or a tool call for it
   * yet. Defaults to false.
   */
  retryOnFailover?: boolean;
}

/**
 * A pipeline that switches between different LLMs at runtime.
 *
 * With `retryOnFailover`, a request the failed LLM hadn't answered yet is sent
 * again to the LLM the switcher fails over to, so the user's turn still gets a
 * reply.
 *
 * @example
 * const llmSwitcher = new LLMSwitcher([openaiLlm, anthropicLlm]);
 *
 * // Fail over to the backup, and have it answer the request that failed.
 * const llmSwitcher = new LLMSwitcher([primaryLlm, backupLlm], {
 *   strategyType: ServiceSwitcherStrategyFailover,
 *   retryOnFailover: true,
 * });
 */
export class LLMSwitcher<
  S extends ServiceSwitcherStrategy = ServiceSwitcherStrategyManual,
> extends ServiceSwitcher<S> {
  protected _retryOnFailover: boolean;
  protected _requests: _ServiceSwitcherRequestTracker;

  /**
   * Initialize the service switcher with a list of LLMs and a switching strategy.
   *
   * @param llms List of LLM services to switch between.
   * @param options.strategyType The strategy class to use for switching
   *   between LLMs. Defaults to `ServiceSwitcherStrategyManual`.
   * @param options.retryOnFailover Whether to send a request again to the LLM
   *   the switcher fails over to, when the LLM that failed hadn't produced
   *   text, audio or a tool call for it yet. A request with a response under
   *   way isn't sent again, since the user may already have heard part of it
   *   or a tool may have run. The retry waits until the failed LLM is done
   *   with the request, with no time limit; if that LLM is stuck, the user
   *   speaking again drops the retry and the next turn goes to the new LLM. A
   *   speculative inference isn't retried: the turn that confirms it doesn't
   *   run inference again, so a failure during a speculative inference leaves
   *   that turn unanswered.
   */
  constructor(llms: AnyLLMService[], options: LLMSwitcherOptions<S> = {}) {
    super(llms as FrameProcessor[], options);
    this._retryOnFailover = options.retryOnFailover ?? false;
    this._requests = new _ServiceSwitcherRequestTracker(this.strategy);
  }

  /**
   * Process a frame, syncing context tool handlers on all member LLMs.
   *
   * On an `LLMContextFrame`, the handlers advertised in the context are synced
   * on every member LLM — active or not — so that tools listed via
   * `new LLMContext({ tools: [...] })` keep working across service switches.
   *
   * This is needed because member LLMs sit behind per-branch filters: only the
   * active LLM receives the context frame and would otherwise sync its
   * handlers, leaving inactive LLMs out of step with the advertised tools.
   *
   * With `retryOnFailover`, it also keeps the request being answered, until an
   * interruption or the end of the pipeline makes it outdated.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    if (this._retryOnFailover) {
      if (this._requests.shouldDropRetry(frame)) {
        return;
      }
      this._updateTrackedRequest(frame, direction);
    }
    await super.processFrame(frame, direction);
    if (frame instanceof LLMContextFrame) {
      this._syncRegisteredToolHandlers(frame.context.tools);
    }
  }

  /**
   * Push a frame out of the switcher, retrying a failed request when enabled.
   *
   * With `retryOnFailover`, an error that fails the switcher over from the LLM
   * answering a request it hadn't answered yet sends that request to the new
   * active LLM. A frame queued behind the request on the failed LLM holds the
   * retry until that LLM is done with the request, so the end of its response
   * doesn't reach the context aggregators after the new response has started.
   *
   * @param frame The frame to push.
   * @param direction The direction of frame flow.
   */
  override async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    if (!this._retryOnFailover) {
      await super.pushFrame(frame, direction);
      return;
    }

    // The failed LLM is done with the request: send it to the new active LLM.
    if (_ServiceSwitcherRequestTracker.isFailedServiceFinished(frame)) {
      const request = this._requests.requestToRetry(frame);
      if (request) {
        await this._resendRequest(request);
      }
      return;
    }

    if (direction === FrameDirection.DOWNSTREAM && LLMSwitcher._isLlmAnswer(frame)) {
      this._requests.markRequestAnswered();
    }

    // When the frame is an error from the active LLM, the switcher fails over here.
    await super.pushFrame(frame, direction);

    // If this error failed the request, wait for the failed LLM to finish it.
    const failed = this._requests.findFailedRequest(frame);
    if (failed) {
      await this._requests.waitUntilFailedServiceFinishes(failed);
    }
  }

  protected _updateTrackedRequest(frame: Frame, direction: FrameDirection): void {
    if (
      frame instanceof InterruptionFrame ||
      frame instanceof UserTurnResponseCancelFrame ||
      frame instanceof EndFrame ||
      frame instanceof CancelFrame
    ) {
      this._requests.forgetRequest();
    } else if (frame instanceof LLMContextFrame) {
      // Speculative inferences aren't retried. Confirming one doesn't run
      // inference again, so a failed speculation leaves the turn unanswered.
      if (frame.speculation) {
        this._requests.forgetRequest();
      } else {
        this._requests.trackRequest(frame, direction);
      }
    }
  }

  /** Whether a frame from the LLM answers the request it is working on. */
  protected static _isLlmAnswer(frame: Frame): boolean {
    // An LLM's own text is an LLMTextFrame; another TextFrame is one it
    // only passed along.
    if (frame instanceof LLMTextFrame) {
      return Boolean(frame.text);
    }
    return (
      frame instanceof FunctionCallsStartedFrame ||
      frame instanceof OutputAudioRawFrame ||
      frame instanceof LLMFullResponseEndFrame
    );
  }

  protected async _resendRequest(request: _ServiceSwitcherRequest): Promise<void> {
    const context = (request.frame as LLMContextFrame).context;
    logger.debug(`${this}: sending the failed request again, to ${this.activeLlm}`);
    const retry = new LLMContextFrame({ context });
    this._requests.rememberRetry(retry, request);
    await this.queueFrame(retry, request.direction);
  }

  /**
   * Sync the context's tool handlers on every member LLM.
   *
   * @param tools The advertised tools whose handlers should be synced on all
   *   member LLMs.
   */
  protected _syncRegisteredToolHandlers(tools: unknown): void {
    for (const llm of this.llms) {
      // Protected on LLMService; the switcher drives its members' sync, as upstream does.
      (
        llm as unknown as { _syncRegisteredToolHandlers(tools: unknown): void }
      )._syncRegisteredToolHandlers(tools);
    }
  }

  /** The list of LLMs managed by this switcher. */
  get llms(): AnyLLMService[] {
    return this.services as AnyLLMService[];
  }

  /** The currently active LLM. */
  get activeLlm(): AnyLLMService {
    return this.strategy.activeService as AnyLLMService;
  }

  /**
   * Run a one-shot, out-of-band (i.e. out-of-pipeline) inference with the
   * given LLM context, using the currently active LLM.
   *
   * @param context The LLM context containing conversation history.
   * @param options Additional options forwarded to the active LLM's
   *   `runInference` (e.g. maxTokens, systemInstruction).
   * @returns The LLM's response as a string, or null if no response is generated.
   */
  async runInference(
    context: LLMContext,
    options: LLMSwitcherRunInferenceOptions = {},
  ): Promise<string | null> {
    if (this.activeLlm) {
      return await this.activeLlm.runInference(context, options);
    }
    return null;
  }

  /**
   * Register a function handler for LLM function calls, on all LLMs, active or not.
   *
   * @param functionName The name of the function to handle. Use null to handle
   *   all function calls with a catch-all handler.
   * @param handler The function handler. Should accept a single
   *   FunctionCallParams parameter.
   * @param options.cancelOnInterruption Whether to cancel this function call
   *   when an interruption occurs. Defaults to null (fall back to the
   *   `toolOptions()` value on the handler, then to true).
   * @param options.timeoutSecs Optional timeout in seconds for the function call.
   * @param options.cancellableByLlm Whether the LLM may cancel this call while
   *   it runs, through the `cancel_<name>` tool advertised alongside it. Pair
   *   it with `cancelOnInterruption: false`. Defaults to null (fall back to the
   *   `toolOptions()` value, then to false).
   */
  registerFunction(
    functionName: string | null,
    handler: FunctionCallHandler,
    options: {
      cancelOnInterruption?: boolean | null;
      timeoutSecs?: number | null;
      cancellableByLlm?: boolean | null;
    } = {},
  ): void {
    for (const llm of this.llms) {
      llm.registerFunction(functionName, handler, {
        cancelOnInterruption: options.cancelOnInterruption ?? null,
        timeoutSecs: options.timeoutSecs ?? null,
        cancellableByLlm: options.cancellableByLlm ?? null,
      });
    }
  }
}
