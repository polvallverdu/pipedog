// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/utils/tracing/service_decorators.py

/**
 * Service-specific OpenTelemetry tracing decorators for Pipecat.
 *
 * This module provides specialized decorators that automatically capture
 * rich information about service execution including configuration,
 * parameters, and performance metrics.
 *
 * Porting notes:
 * - Upstream decides at import time whether tracing is available and returns
 *   a no-op decorator otherwise. Here OpenTelemetry is imported asynchronously
 *   or registered at runtime (see `setup.ts`), possibly after service classes are defined,
 *   so the wrappers check `isTracingAvailable()` when they run instead. With
 *   tracing unavailable they call straight through, as upstream's no-op does.
 * - Every decorator works three ways:
 *   - as a standard (TC39) method decorator: `@tracedTts async runTts(...)`;
 *     class-level patches are installed per instance via `addInitializer`;
 *   - as a legacy (`experimentalDecorators`) method decorator;
 *   - imperatively, for runtimes that strip types and do not run decorator
 *     syntax (Node): `static { installTracedTts(this.prototype, "runTts"); }`.
 *     This is the equivalent of upstream's `__set_name__` hook.
 * - `start_as_current_span` → the span is started with the parent context and
 *   made current with `context.with()` when the registered API provides it.
 * - `tracedRealtimeLlm` is a class decorator; it patches the class prototype,
 *   so it also works as a plain call (`tracedRealtimeLlm(MyService)`).
 * - JSON serialization (`jsonDumps`) matches Python's `json.dumps` defaults:
 *   `", "`/`": "` separators and ASCII-escaped output.
 */

