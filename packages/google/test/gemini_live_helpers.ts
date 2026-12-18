// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * A fake Gemini Live API for running GeminiLiveLLMService without the network.
 *
 * Port of upstream `tests/gemini_live_helpers.py`. `FakeLiveAPI` stands in for
 * the `@google/genai` client's `live` object: each connect records its config
 * and opens a `FakeLiveSession`, which records what the service sends and
 * delivers the server messages a test gives it. `LivePipeline` runs the
 * service in a pipeline between two frame collectors.
 */

import type { LiveConnectConfig, LiveServerMessage } from "@google/genai";
import { Event, sleep } from "@pipedog/asyncio";
import { type Frame, PipelineFlushFrame } from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker, type PipelineWorkerOptions } from "@pipedog/core/pipeline/worker";
import { FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { WorkerParams } from "@pipedog/core/workers/base_worker";
import { GeminiLiveLLMService } from "../src/gemini_live/llm.ts";

export const WAIT_TIMEOUT_SECS = 5;

type Service = GeminiLiveLLMService;
type Callbacks = {
  onmessage: (m: LiveServerMessage) => void;
  onerror: (e: unknown) => void;
  onclose: (e: unknown) => void;
};

/** Wait for `predicate` to hold, failing the test if it doesn't in time. */
export async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_SECS * 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(0.01);
  }
}

/** A Live session that records sends and delivers the messages it is given. */
export class FakeLiveSession {
  sent: [string, Record<string, unknown>][] = [];
  closed = false;
  callbacks: Callbacks | null = null;
  /** Error every send throws; when null sends succeed. */
  sendError: Error | null;
  /**
   * Upstream's `hold_sends` parks a send until the session closes. The JS SDK's
   * sends are synchronous, so there is no send in flight to hold: the flag is
   * kept for parity and sends are only recorded.
   */
  holdSends: boolean;

  constructor(options: { sendError?: Error | null; holdSends?: boolean } = {}) {
    this.sendError = options.sendError ?? null;
    this.holdSends = options.holdSends ?? false;
  }

  /** Messages delivered before the service attached its callbacks. */
  private pending: (LiveServerMessage | Error)[] = [];

  /** Hand the session its callbacks, then deliver what was queued before. */
  attach(callbacks: Callbacks): void {
    this.callbacks = callbacks;
    const items = this.pending;
    this.pending = [];
    // Like the SDK, deliver after connect() has resolved.
    queueMicrotask(() => setTimeout(() => this.deliver(...items), 0));
  }

  /** How many server messages were delivered, and how many the service has handled. */
  deliveredCount = 0;
  handledCount = 0;

  /** Wait until the service has handled every message delivered so far. */
  async handled(): Promise<void> {
    await waitUntil(
      () => this.handledCount >= this.deliveredCount,
      "server messages to be handled",
    );
  }

  /** Queue server messages; an error ends the session with that error. */
  deliver(...items: (LiveServerMessage | Error)[]): void {
    this.deliveredCount += items.filter((item) => !(item instanceof Error)).length;
    if (!this.callbacks) {
      this.pending.push(...items);
      return;
    }
    for (const item of items) {
      if (item instanceof Error) this.callbacks.onerror({ error: item });
      else this.callbacks.onmessage(item);
    }
  }

  realtimeInputs(): Record<string, unknown>[] {
    return this.sent.filter(([k]) => k === "realtime_input").map(([, v]) => v);
  }

  clientContents(): Record<string, unknown>[] {
    return this.sent.filter(([k]) => k === "client_content").map(([, v]) => v);
  }

  sendClientContent(params: Record<string, unknown>): void {
    this.sent.push(["client_content", params]);
    if (this.sendError) throw this.sendError;
  }

  sendRealtimeInput(params: Record<string, unknown>): void {
    this.sent.push(["realtime_input", params]);
    if (this.sendError) throw this.sendError;
  }

  sendToolResponse(params: Record<string, unknown>): void {
    this.sent.push(["tool_response", params]);
    if (this.sendError) throw this.sendError;
  }

  close(): void {
    this.closed = true;
  }
}

/** Stands in for the `@google/genai` client's `live` object. */
export class FakeLiveAPI {
  attempts = 0;
  configs: LiveConnectConfig[] = [];
  sessions: FakeLiveSession[] = [];

  constructor(private script: ((attempt: number) => FakeLiveSession | Error) | null = null) {}

  /** The session opened last. */
  get session(): FakeLiveSession {
    return this.sessions[this.sessions.length - 1] as FakeLiveSession;
  }

  /** A service whose client connects to this fake. */
  service(options: ConstructorParameters<typeof GeminiLiveLLMService>[0] = {}): Service {
    const service = new GeminiLiveLLMService({ apiKey: "test-key", ...options });
    const internals = service as unknown as {
      _client: unknown;
      _handleServerMessage: (message: LiveServerMessage) => Promise<void>;
    };
    internals._client = { live: this };
    const handle = internals._handleServerMessage.bind(service);
    internals._handleServerMessage = async (message) => {
      try {
        await handle(message);
      } finally {
        this.session.handledCount += 1;
      }
    };
    return service;
  }

