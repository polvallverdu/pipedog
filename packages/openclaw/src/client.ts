// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/openclaw/client.py

/**
 * A websocket client for the OpenClaw Gateway.
 *
 * The Gateway is the surface an OpenClaw agent publishes for other programs to
 * drive it: `chat.send` starts a run, the `chat` event stream follows it,
 * `sessions.steer` redirects it, and `chat.abort` stops it. A NemoClaw sandbox
 * republishes that socket on the host, which is how a bot outside the sandbox
 * talks to an agent inside one.
 *
 * This module deals in runs and events. Turning those into frames is
 * `OpenClawGatewayService`'s job.
 *
 * The client targets the Gateway as OpenClaw v2026.6.1 speaks it. Where the
 * Gateway does something surprising, the surprise is written down at the method
 * that has to cope with it rather than summarized here.
 *
 * DIVERGENCE: `maxMessageSize` is stored but not enforced; the global
 * `WebSocket` offers no way to cap an incoming message's size.
 */

import { Future, Queue, rethrowIfCancelled, shield, type Task, waitFor } from "@pipedog/asyncio";
import type { ErrorFrame } from "@pipedog/core/frames/frames";
import type { WebsocketServiceOptions } from "@pipedog/core/services/websocket_service";
import { State, WebsocketService } from "@pipedog/core/services/websocket_service";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { BaseObject, type BaseObjectOptions } from "@pipedog/core/utils/base_object";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

/** The Gateway protocol version this client negotiates. */
export const PROTOCOL_VERSION = 4;

/**
 * Where OpenClaw's Gateway listens.
 *
 * A NemoClaw sandbox republishes it on the host at 18790, so a client reaching an
 * agent inside a sandbox goes through that published port instead.
 */
export const DEFAULT_GATEWAY_URL = "ws://127.0.0.1:18789";

/**
 * What the Gateway calls a program driving an agent from outside.
 *
 * The id comes from a closed set the Gateway validates the handshake against, so
 * it names a kind of client rather than this one; `pipecat` rides along as the
 * display name.
 *
 * Paired with the `backend` mode, this is also what earns a token-only client
 * its operator scopes: only a backend client may skip device pairing on a
 * loopback connection. Any other identity connects and is then refused
 * `chat.send` for want of `operator.write`.
 *
 * The Gateway puts this identity in the message envelope it shows the agent, and
 * marks it untrusted. An agent will remark on that in its answer unless the
 * caller's own framing tells it not to describe how the message arrived.
 */
export const GATEWAY_CLIENT_ID = "gateway-client";

/**
 * OpenClaw's default session.
 *
 * Sessions are durable and hold conversation history, so two runs against the
 * same key share context. Tests and parallel callers want distinct keys.
 */
export const DEFAULT_SESSION_KEY = "agent:main:main";

/**
 * Seconds to wait for the handshake.
 *
 * Sits below a pipeline's setup budget, so a service reports an unreachable
 * Gateway itself rather than timing out the whole setup.
 */
export const DEFAULT_CONNECT_TIMEOUT = 15.0;

/** Seconds to wait for a Gateway method to answer. */
export const DEFAULT_REQUEST_TIMEOUT = 30.0;

/** Seconds the agent is given to finish a run. */
export const DEFAULT_RUN_TIMEOUT = 300.0;

/** Handshake role. */
export const DEFAULT_ROLE = "operator";

/** Largest websocket frame to accept. Agent output can be large. */
export const DEFAULT_MAX_MESSAGE_SIZE = 25 * 1024 * 1024;

/** How many unrouted chat frames to hold for replay. See `OpenClawGatewayClient._route`. */
export const MAX_BUFFERED_FRAMES = 100;

/** What a run's event reports. What a run's event stream can carry. */
export type EventKind = "text_delta" | "completed" | "cancelled" | "failed";

/** How a run ended. */
export type RunStatus = "completed" | "cancelled" | "failed";

/** An error returned by the Gateway, or raised while talking to it. */
export class OpenClawError extends Error {
  override name = "OpenClawError";
  /** The Gateway's error code, when it sent one. */
  code: string | number | null;

  /**
   * @param message Human-readable description.
   * @param code The Gateway's error code, when it sent one.
   */
  constructor(message: string, code: string | number | null = null) {
    super(message);
    this.code = code;
  }
}