import {
  CancelledError,
  currentTask,
  rethrowIfCancelled,
  sleep,
  type Task,
  time,
} from "@pipedog/asyncio";
import {
  CancelFrame,
  EndFrame,
  type Frame,
  FunctionCallCancelFrame,
  FunctionCallInProgressFrame,
  FunctionCallResultFrame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  MetricsFrame,
  ProposedUserStartedSpeakingFrame,
  TranscriptionFinalizedFrame,
  TranscriptionFrame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "../../frames/frames.ts";
import { LLMTokenUsage, TTFBMetricsData } from "../../metrics/metrics.ts";
import { NOT_GIVEN } from "../../processors/aggregators/llm_context.ts";
import { FrameDirection, type FrameProcessor } from "../../processors/frame_processor.ts";
import { logger } from "../logger.ts";
import { pyJsonDumps } from "../py_json.ts";
import { isGiven } from "../types.ts";
import {
  _getProviderNameFromServiceName,
  addGeminiLiveSpanAttributes,
  addLlmSpanAttributes,
  addOpenaiRealtimeSpanAttributes,
  addSttSpanAttributes,
  addTtsSpanAttributes,
  type LlmSpanAttributesOptions,
} from "./service_attributes.ts";
import {
  getOpenTelemetry,
  getTracerName,
  isTracingAvailable,
  type OtelContext,
  type OtelSpan,
  type OtelTracer,
} from "./setup.ts";

type Service = any;
type AnyFn = (...args: any[]) => any;
type Dict = Record<string, unknown>;

/** The extra span methods used here (`Span` from `@opentelemetry/api`). */
interface TracedSpan extends OtelSpan {
  recordException?(exception: unknown): void;
  setStatus?(status: { code: number; message?: string }): unknown;
}

/** `SpanStatusCode.ERROR` from `@opentelemetry/api`. */
const SPAN_STATUS_ERROR = 2;

/** Seconds since the epoch → OpenTelemetry `HrTime` (`[seconds, nanoseconds]`). */
function toHrTime(seconds: number): [number, number] {
  const whole = Math.floor(seconds);
  return [whole, Math.round((seconds - whole) * 1e9)];
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python `text[:n]`: the first `n` code points (not UTF-16 units). */
function pySlice(text: string, n: number): string {
  return Array.from(text).slice(0, n).join("");
}

function isDict(value: unknown): value is Dict {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function isObject(value: unknown): value is Dict {
  return typeof value === "object" && value !== null;
}

/** Objects that are not dicts are encoded by their own enumerable properties. */
function lenientDefault(value: unknown): unknown {
  return typeof value === "object" && value !== null ? { ...value } : String(value);
}

const jsonDumps = (value: unknown): string => pyJsonDumps(value, { default: lenientDefault });

/** Python truthiness for values that may be `NOT_GIVEN` (falsy upstream). */
function truthy(value: unknown): boolean {
  return Boolean(value) && isGiven(value);
}

function getTracer(): OtelTracer {
  const otel = getOpenTelemetry();
  if (!otel) {
    throw new Error("OpenTelemetry is not registered");
  }
  // DIVERGENCE: upstream's tracer is always "pipecat"; see `DEFAULT_TRACER_NAME`.
  return otel.api.trace.getTracer(getTracerName());
}

/**
 * Start a span as child of `parent`, make it current while `fn` runs, and end
 * it afterwards. Exceptions are recorded on the span with an ERROR status, as
 * `start_as_current_span` does upstream.
 */
async function withCurrentSpan<T>(
  name: string,
  parent: OtelContext | null,
  fn: (span: TracedSpan) => Promise<T>,
): Promise<T> {
  const otel = getOpenTelemetry();
  if (!otel) {
    throw new Error("OpenTelemetry is not registered");
  }
  const api = otel.api;
  const span = api.trace
    .getTracer(getTracerName())
    .startSpan(name, {}, parent ?? undefined) as TracedSpan;
  const contextApi = api.context as typeof api.context & {
    with?<R>(context: OtelContext, fn: () => R): R;
  };
  try {
    if (typeof contextApi.with === "function") {
      const ctx = api.trace.setSpan(parent ?? api.context.active(), span);
      return await contextApi.with(ctx, () => fn(span));
    }
    return await fn(span);
  } catch (e) {
    span.recordException?.(e);
    span.setStatus?.({
      code: SPAN_STATUS_ERROR,
      message: `${e instanceof Error ? e.constructor.name : typeof e}: ${errorMessage(e)}`,
    });
    throw e;
  } finally {
    span.end();
  }
}

/**
 * Wrap `target[name]` with `makeWrapper(original)`, once: a method already
 * wrapped (marked with `marker`, e.g. by a parent class) is left alone.
 */
function wrapMethod(
  target: Service,
  name: string,
  marker: string,
  makeWrapper: (original: AnyFn) => AnyFn,
): void {
  const original = target[name] as AnyFn | undefined;
  if (typeof original !== "function" || (original as Service)[marker]) {
    return;
  }
  const wrapped = makeWrapper(original);
  (wrapped as Service)[marker] = true;
  target[name] = wrapped;
}

/**
 * Build a method decorator usable as a TC39 decorator, a legacy
 * (`experimentalDecorators`) decorator, or a plain function.
 *
 * @param wrap Builds the replacement method.
 * @param install Class-level patches (upstream's `__set_name__` work), run on
 *   the prototype (legacy) or on each instance (TC39).
 */
function makeMethodDecorator(
  wrap: (fn: AnyFn) => AnyFn,
  install: ((target: object) => void) | null,
) {
  return function decorator(value: any, context?: any, descriptor?: PropertyDescriptor): any {
    if (typeof context === "string" || typeof context === "symbol") {
      // Legacy decorator: (prototype, key, descriptor).
      install?.(value);
      const desc = descriptor ?? Object.getOwnPropertyDescriptor(value, context);
      if (desc && typeof desc.value === "function") {
        desc.value = wrap(desc.value);
      }
      return desc;
    }
    if (isObject(context) && typeof context.addInitializer === "function") {
      // TC39 decorator: (method, context).
      if (install) {
        (context.addInitializer as (fn: (this: object) => void) => void)(function (this: object) {
          install(this);
        });
      }
    }
    return wrap(value as AnyFn);
  };
}

/** A decorator returned by the `traced*` functions. */
export type TracedMethodDecorator = (
  value: any,
  context?: any,
  descriptor?: PropertyDescriptor,
) => any;

/**
 * Get the model name from a service instance.
 *
 * This is a bit of a mess — there were multiple places a model name could live.
 * Soon, `this._settings` should be the only source of truth about model name.
 * In fact...it might already be the case, but juuuuust to be safe, we'll
 * check all the places we used to store it.
 */
export function _getModelName(service: Service): string {
  // `NOT_GIVEN` is falsy upstream, so `or` skips it.
  const candidates = [
    // Some services store an API-response-provided detailed "full" name,
    // which is distinct from the user-provided model name
    service?._fullModelName,
    service?._settings?.model,
    service?.modelName,
    service?._modelName,
  ];
  return candidates.find(truthy) ?? "unknown";
}

/**
 * Get the current turn's tracing context if available.
 *
 * @param service The service instance.
 * @returns The turn context, or null if unavailable.
 */
export function _getTurnContext(service: Service): OtelContext | null {
  const tracingCtx = service?._tracingContext;
  return tracingCtx ? tracingCtx.getTurnContext() : null;
}

/**
 * Get the parent service span context (internal use only).
 *
 * This looks for the service span that was created when the service was initialized,
 * or falls back to the conversation context if available.
 *
 * @param service The service instance.
 * @returns The parent service context, or null if unavailable.
 */
export function _getParentServiceContext(service: Service): OtelContext | null {
  const otel = getOpenTelemetry();
  if (!otel) {
    return null;
  }

  // Use the conversation context set by TurnTraceObserver via TracingContext.
  const tracingCtx = service?._tracingContext;
  const conversationContext = tracingCtx ? tracingCtx.getConversationContext() : null;
  if (conversationContext) {
    return conversationContext;
  }

  // Last resort: use current context (may create orphan spans)
  return otel.api.context.active();
}

/**
 * Resolve the effective system instruction for tracing (internal use only).
 *
 * System instructions can live on the LLM service (`settings.systemInstruction`,
 * the norm — and the composed source of truth, see
 * `LLMService._composeSystemInstruction`) or be supplied as an initial
 * system message in the context. The service setting takes priority,
 * matching service behavior.
 *
 * @param service The LLM service instance.
 * @param context The universal `LLMContext`, or null.
 * @returns The system instruction text, or null if none is present.
 */
export function _getSystemInstruction(service: Service, context: Service): string | null {
  const systemInstruction = service?.settings?.systemInstruction;
  if (truthy(systemInstruction)) {
    return systemInstruction;
  }

  if (!context) {
    return null;
  }

  // Fall back to extracting from context messages
  const ctxMessages = context.getMessages();
  if (ctxMessages && ctxMessages.length > 0) {
    const first = ctxMessages[0];
    if (isObject(first) && first.role === "system") {
      const content = first.content;
      if (typeof content === "string") {
        return content;
      } else if (Array.isArray(content)) {
        return content
          .filter((part) => isObject(part) && part.type === "text")
          .map((part) => ((part as Dict).text as string | undefined) ?? "")
          .join(" ");
      }
    }
  }
  return null;
}

const TOKEN_USAGE_ATTRIBUTES: readonly [string, string, string][] = [
  // [dict key, LLMTokenUsage field, attribute]
  ["cache_read_input_tokens", "cacheReadInputTokens", "gen_ai.usage.cache_read.input_tokens"],
  [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "gen_ai.usage.cache_creation.input_tokens",
  ],
  ["reasoning_tokens", "reasoningTokens", "gen_ai.usage.reasoning.output_tokens"],
  ["input_audio_tokens", "inputAudioTokens", "gen_ai.usage.audio.input_tokens"],
  ["output_audio_tokens", "outputAudioTokens", "gen_ai.usage.audio.output_tokens"],
  [
    "cache_read_input_audio_tokens",
    "cacheReadInputAudioTokens",
    "gen_ai.usage.audio.cache_read.input_tokens",
  ],
];

/**
 * Add token usage metrics to a span (internal use only).
 *
 * @param span The span to add token metrics to.
 * @param tokenUsage A dict (snake_case keys) or `LLMTokenUsage` object
 *   containing token usage information.
 */
export function _addTokenUsageToSpan(span: OtelSpan, tokenUsage: unknown): void {
  if (!isTracingAvailable() || !tokenUsage) {
    return;
  }

  if (isDict(tokenUsage) && !(tokenUsage instanceof LLMTokenUsage)) {
    if ("prompt_tokens" in tokenUsage) {
      span.setAttribute("gen_ai.usage.input_tokens", tokenUsage.prompt_tokens as number);
    }
    if ("completion_tokens" in tokenUsage) {
      span.setAttribute("gen_ai.usage.output_tokens", tokenUsage.completion_tokens as number);
    }
    // Add cached token metrics for dictionary
    for (const [key, , attribute] of TOKEN_USAGE_ATTRIBUTES) {
      const value = tokenUsage[key];
      if (key in tokenUsage && value !== null && value !== undefined) {
        span.setAttribute(attribute, value as number);
      }
    }
  } else {
    // Handle LLMTokenUsage object
    const usage = tokenUsage as Dict;
    span.setAttribute("gen_ai.usage.input_tokens", (usage.promptTokens as number) ?? 0);
    span.setAttribute("gen_ai.usage.output_tokens", (usage.completionTokens as number) ?? 0);

    // Add cached token metrics for LLMTokenUsage object
    for (const [, field, attribute] of TOKEN_USAGE_ATTRIBUTES) {
      const value = usage[field];
      if (value !== null && value !== undefined) {
        span.setAttribute(attribute, value as number);
      }
    }
  }
}

/**
 * Add STT usage metrics to a span (internal use only).
 *
 * @param span The span to add usage metrics to.
 * @param usage `STTUsage` object with audio seconds.
 */
export function _addSttUsageToSpan(span: OtelSpan, usage: Service): void {
  if (!isTracingAvailable() || usage === null || usage === undefined) {
    return;
  }

  span.setAttribute("metrics.audio_seconds", usage.audioSeconds);
}

export interface TracedOptions {
  /** Custom span name. */
  name?: string | null;
}

/** Normalize the `(func | options, context)` overloads of the `traced*` decorators. */
function resolveDecorator(
  decorator: TracedMethodDecorator,
  funcOrOptions: unknown,
  context: unknown,
  descriptor: PropertyDescriptor | undefined,
): unknown {
  if (typeof funcOrOptions === "function" || typeof context === "string") {
    return decorator(funcOrOptions, context, descriptor);
  }
  return decorator;
}

//
// TTS
//

interface TtsSpanEntry {
  span: OtelSpan;
  ttfbRecorded: boolean;
}

/** End the TTS span for `contextId` if still open. Idempotent. */
function endTtsSpan(
  service: Service,
  contextId: string,
  options: { interrupted?: boolean } = {},
): void {
  (service._ttsTexts as Map<string, string[]> | undefined)?.delete(contextId);
  const spans = service._ttsSpans as Map<string, TtsSpanEntry> | undefined;
  const entry = spans?.get(contextId);
  spans?.delete(contextId);
  if (!entry) {
    return;
  }
  try {
    const span = entry.span;
    if (options.interrupted) {
      span.setAttribute("tts.interrupted", true);
    }
    span.end();
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error closing TTS span: ${errorMessage(e)}`);
  }
}

/**
 * Set the accumulated text attributes on a TTS span.
 *
 * One audio context (and thus one span) typically receives
 * several `runTts` calls — one per aggregated sentence — so
 * the attributes always reflect the full accumulated text, not
 * just the latest call.
 */
function applyTextAttributes(span: OtelSpan, texts: readonly string[]): void {
  span.setAttribute("text", texts.join(" "));
  span.setAttribute(
    "metrics.character_count",
    texts.reduce((sum, t) => sum + [...t].length, 0),
  );
}

/**
 * Install per-instance wrappers on the audio-context methods.
 *
 * The wrappers own the lifetime of the TTS span:
 *
 * - `createAudioContext`: opens the span and records baseline attributes.
 * - `appendToAudioContext`: ends the span on `TTSStoppedFrame`.
 * - `pushFrame`: records `metrics.ttfb` from the canonical `TTFBMetricsData`
 *   payload of any `MetricsFrame` pushed by `stopTtfbMetrics`. Reading the
 *   value from the metrics event (instead of polling `_metrics.ttfb` when the
 *   first audio is queued) avoids the `ttfb` property's in-progress fallback,
 *   which would otherwise report an under-estimate whenever a context's audio
 *   waits behind earlier queued audio before `_handleAudioContext` actually
 *   stops the TTFB measurement.
 * - `removeAudioContext`: ends any still-open span as a safety net for error
 *   and cancellation paths.
 * - `onAudioContextCompleted`: ends the span on natural completion. Needed
 *   because services that rely on the base class to auto-push
 *   `TTSStoppedFrame` (via `pushFrame` in `_handleAudioContext`) bypass the
 *   `appendToAudioContext` hook entirely.
 * - `resetActiveAudioContext`: ends the currently playing context's span if
 *   still open. Always called from `_handleInterruption`, so this is the
 *   interruption hook.
 *
 * The patches check `_tracingEnabled` at invocation time, so they are safe to
 * install regardless of whether tracing is enabled.
 */
function installAudioContextPatches(service: Service): void {
  if (service.__ttsTracingPatchesInstalled__) {
    return;
  }
  service.__ttsTracingPatchesInstalled__ = true;
  service._ttsSpans = new Map<string, TtsSpanEntry>();
  service._ttsTexts = new Map<string, string[]>();
  const spans = service._ttsSpans as Map<string, TtsSpanEntry>;
  const texts = service._ttsTexts as Map<string, string[]>;

  const origCreate = service.createAudioContext.bind(service);
  const origAppend = service.appendToAudioContext.bind(service);
  const origRemove = service.removeAudioContext.bind(service);
  const origCompleted = service.onAudioContextCompleted.bind(service);
  const origResetActive = service.resetActiveAudioContext.bind(service);
  const origPushFrame = service.pushFrame.bind(service);

  const tracingOn = () => Boolean(service._tracingEnabled) && isTracingAvailable();

  service.createAudioContext = async (contextId: string) => {
    if (tracingOn()) {
      try {
        const parent = _getTurnContext(service) || _getParentServiceContext(service);
        const span = getTracer().startSpan("tts", {}, parent ?? undefined);
        spans.set(contextId, { span, ttfbRecorded: false });

        const settings = service._settings ?? null;
        addTtsSpanAttributes(span, {
          serviceName: service.constructor.name,
          model: _getModelName(service),
          // `getattr(settings, "voice", "unknown")`: a null voice stays null.
          voiceId:
            isObject(settings) && "voice" in settings ? (settings.voice as string) : "unknown",
          settings,
          operationName: "tts",
        });

        // Apply any text buffered by runTts before the span existed — some
        // services (e.g. the ElevenLabs websocket path) create the audio
        // context inside runTts, after the text-attach hook has run.
        const buffered = texts.get(contextId);
        if (buffered && buffered.length > 0) {
          applyTextAttributes(span, buffered);
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error opening TTS span: ${errorMessage(e)}`);
      }
    }
    return await origCreate(contextId);
  };

  service.appendToAudioContext = async (contextId: string, frame: Frame | null) => {
    const entry = spans.get(contextId);
    if (entry && frame !== null && frame !== undefined) {
      try {
        if (frame instanceof TTSStoppedFrame) {
          entry.span.end();
          spans.delete(contextId);
          texts.delete(contextId);
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error updating TTS span: ${errorMessage(e)}`);
      }
    }
    return await origAppend(contextId, frame);
  };

  service.pushFrame = async (
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ) => {
    await origPushFrame(frame, direction);
    if (!tracingOn()) {
      return;
    }
    if (!(frame instanceof MetricsFrame)) {
      return;
    }
    try {
      const playingId = service._audioContextManager.playingContextId;
      if (playingId === null || playingId === undefined) {
        return;
      }
      const entry = spans.get(playingId);
      if (!entry || entry.ttfbRecorded) {
        return;
      }
      for (const data of frame.data) {
        if (data instanceof TTFBMetricsData) {
          entry.span.setAttribute("metrics.ttfb", data.value);
          entry.ttfbRecorded = true;
          break;
        }
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Error recording TTS ttfb from MetricsFrame: ${errorMessage(e)}`);
    }
  };

  service.removeAudioContext = async (contextId: string | null) => {
    if (contextId !== null) {
      texts.delete(contextId);
      const entry = spans.get(contextId);
      spans.delete(contextId);
      if (entry) {
        try {
          entry.span.end();
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`Error closing TTS span: ${errorMessage(e)}`);
        }
      }
    }
    return await origRemove(contextId);
  };

  service.onAudioContextCompleted = async (contextId: string) => {
    endTtsSpan(service, contextId);
    return await origCompleted(contextId);
  };

  service.resetActiveAudioContext = () => {
    const playingId = service._audioContextManager.playingContextId;
    if (playingId !== null && playingId !== undefined) {
      endTtsSpan(service, playingId, { interrupted: true });
    }
    return origResetActive();
  };
}

