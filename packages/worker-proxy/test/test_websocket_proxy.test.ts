// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_websocket_proxy.py

import { beforeEach, describe, expect, test } from "bun:test";
import { createTask, Queue, sleep, TimeoutError, waitFor } from "@pipedog/asyncio";
import { AsyncQueueBus, BusAddWorkerMessage, BusDataMessage } from "@pipedog/core/bus/index";
import type { BusMessage } from "@pipedog/core/bus/messages";
import { JSONMessageSerializer } from "@pipedog/core/bus/serializers/json";
import { WorkerRegistry } from "@pipedog/core/registry/registry";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { BaseWorker } from "@pipedog/core/workers/base_worker";
import { WebSocketProxyClient } from "@pipedog/core/workers/proxy/websocket/client";
import { WorkerRunner } from "@pipedog/core/workers/runner";
import { WebSocketState, type WebsocketReceiveMessage } from "@pipedog/transport-websocket/socket";
import { WebSocketProxyServer } from "../src/websocket/server.ts";

/** Create an AsyncQueueBus with a TaskManager for testing. */
async function createTestBus(): Promise<[AsyncQueueBus, TaskManager]> {
  const bus = new AsyncQueueBus();
  const tm = new TaskManager();
  await bus.setup(tm);
  return [bus, tm];
}

/** Fake WebSocket for testing the client proxy. */
class FakeWebSocket {
  _sent: Uint8Array[] = [];
  _receiveQueue = new Queue<Uint8Array>();
  closed = false;

  async send(data: Uint8Array): Promise<void> {
    this._sent.push(data);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        try {
          const value = await waitFor(this._receiveQueue.get(), 0.5);
          return { done: false, value };
        } catch (e) {
          if (e instanceof TimeoutError) return { done: true, value: undefined };
          throw e;
        }
      },
    };
  }

  /** Inject data as if received from the remote side. */
  inject(data: Uint8Array): void {
    this._receiveQueue.putNowait(data);
  }
}

/** Fake Starlette WebSocket for testing the server proxy. */
class FakeStarletteWebSocket {
  _sent: Uint8Array[] = [];
  _receiveQueue = new Queue<Uint8Array>();
  closed = false;

  async sendBytes(data: Uint8Array): Promise<void> {
    this._sent.push(data);
  }