export interface OpenClawEventOptions {
  /** What happened. */
  kind: EventKind;
  /** The chunk of the answer, or the reason the run ended. */
  text?: string;
}

/** One thing that happened during a run. */
export class OpenClawEvent {
  readonly kind: EventKind;
  readonly text: string;

  constructor(options: OpenClawEventOptions) {
    this.kind = options.kind;
    this.text = options.text ?? "";
  }
}

export interface OpenClawResultOptions {
  /** The agent's final answer, or why there isn't one. */
  summary: string;
  /**
   * How the run ended, in the same words as `OpenClawEndFrame`. Defaults to
   * `"completed"`.
   */
  status?: RunStatus;
}

/** A finished run, folded into the single answer it produced. */
export class OpenClawResult {
  readonly summary: string;
  readonly status: RunStatus;

  constructor(options: OpenClawResultOptions) {
    this.summary = options.summary;
    this.status = options.status ?? "completed";
  }
}

/**
 * A run in flight, and the events arriving for it.
 *
 * Mutable on purpose. Steering does not merge a follow-up into the running
 * turn, it interrupts that run and starts a new one, so `runId` moves to the
 * replacement and the stream follows it. See `OpenClawGatewayClient.steer`.
 */
export class OpenClawRun {
  runId: string;
  sessionKey: string;
  ids: Set<string>;
  queue: Queue<OpenClawEvent> = new Queue();
  done = false;

  /**
   * @param runId The id the run is addressed by.
   * @param sessionKey The session it runs in. Steering and aborting address
   *   the session, so a run started somewhere other than the client's
   *   default has to carry where that was.
   */
  constructor(runId: string, sessionKey: string) {
    this.runId = runId;
    this.sessionKey = sessionKey;
    this.ids = new Set([runId]);
  }

  /** A readable identifier for this run. */
  toString(): string {
    return `OpenClawRun(${this.runId})`;
  }
}

/**
 * Fold a run's event stream into one answer.
 *
 * @param events The stream from `OpenClawGatewayClient.events`.
 * @returns The agent's answer and how the run ended.
 */
export async function collectResult(events: AsyncIterable<OpenClawEvent>): Promise<OpenClawResult> {
  const parts: string[] = [];
  for await (const event of events) {
    if (event.kind === "text_delta" && event.text) {
      parts.push(event.text);
    } else if (event.kind === "completed") {
      return new OpenClawResult({ summary: event.text || parts.join("").trim() });
    } else if (event.kind === "cancelled") {
      return new OpenClawResult({
        summary: event.text || "The agent run was cancelled.",
        status: "cancelled",
      });
    } else if (event.kind === "failed") {
      return new OpenClawResult({
        summary: event.text || "The agent run failed.",
        status: "failed",
      });
    }
  }
  return new OpenClawResult({ summary: "The agent run ended without a final response." });
}

export interface OpenClawGatewayClientOptions extends BaseObjectOptions, WebsocketServiceOptions {
  /** The Gateway websocket, or the port a NemoClaw sandbox republishes it on. */
  url?: string;
  /**
   * The Gateway's shared token, from `gateway.auth.token` in
   * `~/.openclaw/openclaw.json`; a NemoClaw sandbox prints its own with
   * `nemoclaw <sandbox> gateway-token --quiet`. Required even on loopback:
   * without a shared secret the Gateway asks a backend client for a paired
   * device identity instead, which this client does not carry, and refuses the
   * handshake with `NOT_PAIRED`.
   */
  token?: string | null;
  /** Gateway password, if the deployment uses one instead. */
  password?: string | null;
  /** Which OpenClaw session to run in. Runs against the same key share conversation history. */
  sessionKey?: string;
  /**
   * Seconds to wait for the handshake. The service connects while the
   * pipeline sets up, which the pipeline bounds by its own `setupTimeoutSecs`,
   * so a value above that budget never gets to report an unreachable Gateway
   * itself.
   */
  connectTimeout?: number;
  /**
   * Seconds to wait for a Gateway method to answer. Does not apply to a run,
   * which streams for as long as it takes.
   */
  requestTimeout?: number;
  /**
   * Seconds the agent is given to finish a run, sent to the Gateway as
   * `timeoutMs`. Enforced by the agent, not here.
   */
  runTimeout?: number;
  /**
   * Handshake scopes. `operator.write` covers everything this client does:
   * starting a run, steering it, and aborting it. The Gateway offers wider
   * ones (`operator.admin`) and narrower (`operator.read`, which cannot start
   * a run).
   */
  scopes?: string[] | null;
  /** Handshake role. */
  role?: string;
  /** Largest websocket frame to accept. Agent output can be large. */
  maxMessageSize?: number;
  /** Whether to reconnect after the socket fails. */
  reconnectOnError?: boolean;
}

