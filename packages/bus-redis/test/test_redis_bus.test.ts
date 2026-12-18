// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_redis_bus.py

import { beforeEach, describe, expect, test } from "bun:test";
import { Queue, sleep } from "@pipedog/asyncio";
import {
  BusAddWorkerMessage,
  BusDataMessage,
  BusEndMessage,
  BusFrameMessage,
  BusJobRequestMessage,
  type BusMessage,
  BusSubscriber,
} from "@pipedog/core/bus/index";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/index";
import { TextFrame } from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { BaseWorker } from "@pipedog/core/workers/base_worker";
import { RedisBus, type RedisPubSubMessage } from "../src/redis.ts";

/** Plain base for the subscribers below (Python subclasses `BusSubscriber` directly). */
class PlainBase {}

let subCounter = 0;

/** Create a BusSubscriber that appends messages to the given list. */
function makeSub(received: BusMessage[]): BusSubscriber {
  const subName = `test_sub_${subCounter++}`;

  class _Sub extends BusSubscriber(PlainBase) {
    get name(): string {
      return subName;
    }

    override async onBusMessage(message: BusMessage): Promise<void> {
      received.push(message);
    }
  }

  return new _Sub();
}

/** In-memory fake Redis pub/sub for testing. */
class FakePubSub {
  #subscriptions = new Map<string, Queue<RedisPubSubMessage>>();
  closed = false;

