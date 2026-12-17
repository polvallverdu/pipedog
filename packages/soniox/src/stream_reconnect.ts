// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/soniox/stream_reconnect.py

/**
 * Soniox stream reconnect: a connection that resumes its stream after a drop.
 *
 * See https://docs.soniox.com/stt/rt/stream-reconnect.
 *
 * Porting notes:
 * - The wrapped connection is anything with the small `SonioxClientConnection`
 *   surface; core's `WebsocketClientConnection` provides it. `transport.abort()`
 *   upstream is `abort()` here.
 * - `SonioxWebSocket` is stored in a service's `_websocket`, which core types
 *   as `WebsocketClientConnection`; the service casts it (see `stt.ts`).
 */

import {
  CancelledError,
  monotonic,
  rethrowIfCancelled,
  sleep,
  TimeoutError,
  timeout,
} from "@pipedog/asyncio";
import {
  ConnectionClosed,
  ConnectionClosedOK,
  State,
  type WebsocketData,
} from "@pipedog/core/services/websocket_service";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";

type Dict = Record<string, any>;

/** How long Soniox keeps a dropped stream open for a reconnect (its default idle timeout). */
export const RECONNECT_WINDOW_S = 20.0;

/** Soniox recommends a quarter of the reconnect window for each of these. */
export const PING_INTERVAL_S = RECONNECT_WINDOW_S / 4;
export const RECONNECT_TIMEOUT_S = RECONNECT_WINDOW_S / 4;

/** Wait between failed reconnect attempts, which retry until the window closes. */
export const RECONNECT_RETRY_DELAY_S = 1.0;

/** A message a client sends or receives: text, or bytes for audio. */
export type ClientMessage = WebsocketData;

/**
 * The connection `SonioxWebSocket` wraps: the part of
 * `WebsocketClientConnection` it uses.
 */
export interface SonioxClientConnection {
  readonly state: State;
  send(message: ClientMessage): Promise<void>;
  recv(): Promise<ClientMessage>;
  ping(): Promise<unknown>;
  close(): Promise<void>;
  waitClosed(): Promise<void>;
  /** Drop the connection without a closing handshake (`transport.abort()` upstream). */
  abort(): void;
}

/** Soniox refused the reconnect, so the stream must be restarted. */
export class SonioxReconnectRefusedError extends Error {
  override name = "SonioxReconnectRefusedError";
}

/** The reconnect failed and can be retried (Python's `ConnectionError`). */
export class SonioxReconnectError extends Error {
  override name = "ConnectionError";
}

export interface SonioxReconnectTrackerOptions {
  /** Seconds Soniox keeps a dropped stream open. */
  reconnectWindow?: number;
  /** Monotonic time source, in seconds. */
  clock?: () => number;
}

/**
 * Tracks the state needed to reconnect to a Soniox stream.
 *
 * Soniox counts the client messages it receives (all but pings) and numbers
 * its responses with `seq`. On reconnect, the client sends its last
 * `seq` and Soniox replies with its received count, so the client resends
 * only the messages Soniox is missing. Sent messages are kept until a pong
 * acknowledges them. This class does no I/O.
 */
export class SonioxReconnectTracker {
  #reconnectWindow: number;
  #clock: () => number;
  #reconnectUrl: string | null = null;
  #reconnectToken: string | null = null;
  #lastSeq = 0;
  #sentCount = 0;
  #unacknowledged: [number, ClientMessage][] = [];
  // Ping id -> [sent count when pinged, time pinged].
  #pendingPings: Map<number, [number, number]> = new Map();
  #nextPingId = 1;
  #disconnectedAt: number | null = null;
  #disabled = false;

  /**
   * Initialize the tracker.
   *
   * @param options.reconnectWindow Seconds Soniox keeps a dropped stream open.
   * @param options.clock Monotonic time source, in seconds.
   */
  constructor(options: SonioxReconnectTrackerOptions = {}) {
    this.#reconnectWindow = options.reconnectWindow ?? RECONNECT_WINDOW_S;
    this.#clock = options.clock ?? monotonic;
  }

  /** The URL Soniox gave for reconnecting. */
  get reconnectUrl(): string | null {
    return this.#reconnectUrl;
  }

