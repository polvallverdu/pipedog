// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/base_llm_extension.py

/** Base class for LLM extensions: pluggable features or behaviors of an LLM service. */

import type { FunctionSchema } from "../adapters/llm/schemas/function_schema.ts";
import type { Frame, FunctionCallFromLLM, LLMContextFrame } from "../frames/frames.ts";
import { FrameDirection, type FrameProcessorSetup } from "../processors/frame_processor.ts";
import { BaseObject, type BaseObjectOptions } from "../utils/base_object.ts";
import type { FunctionCallRegistryItem, LLMService } from "./llm_service.ts";

export interface LLMExtensionToolOptions {
  /** The tool, carrying its handler. */
  schema: FunctionSchema;
  /**
   * Whether a call of the tool is cancelled when the user interrupts; `false`
   * makes it an asynchronous tool. Defaults to true.
   */
  cancelOnInterruption?: boolean;
  /**
   * Whether the service announces a call of the tool when it starts, with its
   * `on_function_calls_started` event and a `FunctionCallsStartedFrame`, as it
   * does for an application's own tools. Defaults to false.
   */
  announceCallStart?: boolean;
}

/**
 * A tool an extension adds to the service's built-in tools.
 *
 * Built-in tools go to the model on every inference, beside the tools the
 * context advertises. Once a tool is added its name is reserved: an
 * application cannot register a tool of its own under it.
 *
 * Parameters:
 * - `schema`: the tool, carrying its handler.
 * - `cancelOnInterruption`: whether a call of the tool is cancelled when the
 *   user interrupts; `false` makes it an asynchronous tool.
 * - `announceCallStart`: whether the service announces a call of the tool
 *   when it starts, with its `on_function_calls_started` event and a
 *   `FunctionCallsStartedFrame`, as it does for an application's own tools.
 *   `false`, the default, suits a tool that is the extension's own
 *   mechanism, which the application and the rest of the pipeline need not
 *   hear about. Either way, the call's `FunctionCallInProgressFrame` and
 *   `FunctionCallResultFrame` are pushed, and the call and its result go into
 *   the context.
 */
export class LLMExtensionTool {
  schema: FunctionSchema;
  cancelOnInterruption: boolean;
  announceCallStart: boolean;

  constructor(options: LLMExtensionToolOptions) {
    this.schema = options.schema;
    this.cancelOnInterruption = options.cancelOnInterruption ?? true;
    this.announceCallStart = options.announceCallStart ?? false;
  }
}

