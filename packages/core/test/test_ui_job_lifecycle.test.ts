// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_ui_job_lifecycle.py

/**
 * Tests for the UIWorker user-job-group lifecycle.
 *
 * Covers:
 * - `UIWorker.onBusMessage` forwarding of worker job updates/responses
 *   for registered user job groups as `BusUIJob*` carriers.
 * - The reserved `__cancel_job_group` client event routing to
 *   `cancelJobGroup`.
 * - Job groups dispatched by a `UIWorker` publishing `group_started` /
 *   `group_completed` envelopes and (de)registering the group on the worker.
 *
 * Porting notes:
 * - `UIJobGroupContext`, `UIWorker.ui_job_group`/`start_ui_job_group` and
 *   `BaseUIWorker` are deprecated upstream and not ported, so the tests that
 *   exercise them are skipped, and the `BaseUIWorker` subtests of
 *   `TestJobGroupCancelledWhileDispatching` are dropped.
 */

import { describe, expect, mock, test } from "bun:test";

import { CancelledError, createTask, Event, waitFor } from "@pipedog/asyncio";

import { AsyncQueueBus } from "../src/bus/local/async_queue.ts";
import {
  BusJobRequestMessage,
  BusJobResponseMessage,
  BusJobUpdateMessage,
  type BusMessage,
} from "../src/bus/messages.ts";
import {
  BusUIEventMessage,
  BusUIJobCompletedMessage,
  BusUIJobGroupCompletedMessage,
  BusUIJobGroupStartedMessage,
  BusUIJobUpdateMessage,
  UI_CANCEL_JOB_GROUP_EVENT_NAME,
} from "../src/bus/ui/messages.ts";
import { type Frame, LLMMessagesAppendFrame } from "../src/frames/frames.ts";
import { JobGroupParams, JobStatus } from "../src/pipeline/job_context.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { WorkerRegistry } from "../src/registry/registry.ts";
import { WorkerReadyData } from "../src/registry/types.ts";
import type { LLMService } from "../src/services/llm_service.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";
import type { BaseWorker } from "../src/workers/base_worker.ts";
import { WorkerRunner } from "../src/workers/runner.ts";
import { UIWorker } from "../src/workers/ui/index.ts";

/**
 * The workers the tests send jobs to. None of them runs: a test answers for
 * them with `_respond`, or leaves the group waiting.
 */
const JOB_WORKERS = ["w", "w1", "w2", "other", "worker"];

/**
 * Minimal stand-in for `unittest.mock.MagicMock`: every attribute access
 * returns a callable mock, and calling it returns another such mock.
 */
function magicMock(): any {
  const cache = new Map<PropertyKey, unknown>();
  const fn = mock((..._args: unknown[]) => magicMock());
  return new Proxy(fn, {
    get(target, prop, receiver) {
      if (prop === "then") {
        return undefined;
      }
      if (prop === Symbol.toPrimitive || prop === "toString") {
        return () => "<MagicMock>";
      }
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (!cache.has(prop)) {
        cache.set(prop, magicMock());
      }
      return cache.get(prop);
    },
  });
}

/** An `AsyncMock()` stand-in. */
function asyncMock() {
  return mock(async (..._args: unknown[]): Promise<void> => {});
}

/** A bus that records every message sent on it. */
class CaptureBus extends AsyncQueueBus {
  sent: BusMessage[] = [];

  override async send(message: BusMessage): Promise<void> {
    this.sent.push(message);
    await super.send(message);
  }
}

/** A UIWorker that records the frames it queues instead of running a pipeline. */
class RecordingUIWorker extends UIWorker {
  recorded: Frame[] = [];

  override async queueFrame(
    frame: Frame,
    _direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    this.recorded.push(frame);
  }
}

/** The worker with test spies reachable. */
type AnyWorker = RecordingUIWorker & Record<string, any>;

/** Attach `worker` to a recording bus, with the job workers ready. */
async function _attach(worker: BaseWorker): Promise<void> {
  const bus = new CaptureBus();
  const taskManager = new TaskManager();
  await bus.setup(taskManager);
  const registry = new WorkerRegistry("test-runner");
  for (const name of JOB_WORKERS) {
    await registry.register(new WorkerReadyData({ workerName: name, runner: "test-runner" }));
  }
  await worker.attach({
    registry,
    bus,
    workerRunner: new WorkerRunner({ bus, handleSigint: false }),
  });
  await worker.setup(taskManager);
}