  /** Wait until the service has opened the session of connect `attempts`. */
  async connected(attempts = 1): Promise<void> {
    await waitUntil(() => this.sessions.length >= attempts, `connect ${attempts} to open`);
  }

  async connect(params: {
    model: string;
    config: LiveConnectConfig;
    callbacks: Callbacks;
  }): Promise<FakeLiveSession> {
    this.attempts += 1;
    this.configs.push(params.config);
    const step = this.script ? this.script(this.attempts) : new FakeLiveSession();
    if (step instanceof Error) throw step;
    this.sessions.push(step);
    step.attach(params.callbacks);
    return step;
  }
}

/** Records the frames that pass through it in one direction, but flush probes. */
export class FrameCollector extends FrameProcessor {
  frames: Frame[] = [];

  constructor(readonly direction: FrameDirection) {
    super();
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (direction === this.direction && !(frame instanceof PipelineFlushFrame)) {
      this.frames.push(frame);
    }
    await this.pushFrame(frame, direction);
  }

  ofType<T extends Frame>(frameType: abstract new (...args: never[]) => T): T[] {
    return this.frames.filter((f): f is T => f instanceof frameType);
  }

  count(frameType: abstract new (...args: never[]) => Frame): number {
    return this.ofType(frameType).length;
  }
}

/** Runs a service in a pipeline, recording the frames it pushes both ways. */
export class LivePipeline {
  upstream = new FrameCollector(FrameDirection.UPSTREAM);
  downstream = new FrameCollector(FrameDirection.DOWNSTREAM);
  worker: PipelineWorker;

  constructor(
    service: Service,
    processors: FrameProcessor[] = [],
    options: PipelineWorkerOptions = {},
  ) {
    this.worker = new PipelineWorker(
      new Pipeline([this.upstream, service, ...processors, this.downstream]),
      { cancelOnIdleTimeout: false, enableRtvi: false, ...options },
    );
  }

  /** Run the worker until it ends. */
  async run(): Promise<void> {
    await this.worker.run(new WorkerParams({ taskManager: new TaskManager() }));
  }

  /** Run the worker in the background, cancelling it on the way out. */
  async running<T>(body: (pipeline: LivePipeline) => Promise<T>): Promise<T> {
    const started = new Event();
    this.worker.eventHandler("on_pipeline_started", async () => {
      started.set();
    });
    const run = this.run();
    let done = false;
    run.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    try {
      const ok = await Promise.race([
        started.wait().then(() => true),
        sleep(WAIT_TIMEOUT_SECS).then(() => false),
      ]);
      if (!ok) throw new Error("timed out waiting for the pipeline to start");
      return await body(this);
    } finally {
      if (!done) await this.worker.cancel();
      await run;
    }
  }

  /** Queue frames and wait until the pipeline has processed them. */
  async send(...frames: Frame[]): Promise<void> {
    for (const frame of frames) await this.worker.queueFrame(frame);
    if (!(await this.worker.flushPipeline())) throw new Error("the pipeline did not drain");
  }
}

/** What the Live socket reports when the server ends a session with an error. */
export function connectionDropped(): Error {
  return new Error("1011 Internal error encountered.");
}

/** What the SDK reports when the Live socket closes with `code`. */
export function apiError(code: number, reason: string): Error {
  return new Error(`${code} ${reason}`);
}

/** What the socket raises when sending on a socket the server closed. */
export function connectionClosed(): Error {
  return new Error("sent 1011 (internal error) internal error; no close frame received");
}

/** A short chunk of bot audio, which starts a bot reply (TTSStartedFrame). */
export const BOT_AUDIO: LiveServerMessage = {
  serverContent: {
    modelTurn: {
      parts: [
        {
          inlineData: {
            data: Buffer.from(new Uint8Array(4800)).toString("base64"),
            mimeType: "audio/pcm;rate=24000",
          },
        },
      ],
    },
  },
};

/**
 * Make the service's EndFrame deferral last `to` seconds instead of `seconds`
 * while `body` runs. (The service sleeps for the deferral through a static, so
 * that is what is shortened.)
 */
export async function shortenedSleeps<T>(
  seconds: number,
  to: number,
  body: () => Promise<T>,
): Promise<T> {
  const cls = GeminiLiveLLMService as unknown as { _END_FRAME_DEFERRAL_TIMEOUT_SECS: number };
  if (cls._END_FRAME_DEFERRAL_TIMEOUT_SECS !== seconds) {
    throw new Error("the service's EndFrame deferral is not the expected duration");
  }
  cls._END_FRAME_DEFERRAL_TIMEOUT_SECS = to;
  try {
    return await body();
  } finally {
    cls._END_FRAME_DEFERRAL_TIMEOUT_SECS = seconds;
  }
}