/**
 * Wrap `owner.setup` so audio-context patches install per-instance.
 *
 * Idempotent: if a parent class has already been wrapped, skip. The patches
 * check `_tracingEnabled` at invocation time, so wrapping is always safe.
 */
function patchTtsSetup(owner: object): void {
  wrapMethod(owner, "setup", "__ttsTracingSetupWrapped__", (originalSetup) => {
    return async function patchedSetup(this: Service, setup: unknown) {
      await originalSetup.call(this, setup);
      installAudioContextPatches(this);
    };
  });
}

/**
 * Attach text-specific attributes to the in-flight TTS span.
 *
 * Texts accumulate per audio context: with sentence aggregation, one span
 * covers several `runTts` calls. The text may also arrive before the span
 * exists — some services create the audio context inside `runTts` — in which
 * case it is buffered here and applied by `createAudioContext` once the span
 * opens.
 */
function attachRunTtsAttributes(service: Service, text: string, args: unknown[]): void {
  if (!service._tracingEnabled || !isTracingAvailable()) {
    return;
  }
  try {
    if (!text) {
      return;
    }
    const buffers = service._ttsTexts as Map<unknown, string[]> | undefined;
    if (buffers === undefined || buffers === null) {
      return;
    }
    const contextId = args.length > 0 ? args[0] : undefined;
    let texts = buffers.get(contextId);
    if (!texts) {
      texts = [];
      buffers.set(contextId, texts);
    }
    texts.push(text);
    const entry = (service._ttsSpans as Map<unknown, TtsSpanEntry> | undefined)?.get(contextId);
    if (entry) {
      applyTextAttributes(entry.span, texts);
    }
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error attaching TTS text to span: ${errorMessage(e)}`);
  }
}

function isAsyncGeneratorFunction(fn: AnyFn): boolean {
  return Object.prototype.toString.call(fn) === "[object AsyncGeneratorFunction]";
}

/**
 * Build the wrapper around `runTts` that adds per-call attributes.
 *
 * Span lifetime is owned by the audio-context patches. This wrapper only
 * records the call's text against the audio context, accumulating across
 * calls; the attributes land on the span opened by `createAudioContext`
 * whether that happened before this call or happens inside it.
 */
function makeRunTtsWrapper(f: AnyFn): AnyFn {
  if (isAsyncGeneratorFunction(f)) {
    return async function* genWrapper(this: Service, text: string, ...args: unknown[]) {
      attachRunTtsAttributes(this, text, args);
      yield* f.call(this, text, ...args);
    };
  }

  return async function coroWrapper(this: Service, text: string, ...args: unknown[]) {
    attachRunTtsAttributes(this, text, args);
    return await f.call(this, text, ...args);
  };
}

/**
 * Trace TTS service methods with TTS-specific attributes.
 *
 * Automatically captures and records:
 *
 * - Service name and model information
 * - Voice ID and settings
 * - Character count and text content
 * - Performance metrics like TTFB
 *
 * The span is scoped to the full synthesis operation, from
 * `createAudioContext` until `TTSStoppedFrame` (or `removeAudioContext` as a
 * safety net), so TTFB and any other runtime-computed metrics land on the
 * correct span even when audio chunks are delivered after `runTts` returns
 * (e.g. WebSocket streaming TTS services).
 *
 * Works with both async functions and generators.
 *
 * @example
 * class MyTTSService extends TTSService {
 *   @tracedTts
 *   async *runTts(text: string, contextId: string) { ... }
 * }
 *
 * @param func The TTS method to trace (when used as `@tracedTts`).
 * @param options.name Custom span name. Defaults to service type and class name.
 * @returns Wrapped method with TTS-specific tracing, or a decorator when
 *   called with options.
 */
export function tracedTts(options?: TracedOptions): TracedMethodDecorator;
export function tracedTts(func: any, context?: any, descriptor?: PropertyDescriptor): any;
export function tracedTts(
  funcOrOptions?: unknown,
  context?: unknown,
  descriptor?: PropertyDescriptor,
): unknown {
  const decorator = makeMethodDecorator(makeRunTtsWrapper, patchTtsSetup);
  return resolveDecorator(decorator, funcOrOptions, context, descriptor);
}

/**
 * Apply `tracedTts` to `owner[attrName]` without decorator syntax.
 *
 * Equivalent to upstream's class-definition-time `__set_name__` hook: wraps
 * `owner.setup` so the audio-context patches install on every instance, and
 * replaces the method with its traced wrapper.
 *
 * @example
 * class MyTTSService extends TTSService {
 *   async *runTts(text: string, contextId: string) { ... }
 *   static {
 *     installTracedTts(this.prototype, "runTts");
 *   }
 * }
 */
export function installTracedTts(owner: object, attrName: string, _options?: TracedOptions): void {
  patchTtsSetup(owner);
  const target = owner as Service;
  target[attrName] = makeRunTtsWrapper(target[attrName]);
}

//
// STT
//

interface SttSpanState {
  span: OtelSpan | null;
  segmentStartTime: number | null;
  segments: string[];
  pendingUsage: Service | null;
}

function getSttSpanState(service: Service): SttSpanState {
  let state = service._sttSpanState as SttSpanState | undefined;
  if (state === undefined || state === null) {
    state = { span: null, segmentStartTime: null, segments: [], pendingUsage: null };
    service._sttSpanState = state;
  }
  return state;
}

/**
 * Attach accumulated usage to the open span and clear it.
 *
 * Called at every span-close site so usage can't bleed into a later span.
 * Usage is accumulated (rather than attached as it arrives) because services
 * emit it just before pushing the finalized transcript — at which point the
 * span may not be open yet — and a single span may cover several usage events.
 */
function attachPendingUsage(state: SttSpanState): void {
  const usage = state.pendingUsage;
  if (usage !== null && usage !== undefined) {
    if (state.span) {
      _addSttUsageToSpan(state.span, usage);
    }
    state.pendingUsage = null;
  }
}

/**
 * Append or extend the current segment in `state.segments`.
 *
 * If `newText` starts with the last recorded segment, treat it as a
 * continuation (interim accumulation) and replace the last segment. Otherwise
 * treat it as a new segment and append. Some STT services (Deepgram with
 * utterance_end_ms enabled, for example) emit several `TranscriptionFrame`s
 * per turn where each carries a different segment rather than a cumulative
 * update — without this logic the span's transcript would only show the last
 * segment and the beginning would be lost.
 */
function updateTranscript(state: SttSpanState, newText: string): void {
  if (!newText) {
    return;
  }
  const segments = state.segments;
  const last = segments[segments.length - 1];
  if (last === undefined) {
    segments.push(newText);
  } else if (newText.startsWith(last)) {
    segments[segments.length - 1] = newText;
  } else {
    segments.push(newText);
  }
}

/** Open the STT span, anchored at `segmentStartTime` if set. */
function openSttSpan(service: Service, state: SttSpanState): void {
  const parent = _getTurnContext(service) || _getParentServiceContext(service);
  const spanOptions: Dict = {};
  if (state.segmentStartTime !== null) {
    spanOptions.startTime = toHrTime(state.segmentStartTime);
  }
  const span = getTracer().startSpan("stt", spanOptions, parent ?? undefined);
  try {
    const settings = service._settings ?? null;
    addSttSpanAttributes(span, {
      serviceName: service.constructor.name,
      model: _getModelName(service),
      settings,
      vadEnabled: service.vadEnabled ?? false,
    });
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error setting STT span baseline attributes: ${errorMessage(e)}`);
  }
  state.span = span;
}

/**
 * Record speech-start anchor; lazy-open span on first transcript.
 *
 * Lazy-opening on `TranscriptionFrame` (rather than on
 * `VADUserStartedSpeakingFrame` or `UserStartedSpeakingFrame`) avoids racing
 * with `TurnTraceObserver._handleTurnStarted`, which runs in a background
 * task fired by `_callEventHandler` and may not have set the new turn's
 * context yet — that produces STT spans parented to the previous turn. By the
 * time STT actually emits a transcript, the turn observer has run.
 *
 * Opening happens in pre-push (rather than post-push) so that the recursive
 * `pushFrame` that `STTService.pushFrame` triggers for the `MetricsFrame` (via
 * `stopTtfbMetrics`) sees the span already open and can attribute
 * `metrics.ttfb` to it.
 */
function handleSttPrePush(service: Service, frame: Frame, state: SttSpanState): void {
  if (frame instanceof VADUserStartedSpeakingFrame) {
    // Anchor the next span at the moment speech began.
    // Skip if we already have an anchor (intra-turn VAD
    // re-trigger) or a span open.
    if (state.span === null && state.segmentStartTime === null) {
      state.segmentStartTime = frame.timestamp - frame.startSecs;
    }
  } else if (frame instanceof TranscriptionFrame && state.span === null) {
    openSttSpan(service, state);
  }
}