/** The messages `worker` has sent on its bus. */
function _sent(worker: BaseWorker): BusMessage[] {
  const bus = worker.bus;
  expect(bus).toBeInstanceOf(CaptureBus);
  return (bus as CaptureBus).sent.filter((m) => m.source === worker.name);
}

/** The client-visible job messages `worker` has sent. */
function _uiJobMessages(worker: BaseWorker): any[] {
  return _sent(worker).filter((m) => m.constructor.name.startsWith("BusUIJob"));
}

/** A UIWorker on a recording bus, for calling `onBusMessage` directly. */
async function _makeSoloWorker(): Promise<AnyWorker> {
  const worker = new RecordingUIWorker({ name: "ui", llm: magicMock() as LLMService }) as AnyWorker;
  await _attach(worker);
  return worker;
}

/** Start a job group the workers haven't answered yet; return its id. */
async function _startGroup(
  worker: AnyWorker,
  workerNames: string[],
  options: { label?: string | null; cancellable?: boolean } = {},
): Promise<string> {
  return await worker.requestJobGroup(...workerNames, {
    params: new JobGroupParams({
      label: options.label ?? null,
      cancellable: options.cancellable ?? true,
    }),
  });
}

/** Answer `jobId` for each worker, as they would over the bus. */
async function _respond(worker: AnyWorker, jobId: string, ...workerNames: string[]): Promise<void> {
  for (const name of workerNames) {
    await worker.onBusMessage(
      new BusJobResponseMessage({
        source: name,
        target: worker.name,
        jobId,
        status: JobStatus.COMPLETED,
        response: {},
      }),
    );
  }
}

describe("TestUIWorkerForwarding", () => {
  test("test_unregistered_job_update_is_not_forwarded", async () => {
    const worker = await _makeSoloWorker();

    await worker.onBusMessage(
      new BusJobUpdateMessage({
        source: "worker",
        target: worker.name,
        jobId: "t-unknown",
        update: { x: 1 },
      }),
    );

    const forwarded = _sent(worker).filter((m) => m instanceof BusUIJobUpdateMessage);
    expect(forwarded).toEqual([]);
  });

  test("test_registered_job_update_is_forwarded", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["worker"], { label: "hello" });

    await worker.onBusMessage(
      new BusJobUpdateMessage({
        source: "worker",
        target: worker.name,
        jobId,
        update: { kind: "tool_call", tool: "WebSearch" },
      }),
    );

    const forwarded = _sent(worker).filter(
      (m): m is BusUIJobUpdateMessage => m instanceof BusUIJobUpdateMessage,
    );
    expect(forwarded.length).toEqual(1);
    expect(forwarded[0]!.jobId).toEqual(jobId);
    expect(forwarded[0]!.workerName).toEqual("worker");
    expect(forwarded[0]!.data).toEqual({ kind: "tool_call", tool: "WebSearch" });
  });

  test("test_registered_job_response_is_forwarded", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["worker"]);

    await worker.onBusMessage(
      new BusJobResponseMessage({
        source: "worker",
        target: worker.name,
        jobId,
        status: JobStatus.COMPLETED,
        response: { answer: 42 },
      }),
    );

    const forwarded = _sent(worker).filter(
      (m): m is BusUIJobCompletedMessage => m instanceof BusUIJobCompletedMessage,
    );
    expect(forwarded.length).toEqual(1);
    expect(forwarded[0]!.jobId).toEqual(jobId);
    expect(forwarded[0]!.workerName).toEqual("worker");
    expect(forwarded[0]!.status).toEqual("completed");
    expect(forwarded[0]!.response).toEqual({ answer: 42 });
  });

  test("test_response_status_serializes_for_cancelled_and_error", async () => {
    const worker = await _makeSoloWorker();
    // Two workers, so the group stays live across both responses
    // (source "w" responds twice here, and "other" never does).
    const jobId = await _startGroup(worker, ["w", "other"]);

    await worker.onBusMessage(
      new BusJobResponseMessage({
        source: "w",
        target: worker.name,
        jobId,
        status: JobStatus.CANCELLED,
      }),
    );
    await worker.onBusMessage(
      new BusJobResponseMessage({
        source: "w",
        target: worker.name,
        jobId,
        status: JobStatus.ERROR,
      }),
    );

    const statuses = _sent(worker)
      .filter((m): m is BusUIJobCompletedMessage => m instanceof BusUIJobCompletedMessage)
      .map((m) => m.status);
    // The error cancels the group, so "other", which never reached a
    // terminal state of its own, is reported cancelled.
    expect(statuses).toEqual(["cancelled", "error", "cancelled"]);
  });
});

