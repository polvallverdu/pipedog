// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/rime/realtime/_conversation.py

/**
 * Prism connection admission and retained response ownership.
 *
 * Porting notes:
 * - `connect()` is an async context manager upstream; here it takes the body as a
 *   callback and closes the connection when the callback settles.
 */

import {
  abortable,
  Event,
  Lock,
  monotonic,
  rethrowIfCancelled,
  sleep,
  TimeoutError,
  timeout,
} from "@pipedog/asyncio";
import {
  type OutputRef,
  type RealtimeSession,
  type ResponseHold,
  type ResponseRef,
  type ResponseStarted,
  type Rime,
  RimeResourceLimitError,
  RimeUnavailableError,
  type SessionInfo,
  type ToolCall,
  ValueError,
} from "../_sdk.ts";

export interface RimeStartupParamsOptions {
  maxRetries?: number;
  retryInterval?: number;
  attemptTimeout?: number;
  totalTimeout?: number;
}

/**
 * Limits for opening a new Prism conversation.
 *
 * - `maxRetries`: additional attempts after eligible HTTP refusals (0 to 10).
 * - `retryInterval`: minimum seconds between attempts.
 * - `attemptTimeout`: maximum seconds for one connection and initialization.
 * - `totalTimeout`: maximum seconds for all attempts and delays.
 */
export class RimeStartupParams {
  maxRetries: number;
  retryInterval: number;
  attemptTimeout: number;
  totalTimeout: number;

  constructor(options: RimeStartupParamsOptions = {}) {
    this.maxRetries = options.maxRetries ?? 3;
    this.retryInterval = options.retryInterval ?? 2;
    this.attemptTimeout = options.attemptTimeout ?? 30;
    this.totalTimeout = options.totalTimeout ?? 60;
    // Pydantic's field constraints, with allow_inf_nan=False.
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 10) {
      throw new ValueError("max_retries must be an integer from 0 to 10");
    }
    if (!Number.isFinite(this.retryInterval) || this.retryInterval < 0) {
      throw new ValueError("retry_interval must be a finite number >= 0");
    }
    if (!Number.isFinite(this.attemptTimeout) || this.attemptTimeout <= 0) {
      throw new ValueError("attempt_timeout must be a finite number > 0");
    }
    if (!Number.isFinite(this.totalTimeout) || this.totalTimeout <= 0) {
      throw new ValueError("total_timeout must be a finite number > 0");
    }
  }
}

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Retry refused openings without replaying an established conversation.
 *
 * Opens a conversation, runs `body` with its session, and closes the connection afterwards.
 *
 * @param client The Rime client.
 * @param policy The startup limits.
 * @param settings The settings the conversation opens with.
 * @param body Runs with the open session.
 * @returns What `body` returns.
 */
export async function connect<T>(
  client: Rime,
  policy: RimeStartupParams,
  settings: Record<string, unknown>,
  body: (session: RealtimeSession) => Promise<T>,
): Promise<T> {
  const deadline = monotonic() + policy.totalTimeout;
  let connection: ReturnType<Rime["realtime"]["connect"]> | null = null;
  let session: RealtimeSession | null = null;
  for (let attempt = 0; attempt < policy.maxRetries + 1; attempt++) {
    const remaining = deadline - monotonic();
    if (remaining <= 0) {
      throw new TimeoutError("Prism startup deadline expired");
    }
    connection = client.realtime.connect(settings);
    const opening = connection;
    try {
      session = await timeout(Math.min(remaining, policy.attemptTimeout), () =>
        abortable(opening.enter()),
      );
      break;
    } catch (error) {
      rethrowIfCancelled(error);
      if (!(error instanceof RimeUnavailableError || error instanceof RimeResourceLimitError)) {
        throw error;
      }
      if (
        attempt === policy.maxRetries ||
        error.statusCode === null ||
        !RETRY_STATUSES.has(error.statusCode)
      ) {
        throw error;
      }
      let delay = policy.retryInterval;
      const retryAfter = error.retryAfterS;
      if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) {
        delay = Math.max(delay, retryAfter);
      }
      if (delay >= deadline - monotonic()) {
        throw error;
      }
      await sleep(delay);
    }
  }
  try {
    return await body(session as RealtimeSession);
  } finally {
    await (connection as NonNullable<typeof connection>).exit();
  }
}

export interface OutputOptions {
  ref: OutputRef;
  contextId?: string;
  text?: string;
  audioMs?: number;
  startedAt?: number | null;
  closed?: boolean;
}

/** One generated message and its estimated output position. */
export class Output {
  ref: OutputRef;
  contextId: string;
  text: string;
  audioMs: number;
  startedAt: number | null;
  closed: boolean;

  constructor(options: OutputOptions) {
    this.ref = options.ref;
    this.contextId = options.contextId ?? crypto.randomUUID().replaceAll("-", "");
    this.text = options.text ?? "";
    this.audioMs = options.audioMs ?? 0;
    this.startedAt = options.startedAt ?? null;
    this.closed = options.closed ?? false;
  }
}