/**
 * Attach per-frame attrs; close on finalized; record TTFB from MetricsFrame.
 *
 * `metrics.ttfb` is read off the `TTFBMetricsData` payload of any
 * `MetricsFrame` pushed by `stopTtfbMetrics` — the canonical value the rest
 * of the system uses — rather than from `_metrics.ttfb`, which has an
 * in-progress fallback branch that would return an under-estimate if read at
 * the wrong time.
 *
 * One STT span per finalized transcript: the span opens lazily on the first
 * `TranscriptionFrame` (pre-push, anchored at speech start via
 * `segmentStartTime`) and closes on `finalized=true`. Multiple finalized
 * transcripts in a single turn produce multiple spans.
 *
 * A finalization confirmed after its text arrives as a
 * `TranscriptionFinalizedFrame` and closes the span the same way.
 *
 * For services that never set `frame.finalized=true` (e.g. Deepgram, which
 * only marks it via `confirmFinalize()`), the span closes on
 * `UserStoppedSpeakingFrame`. To capture `metrics.ttfb` for those spans we
 * force-stop any pending TTFB measurement before closing — that pushes a
 * `MetricsFrame`, our post-push attributes the value, and the patched
 * `stopTtfbMetrics` closes the span. The `stt.incomplete=true` flag is only
 * set if neither a finalized transcript nor a TTFB measurement ever finalized
 * for the span.
 */
async function handleSttPostPush(service: Service, frame: Frame, state: SttSpanState) {
  if (frame instanceof UserStoppedSpeakingFrame) {
    const prevSpan = state.span;
    if (prevSpan === null) {
      return;
    }
    const metrics = service._metrics;
    if (metrics !== null && metrics !== undefined && (metrics._startTtfbTime ?? 0) > 0) {
      const lastTranscriptTime = service._lastTranscriptTime || null;
      try {
        await service.stopTtfbMetrics({ endTime: lastTranscriptTime });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error force-stopping STT TTFB on user turn end: ${errorMessage(e)}`);
      }
    }
    // The patched stopTtfbMetrics may have closed the span
    // via the timeout path; re-check.
    if (state.span === null) {
      state.segments = [];
      return;
    }
    state.span.setAttribute("stt.incomplete", true);
    attachPendingUsage(state);
    state.span.end();
    state.span = null;
    state.segmentStartTime = null;
    state.segments = [];
  } else if (frame instanceof MetricsFrame) {
    const span = state.span;
    if (span === null) {
      return;
    }
    for (const data of frame.data) {
      if (data instanceof TTFBMetricsData) {
        span.setAttribute("metrics.ttfb", data.value);
        break;
      }
    }
  } else if (frame instanceof TranscriptionFrame) {
    const span = state.span;
    if (span === null) {
      return;
    }
    if (frame.text) {
      updateTranscript(state, frame.text);
      span.setAttribute("transcript", state.segments.join(" ").trim());
    }
    span.setAttribute("is_final", Boolean(frame.finalized));
    if (frame.language) {
      span.setAttribute("language", String(frame.language));
    }
    if (frame.userId) {
      span.setAttribute("user_id", frame.userId);
    }
    if (frame.finalized) {
      attachPendingUsage(state);
      span.end();
      state.span = null;
      state.segmentStartTime = null;
      state.segments = [];
    }
  } else if (frame instanceof TranscriptionFinalizedFrame) {
    // The finalization arrived after its text, so the span
    // holding that text closes here rather than on a transcript.
    const span = state.span;
    if (span === null) {
      return;
    }
    span.setAttribute("is_final", true);
    attachPendingUsage(state);
    span.end();
    state.span = null;
    state.segmentStartTime = null;
    state.segments = [];
  }
}

/**
 * Wrap `owner.pushFrame` to drive the STT span lifecycle.
 *
 * Idempotent: if a parent class has already been wrapped, skip. The wrapper
 * checks `_tracingEnabled` at invocation time, so it is safe to install
 * regardless of whether tracing is enabled.
 */
function patchSttPushFrame(owner: object): void {
  wrapMethod(owner, "pushFrame", "__sttTracingPushFrameWrapped__", (originalPushFrame) => {
    return async function patchedPushFrame(
      this: Service,
      frame: Frame,
      direction: FrameDirection = FrameDirection.DOWNSTREAM,
    ) {
      const state = getSttSpanState(this);
      const tracingOn = Boolean(this._tracingEnabled) && isTracingAvailable();

      if (tracingOn) {
        try {
          handleSttPrePush(this, frame, state);
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`Error in STT pre-push tracing: ${errorMessage(e)}`);
        }
      }

      await originalPushFrame.call(this, frame, direction);

      if (this._tracingEnabled && isTracingAvailable()) {
        try {
          await handleSttPostPush(this, frame, state);
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`Error in STT post-push tracing: ${errorMessage(e)}`);
        }
      }
    };
  });
}

/**
 * Wrap `owner.stopTtfbMetrics` to close the span on the timeout path.
 *
 * When `stopTtfbMetrics` is invoked with `endTime` set, that signals the
 * TTFB-timeout handler firing, or our own force-stop from the
 * `UserStoppedSpeakingFrame` handler. In either case we anchor the span's end
 * at `endTime` (= `_lastTranscriptTime`) rather than at whenever the
 * coroutine resumed.
 *
 * `metrics.ttfb` attribution is not done here — the `MetricsFrame` that
 * `stopTtfbMetrics` pushes flows through `pushFrame` and gets recorded by the
 * post-push handler, which reads the canonical `TTFBMetricsData.value` rather
 * than the in-progress `_metrics.ttfb` property.
 */
function patchSttStopTtfbMetrics(owner: object): void {
  wrapMethod(owner, "stopTtfbMetrics", "__sttTracingStopTtfbWrapped__", (originalStop) => {
    return async function patchedStop(this: Service, options: { endTime?: number | null } = {}) {
      const endTime = options.endTime ?? null;
      await originalStop.call(this, { endTime });
      if (endTime === null) {
        return;
      }
      if (!this._tracingEnabled || !isTracingAvailable()) {
        return;
      }
      const state = this._sttSpanState as SttSpanState | undefined;
      if (!state || state.span === null) {
        return;
      }
      try {
        const span = state.span;
        attachPendingUsage(state);
        span.end(toHrTime(endTime));
        state.span = null;
        state.segmentStartTime = null;
        state.segments = [];
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error in STT stopTtfbMetrics tracing: ${errorMessage(e)}`);
      }
    };
  });
}

/**
 * Wrap `owner.startSttUsageMetrics` to accumulate usage for the span.
 *
 * Usage is merged into the span state's `pendingUsage` and attached when the
 * span closes (see `attachPendingUsage`). Values are summed across events.
 */