/**
 * Drives an OpenClaw agent over its Gateway websocket.
 *
 * One connection serves every run. That is not an optimization: aborting a run
 * has to work after its event stream has ended, and a request written to a
 * socket whose reader has stopped never gets a reply.
 *
 * A dropped socket cannot be carried back into a running turn, because the
 * Gateway has no way to resume a run's event stream. Runs in flight therefore
 * end as `failed`, while the socket underneath them reconnects for the next
 * one.
 *
 * A session runs one turn at a time. Starting a run while another is live is
 * the caller's business; `steer` is the supported way to redirect work already
 * in flight.
 *
 * Event handlers available:
 *
 * - on_connected: Called once the socket is open.
 * - on_disconnected: Called once it is closed.
 * - on_connection_error: Called with a message and whether the failure will
 *   keep recurring, when the connection fails.
 *
 * @example
 * const client = new OpenClawGatewayClient({ token: process.env.OPENCLAW_TOKEN });
 * const run = await client.start("What changed in the parser this week?");
 * const result = await collectResult(client.events(run));
 * await client.disconnect();
 */
export class OpenClawGatewayClient extends WebsocketService(BaseObject) {
  #url: string;
  #token: string | null;
  #password: string | null;
  #sessionKey: string;
  #connectTimeout: number;
  #requestTimeout: number;
  #runTimeout: number;
  #scopes: string[];
  #role: string;
  #clientId = GATEWAY_CLIENT_ID;
  #clientMode = "backend";
  #clientDisplayName = "pipecat";
  #maxMessageSize: number;

  #receiveTask: Task<unknown> | null = null;
  #pending = new Map<string, Future<unknown>>();
  #hello: Future<unknown> | null = null;

  #runs = new Map<string, OpenClawRun>();
  #unrouted: [string, Record<string, unknown>][] = [];

  /**
   * Initialize the client.
   *
   * Further options go to `BaseObject` and `WebsocketService`, such as the
   * reconnect backoff and the websocket timeouts.
   */
  constructor(options: OpenClawGatewayClientOptions = {}) {
    // WebsocketService reads its own options from the same object.
    super({ ...options, reconnectOnError: options.reconnectOnError ?? true } as BaseObjectOptions);

    this.#url = options.url ?? DEFAULT_GATEWAY_URL;
    this.#token = options.token ?? null;
    this.#password = options.password ?? null;
    this.#sessionKey = options.sessionKey ?? DEFAULT_SESSION_KEY;
    this.#connectTimeout = options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
    this.#requestTimeout = options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    this.#runTimeout = options.runTimeout ?? DEFAULT_RUN_TIMEOUT;
    this.#scopes = options.scopes ?? ["operator.write"];
    this.#role = options.role ?? DEFAULT_ROLE;
    this.#maxMessageSize = options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;

    this._registerEventHandler("on_connected");
    this._registerEventHandler("on_disconnected");
    this._registerEventHandler("on_connection_error");
  }

  /** The session this client runs in. */
  get sessionKey(): string {
    return this.#sessionKey;
  }

  /** Largest websocket frame to accept (not enforced; see the module header). */
  get maxMessageSize(): number {
    return this.#maxMessageSize;
  }

  //
  // Lifecycle
  //

  /**
   * Open the Gateway connection and complete the handshake.
   *
   * Called automatically by `start`. Call it directly to fail fast on a bad
   * token or an unreachable sandbox rather than on the first run.
   */
  async connect(): Promise<void> {
    if (this._websocket !== null) {
      await this.#waitReady();
      return;
    }
    await this._connect();
  }

  /** Close the connection and fail any run still streaming. */
  async disconnect(): Promise<void> {
    await this._disconnect();
  }

  /** Release the connection at teardown. */
  override async cleanup(): Promise<void> {
    await this.disconnect();
    await super.cleanup();
  }

  //
  // Runs
  //

