// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/bus/network/pgmq.py

/** PGMQ (PostgreSQL Message Queue) worker bus for distributed workers. */

import { rethrowIfCancelled, sleep, type Task } from "@pipedog/asyncio";
import { WorkerBus, type WorkerBusOptions } from "@pipedog/core/bus/bus";
import type { BusMessage } from "@pipedog/core/bus/messages";
import type { MessageSerializer } from "@pipedog/core/bus/serializers/base";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/json";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { DirectPgmqBackend, type PGMQueue, type PgmqBackend } from "./pgmq_backends.ts";

export interface PgmqBusOptions extends WorkerBusOptions {
  /**
   * An initialized `PGMQueue` client. Selects `DirectPgmqBackend`. Mutually
   * exclusive with `backend`.
   */
  pgmq?: PGMQueue | null;
  /**
   * A `PgmqBackend` instance (e.g. `IsolatedPgmqBackend`, or a custom
   * backend). Mutually exclusive with `pgmq`.
   */
  backend?: PgmqBackend | null;
  /** The `MessageSerializer` for encoding/decoding messages. Defaults to `JSONMessageSerializer`. */
  serializer?: MessageSerializer | null;
  /**
   * Channel name. With `DirectPgmqBackend` this is sanitized into a
   * queue-name prefix. With `IsolatedPgmqBackend` it is the bus capability
   * passed to every wrapper call. Defaults to "pipecat_bus".
   */
  channel?: string;
  /** Seconds a read message stays invisible before redelivery. Defaults to 30. */
  visibilityTimeout?: number;
  /** Maximum messages to fetch per read. Defaults to 10. */
  batchSize?: number;
  /**
   * Long-poll check interval in milliseconds. Defaults to 100. (Backend may
   * ignore if it doesn't expose this knob.)
   */
  pollIntervalMs?: number;
  /** Maximum seconds the reader blocks per poll cycle. Defaults to 5. */
  maxPollSeconds?: number;
}

/**
 * Distributed worker bus backed by PGMQ (PostgreSQL Message Queue).
 *
 * Pub/sub fan-out is implemented on top of PGMQ's point-to-point queue
 * semantics by giving each `PgmqBus` instance its own queue and
 * broadcasting on publish. A reader long-polls the instance's queue and
 * dispatches received messages to local subscribers.
 *
 * `BusLocalMessage` messages bypass the network entirely and are
 * delivered directly to local subscribers.
 *
 * Two backends are supported (see `pgmq_backends.ts`):
 *
 * - `DirectPgmqBackend` calls `pgmq.*` directly and discovers peers by
 *   queue-name prefix. Suitable when bus peers trust each other.
 * - `IsolatedPgmqBackend` calls SECURITY DEFINER Postgres wrappers over a
 *   connection pool. Suitable when peers should be isolated and the channel
 *   name is the bus capability.
 *
 * Construct with either `pgmq` (uses `DirectPgmqBackend`) or `backend` (any
 * backend). The two are mutually exclusive.
 *
 * PORTING NOTE: JavaScript has no PGMQ client, so `pgmq` and the pool of
 * `IsolatedPgmqBackend` are small interfaces implemented by the caller (see
 * `pgmq_backends.ts`).
 *
 * Notes:
 * Prefer a session-mode pooler when available. Transaction-mode pooling
 * works for direct `pgmq.*` calls but is fragile around the long-poll inside
 * the SECURITY DEFINER `bus_subscribe` wrapper used by `IsolatedPgmqBackend`.
 * The underlying connection pool must allow at least two concurrent
 * connections (one for the reader's long-poll, one for publishes).
 *
 * @example
 * ```ts
 * const bus = new PgmqBus({ pgmq: myPgmqClient, channel: "pipecat_acme" });
 * ```
 */
export class PgmqBus extends WorkerBus {
  #backend: PgmqBackend;
  #serializer: MessageSerializer;
  #channel: string;
  #visibilityTimeout: number;
  #batchSize: number;
  #pollIntervalMs: number;
  #maxPollSeconds: number;
  #queueName: string | null = null;
  #readerTask: Task<unknown> | null = null;