function patchSttStartUsageMetrics(owner: object): void {
  wrapMethod(owner, "startSttUsageMetrics", "__sttTracingUsageWrapped__", (originalStart) => {
    return async function patchedStart(this: Service, usage: Service) {
      await originalStart.call(this, usage);
      if (!this._tracingEnabled || !isTracingAvailable()) {
        return;
      }
      try {
        const state = getSttSpanState(this);
        const pending = state.pendingUsage;
        if (pending === null || pending === undefined) {
          state.pendingUsage = Object.assign(Object.create(Object.getPrototypeOf(usage)), usage);
        } else {
          pending.audioSeconds += usage.audioSeconds;
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error in STT usage tracing: ${errorMessage(e)}`);
      }
    };
  });
}

function installSttPatches(owner: object): void {
  patchSttPushFrame(owner);
  patchSttStopTtfbMetrics(owner);
  patchSttStartUsageMetrics(owner);
}

/**
 * Trace STT service methods with transcription attributes.
 *
 * Automatically captures and records:
 *
 * - Service name and model information
 * - Transcription text and final status
 * - Language information
 * - Performance metrics like TTFB
 * - Usage metrics (audio seconds) when the service reports them via
 *   `startSttUsageMetrics`
 *
 * The span is scoped to one STT segment, from `VADUserStartedSpeakingFrame`
 * (or the first `TranscriptionFrame` when VAD did not fire, e.g. whispered
 * speech) until a finalized `TranscriptionFrame`. Multiple finalized
 * transcripts in a single user turn produce multiple sequential spans, each
 * anchored at the point speech for that segment began. `metrics.ttfb` is read
 * after the base `pushFrame` runs `stopTtfbMetrics` for the finalized frame,
 * so the value is correct for the closing span.
 *
 * @param func The STT method to trace (when used as `@tracedStt`).
 * @param options.name Custom span name. Defaults to function name.
 * @returns The original method unchanged. The decorator's class-level work is
 *   to install a `pushFrame` wrapper on the owning class (or, as a TC39
 *   decorator, on each instance) that owns the span lifetime.
 */
export function tracedStt(options?: TracedOptions): TracedMethodDecorator;
export function tracedStt(func: any, context?: any, descriptor?: PropertyDescriptor): any;
export function tracedStt(
  funcOrOptions?: unknown,
  context?: unknown,
  descriptor?: PropertyDescriptor,
): unknown {
  const decorator = makeMethodDecorator((f) => f, installSttPatches);
  return resolveDecorator(decorator, funcOrOptions, context, descriptor);
}

/**
 * Apply `tracedStt` to `owner` without decorator syntax.
 *
 * Equivalent to upstream's class-definition-time `__set_name__` hook: wraps
 * `pushFrame`, `stopTtfbMetrics` and `startSttUsageMetrics` so VAD,
 * transcription, and finalization events drive the span lifecycle. The
 * decorated method itself runs unchanged.
 *
 * @example
 * class MySTTService extends STTService {
 *   static {
 *     installTracedStt(this.prototype, "_handleTranscription");
 *   }
 * }
 */
export function installTracedStt(
  owner: object,
  _attrName?: string,
  _options?: TracedOptions,
): void {
  installSttPatches(owner);
}

//
// LLM
//

function makeLlmWrapper(f: AnyFn): AnyFn {
  return async function wrapper(this: Service, context: Service, ...args: unknown[]) {
    if (!this._tracingEnabled || !isTracingAvailable()) {
      return await f.call(this, context, ...args);
    }
    let fnCalled = false;
    try {
      const serviceClassName = this.constructor.name;
      const spanName = "llm";

      // Get the parent context - turn context if available, otherwise service context
      const parentContext = _getTurnContext(this) || _getParentServiceContext(this);

      // Create a new span as child of the turn span or service span
      return await withCurrentSpan(spanName, parentContext, async (currentSpan) => {
        // Store original method and output aggregator
        const hadOwnPushFrame = Object.hasOwn(this, "pushFrame");
        const ownPushFrame = this.pushFrame;
        const originalPushFrame = this.pushFrame.bind(this);
        let outputText = ""; // Simple string accumulation

        const tracedPushFrame = async (frame: Frame, direction?: FrameDirection) => {
          // Capture text from LLMTextFrame during streaming
          if (
            frame?.constructor?.name === "LLMTextFrame" &&
            typeof (frame as Service).text === "string"
          ) {
            outputText += (frame as Service).text;
          }

          // Call original
          if (direction !== undefined && direction !== null) {
            return await originalPushFrame(frame, direction);
          }
          return await originalPushFrame(frame);
        };

        // For token usage monitoring
        let hadOwnStartUsage = false;
        let ownStartUsage: AnyFn | undefined;
        let originalStartLlmUsageMetrics: AnyFn | null = null;
        if (typeof this.startLlmUsageMetrics === "function") {
          hadOwnStartUsage = Object.hasOwn(this, "startLlmUsageMetrics");
          ownStartUsage = this.startLlmUsageMetrics;
          const original = this.startLlmUsageMetrics.bind(this) as AnyFn;
          originalStartLlmUsageMetrics = original;

          // Override the method to capture token usage
          const wrappedStartLlmUsageMetrics = async (tokens: unknown) => {
            // Call the original method
            await original(tokens);

            // Add token usage to the current span
            _addTokenUsageToSpan(currentSpan, tokens);
          };

          // Replace the method temporarily
          this.startLlmUsageMetrics = wrappedStartLlmUsageMetrics;
        }

        try {
          try {
            // Replace pushFrame to capture output
            this.pushFrame = tracedPushFrame;

            // Get messages for logging
            // Use adapter's getMessagesForLogging() which returns
            // messages in provider's native format with sensitive data sanitized
            let messages: unknown = null;
            let serializedMessages: string | null = null;

            // Use adapter for provider-native format
            if (typeof this.getLlmAdapter === "function") {
              const adapter = this.getLlmAdapter();
              messages = adapter.getMessagesForLogging(context);
            }

            // Serialize messages if available
            if (Array.isArray(messages) ? messages.length > 0 : messages) {
              serializedMessages = jsonDumps(messages);
            }

            // Get tools
            // Use adapter's fromStandardTools() to convert ToolsSchema
            let tools: unknown = null;
            let serializedTools: string | null = null;
            let toolCount = 0;

            // Use adapter to convert ToolsSchema
            if (
              typeof this.getLlmAdapter === "function" &&
              isObject(context) &&
              "tools" in context
            ) {
              const adapter = this.getLlmAdapter();
              tools = adapter.fromStandardTools(context.tools);
            }

            // Serialize and count tools if available
            // Check if tools is not null and not NOT_GIVEN
            if (tools !== null && tools !== undefined && tools !== NOT_GIVEN) {
              serializedTools = jsonDumps(tools);
              toolCount = Array.isArray(tools) ? tools.length : 1;
            }

            // Handle system message for different services
            // settings.systemInstruction takes priority (matches service behavior)
            const systemMessage = _getSystemInstruction(this, context);

            // Use givenFields() defensively in case a service doesn't
            // initialize all settings.
            const params: Dict = {};
            if (this._settings) {
              for (const [key, value] of Object.entries(this._settings.givenFields() as Dict)) {
                // systemInstruction is already captured as the
                // "system_instructions" span attribute above.
                if (key === "systemInstruction") {
                  continue;
                }
                if (
                  typeof value === "number" ||
                  typeof value === "boolean" ||
                  typeof value === "string"
                ) {
                  params[key] = value;
                } else if (value === null || value === undefined) {
                  params[key] = "NOT_GIVEN";
                }
              }
            }

            // Add all available attributes to the span
            const attributeOptions: LlmSpanAttributesOptions = {
              serviceName: serviceClassName,
              model: _getModelName(this),
              stream: true, // Most LLM services use streaming
              parameters: params,
            };

            // Add optional attributes only if they exist
            if (serializedMessages) {
              attributeOptions.messages = serializedMessages;
            }
            if (serializedTools) {
              attributeOptions.tools = serializedTools;
              attributeOptions.toolCount = toolCount;
            }
            if (systemMessage) {
              attributeOptions.systemInstructions = systemMessage;
            }

            // Add all gathered attributes to the span
            addLlmSpanAttributes(currentSpan, attributeOptions);
          } catch (e) {
            rethrowIfCancelled(e);
            logger.warning(`Error setting up LLM tracing: ${errorMessage(e)}`);
            // Don't raise - let the function execute anyway
          }

          // Run function with modified pushFrame to capture the output
          fnCalled = true;
          return await f.call(this, context, ...args);
        } finally {
          // Always restore the original methods
          if (hadOwnPushFrame) {
            this.pushFrame = ownPushFrame;
          } else {
            delete this.pushFrame;
          }

          if (originalStartLlmUsageMetrics) {
            if (hadOwnStartUsage) {
              this.startLlmUsageMetrics = ownStartUsage;
            } else {
              delete this.startLlmUsageMetrics;
            }
          }

          // Attach whatever output text we accumulated so far. Doing this in
          // finally captures partial output when `f` is cancelled or raises
          // mid-stream (e.g. interruption during LLM generation), rather than
          // only on clean completion.
          if (outputText) {
            currentSpan.setAttribute("output", outputText);
          }

          // Update TTFB metric
          const ttfb: number | null | undefined = this._metrics?.ttfb;
          if (ttfb !== null && ttfb !== undefined) {
            currentSpan.setAttribute("metrics.ttfb", ttfb);
          }
        }
      });
    } catch (e) {
      if (fnCalled || e instanceof CancelledError) {
        throw e;
      }
      logger.error(`Error in LLM tracing (continuing without tracing): ${errorMessage(e)}`);
      return await f.call(this, context, ...args);
    }
  };
}

/**
 * Trace LLM service methods with LLM-specific attributes.
 *
 * Automatically captures and records:
 *
 * - Service name and model information
 * - Context content and messages
 * - Tool configurations
 * - Token usage metrics
 * - Performance metrics like TTFB
 * - Aggregated output text
 *
 * @param func The LLM method to trace (when used as `@tracedLlm`).
 * @param options.name Custom span name. Defaults to service type and class name.
 * @returns Wrapped method with LLM-specific tracing, or a decorator when
 *   called with options.
 */
export function tracedLlm(options?: TracedOptions): TracedMethodDecorator;
export function tracedLlm(func: any, context?: any, descriptor?: PropertyDescriptor): any;
export function tracedLlm(
  funcOrOptions?: unknown,
  context?: unknown,
  descriptor?: PropertyDescriptor,
): unknown {
  const decorator = makeMethodDecorator(makeLlmWrapper, null);
  return resolveDecorator(decorator, funcOrOptions, context, descriptor);
}

//
// Gemini Live
//

function toolField(tool: Service, field: string, fallback: unknown): unknown {
  return isObject(tool) && field in tool ? tool[field] : fallback;
}

function serializeToolList(tools: readonly Service[]): string {
  return jsonDumps(
    tools.map((tool) => ({
      name: toolField(tool, "name", "unknown"),
      description: toolField(tool, "description", ""),
      properties: toolField(tool, "properties", {}),
      required: toolField(tool, "required", []),
    })),
  );
}

/** Collect the operation-specific Gemini Live attributes. */
function geminiOperationAttributes(self: Service, operation: string): Dict {
  const operationAttrs: Dict = {};

  if (operation === "llm_setup") {
    // Capture detailed tool information
    const tools = self._tools;
    if (tools) {
      // Handle different tool formats
      let toolsList: Service[] = [];
      let toolsSerialized: string | null = null;

      try {
        if (isObject(tools) && "standardTools" in tools) {
          // ToolsSchema object
          toolsList = tools.standardTools as Service[];
          // Serialize the tools for detailed inspection
          toolsSerialized = serializeToolList(toolsList);
        } else if (Array.isArray(tools)) {
          // List of tool dictionaries or objects
          toolsList = tools;
          toolsSerialized = serializeToolList(toolsList);
        }

        if (toolsList.length > 0) {
          operationAttrs.tools = toolsList;
          operationAttrs.toolsSerialized = toolsSerialized;
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error serializing tools for tracing: ${errorMessage(e)}`);
        // Fallback to basic tool count
        if (toolsList.length > 0) {
          operationAttrs.tools = toolsList;
        }
      }
    }

    // Capture the effective system instruction: settings.systemInstruction
    // takes priority, else an initial system message from the context.
    const systemInstruction = _getSystemInstruction(self, self._context ?? null);
    if (systemInstruction) {
      // Truncate if very long
      operationAttrs["gen_ai.system_instructions"] = pySlice(systemInstruction, 500);
    }
  }

  return operationAttrs;
}

function makeGeminiLiveWrapper(operation: string, func: AnyFn): AnyFn {
  return async function wrapper(this: Service, ...args: unknown[]) {
    if (!this._tracingEnabled || !isTracingAvailable()) {
      return await func.apply(this, args);
    }
    let fnCalled = false;
    try {
      const serviceClassName = this.constructor.name;
      const spanName = `${operation}`;

      // Get the parent context - turn context if available, otherwise service context
      const parentContext = _getTurnContext(this) || _getParentServiceContext(this);

      // Create a new span as child of the turn span or service span
      return await withCurrentSpan(spanName, parentContext, async (currentSpan) => {
        try {
          // Base service attributes
          const modelName = _getModelName(this);
          const voiceId = this._voiceId ?? null;
          const languageCode = this._languageCode ?? null;
          const settings = this._settings ?? null;

          // Get modalities if available
          let modalities: string | null = null;
          if (settings && isObject(settings) && "modalities" in settings) {
            const modalityObj = settings.modalities as unknown;
            if (isObject(modalityObj) && "value" in modalityObj) {
              modalities = modalityObj.value as string;
            } else {
              modalities = String(modalityObj);
            }
          }

          // Operation-specific attribute collection
          const operationAttrs = geminiOperationAttributes(this, operation);

          // Add all attributes to the span
          addGeminiLiveSpanAttributes(currentSpan, {
            ...operationAttrs,
            serviceName: serviceClassName,
            model: modelName,
            operationName: operation,
            voiceId,
            language: languageCode,
            modalities,
            settings,
          });

          // Run the original function
          fnCalled = true;
          return await func.apply(this, args);
        } catch (e) {
          // Upstream's `except Exception` does not see CancelledError.
          if (!(e instanceof CancelledError)) {
            currentSpan.recordException?.(e);
            currentSpan.setStatus?.({ code: SPAN_STATUS_ERROR, message: errorMessage(e) });
          }
          throw e;
        }
      });
    } catch (e) {
      if (fnCalled || e instanceof CancelledError) {
        throw e;
      }
      logger.error(`Error in Gemini Live tracing (continuing without tracing): ${errorMessage(e)}`);
      return await func.apply(this, args);
    }
  };
}

/**
 * Trace Gemini Live service methods with operation-specific attributes.
 *
 * The only operation left is `llm_setup`: configuration, tool definitions
 * and the system instruction, recorded when the session is set up. Replies
 * and tool calls are traced by {@link tracedRealtimeLlm}.
 *
 * @param operation The operation name. Only `"llm_setup"` is meaningful.
 * @returns A decorator that wraps the method with Gemini Live specific tracing.
 */
export function tracedGeminiLive(operation: string): TracedMethodDecorator {
  return makeMethodDecorator((func) => makeGeminiLiveWrapper(operation, func), null);
}

//
// OpenAI Realtime
//

/** Collect the operation-specific OpenAI Realtime attributes. */
function openaiRealtimeOperationAttributes(self: Service, operation: string): Dict {
  const operationAttrs: Dict = {};

  if (operation === "llm_setup") {
    // Capture session properties and tools
    const sessionProperties = self._sessionProperties;
    if (sessionProperties) {
      try {
        // Convert to dict for easier processing
        let propsDict: Dict;
        if (typeof sessionProperties.modelDump === "function") {
          propsDict = sessionProperties.modelDump();
        } else if (isObject(sessionProperties)) {
          propsDict = { ...sessionProperties };
        } else {
          propsDict = {};
        }

        operationAttrs.sessionProperties = propsDict;

        // Extract tools if available
        const tools = propsDict.tools;
        if (Array.isArray(tools) ? tools.length > 0 : tools) {
          operationAttrs.tools = tools;
          try {
            operationAttrs.toolsSerialized = jsonDumps(tools);
          } catch (e) {
            rethrowIfCancelled(e);
            logger.warning(`Error serializing OpenAI tools: ${errorMessage(e)}`);
          }
        }

        // Extract instructions
        const instructions = propsDict.instructions;
        if (typeof instructions === "string" && instructions) {
          operationAttrs.instructions = pySlice(instructions, 500);
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error processing session properties: ${errorMessage(e)}`);
      }
    }

    // Also check context for tools
    if (self._context) {
      try {
        const contextTools = self._context.tools;
        if (truthy(contextTools) && !operationAttrs.tools) {
          let tools: unknown = null;
          if (typeof self.getLlmAdapter === "function") {
            const adapter = self.getLlmAdapter();
            tools = adapter.fromStandardTools(contextTools);
          }

          if (tools !== null && tools !== undefined && tools !== NOT_GIVEN) {
            operationAttrs.tools = tools;
            try {
              operationAttrs.toolsSerialized = jsonDumps(tools);
            } catch (e) {
              rethrowIfCancelled(e);
              logger.warning(`Error serializing OpenAI Realtime tools: ${errorMessage(e)}`);
            }
          }
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Error extracting context tools: ${errorMessage(e)}`);
      }
    }
  }

  return operationAttrs;
}

function makeOpenaiRealtimeWrapper(operation: string, func: AnyFn): AnyFn {
  return async function wrapper(this: Service, ...args: unknown[]) {
    if (!this._tracingEnabled || !isTracingAvailable()) {
      return await func.apply(this, args);
    }
    let fnCalled = false;
    try {
      const serviceClassName = this.constructor.name;
      const spanName = `${operation}`;

      // Get the parent context - turn context if available, otherwise service context
      const parentContext = _getTurnContext(this) || _getParentServiceContext(this);

      // Create a new span as child of the turn span or service span
      return await withCurrentSpan(spanName, parentContext, async (currentSpan) => {
        try {
          // Base service attributes
          const modelName = _getModelName(this);

          // Operation-specific attribute collection
          const operationAttrs = openaiRealtimeOperationAttributes(this, operation);

          // Add all attributes to the span
          addOpenaiRealtimeSpanAttributes(currentSpan, {
            ...operationAttrs,
            serviceName: serviceClassName,
            model: modelName,
            operationName: operation,
          });

          // Run the original function
          fnCalled = true;
          return await func.apply(this, args);
        } catch (e) {
          // Upstream's `except Exception` does not see CancelledError.
          if (!(e instanceof CancelledError)) {
            currentSpan.recordException?.(e);
            currentSpan.setStatus?.({ code: SPAN_STATUS_ERROR, message: errorMessage(e) });
          }
          throw e;
        }
      });
    } catch (e) {
      if (fnCalled || e instanceof CancelledError) {
        throw e;
      }
      logger.error(
        `Error in OpenAI Realtime tracing (continuing without tracing): ${errorMessage(e)}`,
      );
      return await func.apply(this, args);
    }
  };
}

/**
 * Trace OpenAI Realtime service methods with operation-specific attributes.
 *
 * The only operation left is `llm_setup`: session configuration, tools and
 * instructions, recorded when the session is created. Replies and tool calls
 * are traced by {@link tracedRealtimeLlm}.
 *
 * @param operation The operation name. Only `"llm_setup"` is meaningful.
 * @returns A decorator that wraps the method with OpenAI Realtime specific tracing.
 */
export function tracedOpenaiRealtime(operation: string): TracedMethodDecorator {
  return makeMethodDecorator((func) => makeOpenaiRealtimeWrapper(operation, func), null);
}

//
// Realtime (speech-to-speech) LLM tracing
//

const _REALTIME_TOOL_ATTR_MAX_CHARS = 2000;
const _REALTIME_REPLY_EXPORT_GRACE_SECS = 2.0;

/** `time.time_ns()`: wall-clock time in nanoseconds. */
function timeNs(): number {
  return Math.trunc(time() * 1e9);
}

/** Nanoseconds since the epoch → OpenTelemetry `HrTime`. */
function nsToHrTime(ns: number): [number, number] {
  return toHrTime(ns / 1e9);
}

/**
 * Add a usage report to a running total, field by field.
 *
 * Services that report usage in parts (Nova Sonic's partial `usageEvent`
 * reports, Gemini's per-call reports on a held thinking turn) are summed
 * into one figure for the reply. A field that neither report sets stays
 * `null`, so "not reported" is kept apart from zero.
 */
export function _sumTokenUsage(total: LLMTokenUsage | null, usage: LLMTokenUsage): LLMTokenUsage {
  if (total === null) {
    return new LLMTokenUsage({ ...usage });
  }

  const add = (a: number | null, b: number | null): number | null => {
    if (a === null || a === undefined) {
      return b;
    }
    if (b === null || b === undefined) {
      return a;
    }
    return a + b;
  };

  return new LLMTokenUsage({
    promptTokens: total.promptTokens + usage.promptTokens,
    completionTokens: total.completionTokens + usage.completionTokens,
    totalTokens: total.totalTokens + usage.totalTokens,
    cacheReadInputTokens: add(total.cacheReadInputTokens, usage.cacheReadInputTokens),
    cacheCreationInputTokens: add(total.cacheCreationInputTokens, usage.cacheCreationInputTokens),
    reasoningTokens: add(total.reasoningTokens, usage.reasoningTokens),
    inputAudioTokens: add(total.inputAudioTokens, usage.inputAudioTokens),
    outputAudioTokens: add(total.outputAudioTokens, usage.outputAudioTokens),
    cacheReadInputAudioTokens: add(
      total.cacheReadInputAudioTokens,
      usage.cacheReadInputAudioTokens,
    ),
  });
}

/** Join text pieces, adding a space between pieces that don't carry their own. */
export function _joinTextPieces(pieces: readonly (readonly [string, boolean])[]): string {
  let out = "";
  for (const [text, includesSpaces] of pieces) {
    if (!text) {
      continue;
    }
    if (includesSpaces || !out) {
      out += text;
    } else {
      out += ` ${text}`;
    }
  }
  return out.trim();
}

/** Serialize `value` as JSON for a span attribute, truncated to a sane size. */
export function _jsonTruncated(value: unknown): string {
  let text: string;
  try {
    // Upstream passes `default=str`; objects that are not dicts are encoded by
    // their own properties here (see `lenientDefault`).
    text = jsonDumps(value);
  } catch (e) {
    rethrowIfCancelled(e);
    text = String(value);
  }
  if (text.length > _REALTIME_TOOL_ATTR_MAX_CHARS) {
    text = `${text.slice(0, _REALTIME_TOOL_ATTR_MAX_CHARS)}...`;
  }
  return text;
}

type TextPiece = [string, boolean];

/**
 * One model reply of a realtime service, from end of user speech to reply end.
 *
 * The span is opened when the reply starts and exported later, once the data
 * that arrives after the reply ends (usage, the user transcript) is in, or
 * the grace period runs out.
 */
class _RealtimeReply {
  span: TracedSpan;
  startNs: number;
  endNs: number | null = null;
  answersSpeech: boolean;
  seq: number;
  interrupted = false;
  inputPieces: string[] = [];
  llmText: TextPiece[] = [];
  ttsText: TextPiece[] = [];
  hadAudio = false;
  ttfb: number | null = null;
  usage: LLMTokenUsage | null = null;
  graceTask: Task<unknown> | null = null;
  exported = false;

  constructor(span: TracedSpan, startNs: number, answersSpeech: boolean, seq: number) {
    this.span = span;
    this.startNs = startNs;
    this.answersSpeech = answersSpeech;
    this.seq = seq;
  }

  /**
   * Whether the reply can be exported before the grace period runs out.
   *
   * Usage is reported once, so a reply that answers no speech is done when
   * it has usage. A reply that answers speech is never complete early: the
   * user's transcript comes in pieces (Gemini Live sends one frame per
   * sentence, plus a trailing fragment on a timeout), and nothing marks
   * the last one. It waits for the grace period or the next reply.
   */
  get complete(): boolean {
    return this.usage !== null && !this.answersSpeech;
  }
}

/**
 * Per-service state for {@link tracedRealtimeLlm}.
 *
 * Everything here changes synchronously, from the frame handlers and the
 * usage hook. Frames reach a realtime service's `pushFrame` from several
 * of its tasks, so no state change may `await` partway through.
 */
class _RealtimeLLMTraceState {
  reply: _RealtimeReply | null = null;
  pending: _RealtimeReply | null = null;
  seq = 0;
  // Speech end since the previous reply opened, in seconds, plus the turn
  // context that was current when it ended.
  speechEnd: number | null = null;
  speechEndTurnCtx: OtelContext | null = null;
  // Earliest speech onset since the last speech end, in seconds.
  speechOnset: number | null = null;
  // Whether the user has spoken since the last reply that answered them
  // opened. Speech not yet answered keeps its transcripts out of the
  // replies around it.
  userStartedSinceReply = true;
  // Data that arrived while no reply was open, kept for the next one.
  heldTtfb: number | null = null;
  heldText: TextPiece[] = [];
  heldTtsText: TextPiece[] = [];
  heldTranscript: string[] = [];
  toolSpans = new Map<string, TracedSpan>();
}

function getRealtimeState(service: Service): _RealtimeLLMTraceState {
  let state = service._realtimeLlmTraceState as _RealtimeLLMTraceState | undefined | null;
  if (state === undefined || state === null) {
    state = new _RealtimeLLMTraceState();
    service._realtimeLlmTraceState = state;
  }
  return state;
}

function realtimeTurnContext(service: Service): OtelContext | null {
  return _getTurnContext(service) || _getParentServiceContext(service);
}

function discardHeld(state: _RealtimeLLMTraceState): void {
  state.heldTtfb = null;
  state.heldText = [];
  state.heldTtsText = [];
}

/** Set the reply's attributes and end its span at the recorded end time. */
function exportReply(_service: Service, state: _RealtimeLLMTraceState, reply: _RealtimeReply) {
  if (reply.exported) {
    return;
  }
  reply.exported = true;
  const graceTask = reply.graceTask;
  reply.graceTask = null;
  if (graceTask !== null && graceTask !== currentTask()) {
    graceTask.cancel();
  }
  if (state.pending === reply) {
    state.pending = null;
  }
  if (state.reply === reply) {
    state.reply = null;
  }
  const span = reply.span;
  try {
    span.setAttribute("gen_ai.output.type", reply.hadAudio ? "speech" : "text");
    const output = _joinTextPieces(reply.llmText.length > 0 ? reply.llmText : reply.ttsText);
    if (output) {
      span.setAttribute("output", output);
    }
    span.setAttribute("output_modality", reply.hadAudio ? "AUDIO" : "TEXT");
    if (reply.inputPieces.length > 0) {
      span.setAttribute("input", reply.inputPieces.map((p) => p.trim()).join(" "));
      span.setAttribute("input_modality", "AUDIO");
    }
    if (reply.ttfb !== null) {
      span.setAttribute("metrics.ttfb", reply.ttfb);
      span.setAttribute("gen_ai.response.time_to_first_chunk", reply.ttfb);
    }
    if (reply.usage !== null) {
      _addTokenUsageToSpan(span, reply.usage);
    }
    span.setAttribute("llm.interrupted", reply.interrupted);
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error setting realtime llm_response attributes: ${errorMessage(e)}`);
  }
  const endNs = reply.endNs !== null ? reply.endNs : timeNs();
  span.end(nsToHrTime(Math.max(endNs, reply.startNs)));
}

function exportIfComplete(service: Service, state: _RealtimeLLMTraceState): void {
  const pending = state.pending;
  if (pending?.complete) {
    exportReply(service, state, pending);
  }
}

/**
 * Export the pending reply after the grace period, unless it was already exported.
 *
 * Exporting the reply cancels the timer without awaiting it, so no state
 * change has to `await`. The timer still checks that its reply is the
 * one waiting, in case it runs before the cancellation lands.
 */
function scheduleGraceExport(
  service: Service,
  state: _RealtimeLLMTraceState,
  reply: _RealtimeReply,
): void {
  const grace = async () => {
    await sleep(_REALTIME_REPLY_EXPORT_GRACE_SECS);
    if (state.pending === reply && !reply.exported) {
      exportReply(service, state, reply);
    }
  };

  try {
    reply.graceTask = service.createTask(() => grace(), "realtime-llm-trace-export");
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error scheduling realtime llm_response export: ${errorMessage(e)}`);
    exportReply(service, state, reply);
  }
}