  /**
   * Start a run and return a handle to its event stream.
   *
   * @param message What to send the agent, verbatim. Any framing the agent
   *   needs belongs in here; this client adds none.
   * @param options.sessionKey Run in this session instead of the client's default.
   * @returns The run, ready to pass to `events`.
   */
  async start(message: string, options: { sessionKey?: string | null } = {}): Promise<OpenClawRun> {
    await this.connect();

    // Registered before the request is sent, so frames that arrive while it
    // is still in flight have somewhere to go.
    const run = new OpenClawRun(uuidHex(), options.sessionKey || this.#sessionKey);
    this.#runs.set(run.runId, run);

    let payload: unknown;
    try {
      payload = await this.#request("chat.send", {
        sessionKey: run.sessionKey,
        message,
        timeoutMs: Math.trunc(this.#runTimeout * 1000),
        idempotencyKey: run.runId,
      });
    } catch (e) {
      this.#forget(run);
      throw e;
    }

    this.#adoptId(run, payload);
    logger.debug(`${this} started run ${run.runId}`);
    return run;
  }

  /**
   * Stream a run's events until it reaches a terminal state.
   *
   * The stream ends after exactly one of `completed`, `cancelled`, or
   * `failed`. A dropped connection arrives as `failed` rather than hanging.
   *
   * @param run The run to follow.
   * @yields Each event as it arrives.
   */
  async *events(run: OpenClawRun): AsyncGenerator<OpenClawEvent, void, undefined> {
    try {
      while (true) {
        const event = await run.queue.get();
        yield event;
        if (event.kind !== "text_delta") {
          return;
        }
      }
    } finally {
      this.#forget(run);
    }
  }