  /** Whether Soniox offered a reconnect and the reconnect window is still open. */
  get canReconnect(): boolean {
    this.#disableIfWindowExpired();
    return !this.#disabled && this.#reconnectToken !== null;
  }

  /**
   * Number a sent message and keep it until Soniox acknowledges it.
   *
   * @param message A client message other than a ping.
   */
  trackSent(message: ClientMessage): void {
    this.#disableIfWindowExpired();
    if (this.#disabled) {
      return;
    }
    this.#sentCount += 1;
    this.#unacknowledged.push([this.#sentCount, message]);
  }

  /**
   * Return the kept messages numbered above `count`, oldest first.
   *
   * @param count Number of messages Soniox already has.
   * @returns `[number, message]` pairs.
   */
  unacknowledgedAfter(count: number): [number, ClientMessage][] {
    return this.#unacknowledged.filter(([number]) => number > count);
  }

  /**
   * Update the state from a Soniox message.
   *
   * @param content The decoded message.
   * @returns True if the message was a reconnect offer or a pong and needs no
   *   further handling.
   */
  handleServerMessage(content: Dict): boolean {
    const messageType = content.type;
    if (messageType === "reconnect") {
      this.#reconnectUrl = content.reconnect_url;
      this.#reconnectToken = content.reconnect_token;
      return true;
    }
    if (messageType === "pong") {
      this.#handlePong(content.id);
      return true;
    }
    if (content.error_code || content.finished) {
      // The stream has ended.
      this.#disable();
    } else if (this.#reconnectToken === null) {
      // A response before any reconnect offer: reconnect is unavailable.
      this.#disable();
    } else if (content.seq !== undefined && content.seq !== null) {
      this.#lastSeq = content.seq;
    }
    return false;
  }

  /**
   * Create a ping whose pong acknowledges every message sent before it.
   *
   * @returns The ping message.
   */
  createPing(): string {
    const pingId = this.#nextPingId++;
    this.#pendingPings.set(pingId, [this.#sentCount, this.#clock()]);
    return pyJsonDumps({ type: "ping", id: pingId });
  }

  /**
   * Whether any ping has waited `timeout` seconds or more for its pong.
   *
   * @param timeout Seconds a pong may take.
   * @returns True if the connection should be treated as lost.
   */
  isPongOverdue(timeout: number): boolean {
    const now = this.#clock();
    for (const [, pingedAt] of this.#pendingPings.values()) {
      if (now - pingedAt >= timeout) {
        return true;
      }
    }
    return false;
  }

  /** Start the reconnect window, unless already started. */
  markDisconnected(): void {
    if (this.#disconnectedAt === null) {
      this.#disconnectedAt = this.#clock();
    }
  }

  /** End the reconnect window, once the missing messages are resent. */
  markReconnected(): void {
    this.#disconnectedAt = null;
  }

  /**
   * Create the first message for a reconnect connection.
   *
   * @returns The reconnect message.
   */
  createReconnectRequest(): string {
    return pyJsonDumps({
      type: "reconnect",
      reconnect_token: this.#reconnectToken,
      last_seq: this.#lastSeq,
    });
  }

  /**
   * Apply Soniox's reply to a reconnect request.
   *
   * @param reply The first message on the reconnect connection.
   * @returns Number of messages Soniox received; resend the ones after it.
   * @throws SonioxReconnectRefusedError If Soniox refused the reconnect.
   * @throws SonioxReconnectError If the reconnect failed and can be retried.
   */
  handleReconnectReply(reply: Dict): number {
    if (reply.type !== "reconnected") {
      const error = `${reply.error_type}: ${reply.error_message}`;
      if (reply.error_type === "reconnect_failed") {
        this.#disable();
        throw new SonioxReconnectRefusedError(error);
      }
      throw new SonioxReconnectError(`Soniox reconnect failed (${error})`);
    }
    this.#reconnectToken = reply.reconnect_token;
    // Soniox never sends pongs lost with the old connection.
    this.#pendingPings.clear();
    const receivedCount: number = reply.last_request;
    this.#acknowledge(receivedCount);
    return receivedCount;
  }