/** Messages that arrive for a group that is already gone. */
describe("TestLateMessagesAfterTeardown", () => {
  // Skipped: these run on the deprecated `BaseUIWorker` (deprecated since
  // 1.12.0), which is not ported.
  test.skip("test_late_cancelled_response_is_not_forwarded", () => {});

  // Skipped: runs on the deprecated `BaseUIWorker`, which is not ported.
  test.skip("test_late_update_is_not_forwarded", () => {});
});

describe("TestCancelJobEvent", () => {
  test("test_cancel_event_routes_to_cancel_job_group", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["w"]);
    worker.cancelJobGroup = asyncMock();

    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: { job_id: jobId, reason: "user clicked cancel" },
      }),
    );

    expect(worker.cancelJobGroup).toHaveBeenCalledTimes(1);
    expect(worker.cancelJobGroup).toHaveBeenCalledWith(jobId, { reason: "user clicked cancel" });
  });

  test("test_cancel_event_default_reason_when_omitted", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["w"]);
    worker.cancelJobGroup = asyncMock();

    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: { job_id: jobId },
      }),
    );

    expect(worker.cancelJobGroup).toHaveBeenCalledTimes(1);
    const args = (worker.cancelJobGroup as ReturnType<typeof asyncMock>).mock.calls[0]!;
    expect((args[1] as { reason: string }).reason).toEqual("cancelled by user");
  });

  test("test_non_cancellable_group_is_ignored", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["w"], { cancellable: false });
    worker.cancelJobGroup = asyncMock();

    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: { job_id: jobId },
      }),
    );

    expect(worker.cancelJobGroup).not.toHaveBeenCalled();
  });

  test("test_unknown_job_id_is_ignored", async () => {
    const worker = await _makeSoloWorker();
    worker.cancelJobGroup = asyncMock();

    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: { job_id: "nope" },
      }),
    );

    expect(worker.cancelJobGroup).not.toHaveBeenCalled();
  });

  test("test_missing_or_bad_payload_is_ignored", async () => {
    const worker = await _makeSoloWorker();
    worker.cancelJobGroup = asyncMock();

    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: null,
      }),
    );
    await worker.onBusMessage(
      new BusUIEventMessage({
        source: "bridge",
        target: worker.name,
        eventName: UI_CANCEL_JOB_GROUP_EVENT_NAME,
        payload: { job_id: 42 },
      }),
    );

    expect(worker.cancelJobGroup).not.toHaveBeenCalled();
  });
});

describe("TestForwardingDoesNotInjectLLMContext", () => {
  test("test_job_update_forwarding_does_not_queue_append_frames", async () => {
    const worker = await _makeSoloWorker();
    const jobId = await _startGroup(worker, ["w"]);

    await worker.onBusMessage(
      new BusJobUpdateMessage({ source: "w", target: worker.name, jobId, update: { x: 1 } }),
    );

    const appends = worker.recorded.filter((f) => f instanceof LLMMessagesAppendFrame);
    expect(appends).toEqual([]);
  });
});

describe("TestUIJobGroupContext", () => {
  // Skipped: `UIJobGroupContext` is deprecated upstream (since 1.8.0) and not ported.
  test.skip("test_label_and_cancellable_read_the_group_params", () => {});

  // Skipped: `UIWorker.ui_job_group` / `start_ui_job_group` are deprecated
  // upstream (since 1.8.0) and not ported.
  test.skip("test_the_deprecated_wrappers_pass_on_their_arguments", () => {});

  test("test_context_publishes_started_and_completed", async () => {
    const worker = await _makeSoloWorker();

    let jobId = "";
    await worker
      .jobGroup("w1", { params: new JobGroupParams({ label: "My research" }) })
      .run(async (tg) => {
        jobId = tg.jobId;
        expect(worker.jobGroups.has(jobId)).toBe(true);
        await _respond(worker, jobId, "w1");
      });

    expect(worker.jobGroups.has(jobId)).toBe(false);

    const messages = _uiJobMessages(worker);
    expect(messages.map((m) => m.constructor.name)).toEqual([
      "BusUIJobGroupStartedMessage",
      "BusUIJobCompletedMessage",
      "BusUIJobGroupCompletedMessage",
    ]);

    const started = messages[0];
    expect(started.jobId).toEqual(jobId);
    expect(started.workers).toEqual(["w1"]);
    expect(started.label).toEqual("My research");
    expect(started.cancellable).toBe(true);

    const completed = messages[2];
    expect(completed.jobId).toEqual(jobId);
  });

  test("test_non_cancellable_group_sets_flag_in_started_message", async () => {
    const worker = await _makeSoloWorker();

    await worker
      .jobGroup("w1", { params: new JobGroupParams({ cancellable: false }) })
      .run(async (tg) => {
        await _respond(worker, tg.jobId, "w1");
      });

    const started = _uiJobMessages(worker)[0];
    expect(started).toBeInstanceOf(BusUIJobGroupStartedMessage);
    expect(started.cancellable).toBe(false);
  });

  test("test_unregisters_on_exit", async () => {
    const worker = await _makeSoloWorker();

    const tg = worker.jobGroup("w1");
    await tg.run(async () => {
      await _respond(worker, tg.jobId, "w1");
    });

    expect(worker.jobGroups.has(tg.jobId)).toBe(false);
  });

  test("test_request_job_group_returns_id_and_publishes", async () => {
    const worker = await _makeSoloWorker();

    const jobId = await worker.requestJobGroup("w1", {
      params: new JobGroupParams({ label: "Background work" }),
    });

    const started = _uiJobMessages(worker)[0];
    expect(started).toBeInstanceOf(BusUIJobGroupStartedMessage);
    expect(started.jobId).toEqual(jobId);
    expect(started.label).toEqual("Background work");

    await _respond(worker, jobId, "w1");

    expect(_uiJobMessages(worker).at(-1)).toBeInstanceOf(BusUIJobGroupCompletedMessage);
    expect(worker.jobGroups.has(jobId)).toBe(false);
  });
});

