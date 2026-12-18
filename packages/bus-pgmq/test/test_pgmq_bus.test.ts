// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pgmq_bus.py

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import {
  BusAddWorkerMessage,
  BusDataMessage,
  BusEndMessage,
  BusFrameMessage,
  BusJobRequestMessage,
  type BusMessage,
  BusSubscriber,
} from "@pipedog/core/bus/index";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/json";
import { TextFrame } from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { BaseWorker } from "@pipedog/core/workers/base_worker";
import { PgmqBus } from "../src/pgmq.ts";
import {
  DirectPgmqBackend,
  type PGMQueue,
  type PgmqMessage,
  type PgmqReadWithPollOptions,
} from "../src/pgmq_backends.ts";

let subCounter = 0;

/** Plain base for the subscribers below (Python subclasses `BusSubscriber` directly). */
class PlainBase {}

/** Create a BusSubscriber that appends messages to the given list. */
function _makeSub(received: BusMessage[]): BusSubscriber {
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

/** In-memory fake PGMQueue covering the surface used by `PgmqBus`. */
class FakePgmq implements PGMQueue {
  protected _queues = new Map<string, PgmqMessage[]>();
  protected _nextId = 1;
  sent: [string, Record<string, unknown>][] = [];

  async createQueue(queue: string): Promise<void> {
    if (!this._queues.has(queue)) {
      this._queues.set(queue, []);
    }
  }

  async dropQueue(queue: string): Promise<boolean> {
    const existed = this._queues.has(queue);
    this._queues.delete(queue);
    return existed;
  }

  async listQueues(): Promise<string[]> {
    return [...this._queues.keys()];
  }

  async send(queue: string, message: Record<string, unknown>): Promise<number> {
    const q = this._queues.get(queue);
    if (q === undefined) {
      throw new Error(`queue '${queue}' does not exist`);
    }
    const msgId = this._nextId;
    this._nextId += 1;
    q.push({ msgId, message });
    this.sent.push([queue, message]);
    return msgId;
  }

  async readWithPoll(options: PgmqReadWithPollOptions): Promise<PgmqMessage[]> {
    const { queue, qty, maxPollSeconds, pollIntervalMs } = options;
    let elapsed = 0.0;
    const interval = pollIntervalMs / 1000.0;
    const timeout = Number(maxPollSeconds);
    while (elapsed < timeout) {
      const queueMsgs = this._queues.get(queue);
      if (queueMsgs && queueMsgs.length > 0) {
        const taken = queueMsgs.slice(0, qty);
        // Mark as read by removing for now (simulates vt with a long
        // enough vt that tests don't observe redelivery).
        this._queues.set(queue, queueMsgs.slice(qty));
        return taken;
      }
      await sleep(interval);
      elapsed += interval;
    }
    return [];
  }

  async delete(_queue: string, _msgId: number): Promise<boolean> {
    // Messages in this fake are removed from the visible queue when read.
    // delete() is essentially a no-op for tracking, but we record the call.
    return true;
  }

  /** Push a message into a queue without going through send(). */
  inject(queue: string, message: Record<string, unknown>): number {
    let q = this._queues.get(queue);
    if (q === undefined) {
      q = [];
      this._queues.set(queue, q);
    }
    const msgId = this._nextId;
    this._nextId += 1;
    q.push({ msgId, message });
    return msgId;
  }
}

/** Create a PgmqBus with FakePgmq and TaskManager for testing. */
async function createTestPgmqBus(
  channel = "test_bus",
): Promise<[PgmqBus, FakePgmq, JSONMessageSerializer]> {
  const pgmq = new FakePgmq();
  const serializer = new JSONMessageSerializer();
  const bus = new PgmqBus({
    pgmq,
    serializer,
    channel,
    // Tight timing so tests run fast
    pollIntervalMs: 10,
    maxPollSeconds: 1,
  });
  const tm = new TaskManager();
  await bus.setup(tm);
  return [bus, pgmq, serializer];
}

/** The one queue in `pgmq`: the queue a single started bus reads. */
async function onlyQueue(pgmq: FakePgmq): Promise<string> {
  const queues = await pgmq.listQueues();
  expect(queues.length).toBe(1);
  return queues[0] as string;
}

describe("TestPgmqBus", () => {
  let bus: PgmqBus;
  let pgmq: FakePgmq;
  let serializer: JSONMessageSerializer;

  beforeEach(async () => {
    [bus, pgmq, serializer] = await createTestPgmqBus();
    await bus.start();
  });

  afterEach(async () => {
    await bus.stop();
  });

  test("test_send_publishes_to_pgmq", async () => {
    // send() serializes and publishes to the PGMQ queue.
    const msg = new BusDataMessage({ source: "task_a", target: "task_b" });
    await bus.send(msg);

    expect(pgmq.sent.length).toBe(1);
    const [queue, payload] = pgmq.sent[0] as [string, Record<string, unknown>];
    expect(queue.startsWith("test_bus_")).toBe(true);
    expect(typeof payload).toBe("object");

    const restored = serializer.deserialize(new TextEncoder().encode(JSON.stringify(payload)));
    expect(restored.source).toEqual("task_a");
    expect(restored.target).toEqual("task_b");
  });

  test("test_local_message_stays_local", async () => {
    // BusLocalMessage messages are delivered locally but not over PGMQ.
    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));

    const worker = new BaseWorker({ name: "test" });
    const msg = new BusAddWorkerMessage({ source: "parent", worker });
    await bus.send(msg);

    await sleep(0.05);

    // Not published to PGMQ
    expect(pgmq.sent.length).toBe(0);
    // But delivered locally
    expect(received.length).toBe(1);
    expect(received[0]).toBeInstanceOf(BusAddWorkerMessage);
    expect((received[0] as BusAddWorkerMessage).worker).toBe(worker);
  });

  test("test_round_trip_via_subscriber", async () => {
    // Messages published are received by subscribers.
    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));

    const msg = new BusEndMessage({ source: "task_a", reason: "done" });
    await bus.send(msg);

    await sleep(0.2);

    expect(received.length).toBe(1);
    expect(received[0]).toBeInstanceOf(BusEndMessage);
    expect((received[0] as BusEndMessage).source).toEqual("task_a");
    expect((received[0] as BusEndMessage).reason).toEqual("done");
  });

  test("test_multiple_subscribers_receive", async () => {
    // Multiple subscribers each receive every message.
    const receivedA: BusMessage[] = [];
    const receivedB: BusMessage[] = [];
    await bus.subscribe(_makeSub(receivedA));
    await bus.subscribe(_makeSub(receivedB));

    const msg = new BusDataMessage({ source: "x" });
    await bus.send(msg);

    await sleep(0.2);

    expect(receivedA.length).toBe(1);
    expect(receivedB.length).toBe(1);
  });

  test("test_frame_message_round_trip", async () => {
    // BusFrameMessage with a frame adapter round-trips through PGMQ.
    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));

    const msg = new BusFrameMessage({
      source: "task_a",
      frame: new TextFrame({ text: "hello" }),
      direction: FrameDirection.DOWNSTREAM,
    });
    await bus.send(msg);

    await sleep(0.2);

    expect(received.length).toBe(1);
    const restored = received[0] as BusFrameMessage;
    expect(restored).toBeInstanceOf(BusFrameMessage);
    expect(restored.frame).toBeInstanceOf(TextFrame);
    expect((restored.frame as TextFrame).text).toEqual("hello");
    expect(restored.direction).toEqual(FrameDirection.DOWNSTREAM);
  });

  test("test_job_request_round_trip", async () => {
    // BusJobRequestMessage round-trips through PGMQ.
    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));

    const msg = new BusJobRequestMessage({
      source: "parent",
      target: "worker",
      jobId: "t-1",
      payload: { key: "value" },
    });
    await bus.send(msg);

    await sleep(0.2);

    expect(received.length).toBe(1);
    const restored = received[0] as BusJobRequestMessage;
    expect(restored).toBeInstanceOf(BusJobRequestMessage);
    expect(restored.jobId).toEqual("t-1");
    expect(restored.payload).toEqual({ key: "value" });
  });
});