  #handlePong(pingId: unknown): void {
    const ping = this.#pendingPings.get(pingId as number);
    if (!ping) {
      return;
    }
    this.#pendingPings.delete(pingId as number);
    const [sentCount, pingedAt] = ping;
    // Pongs arrive in order, so earlier pings are answered too.
    const pending = new Map<number, [number, number]>();
    for (const [id, entry] of this.#pendingPings) {
      if (entry[1] > pingedAt) {
        pending.set(id, entry);
      }
    }
    this.#pendingPings = pending;
    this.#acknowledge(sentCount);
  }

  #acknowledge(count: number): void {
    while (
      this.#unacknowledged.length > 0 &&
      (this.#unacknowledged[0] as [number, unknown])[0] <= count
    ) {
      this.#unacknowledged.shift();
    }
  }

  #disableIfWindowExpired(): void {
    if (
      this.#disconnectedAt !== null &&
      this.#clock() - this.#disconnectedAt > this.#reconnectWindow
    ) {
      this.#disable();
    }
  }

  #disable(): void {
    this.#disabled = true;
    this.#unacknowledged = [];
    this.#pendingPings.clear();
  }
}

export interface SonioxWebSocketOptions {
  /** Seconds between pings. */
  pingInterval?: number;
  /** Seconds a pong, or a reconnect attempt, may take. */
  reconnectTimeout?: number;
  /** Seconds to wait between failed reconnect attempts. */
  retryDelay?: number;
  /** Monotonic time source, in seconds. */
  clock?: () => number;
}

/**
 * A Soniox stream connection that reconnects to the same stream after a drop.
 *
 * Provides `WebsocketConnection`, so the Soniox STT service uses it like the
 * connection it wraps. Underneath it follows Soniox's stream reconnect
 * protocol: it numbers and keeps every message it sends, pings Soniox from
 * the receive side, and, when the connection drops or a pong is late, opens a
 * new connection to the same stream and resends what Soniox is missing.
 * Reconnect messages and pongs never reach the caller.
 *
 * While reconnecting, `state` stays `OPEN` and sent messages are kept for the
 * resend. When the stream can't be reconnected (Soniox refused, or the
 * reconnect window closed), receiving raises the error that dropped the
 * connection, as the wrapped connection would.
 */
export class SonioxWebSocket {
  #websocket: SonioxClientConnection | null;
  #connect: (url: string) => Promise<SonioxClientConnection>;
  #pingInterval: number;
  #reconnectTimeout: number;
  #retryDelay: number;
  #clock: () => number;
  #tracker: SonioxReconnectTracker;
  #nextPingAt: number;
  #closing = false;

  /**
   * Initialize the connection.
   *
   * @param websocket The stream's connection, after its configuration message.
   * @param connect Opens a connection to a URL, authenticated with the API key
   *   that started the stream.
   * @param options.pingInterval Seconds between pings.
   * @param options.reconnectTimeout Seconds a pong, or a reconnect attempt, may take.
   * @param options.retryDelay Seconds to wait between failed reconnect attempts.
   * @param options.clock Monotonic time source, in seconds.
   */
  constructor(
    websocket: SonioxClientConnection,
    connect: (url: string) => Promise<SonioxClientConnection>,
    options: SonioxWebSocketOptions = {},
  ) {
    this.#websocket = websocket;
    this.#connect = connect;
    this.#pingInterval = options.pingInterval ?? PING_INTERVAL_S;
    this.#reconnectTimeout = options.reconnectTimeout ?? RECONNECT_TIMEOUT_S;
    this.#retryDelay = options.retryDelay ?? RECONNECT_RETRY_DELAY_S;
    this.#clock = options.clock ?? monotonic;
    this.#tracker = new SonioxReconnectTracker({ clock: this.#clock });
    this.#nextPingAt = this.#clock() + this.#pingInterval;
  }

  /** The stream's state: `OPEN` while connected or reconnecting. */
  get state(): State {
    const websocket = this.#websocket;
    if (websocket === null) {
      return this.#closing ? State.CLOSING : State.OPEN;
    }
    if (websocket.state !== State.OPEN && !this.#closing && this.#tracker.canReconnect) {
      // Dropped, and the receive side has yet to reconnect.
      return State.OPEN;
    }
    return websocket.state;
  }