  get channels(): string[] {
    return [...this.#subscriptions.keys()];
  }

  async subscribe(channel: string): Promise<void> {
    this.#subscriptions.set(channel, new Queue<RedisPubSubMessage>());
  }

  async unsubscribe(channel: string): Promise<void> {
    this.#subscriptions.delete(channel);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Yield messages from the subscription queue. */
  async *listen(): AsyncGenerator<RedisPubSubMessage> {
    // We only support one channel in tests
    const channel = this.#subscriptions.keys().next().value as string;
    const queue = this.#subscriptions.get(channel) as Queue<RedisPubSubMessage>;
    while (true) {
      const msg = await queue.get();
      yield msg;
    }
  }

  /** Inject a raw message into the fake pub/sub. */
  inject(channel: string, data: Uint8Array): void {
    this.#subscriptions.get(channel)?.putNowait({ type: "message", data, channel });
  }
}

/** In-memory fake Redis client for testing. */
class FakeRedis {
  pubsubs: FakePubSub[] = [];
  published: [string, Uint8Array][] = [];

  pubsub(): FakePubSub {
    const ps = new FakePubSub();
    this.pubsubs.push(ps);
    return ps;
  }

  async publish(channel: string, data: Uint8Array): Promise<void> {
    this.published.push([channel, data]);
    // Fan out to all pubsub instances
    for (const ps of this.pubsubs) {
      ps.inject(channel, data);
    }
  }
}

/** Create a RedisBus with fake Redis and TaskManager for testing. */
async function createTestRedisBus(): Promise<[RedisBus, FakeRedis, JSONMessageSerializer]> {
  const redis = new FakeRedis();
  const serializer = new JSONMessageSerializer();
  const bus = new RedisBus({ redis, serializer, channel: "test:bus" });
  const tm = new TaskManager();
  await bus.setup(tm);
  return [bus, redis, serializer];
}

describe("TestRedisBus", () => {
  let bus: RedisBus;
  let redis: FakeRedis;
  let serializer: JSONMessageSerializer;

  beforeEach(async () => {
    [bus, redis, serializer] = await createTestRedisBus();
  });

  test("test_send_publishes_to_redis", async () => {
    // send() serializes and publishes to the Redis channel.
    const msg = new BusDataMessage({ source: "task_a", target: "task_b" });
    await bus.send(msg);

    expect(redis.published.length).toEqual(1);
    const [channel, data] = redis.published[0] as [string, Uint8Array];
    expect(channel).toEqual("test:bus");
    expect(data).toBeInstanceOf(Uint8Array);

    // Verify it deserializes back
    const restored = serializer.deserialize(data) as BusMessage;
    expect(restored.source).toEqual("task_a");
    expect(restored.target).toEqual("task_b");
  });

  test("test_local_mixin_delivered_locally_not_to_redis", async () => {
    // BusLocalMessage messages are delivered to local subscribers but not published to Redis.
    const received: BusMessage[] = [];
    await bus.subscribe(makeSub(received));
    await bus.start();

    const worker = new BaseWorker({ name: "test" });
    const msg = new BusAddWorkerMessage({ source: "parent", worker });
    await bus.send(msg);

    await sleep(0.05);
    await bus.stop();

    // Not published to Redis
    expect(redis.published.length).toEqual(0);
    // But delivered locally
    expect(received.length).toEqual(1);
    expect(received[0]).toBeInstanceOf(BusAddWorkerMessage);
    expect((received[0] as BusAddWorkerMessage).worker).toBe(worker);
  });

  test("test_round_trip_via_subscriber", async () => {
    // Messages published are received by subscribers.
    const received: BusMessage[] = [];
    await bus.subscribe(makeSub(received));
    await bus.start();

    const msg = new BusEndMessage({ source: "task_a", reason: "done" });
    await bus.send(msg);

    // Give the reader worker time to process
    await sleep(0.1);
    await bus.stop();

    expect(received.length).toEqual(1);
    expect(received[0]).toBeInstanceOf(BusEndMessage);
    expect((received[0] as BusEndMessage).source).toEqual("task_a");
    expect((received[0] as BusEndMessage).reason).toEqual("done");
  });

  test("test_multiple_subscribers_receive", async () => {
    // Multiple subscribers each receive every message.
    const receivedA: BusMessage[] = [];
    const receivedB: BusMessage[] = [];
    await bus.subscribe(makeSub(receivedA));
    await bus.subscribe(makeSub(receivedB));
    await bus.start();

    const msg = new BusDataMessage({ source: "x" });
    await bus.send(msg);

    await sleep(0.1);
    await bus.stop();

    expect(receivedA.length).toEqual(1);
    expect(receivedB.length).toEqual(1);
  });

  test("test_frame_message_round_trip", async () => {
    // BusFrameMessage with a frame adapter round-trips through Redis.
    const received: BusMessage[] = [];
    await bus.subscribe(makeSub(received));
    await bus.start();

    const msg = new BusFrameMessage({
      source: "task_a",
      frame: new TextFrame({ text: "hello" }),
      direction: FrameDirection.DOWNSTREAM,
    });
    await bus.send(msg);

    await sleep(0.1);
    await bus.stop();

    expect(received.length).toEqual(1);
    const restored = received[0] as BusFrameMessage;
    expect(restored).toBeInstanceOf(BusFrameMessage);
    expect(restored.frame).toBeInstanceOf(TextFrame);
    expect((restored.frame as TextFrame).text).toEqual("hello");
    expect(restored.direction).toEqual(FrameDirection.DOWNSTREAM);
  });

  test("test_job_request_round_trip", async () => {
    // BusJobRequestMessage round-trips through Redis.
    const received: BusMessage[] = [];
    await bus.subscribe(makeSub(received));
    await bus.start();

    const msg = new BusJobRequestMessage({
      source: "parent",
      target: "worker",
      jobId: "t-1",
      payload: { key: "value" },
    });
    await bus.send(msg);

    await sleep(0.1);
    await bus.stop();

    expect(received.length).toEqual(1);
    const restored = received[0] as BusJobRequestMessage;
    expect(restored).toBeInstanceOf(BusJobRequestMessage);
    expect(restored.jobId).toEqual("t-1");
    expect(restored.payload).toEqual({ key: "value" });
  });

  test("test_custom_channel", async () => {
    // Messages are published to the configured channel.
    const custom = new RedisBus({ redis, serializer, channel: "custom:channel" });
    await custom.send(new BusDataMessage({ source: "a" }));
    expect((redis.published[0] as [string, Uint8Array])[0]).toEqual("custom:channel");
  });

  test("test_stop_cleans_up", async () => {
    // stop() cancels the reader worker and unsubscribes from Redis.
    await bus.start();
    expect(redis.pubsubs.length).toEqual(1);
    const pubsub = redis.pubsubs[0] as FakePubSub;
    expect(pubsub.channels).toEqual(["test:bus"]);
    expect(bus.taskManager.currentTasks().length).toBeGreaterThan(0);

    await bus.stop();
    expect(pubsub.channels).toEqual([]);
    expect(pubsub.closed).toBe(true);
    expect(bus.taskManager.currentTasks().length).toBe(0);
  });
});