describe("TestPgmqBusBroadcast", () => {
  let pgmq: FakePgmq;
  let busA: PgmqBus;
  let busB: PgmqBus;

  beforeEach(async () => {
    pgmq = new FakePgmq();
    const serializer = new JSONMessageSerializer();
    const tm = new TaskManager();

    busA = new PgmqBus({
      pgmq,
      serializer,
      channel: "test_bus",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    await busA.setup(tm);

    busB = new PgmqBus({
      pgmq,
      serializer,
      channel: "test_bus",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    await busB.setup(tm);
  });

  afterEach(async () => {
    await busA.stop();
    await busB.stop();
  });

  test("test_broadcast_to_multiple_instances", async () => {
    // Publishing on one instance reaches subscribers on a peer instance.
    await busA.start();
    await busB.start();

    const receivedA: BusMessage[] = [];
    const receivedB: BusMessage[] = [];
    await busA.subscribe(_makeSub(receivedA));
    await busB.subscribe(_makeSub(receivedB));

    // bus_a publishes: both bus_a and bus_b should receive (round-trip).
    const msg = new BusEndMessage({ source: "task_a", reason: "hello peers" });
    await busA.send(msg);

    await sleep(0.3);

    expect(receivedA.length).toBe(1);
    expect(receivedB.length).toBe(1);
    expect(receivedA[0]).toBeInstanceOf(BusEndMessage);
    expect(receivedB[0]).toBeInstanceOf(BusEndMessage);
  });

  test("test_publish_skips_dropped_queue", async () => {
    // If a peer queue disappears mid-publish the broadcast keeps going.
    await busA.start();
    const queueA = await onlyQueue(pgmq);
    await busB.start();

    const receivedB: BusMessage[] = [];
    await busB.subscribe(_makeSub(receivedB));

    // Drop bus_a's own queue out from under it (simulates a crashed peer).
    await pgmq.dropQueue(queueA);

    const msg = new BusDataMessage({ source: "task_a" });
    // Should not raise even though one of the two peer queues is gone.
    await busA.send(msg);

    await sleep(0.3);

    // bus_b still received the message
    expect(receivedB.length).toBe(1);
  });
});

describe("TestPgmqBusEdgeCases", () => {
  test("test_custom_channel", async () => {
    // Channel parameter is honored in the queue name.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "custom_channel",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    expect((await onlyQueue(pgmq)).startsWith("custom_channel_")).toBe(true);
    await bus.stop();
  });

  test("test_channel_sanitization", async () => {
    // Invalid channel characters are replaced with underscores.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "pipecat:acme/v2",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();

    const queue = await onlyQueue(pgmq);
    // Queue name must match PGMQ's allowed identifier pattern.
    expect(queue).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    // And contain the sanitized prefix.
    expect(queue.startsWith("pipecat_acme_v2_")).toBe(true);

    await bus.stop();
  });

  test("test_stop_cleans_up", async () => {
    // stop() cancels the reader worker and drops the queue.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "cleanup_test",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);

    await bus.start();
    expect(tm.currentTasks().length).toBeGreaterThan(0);
    expect((await pgmq.listQueues()).length).toBeGreaterThan(0);

    await bus.stop();
    expect(tm.currentTasks().length).toBe(0);
    expect(await pgmq.listQueues()).toEqual([]);
  });

  test("test_deserialize_failure_is_handled", async () => {
    // A bad payload on the queue is logged and the reader keeps going.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "poison_test",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);

    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));
    await bus.start();

    // Inject a bogus payload directly into the bus's own queue.
    pgmq.inject(await onlyQueue(pgmq), { not: "a real bus message" });

    // Then send a real message through the normal path.
    await bus.send(new BusEndMessage({ source: "task_a", reason: "recovered" }));

    await sleep(0.3);

    // The poison message should be silently dropped; the real one delivered.
    const real = received.filter((m) => m instanceof BusEndMessage) as BusEndMessage[];
    expect(real.length).toBe(1);
    expect((real[0] as BusEndMessage).reason).toEqual("recovered");

    await bus.stop();
  });
});

describe("TestPgmqBusErrorPaths", () => {
  // Cover error and edge branches in `PgmqBus`.

  test("test_sanitize_channel_leading_digit", async () => {
    // A channel starting with a digit gets a `q_` prefix.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "123corp",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    try {
      expect((await onlyQueue(pgmq)).startsWith("q_123corp_")).toBe(true);
    } finally {
      await bus.stop();
    }
  });

  test("test_peer_cache_hit_on_rapid_publish", async () => {
    // A second publish within the TTL reuses the cached peer list.
    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "cache_hit",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    try {
      const listCalls = { n: 0 };
      const realListQueues = pgmq.listQueues.bind(pgmq);

      pgmq.listQueues = async () => {
        listCalls.n += 1;
        return await realListQueues();
      };

      await bus.send(new BusDataMessage({ source: "a" }));
      const first = listCalls.n;
      await bus.send(new BusDataMessage({ source: "a" }));
      // second publish must hit cache
      expect(listCalls.n).toEqual(first);
    } finally {
      await bus.stop();
    }
  });

  test("test_publish_skips_when_serializer_returns_invalid_json", async () => {
    // If the serializer's bytes aren't decodable JSON, publish bails out.
    class BadSerializer extends JSONMessageSerializer {
      override serialize(_message: BusMessage): Uint8Array {
        return new TextEncoder().encode("not-valid-json");
      }
    }

    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      serializer: new BadSerializer(),
      channel: "bad_serializer",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    try {
      await bus.send(new BusDataMessage({ source: "a" }));
      // Nothing should land on the wire because json.loads failed.
      expect(pgmq.sent.length).toBe(0);
    } finally {
      await bus.stop();
    }
  });

  test("test_publish_handles_send_failure_to_cached_peer", async () => {
    // A queue dropped after the cache warmed lets publish keep going.
    //
    // The failed send drops the cached peer list, so the next publish lists
    // the peers again.
    class CountingPgmq extends FakePgmq {
      listCalls = 0;

      override async listQueues(): Promise<string[]> {
        this.listCalls += 1;
        return await super.listQueues();
      }
    }

    const pgmq = new CountingPgmq();
    const backend = new DirectPgmqBackend(pgmq);
    const mine = await backend.join("cached_drop");
    const peer = await backend.join("cached_drop");

    // Warm the peer cache, then drop the peer so the cached list points at
    // a queue that is gone.
    await backend.publish("cached_drop", mine, { n: 1 });
    await pgmq.dropQueue(peer);

    // Within the cache's lifetime: sends to the cached peers, one of which fails.
    await backend.publish("cached_drop", mine, { n: 2 });
    expect(pgmq.listCalls).toEqual(1);
    expect(pgmq.sent).toContainEqual([mine, { n: 2 }]);

    await backend.publish("cached_drop", mine, { n: 3 });
    expect(pgmq.listCalls).toEqual(2);
    expect(pgmq.sent).toContainEqual([mine, { n: 3 }]);
  });

  test("test_stop_swallows_drop_queue_failure", async () => {
    // stop() logs but doesn't raise when drop_queue fails.
    class BadDropPgmq extends FakePgmq {
      override async dropQueue(_queue: string): Promise<boolean> {
        throw new Error("simulated drop failure");
      }
    }

    const pgmq = new BadDropPgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "bad_drop",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();

    // Should not raise even though drop_queue throws.
    await bus.stop();
  });

  test("test_reader_loop_recovers_from_read_failure", async () => {
    // A failure inside read_with_poll triggers backoff, not crash.
    class FlakyReadPgmq extends FakePgmq {
      readCalls = 0;

      override async readWithPoll(options: PgmqReadWithPollOptions): Promise<PgmqMessage[]> {
        this.readCalls += 1;
        if (this.readCalls === 1) {
          throw new Error("simulated read failure");
        }
        return await super.readWithPoll(options);
      }
    }

    const pgmq = new FlakyReadPgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "flaky_read",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    try {
      // Give the reader long enough to fail once and back off.
      await sleep(1.2);
      expect(pgmq.readCalls).toBeGreaterThanOrEqual(2);
    } finally {
      await bus.stop();
    }
  });

  test("test_reader_loop_handles_deserializer_exception", async () => {
    // If the serializer raises while decoding, the message is still deleted.
    class RaisingSerializer extends JSONMessageSerializer {
      override deserialize(_data: Uint8Array): BusMessage {
        throw new Error("simulated deserialize crash");
      }
    }

    const pgmq = new FakePgmq();
    const bus = new PgmqBus({
      pgmq,
      serializer: new RaisingSerializer(),
      channel: "bad_deserialize",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);
    await bus.start();
    try {
      pgmq.inject(await onlyQueue(pgmq), { junk: true });
      // Reader should consume + log + continue without crashing.
      await sleep(0.3);
    } finally {
      await bus.stop();
    }
  });

  test("test_reader_loop_logs_when_delete_fails", async () => {
    // A failing delete after dispatch is logged and not propagated.
    class BadDeletePgmq extends FakePgmq {
      override async delete(_queue: string, _msgId: number): Promise<boolean> {
        throw new Error("simulated delete failure");
      }
    }

    const pgmq = new BadDeletePgmq();
    const bus = new PgmqBus({
      pgmq,
      channel: "bad_delete",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);

    const received: BusMessage[] = [];
    await bus.subscribe(_makeSub(received));
    await bus.start();
    try {
      await bus.send(new BusEndMessage({ source: "a", reason: "ok" }));
      await sleep(0.3);
      // Real message still delivered locally despite delete failing.
      expect(received.length).toBe(1);
    } finally {
      await bus.stop();
    }
  });
});
