// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_worker_observer.py

/** Tests for how WorkerObserver hands pushes to the observers it manages. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Event, sleep, waitFor } from "@pipedog/asyncio";
import { type Frame, TextFrame } from "../src/frames/frames.ts";
import {
  BaseObserver,
  type BaseObserverOptions,
  FramePushed,
} from "../src/observers/base_observer.ts";
import { Pipeline } from "../src/pipeline/pipeline.ts";
import { WorkerObserver } from "../src/pipeline/worker_observer.ts";
import { IdentityFilter } from "../src/processors/filters/identity_filter.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { type BaseTaskManager, TaskManager } from "../src/utils/asyncio/task_manager.ts";

/** Wait until `predicate` holds, checking every 10 ms. */
async function waitUntil(predicate: () => unknown, timeout = 1.0): Promise<void> {
  async function poll(): Promise<void> {
    while (!predicate()) {
      await sleep(0.01);
    }
  }

  await waitFor(poll(), timeout);
}

/** Records every push of a text frame it is told about. */
class RecordingObserver extends BaseObserver {
  pushes: [string, boolean][] = [];

  constructor(options: BaseObserverOptions = {}) {
    super(options);
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof TextFrame) {
      this.pushes.push([data.source.name, data.firstPush]);
    }
  }
}

/** A frame is pushed again by every processor that passes it along. */
describe("TestWorkerObserverInAPipeline", () => {
  async function run(...observers: BaseObserver[]): Promise<void> {
    const pipeline = new Pipeline([
      new IdentityFilter({ name: "first" }),
      new IdentityFilter({ name: "second" }),
      new IdentityFilter({ name: "third" }),
    ]);
    await runTest(pipeline, {
      framesToSend: [new TextFrame({ text: "hello" }), new SleepFrame({ sleep: 0.1 })],
      expectedDownFrames: [TextFrame],
      observers,
    });
  }

  test("test_an_observer_that_handles_a_frame_once_is_told_once", async () => {
    const observer = new RecordingObserver({ observeEveryPush: false });
    await run(observer);
    expect(observer.pushes.length).toEqual(1);
    expect(observer.pushes[0]?.[1]).toBe(true);
  });

  test("test_an_observer_gets_every_hop_by_default", async () => {
    const observer = new RecordingObserver();
    await run(observer);
    const sources = observer.pushes.map(([source]) => source);
    for (const name of ["first", "second", "third"]) {
      expect(sources).toContain(name);
    }
    // Only the first push is marked as such.
    const firsts = observer.pushes.map(([, first]) => first);
    expect(firsts).toEqual([true, ...Array(firsts.length - 1).fill(false)]);
  });
});

describe("TestWorkerObserverMemory", () => {
  test("test_first_observer_can_be_added_after_setup", async () => {
    const workerObserver = new WorkerObserver();
    await workerObserver.setup(new TaskManager());
    try {
      const observer = new RecordingObserver();
      workerObserver.addObserver(observer);
      const source = new IdentityFilter({ name: "source" });

      await workerObserver.onPushFrame(
        new FramePushed({
          source,
          destination: source,
          frame: new TextFrame({ text: "hello" }),
          direction: FrameDirection.DOWNSTREAM,
          timestamp: 0,
        }),
      );
      await waitUntil(() => observer.pushes.length);
      expect(observer.pushes).toEqual([["source", true]]);
    } finally {
      await workerObserver.cleanup();
    }
  });

  test("test_a_frame_is_forgotten_once_the_pipeline_lets_go_of_it", async () => {
    const observer = new RecordingObserver();
    const workerObserver = new WorkerObserver({ observers: [observer] });
    await workerObserver.setup(new TaskManager());
    const source = new IdentityFilter({ name: "source" });

    async function push(frame: Frame): Promise<void> {
      await workerObserver.onPushFrame(
        new FramePushed({
          source,
          destination: source,
          frame,
          direction: FrameDirection.DOWNSTREAM,
          timestamp: 0,
        }),
      );
    }

    // Frames are made in a separate function, so no local of this one keeps them.
    async function pushNew(): Promise<WeakRef<Frame>> {
      const frame = new TextFrame({ text: "hello" });
      await push(frame);
      return new WeakRef(frame);
    }

    const pushed: WeakRef<Frame>[] = [];
    for (let i = 0; i < 10; i++) {
      pushed.push(await pushNew());
    }

    // The proxy holds on to the last push it handled, so end with a frame
    // the test keeps and wait for it to be handed over.
    const kept = new TextFrame({ text: "kept" });
    await push(kept);
    await waitUntil(() => observer.pushes.length === 11);
    // A weak reference read in a job stays alive until that job ends, so
    // collect from a fresh one. JavaScriptCore scans the stack conservatively,
    // so stray stack or register values can keep a frame alive for a while:
    // collect until they are gone (or give up after a few tries).
    for (let i = 0; i < 20 && pushed.some((ref) => ref.deref() !== undefined); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      Bun.gc(true);
    }

    expect(pushed.map((ref) => ref.deref())).toEqual(Array(10).fill(undefined));
    // A frame still alive is still known: pushing it again isn't its first push.
    await push(kept);
    await waitUntil(() => observer.pushes.length === 12);
    expect(observer.pushes.at(-1)).toEqual(["source", false]);

    await workerObserver.cleanup();
  });
});

