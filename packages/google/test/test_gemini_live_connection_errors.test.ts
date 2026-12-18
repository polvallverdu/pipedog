// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Tests for how GeminiLiveLLMService reports Live connection failures.
 *
 * The service must report a session that fails to open, a connection that keeps
 * failing and a failed send as errors the pipeline can act on, so
 * `ProcessorUnusablePolicy` applies instead of the bot staying silent.
 *
 * A fake stands in for the `@google/genai` client's `live`: each `connect()`
 * attempt either throws or yields a scripted session, and sessions throw errors
 * shaped like the ones the SDK and socket raise in production. No network or
 * API key is needed.
 *
 * A connection that drops while the bot is speaking must also end that reply, as
 * the server will never complete it.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Event, sleep } from "@pipedog/asyncio";
import {
  EndFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import { ProcessorUnusablePolicy } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import type { GeminiLiveLLMService } from "../src/gemini_live/llm.ts";
import { MAX_CONSECUTIVE_FAILURES } from "../src/gemini_live/llm.ts";
import {
  apiError,
  BOT_AUDIO,
  connectionClosed,
  connectionDropped,
  FakeLiveAPI,
  FakeLiveSession,
  type FrameCollector,
  LivePipeline,
  shortenedSleeps,
  waitUntil,
} from "./gemini_live_helpers.ts";

const RUN_TIMEOUT_SECS = 5;

// The service's EndFrame deferral, and what the mid-reply tests shorten it to,
// so a deferred EndFrame shows up as a slow end rather than a hung test.
const END_FRAME_DEFERRAL_DEFAULT_SECS = 30.0;
const END_FRAME_DEFERRAL_SECS = 2.0;

/** What the SDK raises when the server rejects the session setup. */
function _setupRejected(): Error {
  return apiError(1008, "models/gemini-x is not found for API version v1beta, or is not supported");
}

/** Reject with `failure` if `promise` doesn't settle within `secs`. */
async function _withTimeout<T>(promise: Promise<T>, secs: number, failure: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${failure} (pipeline still running after ${secs}s)`)),
      secs * 1000,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the service in a pipeline with a fake Live API.
 *
 * The worker uses `ProcessorUnusablePolicy.END`, so a failure the pipeline
 * can act on shows up as an unusable-processor error and ends the run.
 */
class PipelineTestCase {
  unusable: ErrorFrame[] = [];
  live!: FakeLiveAPI;
  llm!: GeminiLiveLLMService;
  pipeline!: LivePipeline;
  collector!: FrameCollector;

  makePipeline(script: (attempt: number) => FakeLiveSession | Error): LivePipeline {
    this.live = new FakeLiveAPI(script);
    this.llm = this.live.service();
    this.pipeline = new LivePipeline(this.llm, [], {
      processorUnusablePolicy: ProcessorUnusablePolicy.END,
    });
    this.collector = this.pipeline.downstream;

    this.pipeline.worker.eventHandler("on_pipeline_error", async (_worker, frame: ErrorFrame) => {
      if (frame.processor && !frame.processor.isUsable) {
        this.unusable.push(frame);
      }
    });

    return this.pipeline;
  }

  /** Run the pipeline; fail with `failure` if it hasn't ended in time. */
  async runUntilEnded(pipeline: LivePipeline, failure: string): Promise<void> {
    await _withTimeout(pipeline.run(), RUN_TIMEOUT_SECS, failure);
  }

  assertServiceUnusable(): void {
    expect(this.llm.isUsable, "service should be marked unusable").toBe(false);
    expect(this.unusable.length, "expected one unusable-processor error").toBe(1);
    expect((this.unusable[0] as ErrorFrame).processor).toBe(this.llm);
  }
}

describe("TestConnectionErrorsEndThePipeline", () => {
  // A failure the service can't recover from ends the pipeline.
  let t: PipelineTestCase;
  beforeEach(() => {
    t = new PipelineTestCase();
  });

  test("test_session_that_fails_to_open_is_retried_then_marks_service_unusable", async () => {
    // The server rejects the setup (1008), so no session ever opens.
    const pipeline = t.makePipeline((_attempt) => _setupRejected());

    await t.runUntilEnded(pipeline, "a session that fails to open should end the pipeline");

    expect(t.live.attempts).toBe(MAX_CONSECUTIVE_FAILURES);
    t.assertServiceUnusable();
  });

  test("test_giving_up_after_max_failures_marks_service_unusable", async () => {
    // Every session drops right away (1011) until the service gives up.
    const script = (_attempt: number): FakeLiveSession => {
      const session = new FakeLiveSession();
      session.deliver(connectionDropped());
      return session;
    };

    const pipeline = t.makePipeline(script);

    await t.runUntilEnded(pipeline, "giving up on reconnecting should end the pipeline");

    expect(t.live.attempts).toBe(MAX_CONSECUTIVE_FAILURES);
    t.assertServiceUnusable();
  });

  test("test_send_error_marks_service_unusable", async () => {
    // Sending the initial context fails because the socket is gone.
    const pipeline = t.makePipeline(
      (_attempt) => new FakeLiveSession({ sendError: connectionClosed() }),
    );
    const context = new LLMContext({ messages: [{ role: "user", content: "Hello!" }] });

    const sendContextOnceConnected = async () => {
      await t.live.connected();
      await pipeline.worker.queueFrame(new LLMContextFrame({ context }));
    };

    const sender = sendContextOnceConnected();
    try {
      await t.runUntilEnded(pipeline, "a send error should end the pipeline");
    } finally {
      await sender;
    }

    t.assertServiceUnusable();
  });
});

describe("TestConnectionDroppedMidReply", () => {
  // A connection that drops while the bot is speaking ends that reply.
  let t: PipelineTestCase;
  beforeEach(() => {
    t = new PipelineTestCase();
  });

  function assertReplyEnded(): void {
    expect(t.collector.count(TTSStartedFrame)).toBe(1);
    expect(t.collector.count(TTSStoppedFrame), "the cut-off reply was never ended").toBe(1);
    expect(t.collector.count(LLMFullResponseEndFrame)).toBe(1);
  }

  test("test_drop_mid_reply_ends_the_reply", async () => {
    // The session drops while the bot is speaking, and the reconnect succeeds.
    const script = (attempt: number): FakeLiveSession => {
      const session = new FakeLiveSession();
      if (attempt === 1) {
        session.deliver(BOT_AUDIO, connectionDropped());
      }
      return session;
    };

    const pipeline = t.makePipeline(script);
    let endQueuedAt: number | null = null;

    const endOnceReconnected = async () => {
      await t.live.connected(2);
      endQueuedAt = performance.now() / 1000;
      await pipeline.worker.queueFrame(new EndFrame());
    };

    // Shorten the deferral so a deferred EndFrame is released before the
    // run times out, and measure how long it took.
    await shortenedSleeps(END_FRAME_DEFERRAL_DEFAULT_SECS, END_FRAME_DEFERRAL_SECS, async () => {
      const ender = endOnceReconnected();
      try {
        await t.runUntilEnded(pipeline, "the pipeline should end after the EndFrame");
      } finally {
        await ender;
      }
    });

    expect(endQueuedAt).not.toBeNull();
    expect(
      performance.now() / 1000 - (endQueuedAt as unknown as number),
      "the EndFrame was deferred waiting for the cut-off reply to finish",
    ).toBeLessThan(END_FRAME_DEFERRAL_SECS / 2);
    assertReplyEnded();
    expect(t.llm.isUsable, "a successful reconnect should keep the service").toBe(true);
  });

  test("test_end_frame_held_for_the_reply_is_released_when_it_drops", async () => {
    // An EndFrame waits for the bot's reply, then the session drops.
    const script = (attempt: number): FakeLiveSession => {
      const session = new FakeLiveSession();
      if (attempt === 1) {
        session.deliver(BOT_AUDIO);
      }
      return session;
    };

    const pipeline = t.makePipeline(script);
    const endFrameProcessed = new Event();

    t.llm.eventHandler("on_after_process_frame", async (_processor: unknown, frame: Frame) => {
      if (frame instanceof EndFrame) {
        endFrameProcessed.set();
      }
    });

    let released = false;

    const endThenDrop = async () => {
      await waitUntil(() => t.collector.count(TTSStartedFrame) > 0, "the bot to start replying");
      const endFrame = new EndFrame();
      await pipeline.worker.queueFrame(endFrame);
      // The service takes the EndFrame and holds it for the reply.
      await _withTimeout(
        endFrameProcessed.wait(),
        RUN_TIMEOUT_SECS,
        "the EndFrame to be processed",
      );
      t.live.session.deliver(connectionDropped());
      const deadline = performance.now() + (END_FRAME_DEFERRAL_SECS / 2) * 1000;
      while (!t.collector.count(EndFrame) && performance.now() < deadline) {
        await sleep(0.01);
      }
      if (t.collector.count(EndFrame)) {
        released = true;
      } else {
        // The worker is already closing and won't take a new EndFrame.
        await t.llm.queueFrame(endFrame);
      }
    };

    // Shorten the deferral: if the held EndFrame is lost, it is handed back
    // to the service so the run can still end, and its deferral must run
    // out before the run times out.
    await shortenedSleeps(END_FRAME_DEFERRAL_DEFAULT_SECS, END_FRAME_DEFERRAL_SECS, async () => {
      const dropper = endThenDrop();
      try {
        await t.runUntilEnded(pipeline, "the pipeline should end after the EndFrame");
      } finally {
        await dropper;
      }
    });

    expect(released, "the EndFrame held for the cut-off reply was discarded").toBe(true);
    assertReplyEnded();
    expect(t.live.attempts, "no reconnect while the pipeline is ending").toBe(1);
  });
});

describe("TestErrorsWhileDisconnecting", () => {
  // Failures caused by our own disconnect are expected and not reported.
  let t: PipelineTestCase;
  beforeEach(() => {
    t = new PipelineTestCase();
  });

  test("test_failure_to_open_session_is_ignored", async () => {
    // A connect that fails as the service cancels it is not reported or retried.
    const connecting = new Event();
    let rejectConnect: (e: Error) => void = () => {};

    class CancelledConnect extends FakeLiveAPI {
      override async connect(): Promise<FakeLiveSession> {
        this.attempts += 1;
        connecting.set();
        // The SDK promise can't be cancelled: it fails once the service is gone.
        return new Promise<FakeLiveSession>((_resolve, reject) => {
          rejectConnect = reject;
        });
      }
    }

    t.live = new CancelledConnect();
    t.llm = t.live.service();
    const pipeline = new LivePipeline(t.llm);
    await pipeline.running(async () => {
      await _withTimeout(connecting.wait(), RUN_TIMEOUT_SECS, "the connect to start");
    });
    rejectConnect(_setupRejected());
    await sleep(0.05);

    expect(pipeline.upstream.count(ErrorFrame)).toBe(0);
    expect(t.live.attempts).toBe(1);
  });

  test("test_send_error_is_ignored", async () => {
    // A send cut off by the service reconnecting is not reported.
    const script = (attempt: number): FakeLiveSession =>
      new FakeLiveSession({ holdSends: attempt === 1 });

    const pipeline = t.makePipeline(script);
    const audio = new InputAudioRawFrame({
      audio: new Uint8Array(320),
      sampleRate: 16000,
      numChannels: 1,
    });
    await pipeline.running(async () => {
      await t.live.connected();
      await pipeline.send(new LLMContextFrame({ context: new LLMContext() }));
      await pipeline.worker.queueFrame(audio);
      await waitUntil(() => t.live.session.realtimeInputs().length > 0, "the audio send");
      t.live.session.deliver(connectionDropped());
      await t.live.connected(2);
      await pipeline.send(audio);
    });

    expect(pipeline.upstream.count(ErrorFrame)).toBe(0);
    expect(t.llm.isUsable).toBe(true);
  });
});