  /**
   * Initialize the PgmqBus.
   *
   * @param options See `PgmqBusOptions`; remaining options go to `WorkerBus`.
   */
  constructor(options: PgmqBusOptions = {}) {
    super(options);
    const { pgmq = null, backend = null } = options;
    if (pgmq != null && backend != null) {
      throw new Error("PgmqBus accepts pgmq= or backend=, not both");
    }
    if (backend != null) {
      this.#backend = backend;
    } else if (pgmq != null) {
      this.#backend = new DirectPgmqBackend(pgmq);
    } else {
      throw new Error("PgmqBus requires pgmq= or backend=");
    }

    this.#serializer = options.serializer ?? new JSONMessageSerializer();
    this.#channel = options.channel ?? "pipecat_bus";
    this.#visibilityTimeout = options.visibilityTimeout ?? 30;
    this.#batchSize = options.batchSize ?? 10;
    this.#pollIntervalMs = options.pollIntervalMs ?? 100;
    this.#maxPollSeconds = options.maxPollSeconds ?? 5;
  }

  /** Join the channel via the backend and start the reader task. */
  override async start(): Promise<void> {
    await super.start();
    this.#queueName = await this.#backend.join(this.#channel);
    logger.debug(`${this}: joined channel via backend; queue='${this.#queueName}'`);
    this.#readerTask = this.createTask(() => this.#readerLoop());
    await sleep(0);
  }

  /** Stop the reader task and leave the channel. */
  override async stop(): Promise<void> {
    await super.stop();
    if (this.#readerTask) {
      await this.cancelTask(this.#readerTask);
      this.#readerTask = null;
    }
    if (this.#queueName) {
      try {
        await this.#backend.leave(this.#queueName, { channel: this.#channel });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.exception(`${this}: backend leave failed for queue '${this.#queueName}'`, e);
      }
      this.#queueName = null;
    }
  }

  /**
   * Broadcast a message to every peer on this channel.
   *
   * The backend handles peer discovery and fan-out; per-peer failures
   * are the backend's responsibility to absorb so the publish does not
   * raise.
   */
  async publish(message: BusMessage): Promise<void> {
    const payloadBytes = this.#serializer.serialize(message);
    let payload: Record<string, unknown>;
    try {
      payload = pyJsonLoads(new TextDecoder().decode(payloadBytes)) as Record<string, unknown>;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.exception(`${this}: failed to encode payload for pgmq`, e);
      return;
    }

    if (this.#queueName === null) {
      logger.warning(`${this}: publish called before start(); dropping message`);
      return;
    }

    try {
      await this.#backend.publish(this.#channel, this.#queueName, payload);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.exception(`${this}: backend publish failed`, e);
    }
  }

  async #readerLoop(): Promise<void> {
    while (true) {
      const queueName = this.#queueName;
      if (queueName === null) {
        // Defensive: start() always sets this before launching the
        // task, but cover the race where stop() clears it mid-loop.
        return;
      }
      let messages: Awaited<ReturnType<PgmqBackend["read"]>>;
      try {
        messages = await this.#backend.read(queueName, {
          channel: this.#channel,
          vt: this.#visibilityTimeout,
          qty: this.#batchSize,
          maxPollSeconds: this.#maxPollSeconds,
          pollIntervalMs: this.#pollIntervalMs,
        });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.exception(`${this}: backend read failed; backing off`, e);
        await sleep(1);
        continue;
      }

      for (const msg of messages ?? []) {
        try {
          const raw = new TextEncoder().encode(pyJsonDumps(msg.message));
          const busMessage = this.#serializer.deserialize(raw);
          if (busMessage) {
            this.onMessageReceived(busMessage);
          }
        } catch (e) {
          rethrowIfCancelled(e);
          logger.exception(`${this}: failed to deserialize message ${msg.msgId}`, e);
        } finally {
          try {
            await this.#backend.archive(queueName, {
              channel: this.#channel,
              msgId: msg.msgId,
            });
          } catch (e) {
            rethrowIfCancelled(e);
            logger.exception(`${this}: failed to archive message ${msg.msgId}`, e);
          }
        }
      }
    }
  }
}