export interface ResponseOptions {
  ref: ResponseRef;
  outputs?: Map<string, Output>;
  calls?: Set<string>;
  inputIds?: readonly string[];
  ended?: boolean;
  stopped?: boolean;
  audioResponse?: boolean;
  done?: Event;
  continued?: boolean;
  continuing?: boolean;
  toolsDisabled?: boolean;
  hold?: ResponseHold | null;
  operations?: number;
}

/** Response state retained until its operations release ownership. */
export class Response {
  ref: ResponseRef;
  outputs: Map<string, Output>;
  calls: Set<string>;
  inputIds: readonly string[];
  ended: boolean;
  stopped: boolean;
  audioResponse: boolean;
  done: Event;
  continued: boolean;
  /** A continuation is requested and has not started yet. */
  continuing: boolean;
  toolsDisabled: boolean;
  hold: ResponseHold | null;
  operations: number;

  constructor(options: ResponseOptions) {
    this.ref = options.ref;
    this.outputs = options.outputs ?? new Map();
    this.calls = options.calls ?? new Set();
    this.inputIds = options.inputIds ?? [];
    this.ended = options.ended ?? false;
    this.stopped = options.stopped ?? false;
    this.audioResponse = options.audioResponse ?? true;
    this.done = options.done ?? new Event();
    this.continued = options.continued ?? false;
    this.continuing = options.continuing ?? false;
    this.toolsDisabled = options.toolsDisabled ?? false;
    this.hold = options.hold ?? null;
    this.operations = options.operations ?? 0;
  }
}

export interface ToolOptions {
  event: ToolCall;
  submitted?: boolean;
  final?: boolean;
  superseded?: boolean;
  report?: boolean;
  progress?: boolean;
}

/** One application call, open until its final result is submitted. */
export class Tool {
  event: ToolCall;
  submitted: boolean;
  final: boolean;
  /** A later reply, or Prism's result deadline, closed the call's round. */
  superseded: boolean;
  /** Prism mentions the result of a closed round only when asked to report it. */
  report: boolean;
  /** Progress went into the history beside the open call. */
  progress: boolean;

  constructor(options: ToolOptions) {
    this.event = options.event;
    this.submitted = options.submitted ?? false;
    this.final = options.final ?? false;
    this.superseded = options.superseded ?? false;
    this.report = options.report ?? false;
    this.progress = options.progress ?? false;
  }
}

/** Own response references independently of completed output retention. */
export class Conversation {
  responses = new Map<string, Response>();
  calls = new Map<string, Tool>();
  settingsLock = new Lock();
  suppressedRevisions = new Set<number>();
  policyFloor = 0;
  suppressingTools = false;

  /** Retain a response while generation, tools, or requests need it. */
  start(sdk: RealtimeSession, event: ResponseStarted): Response {
    this.prune();
    let protectedCount = 0;
    for (const value of this.responses.values()) {
      if (value.hold !== null) protectedCount += 1;
    }
    if (protectedCount >= 128) {
      throw new RimeResourceLimitError("Prism protected response limit exceeded");
    }
    if (event.settingsRevision !== null && event.settingsRevision < this.policyFloor) {
      throw new RimeResourceLimitError("Prism response tool policy expired");
    }
    const response = new Response({
      ref: event.response,
      inputIds: event.inputItemIds,
      hold: sdk.holdResponse(event.response),
      toolsDisabled:
        event.settingsRevision !== null
          ? this.suppressedRevisions.has(event.settingsRevision)
          : this.suppressingTools,
    });
    this.responses.set(event.response.responseId, response);
    return response;
  }

  /** Release SDK ownership only after all dependent work settles. */
  release(response: Response): void {
    if (response.ended && response.calls.size === 0 && !response.operations && response.hold) {
      response.hold.release();
      response.hold = null;
    }
  }

  /** Retain at most 128 ordinary responses without evicting protected owners. */
  prune(): void {
    const ordinary = [...this.responses.entries()]
      .filter(([, value]) => value.hold === null)
      .map(([key]) => key);
    for (const key of ordinary.slice(0, -127)) {
      this.responses.delete(key);
      const kept = new Map<string, Tool>();
      for (const [callId, call] of this.calls) {
        if (call.event.call.responseId !== key) {
          kept.set(callId, call);
        }
      }
      this.calls = kept;
    }
  }

  /** Remember the tool policy selected by replies at this revision. */
  suppress(info: SessionInfo): void {
    if (info.settingsRevision !== null && info.settingsRevision !== undefined) {
      this.suppressedRevisions.add(info.settingsRevision);
      if (this.suppressedRevisions.size > 128) {
        const oldest = Math.min(...this.suppressedRevisions);
        this.suppressedRevisions.delete(oldest);
        this.policyFloor = oldest + 1;
      }
    }
  }

  /** Release all references when the conversation closes. */
  close(): void {
    for (const response of this.responses.values()) {
      if (response.hold) {
        response.hold.release();
        response.hold = null;
      }
    }
  }
}