/** Record the end of the open reply and move it to pending. */
function endReply(
  service: Service,
  state: _RealtimeLLMTraceState,
  endNs: number,
  interrupted: boolean,
): void {
  const reply = state.reply;
  if (reply === null) {
    return;
  }
  reply.endNs = Math.max(endNs, reply.startNs);
  reply.interrupted = interrupted;
  state.reply = null;
  if (state.pending !== null && state.pending !== reply) {
    exportReply(service, state, state.pending);
  }
  state.pending = reply;
  if (reply.complete) {
    exportReply(service, state, reply);
  } else {
    scheduleGraceExport(service, state, reply);
  }
}

function openReply(service: Service, state: _RealtimeLLMTraceState): void {
  if (state.pending !== null) {
    exportReply(service, state, state.pending);
  }
  const speechEnd = state.speechEnd;
  const answersSpeech = speechEnd !== null;
  const startSecs = speechEnd !== null ? speechEnd : time();
  const parent = (answersSpeech ? state.speechEndTurnCtx : null) || realtimeTurnContext(service);
  const startNs = Math.trunc(startSecs * 1e9);
  const span = getTracer().startSpan(
    "llm_response",
    { startTime: nsToHrTime(startNs) },
    parent ?? undefined,
  ) as TracedSpan;
  state.seq += 1;
  const reply = new _RealtimeReply(span, startNs, answersSpeech, state.seq);
  try {
    span.setAttribute(
      "gen_ai.provider.name",
      _getProviderNameFromServiceName(service.constructor.name),
    );
    span.setAttribute("gen_ai.request.model", _getModelName(service));
    span.setAttribute("gen_ai.operation.name", "chat");
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(`Error setting realtime llm_response attributes: ${errorMessage(e)}`);
  }
  // Data that arrived before the start frame belongs to this reply.
  reply.ttfb = state.heldTtfb;
  reply.llmText = [...state.heldText];
  reply.ttsText = [...state.heldTtsText];
  if (answersSpeech && state.heldTranscript.length > 0) {
    reply.inputPieces = [...state.heldTranscript];
    state.heldTranscript = [];
  }
  discardHeld(state);
  state.speechEnd = null;
  state.speechEndTurnCtx = null;
  // speechOnset is kept: a user already speaking when the reply starts
  // ends it at their onset, clamped to the reply's own start.
  if (answersSpeech) {
    // This reply answers the user's speech; what they say from now on
    // is theirs. A reply that answers no speech (a tool follow-up)
    // leaves an utterance already under way to the reply that will
    // answer it.
    state.userStartedSinceReply = false;
  }
  state.reply = reply;
}