/**
 * Base class for LLM extensions.
 *
 * An LLM extension is a pluggable feature or behavior of an `LLMService`. It
 * can add to the service's system instruction, watch the frames the service
 * processes, filter what the service pushes, and push frames of its own. It
 * can also have the service act: run function calls, process a frame, or
 * cancel its inference in progress.
 *
 * Extensions wrap the service the way middleware wraps a handler: as the
 * layers of an onion, with the service at the center. `order` places an
 * extension among the layers: one with a lower order sits "closer" to the
 * service, one with a higher order "farther" from it. An incoming frame, one
 * the service processes, goes through the layers from the outside in. An
 * outgoing frame, one pushed from the service, goes through them from the
 * inside out. With extensions A, B and C, A "closest" to the service:
 *
 * ```
 * incoming:  C.processFrame, B.processFrame, A.processFrame, the service
 * outgoing:  the service, A.filterPushFrame, B.filterPushFrame, C.filterPushFrame
 * ```
 *
 * To an extension, everything inside its layer is "the service": the service
 * itself and the extensions "closer" to it. So an extension's author needs to
 * know nothing about what else is attached, and has two guarantees:
 *
 * - `filterPushFrame()` sees every frame pushed from inside the layer,
 *   whether the service pushed it or a "closer" extension did.
 * - `processFrame()` sees an incoming frame before `filterPushFrame()` sees
 *   anything produced in reaction to it.
 *
 * The second guarantee has one limit, which comes from `AIService`. Frames
 * pushed from its lifecycle methods, `start()`, `stop()` and `cancel()`,
 * reach the extensions' `filterPushFrame()` before the triggering frames,
 * `StartFrame`, `EndFrame` and `CancelFrame`, reach their `processFrame()`.
 * The service itself sees the same order: a frame its `start()` pushes goes
 * through its `pushFrame()` before its own `processFrame()` logic handles the
 * `StartFrame`.
 *
 * An extension is attached to a service in its settings
 * (`new LLMService({ settings: new ...Settings({ extensions: [...] }) })`),
 * later by a component that has the service in hand
 * (`LLMService.addExtension()`), or by an `LLMUpdateSettingsFrame` whose
 * delta lists it in `extensions`. An extension belongs to one service. From
 * then on the service:
 *
 * - composes `systemInstruction` onto its system instruction, after the
 *   application's prompt;
 * - adds the tools `builtinTools()` returns to its built-in tools, synced
 *   with the registered tools before each inference;
 * - hands it every incoming frame, in `processFrame()`, before the
 *   extensions "closer" to the service, and the service, handle the frame;
 * - passes every frame pushed from inside its layer through
 *   `filterPushFrame()`, which can hold the frame back, drop it, or add
 *   frames;
 * - passes the function calls it is about to run through
 *   `filterFunctionCalls()`, which can drop some;
 * - sends the frames it pushes with `pushFrame()` and `broadcastFrame()`
 *   through the extensions "farther" from the service than it, then out of
 *   the service;
 * - acts when it asks: runs function calls (`runFunctionCalls()`), processes
 *   a frame (`queueFrame()`), or cancels its inference in progress
 *   (`cancelInferenceInProgress()`).
 *
 * A service holds one extension of each class, which
 * `LLMService.getExtension()` finds. If a developer needs a parameterized
 * extension twice, they should make a subclass for it.
 *
 * Events triggered by LLM extensions:
 *
 * - `on_push_frame`: Indicates the extension wants to push a frame.
 * - `on_broadcast_frame`: Indicates the extension wants to broadcast a frame.
 * - `on_run_function_calls`: Indicates the extension wants function calls run.
 * - `on_queue_frame`: Indicates the extension wants the service to process a frame.
 * - `on_cancel_inference_in_progress`: Indicates the extension wants the
 *   service's inference for a context frame cancelled.
 */
export class BaseLLMExtension extends BaseObject {
  /**
   * Where the extension sits among the layers around a service: an extension
   * with a lower order is "closer" to the service. The "closest" one filters
   * an outgoing frame first and sees an incoming frame last. Instructions
   * compose lowest first. Among extensions of equal order, one attached
   * earlier sits "closer".
   *
   * Use a small integer. Pipecat's own extensions use -1, 0 and 1, so an
   * application's extension that needs to sit inside or outside one of them
   * takes a value just below or above. Orders from -100 to 100 are an
   * application's to use; values beyond are reserved for Pipecat's own
   * extensions.
   */
  order = 0;

  /**
   * Initialize the extension.
   *
   * @param options Additional options passed to the parent class.
   */
  constructor(options: BaseObjectOptions = {}) {
    super(options);
    this._registerEventHandler("on_push_frame", true);
    this._registerEventHandler("on_broadcast_frame", true);
    this._registerEventHandler("on_run_function_calls", true);
    this._registerEventHandler("on_queue_frame", true);
    this._registerEventHandler("on_cancel_inference_in_progress", true);
  }

  /**
   * The service the extension is attached to, known once that service is set
   * up; null before.
   */
  get attachedService(): LLMService<any> | null {
    const handlers = this._eventHandlers.get("on_push_frame")?.handlers ?? [];
    // DIVERGENCE: upstream reads the bound method's `__self__`. A JavaScript
    // function carries no owner, so `LLMService` sets `__self__` on the
    // handlers it adds.
    const first = handlers[0] as { __self__?: LLMService<any> } | undefined;
    return first?.__self__ ?? null;
  }

  /**
   * Set up the extension, as the service it extends is set up.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup | unknown): Promise<void> {
    await super.setup((setup as FrameProcessorSetup).taskManager);
  }

  /**
   * The standing instructions the extension contributes, or null.
   *
   * Composed onto the service's system instruction after the application's
   * prompt, in extension order, each time the service composes it.
   */
  get systemInstruction(): string | null {
    return null;
  }

  /**
   * The tools the extension adds, given the tools registered with the service.
   *
   * Called whenever the service syncs its registered tools, before an
   * inference; the service advertises what is returned and withdraws what no
   * longer is. `systemInstruction` is read after it, so an instruction can
   * describe the tools.
   *
   * @param _registered The service's registered tools by name, the
   *   extensions' own included; a `null` key is a catch-all handler.
   * @returns The tools to add; none by default.
   */
  builtinTools(
    _registered: ReadonlyMap<string | null, FunctionCallRegistryItem>,
  ): LLMExtensionTool[] {
    return [];
  }