/** Records its setups, and whether it was set up when each text frame arrived. */
class SetupRecordingObserver extends BaseObserver {
  failSetup: boolean;
  setupCalls = 0;
  setupStarted = new Event();
  finishSetup = new Event();
  isSetUp = false;
  setUpWhenPushed: boolean[] = [];

  constructor(options: BaseObserverOptions & { holdSetup?: boolean; failSetup?: boolean } = {}) {
    const { holdSetup = false, failSetup = false, ...rest } = options;
    super(rest);
    this.failSetup = failSetup;
    if (!holdSetup) {
      this.finishSetup.set();
    }
  }

  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);
    this.setupCalls += 1;
    this.setupStarted.set();
    await this.finishSetup.wait();
    if (this.failSetup) {
      throw new Error("setup failed");
    }
    this.isSetUp = true;
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof TextFrame) {
      this.setUpWhenPushed.push(this.isSetUp);
    }
  }
}

/** An observer added after setup is set up on its own proxy task. */
describe("TestWorkerObserverRuntimeSetup", () => {
  let taskManager: TaskManager;
  let workerObserver: WorkerObserver;
  let cleanups: (() => Promise<void>)[];

  beforeEach(async () => {
    cleanups = [];
    taskManager = new TaskManager();
    workerObserver = new WorkerObserver();
    await workerObserver.setup(taskManager);
    const w = workerObserver;
    cleanups.push(() => w.cleanup());
  });

  afterEach(async () => {
    // Like addAsyncCleanup: last in, first out.
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  });

  async function pushText(): Promise<void> {
    const source = new IdentityFilter();
    await workerObserver.onPushFrame(
      new FramePushed({
        source,
        destination: source,
        frame: new TextFrame({ text: "hello" }),
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
      }),
    );
  }

  test("test_an_observer_is_set_up_before_its_events", async () => {
    const observer = new SetupRecordingObserver({ holdSetup: true });
    workerObserver.addObserver(observer);
    await pushText();
    await waitFor(observer.setupStarted.wait(), 1.0);
    expect(observer.setUpWhenPushed).toEqual([]);

    observer.finishSetup.set();
    await waitUntil(() => observer.setUpWhenPushed.length);
    expect(observer.setUpWhenPushed).toEqual([true]);
    expect(observer.taskManager).toBe(taskManager);
  });

  test("test_an_observer_that_fails_setup_keeps_receiving_frames", async () => {
    const observer = new SetupRecordingObserver({ failSetup: true });
    workerObserver.addObserver(observer);
    await pushText();
    await waitUntil(() => observer.setUpWhenPushed.length);
    expect(observer.setUpWhenPushed).toEqual([false]);
  });

  test("test_removing_an_observer_cancels_its_setup", async () => {
    const observer = new SetupRecordingObserver({ holdSetup: true });
    workerObserver.addObserver(observer);
    await waitFor(observer.setupStarted.wait(), 1.0);
    await workerObserver.removeObserver(observer);
    expect(observer.isSetUp).toBe(false);
    expect(taskManager.currentTasks().length).toBe(0);
  });

  test("test_an_observer_added_twice_is_set_up_once", async () => {
    const observer = new SetupRecordingObserver();
    workerObserver.addObserver(observer);
    workerObserver.addObserver(observer);
    await pushText();
    await waitUntil(() => observer.setUpWhenPushed.length);
    expect(observer.setupCalls).toEqual(1);
    expect(observer.setUpWhenPushed).toEqual([true]);
    expect(taskManager.currentTasks().length).toEqual(1);
  });

  test("test_an_observer_added_again_after_removal_is_set_up_again", async () => {
    const observer = new SetupRecordingObserver();
    workerObserver.addObserver(observer);
    await waitUntil(() => observer.isSetUp);
    await workerObserver.removeObserver(observer);
    workerObserver.addObserver(observer);
    await pushText();
    await waitUntil(() => observer.setUpWhenPushed.length);
    expect(observer.setupCalls).toEqual(2);
    expect(observer.setUpWhenPushed).toEqual([true]);
  });

  test("test_an_observer_listed_twice_is_set_up_once", async () => {
    const observer = new SetupRecordingObserver();
    const observers = [observer, observer];
    const taskManager = new TaskManager();
    const workerObserver = new WorkerObserver({ observers });
    await workerObserver.setup(taskManager);
    cleanups.push(() => workerObserver.cleanup());
    workerObserver.addObserver(new SetupRecordingObserver());

    expect(observer.setupCalls).toEqual(1);
    expect(taskManager.currentTasks().length).toEqual(2);
    // The list passed in is the caller's, so it is left as it was.
    expect(observers).toEqual([observer, observer]);
  });
});

