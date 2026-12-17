// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/bus/network/redis.py

/** Redis pub/sub worker bus for distributed workers. */

import { rethrowIfCancelled, sleep, type Task } from "@pipedog/asyncio";
import { WorkerBus, type WorkerBusOptions } from "@pipedog/core/bus/bus";
import type { BusMessage } from "@pipedog/core/bus/messages";
import type { MessageSerializer } from "@pipedog/core/bus/serializers/base";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/json";
import { logger } from "@pipedog/core/utils/logger";

/** A message delivered by a Redis pub/sub subscription (`redis.asyncio` shape). */
export interface RedisPubSubMessage {
  /** Message kind; only `"message"` entries carry bus data. */
  type: string;
  /** The payload (present on `"message"` entries). */
  data?: Uint8Array | string | null;
  [key: string]: unknown;
}

/**
 * The slice of `redis.asyncio.client.PubSub` that `RedisBus` uses.
 *
 * PORTING NOTE: there is no single edge-compatible Redis client in JS, so the
 * bus is written against this small interface. Wrap your client of choice
 * (ioredis, node-redis, Upstash...) to satisfy it.
 */
export interface RedisPubSub {
  /** Subscribe to a channel. */
  subscribe(channel: string): Promise<void>;
  /** Unsubscribe from a channel. */
  unsubscribe(channel: string): Promise<void>;
  /** Close the pub/sub connection. */
  close(): Promise<void>;
  /** Iterate over incoming pub/sub messages until closed. */
  listen(): AsyncIterable<RedisPubSubMessage>;
}

/** The slice of `redis.asyncio.Redis` that `RedisBus` uses. */
export interface Redis {
  /** Create a pub/sub object (a dedicated subscriber connection). */
  pubsub(): RedisPubSub;
  /** Publish `data` to `channel`. */
  publish(channel: string, data: Uint8Array): Promise<unknown>;
}

export interface RedisBusOptions extends WorkerBusOptions {
  /** A Redis client instance. */
  redis: Redis;
  /** The `MessageSerializer` for encoding/decoding messages. Defaults to `JSONMessageSerializer`. */
  serializer?: MessageSerializer | null;
  /** The Redis pub/sub channel name. Defaults to `"pipecat:bus"`. */
  channel?: string;
}

/**
 * Distributed worker bus backed by Redis pub/sub.
 *
 * Publishes serialized messages to a Redis channel for cross-process
 * communication. `BusLocalMessage` messages bypass Redis and are
 * delivered directly to local subscribers.
 *
 * @example
 * ```ts
 * const bus = new RedisBus({ redis, channel: "my-session" });
 * ```
 */
export class RedisBus extends WorkerBus {
  #redis: Redis;
  #serializer: MessageSerializer;
  #channel: string;
  #pubsub: RedisPubSub | null = null;
  #readerTask: Task<unknown> | null = null;

  /** Initialize the RedisBus. */
  constructor(options: RedisBusOptions) {
    super(options);
    this.#redis = options.redis;
    this.#serializer = options.serializer ?? new JSONMessageSerializer();
    this.#channel = options.channel ?? "pipecat:bus";
  }

  /** Subscribe to Redis channel and start the reader task. */
  override async start(): Promise<void> {
    await super.start();
    const pubsub = this.#redis.pubsub();
    await pubsub.subscribe(this.#channel);
    this.#pubsub = pubsub;
    this.#readerTask = this.createTask(() => this.#readerLoop(), "_reader_loop");
    await sleep(0);
  }

  /** Stop the reader task and unsubscribe from Redis. */
  override async stop(): Promise<void> {
    await super.stop();
    if (this.#readerTask) {
      await this.cancelTask(this.#readerTask);
      this.#readerTask = null;
    }
    if (this.#pubsub) {
      await this.#pubsub.unsubscribe(this.#channel);
      await this.#pubsub.close();
      this.#pubsub = null;
    }
  }

  /** Publish a message to the Redis channel. */
  async publish(message: BusMessage): Promise<void> {
    logger.trace(`${this}: publishing ${message} to ${this.#channel}`);
    const data = this.#serializer.serialize(message);
    await this.#redis.publish(this.#channel, data);
  }

  /** Read messages from Redis pub/sub and deliver to subscribers. */
  async #readerLoop(): Promise<void> {
    if (this.#pubsub === null) {
      throw new Error("start() must be called before _reader_loop");
    }
    for await (const rawMessage of this.#pubsub.listen()) {
      if (rawMessage.type !== "message") {
        continue;
      }
      try {
        const data =
          typeof rawMessage.data === "string"
            ? new TextEncoder().encode(rawMessage.data)
            : (rawMessage.data as Uint8Array);
        const message = this.#serializer.deserialize(data);
        if (message) {
          this.onMessageReceived(message);
        }
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`${this}: failed to deserialize message`, e);
      }
    }
  }
}