/** The deprecated BaseUIWorker warns and still dispatches client-visible job groups. */
describe("TestBaseUIWorkerJobGroups", () => {
  // Skipped: every test here exercises the deprecated `BaseUIWorker`
  // (deprecated since 1.12.0, removed in 2.0.0), which is not ported. The
  // same behaviors are covered on `UIWorker` above.
  test.skip("test_constructing_one_warns", () => {});
  test.skip("test_context_publishes_started_and_completed", () => {});
  test.skip("test_registered_update_and_response_are_forwarded", () => {});
  test.skip("test_cancel_event_routes_to_cancel_job_group", () => {});
  test.skip("test_non_cancellable_group_ignores_cancel_event", () => {});
  test.skip("test_single_job_with_ui_publishes_envelopes", () => {});
  test.skip("test_error_response_forwards_worker_envelope_before_group_completes", () => {});
  test.skip("test_cancel_synthesizes_cancelled_envelopes_for_unreported_workers", () => {});
  test.skip("test_stream_end_completion_completes_group", () => {});
  test.skip("test_request_job_group_returns_id_and_publishes", () => {});
});

/** A requester cancelled while its group is being dispatched leaves the client consistent. */
describe("TestJobGroupCancelledWhileDispatching", () => {
  /**
   * Cancel a job group's requester while a `blockedType` message is being sent.
   *
   * Returns the types of the messages the worker sent.
   */
  async function _cancelWhileSending(
    worker: AnyWorker,
    blockedType: abstract new (...args: any[]) => BusMessage,
  ): Promise<Function[]> {
    const sent: Function[] = [];
    const sending = new Event();

    const _send = async (message: BusMessage): Promise<void> => {
      sent.push(message.constructor);
      if (message instanceof blockedType) {
        sending.set();
        await new Event().wait();
      }
    };

    worker.sendBusMessage = _send;

    const ask = async (): Promise<void> => {
      await worker.jobGroup("w1").run(async () => {});
    };

    const task = createTask(() => ask());
    await waitFor(sending.wait(), 2.0);
    task.cancel();
    await expect(waitFor(task, 2.0)).rejects.toBeInstanceOf(CancelledError);
    return sent;
  }

  // The upstream test also runs each case on the deprecated `BaseUIWorker`,
  // which is not ported; only the `UIWorker` subtest is ported.
  test("test_cancelled_while_requesting_completes_an_announced_group", async () => {
    for (const make of [_makeSoloWorker]) {
      const worker = await make();
      const sent = await _cancelWhileSending(worker, BusJobRequestMessage);

      expect(worker.jobGroups).toEqual(new Map());
      const groupMessages = sent.filter((t) => t.name.startsWith("BusUIJobGroup"));
      expect(groupMessages).toEqual([BusUIJobGroupStartedMessage, BusUIJobGroupCompletedMessage]);
    }
  });

  test("test_cancelled_while_announcing_leaves_no_group", async () => {
    for (const make of [_makeSoloWorker]) {
      const worker = await make();
      await _cancelWhileSending(worker, BusUIJobGroupStartedMessage);

      expect(worker.jobGroups).toEqual(new Map());
    }
  });
});