/** Records its cleanup and fires an event for every text frame. */
class CleanupRecordingObserver extends BaseObserver {
  cleanedUp = false;

  constructor(options: BaseObserverOptions = {}) {
    super(options);
    this._registerEventHandler("on_text");
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof TextFrame) {
      await this._callEventHandler("on_text");
    }
  }

  override async cleanup(): Promise<void> {
    await super.cleanup();
    this.cleanedUp = true;
  }
}

describe("TestWorkerObserverRemoval", () => {
  let observer: CleanupRecordingObserver;
  let workerObserver: WorkerObserver;

  beforeEach(async () => {
    observer = new CleanupRecordingObserver();
    workerObserver = new WorkerObserver({ observers: [observer] });
    await workerObserver.setup(new TaskManager());
  });

  afterEach(async () => {
    await workerObserver.cleanup();
  });

  async function pushText(): Promise<void> {
    const source = new IdentityFilter();
    await workerObserver.onPushFrame(
      new FramePushed({
        source,
        destination: source,
        frame: new TextFrame({ text: "hello" }),
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
      }),
    );
  }

  test("test_a_removed_observer_is_cleaned_up", async () => {
    await workerObserver.removeObserver(observer);
    expect(observer.cleanedUp).toBe(true);
  });

  test("test_an_observer_can_be_removed_from_its_own_event_handler", async () => {
    const removed = new Event();

    observer.eventHandler("on_text", async (o: BaseObserver) => {
      await workerObserver.removeObserver(o);
      removed.set();
    });

    await pushText();
    await waitFor(() => removed.wait(), 1.0);
    expect(observer.cleanedUp).toBe(true);
  });
});

class FailingCleanupObserver extends BaseObserver {
  override async cleanup(): Promise<void> {
    await super.cleanup();
    throw new Error("cleanup failed");
  }
}

describe("TestWorkerObserverShutdown", () => {
  test("test_an_observer_failing_cleanup_does_not_stop_the_others", async () => {
    const later = new CleanupRecordingObserver();
    const workerObserver = new WorkerObserver({
      observers: [new FailingCleanupObserver(), later],
    });
    await workerObserver.setup(new TaskManager());

    await workerObserver.cleanup();

    expect(later.cleanedUp).toBe(true);
  });
});

class RaisingObserver extends BaseObserver {
  texts: string[] = [];

  constructor() {
    super({ observeEveryPush: false });
  }

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof TextFrame) {
      this.texts.push(data.frame.text);
      if (this.texts.length === 1) {
        throw new Error("observer failed");
      }
    }
  }
}

describe("TestWorkerObserverErrors", () => {
  test("test_an_observer_that_raises_keeps_receiving_frames", async () => {
    const observer = new RaisingObserver();
    await runTest(new IdentityFilter(), {
      framesToSend: [
        new TextFrame({ text: "one" }),
        new TextFrame({ text: "two" }),
        new SleepFrame({ sleep: 0.1 }),
      ],
      expectedDownFrames: [TextFrame, TextFrame],
      observers: [observer],
    });
    expect(observer.texts).toEqual(["one", "two"]);
  });
});