  /**
   * Redirect the session onto a follow-up, and follow it.
   *
   * `sessions.steer` does not inject into the running turn. It answers
   * `{"status": "started", "interruptedActiveRun": true}`: the active run is
   * aborted and a *new* run carries the follow-up. Its frames arrive on the
   * same connection, so moving the run's id onto the replacement is enough for
   * `events` to keep streaming.
   *
   * The id moves before the request is sent, not after. The old run's
   * `aborted` frame can arrive first, and if the run still answered to it the
   * stream would end there: the caller would be told the task was cancelled
   * while the steered run continued unwatched.
   *
   * @param run The run to redirect.
   * @param message The follow-up, verbatim.
   */
  async steer(run: OpenClawRun, message: string): Promise<void> {
    await this.connect();

    const previous = run.runId;
    const previousIds = new Set(run.ids);
    this.#rekey(run, uuidHex());
    let payload: unknown;
    try {
      payload = await this.#request("sessions.steer", {
        key: run.sessionKey,
        message,
        idempotencyKey: run.runId,
      });
    } catch (e) {
      // The steer never reached the Gateway, so the run the caller has is
      // still the one running there. It has to answer to its own ids
      // again or its terminal event would arrive for nobody.
      this.#restore(run, previous, previousIds);
      throw e;
    }

    this.#adoptId(run, payload);
    const interrupted = isRecord(payload) ? payload.interruptedActiveRun : null;
    logger.debug(
      `${this} steered onto run ${run.runId} (was ${previous}, interrupted=${pyStr(interrupted)})`,
    );
  }

  /**
   * Stop a run.
   *
   * The Gateway answers a live run with `{"ok": true, "aborted": true,
   * "runIds": [id]}`, and answers both a finished run and an unknown one with
   * `aborted: false`. So `false` means there was nothing to stop, which is the
   * routine race when a caller aborts a moment after the agent finished, and
   * not a failure. A real Gateway error arrives as `ok: false` and is thrown.
   *
   * @param run The run to stop.
   * @param reason Logged, for working out later why something was aborted.
   * @returns Whether a run was actually stopped.
   */
  async abort(run: OpenClawRun, reason: string | null = null): Promise<boolean> {
    await this.connect();

    logger.debug(`${this} aborting run ${run.runId}: ${pyStr(reason)}`);
    const payload = await this.#request("chat.abort", {
      sessionKey: run.sessionKey,
      runId: run.runId,
    });
    if (!isRecord(payload)) {
      throw new OpenClawError(`Unexpected chat.abort response: ${pyRepr(payload)}`);
    }
    return payload.aborted === true;
  }

  //
  // Connection
  //

  /** Open the socket, start reading, and settle the handshake. */
  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
    if (this._websocket && !this.#receiveTask) {
      this.#receiveTask = this.createTask(() => this.#readUntilClosed(), `${this}::read`);
    }
    try {
      await this.#waitReady();
    } catch (e) {
      // BaseException upstream: clean up on cancellation too, then re-raise.
      await this._disconnect();
      throw e;
    }
  }

  /** Stop reading and close the socket. */
  override async _disconnect(): Promise<void> {
    await super._disconnect();
    if (this.#receiveTask) {
      await this.cancelTask(this.#receiveTask, 1.0);
      this.#receiveTask = null;
    }
    await this._disconnectWebsocket();
    this.#runs.clear();
    this.#unrouted = [];
  }

  /**
   * Open the socket and arm the handshake.
   *
   * The Gateway challenges rather than waiting to be asked, so the handshake
   * completes on the receive task. Callers wait for it through `#waitReady`,
   * which also covers the socket a reconnect establishes.
   */
  override async _connectWebsocket(): Promise<void> {
    if (this._websocket !== null && this._websocket.state === State.OPEN) {
      return;
    }

    // A client driven from a script has no pipeline to inherit a task
    // manager from.
    if (this._taskManager === null) {
      this._taskManager = new TaskManager();
    }

    logger.debug(
      `${this} connecting to ${this.#url} ` +
        `(session ${this.#sessionKey}, token ${this.#token ? "set" : "unset"})`,
    );
    const hello = new Future<unknown>();
    this.#hello = hello;
    // A socket that dies before anyone asks about the handshake still
    // settles it, and an unretrieved failure is reported at collection.
    hello.addDoneCallback((h) => {
      if (!h.cancelled()) h.exception();
    });
    this._websocket = await this._websocketConnect(this.#url);
    await this._callEventHandler("on_connected");
  }

  /** Close the socket and end everything that was waiting on it. */
  override async _disconnectWebsocket(): Promise<void> {
    this.#failLiveRuns("The connection to the OpenClaw Gateway closed before the run finished");
    this.#failPending(new OpenClawError("The OpenClaw Gateway connection closed"));
    try {
      if (this._websocket) {
        await this._websocket.close();
      }
    } finally {
      this._websocket = null;
      await this._callEventHandler("on_disconnected");
    }
  }

  /** Read frames until the socket closes. */
  override async _receiveMessages(): Promise<void> {
    if (this._websocket === null) {
      return;
    }
    for await (const raw of this._websocket) {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      this.#dispatch(pyJsonLoads(text) as Record<string, unknown>);
    }
  }

  /**
   * Read frames until the receive loop ends, then settle what waited on it.
   *
   * The base class's loop has exit paths that never reach
   * `_disconnectWebsocket`: reconnection disabled, or a handshake that keeps
   * succeeding onto a socket that closes immediately. However it ends, nothing
   * is reading the socket any more, so the socket is closed and runs in flight
   * are failed here rather than left waiting for events that cannot arrive. An
   * intentional disconnect does this itself.
   */
  async #readUntilClosed(): Promise<void> {
    try {
      await this._receiveTaskHandler((error, options) => this._reportError(error, options));
    } finally {
      this.#receiveTask = null;
    }

    if (!this._disconnecting) {
      await this._disconnectWebsocket();
    }
  }

  /**
   * Hand a connection failure to whoever is driving the client.
   *
   * @param error The failure to report.
   * @param options.forceTreatAsPermanent Whether the failure will keep
   *   recurring, which a driver reports onwards so the pipeline can stop
   *   sending work this way.
   */
  protected async _reportError(
    error: ErrorFrame,
    options: { forceTreatAsPermanent?: boolean } = {},
  ): Promise<void> {
    await this._callEventHandler(
      "on_connection_error",
      error.error,
      options.forceTreatAsPermanent ?? false,
    );
  }

  /** Wait for the handshake to settle. */
  async #waitReady(): Promise<void> {
    const hello = this.#hello;
    if (hello === null) {
      throw new OpenClawError("The OpenClaw Gateway is not connected");
    }
    // Shielded so a timeout here leaves the handshake standing for whoever
    // asks next.
    await waitFor(() => shield(hello), this.#connectTimeout);
  }

  /** Send a request and wait for its response. */
  async #request(method: string, params: Record<string, unknown> | null = null): Promise<unknown> {
    if (this._websocket === null) {
      throw new OpenClawError("The OpenClaw Gateway is not connected");
    }
    const requestId = uuidHex();
    const future = new Future<unknown>();
    this.#pending.set(requestId, future);
    try {
      await this._websocket.send(compactJsonDumps({ type: "req", id: requestId, method, params }));
      return await waitFor(future, this.#requestTimeout);
    } finally {
      this.#pending.delete(requestId);
    }
  }

  /** Route one inbound frame to a handler or a pending request. */
  #dispatch(frame: Record<string, unknown>): void {
    const frameType = frame.type;
    if (frameType === "event") {
      if (frame.event === "connect.challenge") {
        this.createTask(() => this.#sendConnect(), "openclaw-connect");
      } else if (frame.event === "chat") {
        const payload = frame.payload;
        if (isRecord(payload)) {
          this.#route(payload);
        }
      }
      return;
    }

    if (frameType !== "res") {
      return;
    }

    const id = String(frame.id);
    const future = this.#pending.get(id) ?? null;
    this.#pending.delete(id);
    if (frame.ok) {
      // Some deployments answer the handshake on a response this client
      // is not waiting on, so hello is resolved by payload as well as by
      // the connect request completing.
      if (this.#hello && !this.#hello.done() && isHelloOk(frame.payload)) {
        this.#hello.setResult(frame.payload);
      }
      if (future && !future.done()) {
        future.setResult(frame.payload);
      }
    } else if (future && !future.done()) {
      const error = (isRecord(frame.error) ? frame.error : null) ?? {};
      const message = error.message;
      future.setException(
        new OpenClawError(
          message ? pyStr(message) : pyRepr(error),
          (error.code as string | number | null | undefined) ?? null,
        ),
      );
    }
  }

  /** Fail everything still waiting on the Gateway. */
  #failPending(error: Error): void {
    if (this.#hello && !this.#hello.done()) {
      this.#hello.setException(error);
    }
    for (const future of this.#pending.values()) {
      if (!future.done()) {
        future.setException(error);
      }
    }
    this.#pending.clear();
  }

  /**
   * Describe this client to the Gateway.
   *
   * The identity decides how the agent is told about the message. Override to
   * present a different one.
   */
  protected _clientInfo(): Record<string, unknown> {
    const platform =
      (globalThis as { process?: { platform?: string } }).process?.platform ?? "unknown";
    return {
      id: this.#clientId,
      displayName: this.#clientDisplayName,
      version: "0.1.0",
      platform,
      mode: this.#clientMode,
    };
  }

  /** Answer the connect challenge and settle the handshake. */
  async #sendConnect(): Promise<void> {
    const auth: Record<string, string> = {};
    if (this.#token) {
      auth.token = this.#token;
    }
    if (this.#password) {
      auth.password = this.#password;
    }

    const params: Record<string, unknown> = {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: this._clientInfo(),
      caps: [],
      role: this.#role,
      scopes: this.#scopes,
    };
    if (Object.keys(auth).length > 0) {
      params.auth = auth;
    }

    const hello = this.#hello;
    let payload: unknown;
    try {
      payload = await this.#request("connect", params);
    } catch (e) {
      rethrowIfCancelled(e);
      if (hello && !hello.done()) {
        hello.setException(e);
      }
      return;
    }
    if (hello && !hello.done()) {
      hello.setResult(payload);
    }
  }

  //
  // Routing
  //

  /**
   * Deliver one `chat` payload to the run it belongs to.
   *
   * A frame for an unknown run is held rather than dropped. The Gateway can
   * answer `chat.send` with a run id of its own choosing, and frames carrying
   * that id can arrive before the response that names it, so the buffer is
   * replayed whenever a run learns a new id.
   */
  #route(payload: Record<string, unknown>): void {
    const runId = String(payload.runId || "");
    const run = this.#runs.get(runId);
    if (run === undefined) {
      this.#unrouted.push([runId, payload]);
      if (this.#unrouted.length > MAX_BUFFERED_FRAMES) {
        this.#unrouted.shift();
      }
      return;
    }

    const state = payload.state;
    const text = extractText(payload.message);
    if (state === "delta") {
      // A delta frame carries both the piece the agent just produced and
      // the whole answer so far. Only the piece is new: the message
      // restates everything already sent, so joining those would repeat
      // the answer.
      const delta = payload.deltaText;
      if (typeof delta === "string" && delta) {
        run.queue.putNowait(new OpenClawEvent({ kind: "text_delta", text: delta }));
      }
    } else if (state === "final") {
      this.#finish(run, new OpenClawEvent({ kind: "completed", text }));
    } else if (state === "aborted") {
      this.#finish(run, new OpenClawEvent({ kind: "cancelled", text }));
    } else if (state === "error") {
      this.#finish(
        run,
        new OpenClawEvent({ kind: "failed", text: String(payload.errorMessage || text) }),
      );
    } else {
      logger.trace(`${this} ignoring chat frame in state ${pyRepr(state)}`);
    }
  }

  /** Deliver a run's terminal event, at most once. */
  #finish(run: OpenClawRun, event: OpenClawEvent): void {
    if (run.done) {
      return;
    }
    run.done = true;
    run.queue.putNowait(event);
  }

  /** Answer to the run id the Gateway chose, as well as ours. */
  #adoptId(run: OpenClawRun, payload: unknown): void {
    if (!isRecord(payload)) {
      return;
    }
    const runId = payload.runId;
    if (!runId || run.ids.has(String(runId))) {
      return;
    }
    run.runId = String(runId);
    run.ids.add(run.runId);
    this.#runs.set(run.runId, run);
    this.#replay();
  }

  /** Move a run onto a new id and stop answering to the old ones. */
  #rekey(run: OpenClawRun, runId: string): void {
    for (const old of run.ids) {
      this.#runs.delete(old);
    }
    run.ids = new Set([runId]);
    run.runId = runId;
    this.#runs.set(runId, run);
  }

  /** Put a run back on the ids it answered to before a failed rekey. */
  #restore(run: OpenClawRun, runId: string, ids: Set<string>): void {
    this.#runs.delete(run.runId);
    run.ids = new Set(ids);
    run.runId = runId;
    for (const old of run.ids) {
      this.#runs.set(old, run);
    }
  }

  /**
   * Re-route buffered frames now that a run has a new id.
   *
   * Frames that still match nothing are re-buffered by `#route`, so a replay
   * never discards one.
   */
  #replay(): void {
    const buffered = this.#unrouted;
    this.#unrouted = [];
    for (const [, payload] of buffered) {
      this.#route(payload);
    }
  }

  /** Stop routing to a run whose stream has ended. */
  #forget(run: OpenClawRun): void {
    for (const runId of run.ids) {
      this.#runs.delete(runId);
    }
  }

  /** End every run still streaming, so nothing waits on a dead socket. */
  #failLiveRuns(reason: string): void {
    for (const run of new Set(this.#runs.values())) {
      this.#finish(run, new OpenClawEvent({ kind: "failed", text: reason }));
    }
  }
}