  async receive(): Promise<WebsocketReceiveMessage> {
    return { type: "websocket.receive", bytes: await this._receiveQueue.get() };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  get clientState(): WebSocketState {
    return this.closed ? WebSocketState.RESPONSE : WebSocketState.CONNECTED;
  }

  /** Inject data as if received from the remote client. */
  inject(data: Uint8Array): void {
    this._receiveQueue.putNowait(data);
  }
}

/** Replace `worker.sendBusMessage` with a capturing wrapper. */
function captureBusMessages(worker: BaseWorker): BusMessage[] {
  const sentToBus: BusMessage[] = [];
  const originalSend = worker.sendBusMessage.bind(worker);
  worker.sendBusMessage = async (message: BusMessage) => {
    sentToBus.push(message);
    await originalSend(message);
  };
  return sentToBus;
}

/** Run the worker's receive loop for 0.1 s, then cancel it. */
async function runReceiveLoop(worker: unknown): Promise<void> {
  const receiveTask = createTask(() =>
    (worker as { _receiveLoop(): Promise<void> })._receiveLoop(),
  );
  await sleep(0.1);
  receiveTask.cancel();
  try {
    await receiveTask;
  } catch {
    // asyncio.CancelledError
  }
}

describe("TestWebSocketProxyClient", () => {
  let bus: AsyncQueueBus;
  let tm: TaskManager;
  let registry: WorkerRegistry;
  let runner: WorkerRunner;
  let serializer: JSONMessageSerializer;

  beforeEach(async () => {
    [bus, tm] = await createTestBus();
    registry = new WorkerRegistry("test-runner");
    runner = new WorkerRunner({ bus, handleSigint: false });
    serializer = new JSONMessageSerializer();
  });

  async function createClient(fakeWs: FakeWebSocket): Promise<WebSocketProxyClient> {
    const worker = new WebSocketProxyClient({
      name: "proxy",
      url: "ws://fake",
      remoteWorkerName: "worker",
      localWorkerName: "voice",
      serializer,
    });
    await worker.attach({ registry, bus, workerRunner: runner });
    await worker.setup(tm);
    (worker as unknown as { _ws: unknown })._ws = fakeWs;
    return worker;
  }

  test("test_forwards_targeted_messages", async () => {
    // Messages targeted at the remote worker are forwarded.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);

    const msg = new BusDataMessage({ source: "voice", target: "worker" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(1);
    const restored = serializer.deserialize(fakeWs._sent[0] as Uint8Array);
    expect(restored?.source).toEqual("voice");
    expect(restored?.target).toEqual("worker");
  });

  test("test_skips_messages_for_other_workers", async () => {
    // Messages targeted at other workers are not forwarded.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);

    const msg = new BusDataMessage({ source: "voice", target: "other_task" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(0);
  });

  test("test_skips_broadcast_messages", async () => {
    // Broadcast messages (target=None) are not forwarded.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);

    const msg = new BusDataMessage({ source: "voice" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(0);
  });

  test("test_skips_local_messages", async () => {
    // BusLocalMessage messages are not forwarded.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);

    const stub = new BaseWorker({ name: "child" });
    const msg = new BusAddWorkerMessage({ source: "parent", target: "worker", worker: stub });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(0);
  });

  test("test_accepts_inbound_for_local_worker", async () => {
    // Inbound messages targeted at the local worker are accepted.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);
    const sentToBus = captureBusMessages(worker);

    const msg = new BusDataMessage({ source: "worker", target: "voice" });
    fakeWs.inject(serializer.serialize(msg));

    await runReceiveLoop(worker);

    expect(sentToBus.length).toEqual(1);
    expect(sentToBus[0]?.source).toEqual("worker");
    expect(sentToBus[0]?.target).toEqual("voice");
  });

  test("test_drops_inbound_for_other_workers", async () => {
    // Inbound messages targeted at other workers are dropped.
    const fakeWs = new FakeWebSocket();
    const worker = await createClient(fakeWs);
    const sentToBus = captureBusMessages(worker);

    const msg = new BusDataMessage({ source: "worker", target: "other_task" });
    fakeWs.inject(serializer.serialize(msg));

    await runReceiveLoop(worker);

    expect(sentToBus.length).toEqual(0);
  });
});

describe("TestWebSocketProxyServer", () => {
  let bus: AsyncQueueBus;
  let tm: TaskManager;
  let registry: WorkerRegistry;
  let runner: WorkerRunner;
  let serializer: JSONMessageSerializer;

  beforeEach(async () => {
    [bus, tm] = await createTestBus();
    registry = new WorkerRegistry("test-runner");
    runner = new WorkerRunner({ bus, handleSigint: false });
    serializer = new JSONMessageSerializer();
  });

  async function createServer(fakeWs: FakeStarletteWebSocket): Promise<WebSocketProxyServer> {
    const worker = new WebSocketProxyServer({
      name: "gateway",
      websocket: fakeWs,
      workerName: "worker",
      remoteWorkerName: "voice",
      serializer,
    });
    await worker.attach({ registry, bus, workerRunner: runner });
    await worker.setup(tm);
    return worker;
  }

  test("test_forwards_messages_from_local_worker", async () => {
    // Messages from the local worker targeted at the remote worker are forwarded.
    const fakeWs = new FakeStarletteWebSocket();
    const worker = await createServer(fakeWs);

    const msg = new BusDataMessage({ source: "worker", target: "voice" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(1);
    const restored = serializer.deserialize(fakeWs._sent[0] as Uint8Array);
    expect(restored?.source).toEqual("worker");
    expect(restored?.target).toEqual("voice");
  });

  test("test_skips_messages_from_other_workers", async () => {
    // Messages from other workers are not forwarded.
    const fakeWs = new FakeStarletteWebSocket();
    const worker = await createServer(fakeWs);

    const msg = new BusDataMessage({ source: "other_task", target: "voice" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(0);
  });

  test("test_skips_messages_to_other_targets", async () => {
    // Messages from the local worker to other targets are not forwarded.
    const fakeWs = new FakeStarletteWebSocket();
    const worker = await createServer(fakeWs);

    const msg = new BusDataMessage({ source: "worker", target: "other_task" });
    await worker.onBusMessage(msg);

    expect(fakeWs._sent.length).toEqual(0);
  });

  test("test_accepts_inbound_for_local_worker", async () => {
    // Inbound messages targeted at the local worker are accepted.
    const fakeWs = new FakeStarletteWebSocket();
    const worker = await createServer(fakeWs);
    const sentToBus = captureBusMessages(worker);

    const msg = new BusDataMessage({ source: "voice", target: "worker" });
    fakeWs.inject(serializer.serialize(msg));

    await runReceiveLoop(worker);

    expect(sentToBus.length).toEqual(1);
    expect(sentToBus[0]?.target).toEqual("worker");
  });

  test("test_drops_inbound_for_other_workers", async () => {
    // Inbound messages targeted at other workers are dropped.
    const fakeWs = new FakeStarletteWebSocket();
    const worker = await createServer(fakeWs);
    const sentToBus = captureBusMessages(worker);

    const msg = new BusDataMessage({ source: "voice", target: "other_task" });
    fakeWs.inject(serializer.serialize(msg));

    await runReceiveLoop(worker);

    expect(sentToBus.length).toEqual(0);
  });
});
