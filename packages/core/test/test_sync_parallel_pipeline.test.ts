// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sync_parallel_pipeline.py

import { describe, expect, test } from "bun:test";
import { createTask, Queue, sleep, wait } from "@pipedog/asyncio";
import {
  CancelFrame,
  EndFrame,
  Frame,
  InputAudioRawFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import { Pipeline } from "../src/pipeline/pipeline.ts";
import { FrameOrder, SyncParallelPipeline } from "../src/pipeline/sync_parallel_pipeline.ts";
import { PipelineParams, PipelineWorker } from "../src/pipeline/worker.ts";
import { SentenceAggregator } from "../src/processors/aggregators/sentence.ts";
import { IdentityFilter } from "../src/processors/filters/identity_filter.ts";
import {
  FrameDirection,
  FrameProcessor,
  type FrameProcessorOptions,
} from "../src/processors/frame_processor.ts";
import { QueuedFrameProcessor, runTest, SleepFrame } from "../src/tests/utils.ts";
import { WorkerRunner } from "../src/workers/runner.ts";

interface TaggedFrameOptions {
  tag?: string;
}

/** A simple tagged frame for testing pipeline ordering. */
class TaggedFrame extends Frame {
  tag: string;

  constructor(options: TaggedFrameOptions = {}) {
    super(options);
    this.tag = options.tag ?? "";
  }

  override toString(): string {
    return `${this.name}(tag: ${this.tag})`;
  }
}

interface EmitTaggedFrameProcessorOptions extends FrameProcessorOptions {
  delay?: number;
}

/**
 * Emits a TaggedFrame for every TextFrame it receives.
 *
 * Used to produce distinguishable output from different pipelines so tests
 * can verify ordering.
 */
class EmitTaggedFrameProcessor extends FrameProcessor {
  #tag: string;
  #delay: number;

  constructor(tag: string, options: EmitTaggedFrameProcessorOptions = {}) {
    super(options);
    this.#tag = tag;
    this.#delay = options.delay ?? 0;
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof TextFrame) {
      if (this.#delay > 0) {
        await sleep(this.#delay);
      }
      await this.pushFrame(new TaggedFrame({ tag: this.#tag }));
    } else {
      await this.pushFrame(frame, direction);
    }
  }
}

/**
 * Send frames and an EndFrame through the pipeline and return what came out.
 *
 * The worker waits for the EndFrame for as long as it takes, so if it doesn't
 * come out the run is ended with a CancelFrame pushed from inside.
 */
async function endPipeline(pipeline: SyncParallelPipeline, frames: Frame[]): Promise<Frame[]> {
  const head = new IdentityFilter();
  const received = new Queue<Frame>();
  const sink = new QueuedFrameProcessor({
    queue: received,
    queueDirection: FrameDirection.DOWNSTREAM,
  });
  const worker = new PipelineWorker(new Pipeline([head, pipeline, sink]), {
    params: new PipelineParams({ enableMetrics: false }),
  });
  await worker.queueFrames([...frames, new EndFrame()]);

  const runner = new WorkerRunner();
  await runner.addWorkers(worker);
  const run = createTask(() => runner.run());
  const [done] = await wait([run], { timeout: 2.0 });
  if (done.size === 0) {
    await head.pushFrame(new CancelFrame());
    await run;
  }

  const result: Frame[] = [];
  const n = received.qsize();
  for (let i = 0; i < n; i++) {
    result.push(received.getNowait());
  }
  return result;
}

/** Tags out of a slow first pipeline and a fast second one. */
async function arrivalTags(options: { frameOrder?: FrameOrder } = {}): Promise<string[]> {
  const pipeline = new SyncParallelPipeline(
    [new EmitTaggedFrameProcessor("slow", { delay: 0.05 })],
    [new EmitTaggedFrameProcessor("fast")],
    options,
  );

  const framesToSend = [new TextFrame({ text: "one" }), new TextFrame({ text: "two" })];
  const [downFrames] = await runTest(pipeline, { framesToSend });

  return downFrames.filter((f) => f instanceof TaggedFrame).map((f) => f.tag);
}

describe("TestSyncParallelPipeline", () => {
  test("test_dedup_multiple_frames", async () => {
    // Identical frames from multiple paths should be deduplicated.
    const pipeline = new SyncParallelPipeline([new IdentityFilter()], [new IdentityFilter()]);

    const framesToSend = [new TextFrame({ text: "one" }), new TextFrame({ text: "two" })];
    const expectedDownFrames = [TextFrame, TextFrame];
    await runTest(pipeline, {
      framesToSend,
      expectedDownFrames,
    });
  });

  test("test_arrival_order", async () => {
    // With FrameOrder.ARRIVAL, a slow first pipeline's frames should arrive
    // after a fast second pipeline's frames.
    const tags = await arrivalTags({ frameOrder: FrameOrder.ARRIVAL });
    // Expected fast before slow in each batch.
    expect(tags).toEqual(["fast", "slow", "fast", "slow"]);
  });

  test("test_pipeline_order", async () => {
    // With FrameOrder.PIPELINE and multiple input frames, each batch should
    // follow pipeline definition order regardless of processing speed.
    const pipeline = new SyncParallelPipeline(
      [new EmitTaggedFrameProcessor("slow", { delay: 0.05 })],
      [new EmitTaggedFrameProcessor("fast")],
      { frameOrder: FrameOrder.PIPELINE },
    );

    const framesToSend = [new TextFrame({ text: "one" }), new TextFrame({ text: "two" })];
    const [downFrames] = await runTest(pipeline, { framesToSend });

    const tags = downFrames.filter((f) => f instanceof TaggedFrame).map((f) => f.tag);
    // Expected pipeline definition order (slow, fast) in each batch.
    expect(tags).toEqual(["slow", "fast", "slow", "fast"]);
  });

  test("test_end_frame_after_pipeline_output", async () => {
    // An EndFrame comes out after the output a pipeline pushes when it ends.
    const pipeline = new SyncParallelPipeline([new SentenceAggregator()]);

    const downFrames = await endPipeline(pipeline, [new TextFrame({ text: "Hello" })]);

    expect(downFrames.map((f) => f.constructor)).toEqual([TextFrame, EndFrame]);
  });

  test("test_end_frame_after_every_pipeline_output", async () => {
    // An EndFrame comes out once, after the output of every pipeline.
    for (const frameOrder of Object.values(FrameOrder)) {
      const pipeline = new SyncParallelPipeline(
        [new IdentityFilter()],
        [new SentenceAggregator()],
        { frameOrder },
      );

      const downFrames = await endPipeline(pipeline, [new TextFrame({ text: "Hello" })]);

      expect(
        downFrames.map((f) => f.constructor),
        frameOrder,
      ).toEqual([TextFrame, TextFrame, EndFrame]);
    }
  });

  test("test_system_frame_pushed_once", async () => {
    // A system frame comes out once, even though every pipeline passes it on.
    for (const frameOrder of Object.values(FrameOrder)) {
      const pipeline = new SyncParallelPipeline([new IdentityFilter()], [new IdentityFilter()], {
        frameOrder,
      });

      const framesToSend = [
        new InputAudioRawFrame({ audio: new Uint8Array(320), sampleRate: 16000, numChannels: 1 }),
        new SleepFrame({ sleep: 0.1 }),
        new TextFrame({ text: "one" }),
        new SleepFrame({ sleep: 0.1 }),
        new InputAudioRawFrame({ audio: new Uint8Array(320), sampleRate: 16000, numChannels: 1 }),
      ];
      const expectedDownFrames = [InputAudioRawFrame, TextFrame, InputAudioRawFrame];
      await runTest(pipeline, {
        framesToSend,
        expectedDownFrames,
      });
    }
  });

  test("test_default_is_arrival", async () => {
    // The default frame_order should be ARRIVAL.
    const tags = await arrivalTags();
    // Expected arrival order.
    expect(tags).toEqual(["fast", "slow", "fast", "slow"]);
  });
});
