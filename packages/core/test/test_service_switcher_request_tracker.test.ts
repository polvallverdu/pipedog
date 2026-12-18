// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_service_switcher_request_tracker.py

/** Unit tests for _ServiceSwitcherRequestTracker. */

import { beforeEach, describe, expect, mock, test } from "bun:test";

import {
  ErrorFrame,
  type Frame,
  LLMContextFrame,
  ManuallySwitchServiceFrame,
  TextFrame,
} from "../src/frames/frames.ts";
import { ServiceSwitcherStrategyManual } from "../src/pipeline/service_switcher.ts";
import {
  type _ServiceSwitcherRequest,
  _ServiceSwitcherRequestTracker,
} from "../src/pipeline/service_switcher_request_tracker.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { FrameDirection, FrameProcessor } from "../src/processors/frame_processor.ts";

type QueueFrameMock = ReturnType<typeof mock<(frame: Frame) => Promise<void>>>;

describe("TestServiceSwitcherRequestTracker", () => {
  let primary: FrameProcessor;
  let backup: FrameProcessor;
  let third: FrameProcessor;
  let strategy: ServiceSwitcherStrategyManual;
  let tracker: _ServiceSwitcherRequestTracker;
  let frame: LLMContextFrame;

  function setUp(): void {
    primary = new FrameProcessor({ name: "primary" });
    backup = new FrameProcessor({ name: "backup" });
    third = new FrameProcessor({ name: "third" });
    for (const service of [primary, backup, third]) {
      service.queueFrame = mock(async (_frame: Frame) => {}) as never;
    }
    strategy = new ServiceSwitcherStrategyManual([primary, backup, third]);
    tracker = new _ServiceSwitcherRequestTracker(strategy);
    frame = new LLMContextFrame({ context: new LLMContext() });
  }

  beforeEach(setUp);

  function queueFrameMock(service: FrameProcessor): QueueFrameMock {
    return service.queueFrame as unknown as QueueFrameMock;
  }

  /** The first argument of the last call (AsyncMock.await_args.args[0]). */
  function lastQueuedFrame(service: FrameProcessor): Frame {
    const calls = queueFrameMock(service).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1]![0];
  }

  async function switchTo(service: FrameProcessor): Promise<void> {
    await strategy.handleFrame(
      new ManuallySwitchServiceFrame({ service }),
      FrameDirection.DOWNSTREAM,
    );
  }

  async function fail(service: FrameProcessor): Promise<ErrorFrame> {
    await service.setUsable(false);
    return new ErrorFrame({ error: "connection lost", processor: service });
  }

  /** Track a request, fail the primary and switch to the backup. */
  async function failedOver(): Promise<[_ServiceSwitcherRequest, Frame]> {
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    const request = tracker.findFailedRequest(await fail(primary))!;
    await switchTo(backup);
    await tracker.waitUntilFailedServiceFinishes(request);
    const done = lastQueuedFrame(primary);
    return [request, done];
  }

  test("test_start_records_the_active_service", () => {
    tracker.trackRequest(frame, FrameDirection.UPSTREAM);
    const request = tracker.trackedRequest!;
    expect(request.frame).toBe(frame);
    expect(request.direction).toEqual(FrameDirection.UPSTREAM);
    expect(request.service).toBe(primary);
    expect(request.answered).toBe(false);
  });

  test("test_clear_and_mark_answered", () => {
    tracker.markRequestAnswered(); // nothing tracked: no-op
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    tracker.markRequestAnswered();
    expect(tracker.trackedRequest!.answered).toBe(true);
    tracker.forgetRequest();
    expect(tracker.trackedRequest).toBeNull();
  });

  test("test_failed_request_for_an_error_that_ends_the_service", async () => {
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    const error = await fail(primary);
    expect(tracker.findFailedRequest(error)).toBe(tracker.trackedRequest);
  });

  test("test_no_failed_request", async () => {
    const cases: Record<string, () => Frame> = {
      "not an error": () => new TextFrame({ text: "hi" }),
      "error from another service": () => new ErrorFrame({ error: "x", processor: backup }),
      "service still usable": () => new ErrorFrame({ error: "x", processor: primary }),
    };
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    for (const [name, make] of Object.entries(cases)) {
      // subTest(case=name)
      expect(tracker.findFailedRequest(make()), name).toBeNull();
    }
  });

  // Only exercises the deprecated `ErrorFrame.fatal` field, which is not ported.
  test.skip("test_no_failed_request_for_a_fatal_error", () => {});

  test("test_no_failed_request_once_answered_or_without_one", async () => {
    const error = await fail(primary);
    expect(tracker.findFailedRequest(error)).toBeNull();
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    tracker.markRequestAnswered();
    expect(tracker.findFailedRequest(error)).toBeNull();
  });

  test("test_waits_for_the_failed_service_only_after_a_switch", async () => {
    tracker.trackRequest(frame, FrameDirection.DOWNSTREAM);
    const request = tracker.findFailedRequest(await fail(primary))!;
    await tracker.waitUntilFailedServiceFinishes(request);
    expect(queueFrameMock(primary)).not.toHaveBeenCalled();

    await switchTo(backup);
    await tracker.waitUntilFailedServiceFinishes(request);
    const done = lastQueuedFrame(primary);
    expect(_ServiceSwitcherRequestTracker.isFailedServiceFinished(done)).toBe(true);
    expect(_ServiceSwitcherRequestTracker.isFailedServiceFinished(frame)).toBe(false);
  });

  test("test_request_to_retry_once_the_failed_service_finishes", async () => {
    const [request, done] = await failedOver();
    expect(tracker.requestToRetry(done)).toBe(request);
    expect(tracker.requestToRetry(frame)).toBeNull();
  });

  test("test_no_retry_after_an_interruption", async () => {
    const [, done] = await failedOver();
    tracker.forgetRequest();
    expect(tracker.requestToRetry(done)).toBeNull();
  });

  test("test_no_retry_after_another_switch", async () => {
    const [, done] = await failedOver();
    await switchTo(third);
    expect(tracker.requestToRetry(done)).toBeNull();
  });

  test("test_keeps_a_retry_that_is_still_current", async () => {
    const [request] = await failedOver();
    const retry = new LLMContextFrame({ context: new LLMContext() });
    tracker.rememberRetry(retry, request);
    expect(tracker.shouldDropRetry(retry)).toBe(false);
    expect(tracker.shouldDropRetry(frame)).toBe(false);
  });

  test("test_drops_a_retry_that_became_outdated_before_it_arrived", async () => {
    const cases: Record<string, () => Promise<void> | void> = {
      interruption: () => tracker.forgetRequest(),
      switch: () => switchTo(third),
    };
    for (const [name, makeOutdated] of Object.entries(cases)) {
      // subTest(case=name)
      setUp();
      const [request] = await failedOver();
      const retry = new LLMContextFrame({ context: new LLMContext() });
      tracker.rememberRetry(retry, request);
      const result = makeOutdated();
      if (result !== undefined) {
        await result;
      }
      expect(tracker.shouldDropRetry(retry), name).toBe(true);
    }
  });

  test("test_only_the_latest_retry_is_kept", async () => {
    const [request] = await failedOver();
    const first = new LLMContextFrame({ context: new LLMContext() });
    const second = new LLMContextFrame({ context: new LLMContext() });
    tracker.rememberRetry(first, request);
    tracker.rememberRetry(second, request);
    expect(tracker.shouldDropRetry(second)).toBe(false);
    // The slot is free again once the retry arrives.
    tracker.forgetRequest();
    expect(tracker.shouldDropRetry(second)).toBe(false);
  });
});