/**
 * Mark a reply the service ended itself on interruption.
 *
 * The OpenAI family pushes `LLMFullResponseEndFrame` from its
 * interruption handler, so the reply has already ended when the
 * `InterruptionFrame` passes. The user's speech onset falling inside
 * the reply tells that End apart from one that ended the reply normally
 * before the user spoke.
 */
function markPendingInterrupted(state: _RealtimeLLMTraceState): void {
  const pending = state.pending;
  const onset = state.speechOnset;
  if (pending === null || pending.exported || pending.endNs === null || onset === null) {
    return;
  }
  const onsetNs = Math.trunc(onset * 1e9);
  if (onsetNs < pending.endNs) {
    pending.interrupted = true;
    pending.endNs = Math.max(onsetNs, pending.startNs);
  }
}

/** When an interrupted reply ends: the user's speech onset, if known. */
function interruptedEndNs(state: _RealtimeLLMTraceState): number {
  if (state.speechOnset !== null) {
    return Math.trunc(state.speechOnset * 1e9);
  }
  return timeNs();
}

function noteSpeechOnset(state: _RealtimeLLMTraceState, onset: number): void {
  if (state.speechOnset === null || onset < state.speechOnset) {
    state.speechOnset = onset;
  }
  state.userStartedSinceReply = true;
  discardHeld(state);
}

function noteSpeechEnd(service: Service, state: _RealtimeLLMTraceState, end: number): void {
  state.speechEnd = end;
  state.speechEndTurnCtx = _getTurnContext(service);
  state.speechOnset = null;
  discardHeld(state);
}

