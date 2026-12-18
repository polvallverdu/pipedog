// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pgmq_backends.py

/**
 * Unit tests for the PgmqBus backend layer.
 *
 * Covers:
 *
 * - `IsolatedPgmqBackend` issues the expected `public.bus_*` SQL with the
 *   expected positional args, and normalizes the read result shape.
 * - `PgmqBus` correctly delegates to an injected backend (the
 *   `backend` constructor path) and rejects ambiguous / empty construction.
 *
 * `DirectPgmqBackend` is exercised end-to-end via `test_pgmq_bus.test.ts`
 * against an in-memory `FakePgmq`; no separate tests for it here.
 */

import { describe, expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import { BusDataMessage } from "@pipedog/core/bus/messages";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { PgmqBus } from "../src/pgmq.ts";
import {
  BackendMessage,
  IsolatedPgmqBackend,
  type PgConnection,
  type PgmqBackend,
  type PgPool,
  type PgRow,
} from "../src/pgmq_backends.ts";

// ---------------------------------------------------------------------------
// IsolatedPgmqBackend: assert it speaks the right SQL to asyncpg.
// ---------------------------------------------------------------------------

interface Call {
  method: string; // 'fetchval' | 'execute' | 'fetch'
  sql: string;
  args: unknown[];
}

class FakeConn implements PgConnection {
  #recorder: Call[];
  #fetchvalReturn: unknown;
  #fetchReturn: PgRow[];

  constructor(recorder: Call[], fetchvalReturn: unknown = null, fetchReturn: PgRow[] = []) {
    this.#recorder = recorder;
    this.#fetchvalReturn = fetchvalReturn;
    this.#fetchReturn = fetchReturn;
  }

  async fetchval(sql: string, ...args: unknown[]): Promise<unknown> {
    this.#recorder.push({ method: "fetchval", sql, args });
    return this.#fetchvalReturn;
  }

  async execute(sql: string, ...args: unknown[]): Promise<unknown> {
    this.#recorder.push({ method: "execute", sql, args });
    return "OK";
  }

  async fetch(sql: string, ...args: unknown[]): Promise<PgRow[]> {
    this.#recorder.push({ method: "fetch", sql, args });
    return this.#fetchReturn;
  }
}

class FakePool implements PgPool {
  calls: Call[] = [];
  #fetchvalReturn: unknown;
  #fetchReturn: PgRow[];

  constructor(options: { fetchvalReturn?: unknown; fetchReturn?: PgRow[] } = {}) {
    this.#fetchvalReturn = options.fetchvalReturn ?? null;
    this.#fetchReturn = options.fetchReturn ?? [];
  }

  async withConnection<T>(fn: (conn: PgConnection) => Promise<T>): Promise<T> {
    return await fn(new FakeConn(this.calls, this.#fetchvalReturn, this.#fetchReturn));
  }
}

describe("TestIsolatedPgmqBackend", () => {
  test("test_join_calls_bus_join_and_returns_queue_name", async () => {
    const pool = new FakePool({ fetchvalReturn: "q_abc123" });
    const backend = new IsolatedPgmqBackend(pool);

    const queue = await backend.join("ch_xyz");

    expect(queue).toEqual("q_abc123");
    expect(pool.calls.length).toEqual(1);
    expect(pool.calls[0]?.sql).toContain("public.bus_join");
    expect(pool.calls[0]?.args).toEqual(["ch_xyz"]);
  });

  test("test_join_raises_when_wrapper_returns_empty", async () => {
    const pool = new FakePool({ fetchvalReturn: null });
    const backend = new IsolatedPgmqBackend(pool);
    await expect(backend.join("ch_xyz")).rejects.toThrow(Error);
  });

  test("test_publish_serializes_payload_as_jsonb", async () => {
    const pool = new FakePool();
    const backend = new IsolatedPgmqBackend(pool);

    await backend.publish("ch_xyz", "q_self", { k: "v", n: 1 });

    expect(pool.calls.length).toEqual(1);
    const call = pool.calls[0] as Call;
    expect(call.sql).toContain("public.bus_publish");
    // (channel, my_queue, json_text)
    expect(call.args[0]).toEqual("ch_xyz");
    expect(call.args[1]).toEqual("q_self");
    expect(JSON.parse(call.args[2] as string)).toEqual({ k: "v", n: 1 });
  });

  test("test_read_normalizes_rows_and_decodes_string_jsonb", async () => {
    // asyncpg can hand back jsonb as either a str (when no codec is
    // registered) or a dict (with a codec). Both should normalize.
    const pool = new FakePool({
      fetchReturn: [
        { msg_id: 1, message: { hello: "world" } },
        { msg_id: 2, message: JSON.stringify({ hello: "again" }) },
      ],
    });
    const backend = new IsolatedPgmqBackend(pool);

    const msgs = await backend.read("q_self", {
      channel: "ch_xyz",
      vt: 30,
      qty: 10,
      maxPollSeconds: 5,
      pollIntervalMs: 100,
    });

    expect(msgs.length).toEqual(2);
    expect(msgs[0]).toBeInstanceOf(BackendMessage);
    expect(msgs[0]?.msgId).toEqual(1);
    expect(msgs[0]?.message).toEqual({ hello: "world" });
    expect(msgs[1]?.msgId).toEqual(2);
    expect(msgs[1]?.message).toEqual({ hello: "again" });

    expect(pool.calls.length).toEqual(1);
    const call = pool.calls[0] as Call;
    expect(call.sql).toContain("public.bus_subscribe");
    // (my_queue, channel, vt, qty, max_poll_seconds)
    expect(call.args).toEqual(["q_self", "ch_xyz", 30, 10, 5]);
  });

  test("test_archive_and_leave_call_the_right_wrappers", async () => {
    const pool = new FakePool({ fetchvalReturn: true });
    const backend = new IsolatedPgmqBackend(pool);

    const archived = await backend.archive("q_self", { channel: "ch_xyz", msgId: 42 });
    expect(archived).toBe(true);

    await backend.leave("q_self", { channel: "ch_xyz" });

    expect(pool.calls.length).toEqual(2);
    expect(pool.calls[0]?.sql).toContain("public.bus_archive");
    expect(pool.calls[0]?.args).toEqual(["q_self", "ch_xyz", 42]);
    expect(pool.calls[1]?.sql).toContain("public.bus_leave");
    expect(pool.calls[1]?.args).toEqual(["q_self", "ch_xyz"]);
  });

  test("test_satisfies_pgmq_backend_protocol", () => {
    // Structural compliance: this assignment must typecheck.
    const backend: PgmqBackend = new IsolatedPgmqBackend(new FakePool());
    for (const method of ["join", "publish", "read", "archive", "leave"] as const) {
      expect(typeof backend[method]).toBe("function");
    }
  });
});

// ---------------------------------------------------------------------------
// PgmqBus(backend=...): orchestrator delegates to whatever backend it's given.
// ---------------------------------------------------------------------------

/** A backend that records every call PgmqBus makes against it. */
class RecordingBackend implements PgmqBackend {
  calls: [string, unknown[], Record<string, unknown>][] = [];
  #inbound: BackendMessage[] = [];

  async join(channel: string): Promise<string> {
    this.calls.push(["join", [channel], {}]);
    return "q_injected";
  }

  async publish(channel: string, myQueue: string, payload: Record<string, unknown>): Promise<void> {
    this.calls.push(["publish", [channel, myQueue, payload], {}]);
  }

  async read(
    queue: string,
    options: {
      channel: string;
      vt: number;
      qty: number;
      maxPollSeconds: number;
      pollIntervalMs: number;
    },
  ): Promise<BackendMessage[]> {
    this.calls.push([
      "read",
      [queue],
      {
        channel: options.channel,
        vt: options.vt,
        qty: options.qty,
        maxPollSeconds: options.maxPollSeconds,
        pollIntervalMs: options.pollIntervalMs,
      },
    ]);
    // asyncio.wait_for(queue.get(), timeout=0.05): nothing is ever enqueued.
    await sleep(0.05);
    const msg = this.#inbound.shift();
    return msg ? [msg] : [];
  }

  async archive(queue: string, options: { channel: string; msgId: number }): Promise<boolean> {
    this.calls.push(["archive", [queue], { channel: options.channel, msgId: options.msgId }]);
    return true;
  }

  async leave(queue: string, options: { channel: string }): Promise<void> {
    this.calls.push(["leave", [queue], { channel: options.channel }]);
  }
}

describe("TestPgmqBusBackendInjection", () => {
  test("test_rejects_construction_with_neither_pgmq_nor_backend", () => {
    expect(() => new PgmqBus({ channel: "ch_xyz" })).toThrow(Error);
  });

  test("test_rejects_construction_with_both_pgmq_and_backend", () => {
    expect(
      () =>
        new PgmqBus({
          pgmq: {} as any,
          backend: new RecordingBackend(),
          channel: "ch_xyz",
        }),
    ).toThrow(Error);
  });

  test("test_lifecycle_and_publish_delegate_to_backend", async () => {
    const backend = new RecordingBackend();
    const bus = new PgmqBus({
      backend,
      channel: "ch_xyz",
      pollIntervalMs: 10,
      maxPollSeconds: 1,
    });
    const tm = new TaskManager();
    await bus.setup(tm);

    await bus.start();
    try {
      await bus.send(new BusDataMessage({ source: "task_a" }));
      // Give the (mostly idle) reader a chance to record a read call.
      await sleep(0.05);
    } finally {
      await bus.stop();
    }

    // join + publish (at least 1) + leave must all be observed; read may
    // have fired multiple times, archive never (no inbound msg).
    const methods = backend.calls.map((c) => c[0]);
    expect(methods.filter((m) => m === "join").length).toEqual(1);
    expect(methods.filter((m) => m === "publish").length).toBeGreaterThanOrEqual(1);
    expect(methods.filter((m) => m === "leave").length).toEqual(1);
    expect(methods.filter((m) => m === "archive").length).toEqual(0);

    // The publish call passed (channel, my_queue, payload-dict).
    const publishCall = backend.calls.find((c) => c[0] === "publish") as (typeof backend.calls)[0];
    const [channel, myQueue, payload] = publishCall[1];
    expect(channel).toEqual("ch_xyz");
    expect(myQueue).toEqual("q_injected");
    expect(typeof payload).toBe("object");
    expect(payload).not.toBeNull();
    expect(Array.isArray(payload)).toBe(false);
  });
});
