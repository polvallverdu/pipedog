// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/workers/proxy/websocket/server.py

/**
 * WebSocket server proxy that receives bus messages from a remote client.
 *
 * Porting notes: upstream takes a Starlette `WebSocket`. This port takes
 * `ProxyServerWebSocket`, the subset of it that the proxy uses; a
 * `WebsocketConnection` from `@pipedog/transport-websocket/socket` satisfies it.
 */

import { CancelledError, rethrowIfCancelled, sleep, type Task } from "@pipedog/asyncio";
import {
  BusLocalMessage,
  type BusMessage,
  BusWorkerRegistryMessage,
} from "@pipedog/core/bus/messages";
import type { MessageSerializer } from "@pipedog/core/bus/serializers/base";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/json";
import { type WorkerReadyData, WorkerRegistryEntry } from "@pipedog/core/registry/types";
import { logger } from "@pipedog/core/utils/logger";
import { BaseWorker, type BaseWorkerOptions } from "@pipedog/core/workers/base_worker";
import {
  WebSocketDisconnect,
  WebSocketState,
  type WebsocketReceiveMessage,
} from "@pipedog/transport-websocket/socket";

/** A bus message class, as listed in `forwardMessages`. */
export type BusMessageType = abstract new (...args: any[]) => BusMessage;

/** The subset of Starlette's `WebSocket` that `WebSocketProxyServer` uses. */
export interface ProxyServerWebSocket {
  /** The peer's side of the connection. */
  readonly clientState: WebSocketState;
  /** Receive the next ASGI-style message. */
  receive(): Promise<WebsocketReceiveMessage>;
  /** Send a binary message. */
  sendBytes(data: Uint8Array): Promise<void>;
  /** Close the connection. */
  close(code?: number, reason?: string): Promise<void>;
}

export interface WebSocketProxyServerOptions extends Omit<BaseWorkerOptions, "name"> {
  /** Unique name for this worker. */
  name: string;
  /** An accepted WebSocket connection. */
  websocket: ProxyServerWebSocket;
  /**
   * Name of the local worker to route messages to/from. Only messages from
   * this worker are forwarded to the client.
   */
  workerName: string;
  /**
   * Name of the worker on the remote client. Only outbound messages targeted
   * at this worker are sent. Only inbound messages targeted at the local
   * worker are accepted.
   */
  remoteWorkerName: string;
  /**
   * Additional message types to forward from the local worker (e.g.
   * `[BusFrameMessage]` for frame routing). These are forwarded based on
   * source worker name only, regardless of target.
   */
  forwardMessages?: readonly BusMessageType[];
  /** Serializer for bus messages. Defaults to `JSONMessageSerializer`. */
  serializer?: MessageSerializer | null;
}

/**
 * Receives bus messages from a remote client over WebSocket.
 *
 * Accepts a WebSocket connection and forwards messages between the remote
 * client and a local worker. Only messages from the local worker targeted at
 * the remote worker are sent. Only inbound messages targeted at the local
 * worker are accepted.
 *
 * Event handlers available:
 *
 * - on_client_connected: Fired when the WebSocket client connects and the proxy is ready.
 * - on_client_disconnected: Fired when the WebSocket client disconnects.
 *
 * @example
 * ```ts
 * const proxy = new WebSocketProxyServer({
 *   name: "gateway",
 *   websocket,
 *   workerName: "worker",
 *   remoteWorkerName: "voice",
 * });
 *
 * proxy.eventHandler("on_client_connected", async (worker, websocket) => {
 *   logger.info("Client connected");
 * });
 *
 * proxy.eventHandler("on_client_disconnected", async (worker, websocket) => {
 *   logger.info("Client disconnected");
 * });
 *
 * await runner.addWorkers(proxy);
 * ```
 */
export class WebSocketProxyServer extends BaseWorker {
  protected _ws: ProxyServerWebSocket | null;
  protected _workerName: string;
  protected _remoteWorkerName: string;
  protected _forwardMessages: readonly BusMessageType[];
  protected _serializer: MessageSerializer;
  protected _receiveTask: Task<void> | null = null;

  /** Initialize the WebSocketProxyServer. */
  constructor(options: WebSocketProxyServerOptions) {
    super(options);
    this._ws = options.websocket;
    this._workerName = options.workerName;
    this._remoteWorkerName = options.remoteWorkerName;
    this._forwardMessages = options.forwardMessages ?? [];
    this._serializer = options.serializer ?? new JSONMessageSerializer();

    this._registerEventHandler("on_client_connected");
    this._registerEventHandler("on_client_disconnected");
  }