/** Route a user transcript to the reply it answers, or hold it for the next. */
function handleRealtimeTranscript(state: _RealtimeLLMTraceState, text: string): void {
  if (!text) {
    return;
  }
  const target = state.reply ?? state.pending;
  if (target !== null && !state.userStartedSinceReply) {
    target.inputPieces.push(text);
  } else {
    state.heldTranscript.push(text);
  }
}

/** Close everything still open: pipeline end or service cleanup. */
function closeAll(service: Service, state: _RealtimeLLMTraceState): void {
  const reply = state.reply;
  if (reply !== null) {
    reply.endNs = Math.max(timeNs(), reply.startNs);
    reply.interrupted = true;
    exportReply(service, state, reply);
  }
  if (state.pending !== null) {
    exportReply(service, state, state.pending);
  }
  for (const span of [...state.toolSpans.values()]) {
    try {
      span.setAttribute("tool.cancelled", true);
      span.end();
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Error ending realtime llm_tool_call span: ${errorMessage(e)}`);
    }
  }
  state.toolSpans = new Map();
}

function handleToolFrame(service: Service, state: _RealtimeLLMTraceState, frame: Frame): void {
  if (frame instanceof FunctionCallInProgressFrame) {
    if (state.toolSpans.has(frame.toolCallId)) {
      return;
    }
    const span = getTracer().startSpan(
      "llm_tool_call",
      {},
      realtimeTurnContext(service) ?? undefined,
    ) as TracedSpan;
    span.setAttribute("gen_ai.operation.name", "execute_tool");
    span.setAttribute("gen_ai.tool.name", frame.functionName);
    span.setAttribute("gen_ai.tool.call.id", frame.toolCallId);
    span.setAttribute("gen_ai.tool.call.arguments", _jsonTruncated(frame.arguments));
    state.toolSpans.set(frame.toolCallId, span);
  } else if (frame instanceof FunctionCallResultFrame) {
    const properties = frame.properties;
    if (properties !== null && !properties.isFinal) {
      return;
    }
    const span = state.toolSpans.get(frame.toolCallId);
    state.toolSpans.delete(frame.toolCallId);
    if (span === undefined) {
      return;
    }
    span.setAttribute("gen_ai.tool.call.result", _jsonTruncated(frame.result));
    if (frame.error) {
      span.setAttribute("error.type", "tool_error");
      span.setStatus?.({ code: SPAN_STATUS_ERROR, message: frame.error });
    }
    span.end();
  } else if (frame instanceof FunctionCallCancelFrame) {
    const span = state.toolSpans.get(frame.toolCallId);
    state.toolSpans.delete(frame.toolCallId);
    if (span === undefined) {
      return;
    }
    span.setAttribute("tool.cancelled", true);
    span.end();
  }
}

function handleRealtimeFrame(
  service: Service,
  state: _RealtimeLLMTraceState,
  frame: Frame,
  direction: FrameDirection,
): void {
  if (direction === FrameDirection.UPSTREAM) {
    if (frame instanceof TranscriptionFrame) {
      handleRealtimeTranscript(state, frame.text);
    }
    return;
  }

  if (frame instanceof LLMFullResponseStartFrame) {
    if (state.reply === null) {
      openReply(service, state);
    }
  } else if (frame instanceof LLMFullResponseEndFrame) {
    endReply(service, state, timeNs(), false);
  } else if (frame instanceof InterruptionFrame) {
    if (state.reply !== null) {
      endReply(service, state, interruptedEndNs(state), true);
    } else {
      markPendingInterrupted(state);
    }
    discardHeld(state);
  } else if (frame instanceof VADUserStoppedSpeakingFrame) {
    noteSpeechEnd(service, state, frame.timestamp - frame.stopSecs);
  } else if (frame instanceof VADUserStartedSpeakingFrame) {
    noteSpeechOnset(state, frame.timestamp - frame.startSecs);
  } else if (frame instanceof UserStoppedSpeakingFrame) {
    // A turn strategy can end the user's turn after a service using its
    // own VAD has started replying; that stop is not the next reply's
    // start. Local VAD, when present, is the better measure.
    if (state.reply === null && state.speechEnd === null) {
      noteSpeechEnd(service, state, time());
    } else {
      const reply = state.reply;
      const onset = state.speechOnset;
      if (reply !== null && onset !== null && Math.trunc(onset * 1e9) < reply.startNs) {
        // The onset was of the speech this stop ends, not a barge-in
        // on the reply, so the next onset must replace it.
        state.speechOnset = null;
      }
      discardHeld(state);
    }
  } else if (frame instanceof UserStartedSpeakingFrame) {
    noteSpeechOnset(state, time());
  } else if (frame instanceof ProposedUserStartedSpeakingFrame) {
    noteSpeechOnset(state, time());
  } else if (frame instanceof LLMTextFrame) {
    const piece: TextPiece = [frame.text, frame.includesInterFrameSpaces];
    if (state.reply !== null) {
      state.reply.llmText.push(piece);
    } else {
      state.heldText.push(piece);
    }
  } else if (frame instanceof TTSTextFrame) {
    const piece: TextPiece = [frame.text, frame.includesInterFrameSpaces];
    if (state.reply !== null) {
      state.reply.ttsText.push(piece);
    } else {
      state.heldTtsText.push(piece);
    }
  } else if (frame instanceof TTSAudioRawFrame) {
    if (state.reply !== null) {
      state.reply.hadAudio = true;
    }
  } else if (frame instanceof MetricsFrame) {
    for (const data of frame.data) {
      if (data instanceof TTFBMetricsData && data.processor === service.name) {
        if (state.reply !== null) {
          if (state.reply.ttfb === null) {
            state.reply.ttfb = data.value;
          }
        } else if (state.heldTtfb === null) {
          state.heldTtfb = data.value;
        }
        break;
      }
    }
  } else if (
    frame instanceof FunctionCallInProgressFrame ||
    frame instanceof FunctionCallResultFrame ||
    frame instanceof FunctionCallCancelFrame
  ) {
    if (frame instanceof FunctionCallInProgressFrame && state.reply === null) {
      // A function call is model output, so a reply is under way even
      // when no Start frame announced it: OpenAI Realtime pushes none
      // for a response that only calls tools.
      openReply(service, state);
    }
    handleToolFrame(service, state, frame);
  } else if (frame instanceof EndFrame || frame instanceof CancelFrame) {
    closeAll(service, state);
  }
}

/**
 * Trace a realtime (speech-to-speech) LLM service, one span per reply.
 *
 * A realtime model takes audio in and sends audio out; there is no separate
 * speech-to-text stage to measure. So instead of `stt` and per-handler
 * `llm_response` spans, the service gets:
 *
 * - one `llm_response` span per reply, from the end of the user's speech to
 *   the end of the reply (or the interruption), nested inside its `turn`
 *   span. The user's transcript and the reply text are attributes on it,
 *   along with token usage, TTFB and the modalities.
 * - one `llm_tool_call` span per function call, beside the reply.
 *
 * A reply opens on `LLMFullResponseStartFrame`, or on the first
 * `FunctionCallInProgressFrame` when no Start came first. It ends on
 * `LLMFullResponseEndFrame` or `InterruptionFrame` and is exported once
 * its late data (usage, the user's transcript) is in: at once for a reply
 * that answers no speech, otherwise when the next reply opens or after a
 * short grace period.
 *
 * The decorator wraps the class's `pushFrame` (reading each frame after
 * the original push), `startLlmUsageMetrics` and `cleanup`. It checks
 * `_tracingEnabled` when called and is idempotent, so subclasses inherit
 * one wrapping. Only frames the service itself pushes drive the spans:
 * downstream frames, plus the `TranscriptionFrame` realtime services push
 * upstream.
 *
 * Works as a TC39 class decorator, a legacy class decorator, or a plain call
 * (`tracedRealtimeLlm(MyService)`, e.g. from a static block). DIVERGENCE:
 * upstream returns the class untouched when tracing is unavailable at import
 * time; here the wrappers are always installed and check
 * `isTracingAvailable()` when they run.
 *
 * @param cls The realtime LLM service class.
 * @returns The same class, with the tracing wrappers installed.
 */
export function tracedRealtimeLlm<P extends abstract new (...args: any[]) => FrameProcessor>(
  cls: P,
  _context?: unknown,
): P {
  const proto = cls.prototype as Service;
  if (proto.__realtimeLlmTracingWrapped__) {
    return cls;
  }

  const tracingOn = (service: Service) => Boolean(service._tracingEnabled) && isTracingAvailable();

  const originalPushFrame = proto.pushFrame as AnyFn;
  proto.pushFrame = async function patchedPushFrame(
    this: Service,
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ) {
    await originalPushFrame.call(this, frame, direction);
    if (!tracingOn(this)) {
      return;
    }
    try {
      handleRealtimeFrame(this, getRealtimeState(this), frame, direction);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Error in realtime LLM tracing: ${errorMessage(e)}`);
    }
  };

  const originalStartLlmUsageMetrics = proto.startLlmUsageMetrics as AnyFn;
  proto.startLlmUsageMetrics = async function patchedStartLlmUsageMetrics(
    this: Service,
    tokens: LLMTokenUsage,
  ) {
    await originalStartLlmUsageMetrics.call(this, tokens);
    if (!tracingOn(this)) {
      return;
    }
    try {
      const state = getRealtimeState(this);
      const target = state.reply ?? state.pending;
      if (target === null) {
        return;
      }
      target.usage = _sumTokenUsage(target.usage, tokens);
      if (target === state.pending) {
        exportIfComplete(this, state);
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Error in realtime LLM usage tracing: ${errorMessage(e)}`);
    }
  };

  const originalCleanup = proto.cleanup as AnyFn;
  proto.cleanup = async function patchedCleanup(this: Service) {
    await originalCleanup.call(this);
    if (!tracingOn(this)) {
      return;
    }
    try {
      closeAll(this, getRealtimeState(this));
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Error in realtime LLM cleanup tracing: ${errorMessage(e)}`);
    }
  };

  proto.__realtimeLlmTracingWrapped__ = true;
  return cls;
}
