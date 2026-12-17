// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/pipeline/worker_observer.py

/**
 * Worker observer for managing pipeline frame observers.
 *
 * Provides a proxy observer system that manages multiple observers for
 * pipeline frame events, ensuring that observer processing doesn't block the
 * main pipeline execution.
 */

import { currentTask, Queue, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import type { Frame } from "../frames/frames.ts";
import {
  BaseObserver,
  type BaseObserverOptions,
  FrameProcessed,
  FramePushed,
  ProcessorSetUp,
} from "../observers/base_observer.ts";
import type { BaseTaskManager } from "../utils/asyncio/task_manager.ts";
import { logger } from "../utils/logger.ts";
import { WeakValueMap } from "../utils/weak_value_map.ts";

/**
 * Proxy data for managing observer tasks and queues.
 *
 * This represents the data received from the main observer that is queued
 * for later processing.
 *
 * - `queue`: queue for frame data awaiting observer processing.
 * - `task`: task running the observer's frame processing loop.
 * - `observer`: the actual observer instance being proxied.
 */
// biome-ignore lint/suspicious/noShadowRestrictedNames: upstream name (worker_observer.Proxy).
export class Proxy {
  queue: Queue<unknown>;
  task: Task<unknown>;
  observer: BaseObserver;

  constructor(options: { queue: Queue<unknown>; task: Task<unknown>; observer: BaseObserver }) {
    this.queue = options.queue;
    this.task = options.task;
    this.observer = options.observer;
  }
}

/** Internal sentinel queued first to an observer added after setup. */
class _PipelineSetupSignal {}

/** Internal sentinel queued to observers when the pipeline has started. */
class _PipelineStartedSignal {}

export interface WorkerObserverOptions extends BaseObserverOptions {
  /** List of observers to manage. Defaults to an empty list. */
  observers?: BaseObserver[] | null;
}

/**
 * Proxy observer that manages multiple observers without blocking the pipeline.
 *
 * This is a pipeline frame observer that is meant to be used as a proxy to
 * the user provided observers. That is, this is the observer that should be
 * passed to the frame processors. Then, every time a frame is pushed this
 * observer will call all the observers registered to the pipeline worker.
 *
 * This observer makes sure that passing frames to observers doesn't block the
 * pipeline by creating a queue and a worker for each user observer. When a
 * frame is received, it will be put in a queue for efficiency and later
 * processed by each worker.
 *
 * It also tells a frame's first push from the ones that follow, and only
 * passes the first one to observers that want a frame once.
 *
 * Dropped from upstream (deprecated): `on_startup_warmup` / `StartupWarmup`.
 */
export class WorkerObserver extends BaseObserver {
  protected _observers: BaseObserver[];
  // Becomes a map after setup() is called.
  protected _proxies: Map<BaseObserver, Proxy> | null = null;
  // Frames pushed so far, held weakly: an entry goes away with its frame, so
  // this tracks the frames in flight, not every frame ever pushed.
  protected _framesPushed = new WeakValueMap<number, Frame>();

  constructor(options: WorkerObserverOptions = {}) {
    super(options);
    this._observers = [...new Set(options.observers ?? [])];
  }

  /**
   * Add a new observer to the managed list.
   *
   * Adding an observer that is already managed has no effect. An observer
   * added after setup() is set up on its own proxy task before it gets any
   * event, so a slow setup doesn't hold the pipeline or the other observers.
   *
   * @param observer The observer to add.
   */
  addObserver(observer: BaseObserver): void {
    if (this._observers.includes(observer)) {
      return;
    }

    this._observers.push(observer);

    // After setup(), create the proxy immediately; setup() handles earlier additions.
    if (this._proxies !== null) {
      const proxy = this._createProxy(observer);
      proxy.queue.putNowait(new _PipelineSetupSignal());
      this._proxies.set(observer, proxy);
    }
  }

  /**
   * Remove an observer and clean up its resources.
   *
   * @param observer The observer to remove.
   */
  async removeObserver(observer: BaseObserver): Promise<void> {
    // Leave the list before any await, so adding the observer back while
    // it is cleaned up below takes effect.
    const index = this._observers.indexOf(observer);
    if (index >= 0) {
      this._observers.splice(index, 1);
    }

    // If the observer has a proxy, remove it.
    if (this._proxies && this._proxies.size > 0 && this._proxies.has(observer)) {
      const proxy = this._proxies.get(observer) as Proxy;
      // Remove the proxy so it doesn't get called anymore.
      this._proxies.delete(observer);
      // Cancel the proxy worker right away. An observer removing itself runs
      // on that worker, which can't be cancelled from inside, so the worker
      // ends itself instead.
      if (proxy.task !== currentTask()) {
        await this.cancelTask(proxy.task);
      }
      // Shutdown only cleans up the observers in _proxies.
      await observer.cleanup();
    }
  }

  /**
   * Set up a proxy for every managed observer.
   *
   * Processors report their own setup to observers, so the proxies are in
   * place before any of them is set up.
   *
   * @param taskManager The task manager the proxies run their tasks on.
   */
  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);
    this._proxies = this._createProxies(this._observers);

    for (const observer of this._proxies.keys()) {
      await observer.setup(taskManager);
    }
  }

  /**
   * Cleanup all proxy observers.
   *
   * Tearing down is best effort: an observer that raises is logged and the
   * rest are still cleaned up.
   */
  override async cleanup(): Promise<void> {
    await super.cleanup();

    if (!this._proxies || this._proxies.size === 0) {
      return;
    }

    for (const proxy of this._proxies.values()) {
      await this.cancelTask(proxy.task);
    }

    for (const observer of this._proxies.keys()) {
      try {
        await observer.cleanup();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`Error cleaning up ${observer}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** Forward pipeline started signal to all managed observers. */
  override async onPipelineStarted(): Promise<void> {
    await this._sendToProxy(new _PipelineStartedSignal());
  }

  /**
   * Queue frame data for all managed observers.
   *
   * @param data The frame processing event data to distribute to observers.
   */
  override async onProcessFrame(data: FrameProcessed): Promise<void> {
    if (!this._proxies || this._proxies.size === 0) {
      return;
    }
    // DIVERGENCE: an observer that doesn't override onProcessFrame isn't sent
    // the event. Upstream queues it anyway and wakes the observer's worker to
    // run the empty base method, once per processor per frame. The observer
    // sees the same calls either way; the pipeline does far less work (most
    // observers, including the worker's defaults, only watch pushes).
    for (const proxy of this._proxies.values()) {
      if (proxy.observer.onProcessFrame !== BaseObserver.prototype.onProcessFrame) {
        await proxy.queue.put(data);
      }
    }
  }

  /**
   * Queue frame data for the managed observers.
   *
   * A repeated push only reaches the observers that want every push.
   *
   * @param data The frame push event data to distribute to observers.
   */
  override async onPushFrame(data: FramePushed): Promise<void> {
    if (!this._proxies || this._proxies.size === 0) {
      return;
    }

    const frame = data.frame;
    data.firstPush = !this._framesPushed.has(frame.id);
    if (data.firstPush) {
      this._framesPushed.set(frame.id, frame);
    }

    for (const proxy of this._proxies.values()) {
      if ((data.firstPush || proxy.observer.observeEveryPush) && proxy.observer.acceptsPush(data)) {
        await proxy.queue.put(data);
      }
    }
  }

  /**
   * Queue processor setup timing for all managed observers.
   *
   * @param data The processor setup event data to distribute to observers.
   */
  override async onProcessorSetup(data: ProcessorSetUp): Promise<void> {
    await this._sendToProxy(data);
  }

  /** Create a proxy for a single observer. */
  protected _createProxy(observer: BaseObserver): Proxy {
    const queue = new Queue<unknown>();
    const task = this.createTask(
      () => this._proxyTaskHandler(queue, observer),
      "_proxyTaskHandler",
    );
    return new Proxy({ queue, task, observer });
  }

  /** Create proxies for all observers. */
  protected _createProxies(observers: BaseObserver[]): Map<BaseObserver, Proxy> {
    const proxies = new Map<BaseObserver, Proxy>();
    for (const observer of observers) {
      const proxy = this._createProxy(observer);
      proxies.set(observer, proxy);
    }
    return proxies;
  }

  protected async _sendToProxy(data: unknown): Promise<void> {
    if (!this._proxies || this._proxies.size === 0) {
      return;
    }
    for (const proxy of this._proxies.values()) {
      await proxy.queue.put(data);
    }
  }

  /** Handle frame processing for a single observer. */
  protected async _proxyTaskHandler(queue: Queue<unknown>, observer: BaseObserver): Promise<void> {
    while (true) {
      const data = await queue.get();

      // A failing observer must not end this task, or it would get
      // nothing more while its queue keeps growing.
      try {
        await this._notifyObserver(observer, data);
      } catch (e) {
        rethrowIfCancelled(e);
        // Cancellation still ends the task, even when the observer turns it into an error.
        if (currentTask()?.cancelling()) {
          throw e;
        }
        logger.error(
          `${this}: uncaught exception in observer ${observer} (${raiseLocation(e)}): ${e instanceof Error ? e.message : e}`,
        );
      }

      queue.taskDone();

      // Stop once the observer has removed itself (see removeObserver()).
      const proxy = this._proxies && this._proxies.size > 0 ? this._proxies.get(observer) : null;
      if (!proxy || proxy.queue !== queue) {
        break;
      }
    }
  }

  /** Call the observer callback that matches the queued data. */
  protected async _notifyObserver(observer: BaseObserver, data: unknown): Promise<void> {
    if (data instanceof _PipelineSetupSignal) {
      await observer.setup(this.taskManager);
    } else if (data instanceof _PipelineStartedSignal) {
      await observer.onPipelineStarted();
    } else if (data instanceof FramePushed) {
      await observer.onPushFrame(data);
    } else if (data instanceof FrameProcessed) {
      await observer.onProcessFrame(data);
    } else if (data instanceof ProcessorSetUp) {
      await observer.onProcessorSetup(data);
    }
  }
}

/**
 * Where an error was raised, as `file:line`, like the last entry of Python's
 * `traceback.extract_tb()`. Read from the innermost frame of the JS stack;
 * `<unknown>` when the engine gives none.
 */
function raiseLocation(e: unknown): string {
  const stack = e instanceof Error ? e.stack : undefined;
  if (stack) {
    for (const line of stack.split("\n")) {
      const m = /^\s*at (?:.*\()?(.+?):(\d+):\d+\)?\s*$/.exec(line);
      if (m) return `${m[1]}:${m[2]}`;
    }
  }
  return "<unknown>";
}