  /**
   * Watch an incoming frame, before the service handles it.
   *
   * The extensions "farther" from the service than this one have seen the
   * frame. The ones "closer" to it handle the frame next, then the service
   * does. Anything they produce in reaction reaches `filterPushFrame()` after
   * this returns.
   *
   * @param _frame The frame.
   * @param _direction The direction of frame processing.
   */
  async processFrame(_frame: Frame, _direction: FrameDirection): Promise<void> {}

  /**
   * Filter a frame pushed from inside this extension's layer.
   *
   * The service pushed the frame, or an extension "closer" to it than this
   * one did. Returns the frames to push in its place, in the same direction:
   * `[frame]` to pass it on, an empty list to hold it back or drop it, or
   * more frames to add some. The frames returned go on through the
   * extensions "farther" from the service than this one. A frame for the
   * other direction is pushed with `pushFrame()` or `broadcastFrame()`.
   *
   * @param frame The frame being pushed.
   * @param _direction The direction of frame pushing.
   * @returns The frames to push on.
   */
  async filterPushFrame(frame: Frame, _direction: FrameDirection): Promise<Frame[]> {
    return [frame];
  }

  /**
   * Filter the function calls the service is about to run.
   *
   * Returns the calls to run: all of them to let them through, fewer or none
   * to drop some. A dropped call is not run, and nothing of it reaches the
   * context or the pipeline. The calls returned go on through the extensions
   * "farther" from the service than this one.
   *
   * @param functionCalls The function calls about to run.
   * @returns The function calls to run.
   */
  async filterFunctionCalls(
    functionCalls: readonly FunctionCallFromLLM[],
  ): Promise<readonly FunctionCallFromLLM[]> {
    return functionCalls;
  }

  /**
   * Push a frame of the extension's own.
   *
   * The frame goes through the `filterPushFrame()` of each extension
   * "farther" from the service than this one, then leaves the service.
   *
   * @param frame The frame to push.
   * @param direction The direction of frame pushing.
   */
  async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    await this._callEventHandler("on_push_frame", frame, direction);
  }

  /**
   * Broadcast a frame of the extension's own, upstream and downstream.
   *
   * Each of the two frames goes through the `filterPushFrame()` of each
   * extension "farther" from the service than this one, then leaves the
   * service.
   *
   * @param frameCls The class of the frame to broadcast.
   * @param options Options passed to the frame's constructor.
   */
  async broadcastFrame<O>(frameCls: new (options: O) => Frame, options?: O): Promise<void> {
    await this._callEventHandler("on_broadcast_frame", frameCls, options);
  }

  /**
   * Run function calls of the extension's own, as the service runs its LLM's.
   *
   * The calls go through the `filterFunctionCalls()` of each extension
   * "farther" from the service than this one, then run.
   *
   * @param functionCalls The function calls to run.
   */
  async runFunctionCalls(functionCalls: readonly FunctionCallFromLLM[]): Promise<void> {
    await this._callEventHandler("on_run_function_calls", functionCalls);
  }

  /**
   * Queue a frame for the service to process, as if it came from the pipeline.
   *
   * The frame goes through every extension's `processFrame()`, this one's
   * included, then the service handles it.
   *
   * @param frame The frame to queue.
   * @param direction The direction of frame processing.
   */
  async queueFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    await this._callEventHandler("on_queue_frame", frame, direction);
  }

  /**
   * Cancel the service's inference for a context frame, if it is the one in
   * progress.
   *
   * The response ends there: what the inference already pushed stays, and
   * the frames queued behind the context frame are processed next. If the
   * service is processing any other frame, nothing happens.
   *
   * Call it while processing a system frame, which the service handles apart
   * from its inference. A call from the inference itself (from
   * `filterPushFrame()` or `filterFunctionCalls()` on what the inference
   * outputs) is refused.
   *
   * @param contextFrame The context frame whose inference to cancel.
   */
  async cancelInferenceInProgress(contextFrame: LLMContextFrame): Promise<void> {
    await this._callEventHandler("on_cancel_inference_in_progress", contextFrame);
  }
}
