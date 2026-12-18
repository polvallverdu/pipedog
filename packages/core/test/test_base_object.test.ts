// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_base_object.py

import { describe, expect, test } from "bun:test";
import { Event, sleep } from "@pipedog/asyncio";
import { BaseObject, type EventHandlerFn } from "../src/utils/base_object.ts";

class _Events extends BaseObject {
  constructor() {
    super();
    this._registerEventHandler("on_sync_event", true);
    this._registerEventHandler("on_task_event");
    this._registerEventHandler("on_skip_if_running_event", false, true);
  }

  /** Call the handlers of `eventName`, as the object does when the event happens. */
  async fire(eventName: string): Promise<void> {
    await this._callEventHandler(eventName);
  }
}

/** Call the event twice while its first handler is still running. */
async function callsWhileRunning(eventName: string): Promise<number> {
  const events = new _Events();
  const release = new Event();
  let calls = 0;

  const handler: EventHandlerFn = async () => {
    calls += 1;
    await release.wait();
  };

  events.addEventHandler(eventName, handler);

  await events.fire(eventName);
  await sleep(0); // Let the first handler start.
  await events.fire(eventName);
  await sleep(0);
  const runningCalls = calls;

  // Once the handlers finish, the event runs again.
  release.set();
  await events.cleanup();
  await events.fire(eventName);
  await events.cleanup();
  expect(calls).toEqual(runningCalls + 1);
  return runningCalls;
}

describe("TestBaseObjectEventHandlers", () => {
  test("test_handler_removing_itself_does_not_skip_the_next_handler", async () => {
    const events = new _Events();
    const calls: string[] = [];

    const once: EventHandlerFn<_Events> = async (obj) => {
      calls.push("once");
      obj.removeEventHandler("on_sync_event", once);
    };

    const everyTime: EventHandlerFn<_Events> = async () => {
      calls.push("every_time");
    };

    events.addEventHandler("on_sync_event", once);
    events.addEventHandler("on_sync_event", everyTime);

    await events.fire("on_sync_event");
    await events.fire("on_sync_event");

    expect(calls).toEqual(["once", "every_time", "every_time"]);
  });

  test("test_handler_added_during_an_event_runs_from_the_next_event", async () => {
    const events = new _Events();
    const calls: string[] = [];

    const later: EventHandlerFn<_Events> = async () => {
      calls.push("later");
    };

    const adder: EventHandlerFn<_Events> = async (obj) => {
      calls.push("adder");
      obj.addEventHandler("on_sync_event", later);
    };

    events.addEventHandler("on_sync_event", adder);

    await events.fire("on_sync_event");
    expect(calls).toEqual(["adder"]);
  });

  test("test_skip_if_running_skips_a_call_while_a_handler_runs", async () => {
    expect(await callsWhileRunning("on_skip_if_running_event")).toEqual(1);
  });

  test("test_task_handlers_overlap_by_default", async () => {
    expect(await callsWhileRunning("on_task_event")).toEqual(2);
  });
});