/** A random 32-character hex id, as `uuid.uuid4().hex`. */
function uuidHex(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's `json.dumps(value, separators=(",", ":"))`. */
function compactJsonDumps(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(compactJsonDumps).join(",")}]`;
  if (isRecord(value)) {
    const items = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${pyJsonDumps(k)}:${compactJsonDumps(v)}`);
    return `{${items.join(",")}}`;
  }
  return pyJsonDumps(value);
}

/** Roughly Python's `repr()` of a JSON value, for log lines. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "number") return pyJsonDumps(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isRecord(value)) {
    const items = Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`);
    return `{${items.join(", ")}}`;
  }
  return String(value);
}

/** Roughly Python's `str()` of a JSON value, for log lines. */
function pyStr(value: unknown): string {
  return typeof value === "string" ? value : pyRepr(value);
}

/** Whether a response payload is the Gateway's handshake acknowledgement. */
function isHelloOk(payload: unknown): boolean {
  return isRecord(payload) && payload.type === "hello-ok";
}

/**
 * Pull speakable text out of a chat frame's message.
 *
 * A heuristic, not a schema. The Gateway's message shape is not documented
 * well enough to model, so this tries the keys it has been observed to use
 * and falls back to the raw JSON rather than silently returning nothing.
 */
function extractText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value)) {
    for (const key of ["text", "content", "message", "output", "summary"]) {
      const text = value[key];
      if (typeof text === "string") {
        return text;
      }
    }
    const content = value.content;
    if (Array.isArray(content)) {
      return content
        .filter((item) => isRecord(item) && typeof item.text === "string")
        .map((item) => (item as { text: string }).text)
        .join("");
    }
  }
  return pyJsonDumps(value, { ensureAscii: false });
}