  /** Start the WebSocket receive loop and watch the local worker. */
  override async start(): Promise<void> {
    await super.start();

    logger.debug(`Worker '${this}': WebSocket proxy server ready`);

    await this._callEventHandler("on_client_connected", this._ws);

    this._receiveTask = this.createTask(() => this._receiveLoop());

    // Schedule worker right away.
    await sleep(0);

    // Watch the local worker so we can notify the remote side when it's ready.
    await this.watchWorkers(this._workerName);
  }

  /** Cancel the receive loop and close the WebSocket connection. */
  override async stop(): Promise<void> {
    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }
    if (this._ws && this._ws.clientState === WebSocketState.CONNECTED) {
      await this._ws.close();
      logger.debug(`Worker '${this}': WebSocket connection closed`);
    }
    await super.stop();
  }

  /** Notify the remote client that the local worker is ready. */
  override async onWorkerReady(data: WorkerReadyData): Promise<void> {
    if (!this._ws) return;

    if (data.workerName !== this._workerName) return;

    logger.debug(`Worker '${this}': local worker '${this._workerName}' ready, notifying remote`);

    try {
      const msg = new BusWorkerRegistryMessage({
        source: this.name,
        runner: data.runner,
        workers: [new WorkerRegistryEntry({ name: this._workerName })],
      });
      await this._sendWs(msg);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.exception(`Worker '${this}': failed to send registry to remote`, e);
    }
  }

  /**
   * Forward messages from the local worker to the remote client.
   *
   * @param message The bus message to process.
   */
  override async onBusMessage(message: BusMessage): Promise<void> {
    await super.onBusMessage(message);

    if (!this._ws) return;

    if (message instanceof BusLocalMessage) return;

    if (message.source !== this._workerName) return;

    // Forward targeted messages from the local worker to the remote worker.
    if (message.target === this._remoteWorkerName) {
      await this._sendWs(message);
    }
    // Forward additional message types from the local worker.
    else if (this._isForwardMessage(message)) {
      await this._sendWs(message);
    }
  }

  /** Whether `message` is one of the `forwardMessages` types. */
  protected _isForwardMessage(message: BusMessage): boolean {
    return this._forwardMessages.some((type) => message instanceof type);
  }

  /** Serialize and send a message over the WebSocket. */
  protected async _sendWs(message: BusMessage): Promise<void> {
    if (!this._ws) return;
    try {
      const data = this._serializer.serialize(message);
      await this._ws.sendBytes(data);
      logger.trace(`Worker '${this}': sent ${message}`);
    } catch (e) {
      if (!(e instanceof WebSocketDisconnect)) throw e;
      logger.warning(`Worker '${this}': connection closed, stopping forwarding`);
      const ws = this._ws;
      this._ws = null;
      await this._callEventHandler("on_client_disconnected", ws);
    }
  }

  /** Receive the next binary message (Starlette's `receive_bytes()`). */
  protected async _receiveBytes(ws: ProxyServerWebSocket): Promise<Uint8Array> {
    const message = await ws.receive();
    if (message.type === "websocket.disconnect") {
      throw new WebSocketDisconnect(message.code ?? 1000, message.reason ?? "");
    }
    if (!message.bytes) {
      throw new Error("WebSocket message does not carry bytes");
    }
    return message.bytes;
  }

  /** Read messages from the WebSocket and put them on the local bus. */
  protected async _receiveLoop(): Promise<void> {
    const ws = this._ws;
    if (ws === null) {
      throw new Error("start() must run before _receiveLoop");
    }
    try {
      while (true) {
        const data = await this._receiveBytes(ws);
        try {
          const message = this._serializer.deserialize(data);
          if (!message) continue;

          // Accept additional message types (e.g. BusFrameMessage).
          if (this._forwardMessages.length > 0 && this._isForwardMessage(message)) {
            logger.trace(`Worker '${this}': received ${message} from client`);
            await this.sendBusMessage(message);
            continue;
          }

          // Only accept other messages targeted at the local worker.
          if (message.target !== this._workerName) {
            logger.warning(
              `Worker '${this}': dropped inbound message with ` +
                `unexpected target '${message.target}'`,
            );
            continue;
          }

          logger.trace(`Worker '${this}': received ${message} from client`);
          await this.sendBusMessage(message);
        } catch (e) {
          rethrowIfCancelled(e);
          logger.exception(`Worker '${this}': failed to deserialize client message`, e);
        }
      }
    } catch (e) {
      if (e instanceof WebSocketDisconnect) {
        logger.warning(`Worker '${this}': client disconnected`);
        const disconnected = this._ws;
        this._ws = null;
        await this._callEventHandler("on_client_disconnected", disconnected);
      } else if (e instanceof CancelledError) {
        // except asyncio.CancelledError: pass (upstream ends the loop quietly).
      } else {
        throw e;
      }
    }
  }
}