  /**
   * Send a message, keeping it for a resend after a reconnect.
   *
   * @param message The message to send.
   * @throws ConnectionClosed If the connection is closed and the stream can't
   *   be reconnected.
   */
  async send(message: ClientMessage | ArrayBuffer): Promise<void> {
    const kept = message instanceof ArrayBuffer ? new Uint8Array(message) : message;
    this.#tracker.trackSent(kept);
    const websocket = this.#websocket;
    if (websocket === null) {
      // Reconnecting: resent once the new connection is up.
      return;
    }
    try {
      await websocket.send(kept);
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof ConnectionClosed)) {
        throw e;
      }
      if (this.#closing || !this.#tracker.canReconnect) {
        throw e;
      }
    }
  }

  /**
   * Receive the next Soniox response, reconnecting if the connection drops.
   *
   * @returns The next message for the caller.
   * @throws ConnectionClosed If the connection closed and the stream can't be
   *   reconnected.
   */
  async recv(): Promise<ClientMessage> {
    while (true) {
      const websocket = this.#websocket;
      if (!websocket) {
        throw new Error("recv() called while another recv() is reconnecting");
      }
      let message: ClientMessage;
      try {
        message = await this.#recvWithPings(websocket);
      } catch (e) {
        rethrowIfCancelled(e);
        if (!(e instanceof ConnectionClosed)) {
          throw e;
        }
        if (this.#closing || !this.#tracker.canReconnect) {
          throw e;
        }
        await this.#reconnect(websocket, e);
        continue;
      }
      if (!this.#consume(message)) {
        return message;
      }
    }
  }

  /** Iterate over Soniox responses until the connection closes normally. */
  async *[Symbol.asyncIterator](): AsyncGenerator<ClientMessage, void, unknown> {
    while (true) {
      try {
        yield await this.recv();
      } catch (e) {
        rethrowIfCancelled(e);
        if (e instanceof ConnectionClosedOK) {
          return;
        }
        throw e;
      }
    }
  }

  /**
   * Send a websocket protocol ping on the current connection.
   *
   * @returns Whatever the wrapped connection's `ping()` returns.
   * @throws Error If reconnecting, with no connection to ping.
   */
  async ping(): Promise<unknown> {
    if (this.#websocket === null) {
      throw new SonioxReconnectError("Soniox stream is reconnecting");
    }
    return await this.#websocket.ping();
  }

  /** Close the connection with status 1000, which ends the stream. */
  async close(): Promise<void> {
    this.#closing = true;
    const websocket = this.#websocket;
    if (websocket === null) {
      return;
    }
    try {
      await websocket.close();
    } finally {
      if (websocket.state !== State.CLOSED) {
        websocket.abort();
      }
    }
  }

  /** Wait until the current connection is closed. */
  async waitClosed(): Promise<void> {
    if (this.#websocket) {
      await this.#websocket.waitClosed();
    }
  }

  /** Receive a message, sending a ping whenever one is due. */
  async #recvWithPings(websocket: SonioxClientConnection): Promise<ClientMessage> {
    while (true) {
      const delay = this.#nextPingAt - this.#clock();
      if (delay <= 0) {
        this.#nextPingAt = this.#clock() + this.#pingInterval;
        await this.#pingOrAbort(websocket);
        continue;
      }
      // Canceling `recv()` loses no data.
      try {
        return await timeout(delay, () => websocket.recv());
      } catch (e) {
        rethrowIfCancelled(e);
        if (e instanceof TimeoutError) {
          continue;
        }
        throw e;
      }
    }
  }

  /** Ping Soniox, or drop the connection if a pong is late. */
  async #pingOrAbort(websocket: SonioxClientConnection): Promise<void> {
    if (!this.#tracker.canReconnect) {
      return;
    }
    if (this.#tracker.isPongOverdue(this.#reconnectTimeout)) {
      logger.warning("Soniox pong overdue, reconnecting");
      // The pending `recv()` then fails and reconnects.
      websocket.abort();
      return;
    }
    try {
      await websocket.send(this.#tracker.createPing());
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof ConnectionClosed)) {
        throw e;
      }
      // The pending `recv()` fails the same way and reconnects.
    }
  }

  /**
   * Apply a Soniox message to the reconnect state.
   *
   * @returns True if the message is for the reconnect protocol only.
   */
  #consume(message: ClientMessage): boolean {
    if (typeof message !== "string") {
      return false;
    }
    let content: unknown;
    try {
      content = pyJsonLoads(message);
    } catch (e) {
      rethrowIfCancelled(e);
      return false;
    }
    if (typeof content !== "object" || content === null || Array.isArray(content)) {
      return false;
    }
    const dict = content as Dict;
    if (dict.error_type === "connection_replaced") {
      // Another connection took the stream over; ignore this one's errors.
      logger.debug("Soniox connection replaced by a reconnect");
      return true;
    }
    return this.#tracker.handleServerMessage(dict);
  }

  /**
   * Reconnect to the stream, retrying until Soniox refuses or the window closes.
   *
   * @param lost The connection that dropped.
   * @param error Why it dropped, raised if the stream can't be reconnected.
   */
  async #reconnect(lost: SonioxClientConnection, error: ConnectionClosed): Promise<void> {
    this.#tracker.markDisconnected();
    this.#websocket = null;
    // Abort rather than close: a close with status 1000 ends the stream.
    lost.abort();
    logger.debug("Reconnecting to the Soniox stream");
    while (true) {
      let websocket: SonioxClientConnection;
      try {
        websocket = await this.#reconnectOnce();
      } catch (e) {
        if (e instanceof CancelledError || !(e instanceof Error)) {
          this.#websocket = lost;
          throw e;
        }
        if (e instanceof SonioxReconnectRefusedError) {
          logger.warning(`Soniox refused the reconnect (${e.message})`);
          this.#websocket = lost;
          error.cause = e;
          throw error;
        }
        if (!this.#tracker.canReconnect) {
          logger.warning(`Soniox reconnect window closed (${e.message})`);
          this.#websocket = lost;
          error.cause = e;
          throw error;
        }
        logger.warning(`Soniox reconnect failed (${e.message}), retrying`);
        // As upstream, a cancellation here (raised inside the `except
        // Exception` handler) leaves `_websocket` cleared.
        await sleep(this.#retryDelay);
        continue;
      }
      this.#websocket = websocket;
      this.#tracker.markReconnected();
      this.#nextPingAt = this.#clock() + this.#pingInterval;
      logger.debug("Reconnected to the Soniox stream");
      return;
    }
  }

  /**
   * Open a connection to the stream and resend what Soniox is missing.
   *
   * Messages sent meanwhile are kept, and resent after the missing ones.
   *
   * @returns The new connection.
   * @throws SonioxReconnectRefusedError If Soniox refused the reconnect.
   * @throws Error If the attempt failed and can be retried.
   */
  async #reconnectOnce(): Promise<SonioxClientConnection> {
    const url = this.#tracker.reconnectUrl;
    if (!url) {
      throw new Error("no reconnect URL");
    }
    let websocket: SonioxClientConnection | null = null;
    try {
      let receivedCount = 0;
      await timeout(this.#reconnectTimeout, async () => {
        websocket = await this.#connect(url);
        await websocket.send(this.#tracker.createReconnectRequest());
        const raw = await websocket.recv();
        const reply = pyJsonLoads(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        receivedCount = this.#tracker.handleReconnectReply(reply as Dict);
      });
      const connected = websocket as SonioxClientConnection | null;
      if (!connected) {
        throw new Error("no reconnect connection");
      }
      while (true) {
        const missing = this.#tracker.unacknowledgedAfter(receivedCount);
        if (missing.length === 0) {
          break;
        }
        for (const [number, message] of missing) {
          receivedCount = number;
          await connected.send(message);
        }
      }
      return connected;
    } catch (e) {
      const opened = websocket as SonioxClientConnection | null;
      if (opened) {
        // Abort rather than close: a close with status 1000 ends the stream.
        opened.abort();
      }
      throw e;
    }
  }
}
