// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sentry_metrics.py

/** Tests for the Sentry transactions SentryMetrics sends. */

import { expect, mock, test } from "bun:test";

import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import { type SentryClient, SentryMetrics, type SentrySpan } from "../src/sentry.ts";

/** Measure TTFB a number of times and return the mocked startInactiveSpan and span. */
async function ttfbTransactions(options: { reportOnlyInitialTtfb: boolean; measurements: number }) {
  const span = { end: mock(() => {}), spanContext: () => ({ spanId: "span1" }) };
  const startTransaction = mock((_options: unknown): SentrySpan => span);
  const sentry: SentryClient = {
    isInitialized: () => true,
    startInactiveSpan: startTransaction,
    flush: async () => true,
  };
  const metrics = new SentryMetrics({ sentry });
  metrics.setProcessorName("TestProcessor");
  await metrics.setup(new TaskManager());
  for (let i = 0; i < options.measurements; i++) {
    await metrics.startTtfbMetrics({ reportOnlyInitialTtfb: options.reportOnlyInitialTtfb });
    await metrics.stopTtfbMetrics();
  }
  await metrics.cleanup();
  return { startTransaction, span };
}

test("test_only_the_initial_ttfb_is_sent_when_only_the_initial_one_is_reported", async () => {
  const { startTransaction, span } = await ttfbTransactions({
    reportOnlyInitialTtfb: true,
    measurements: 2,
  });

  expect(startTransaction).toHaveBeenCalledTimes(1);
  expect(startTransaction).toHaveBeenCalledWith({
    op: "ttfb",
    name: "TTFB for TestProcessor",
    forceTransaction: true,
  });
  expect(span.end).toHaveBeenCalledTimes(1);
});

test("test_every_ttfb_is_sent_when_every_one_is_reported", async () => {
  const { startTransaction, span } = await ttfbTransactions({
    reportOnlyInitialTtfb: false,
    measurements: 2,
  });

  expect(startTransaction).toHaveBeenCalledTimes(2);
  expect(span.end).toHaveBeenCalledTimes(2);
});

// DIVERGENCE: the next four tests cover upstream's `_start_transaction` /
// `_end_transaction` shims that pick between sentry-sdk 2.x (`start_transaction`,
// `finish`) and 3.x (`start_span`, `end`). The JS port takes the SDK namespace and
// always uses `startInactiveSpan()` + `end()`, so there is no version shim to test.
test.skip("test_start_transaction_uses_start_transaction_on_sentry_sdk_2", () => {});
test.skip("test_start_transaction_uses_an_inactive_root_span_on_sentry_sdk_3", () => {});
test.skip("test_end_transaction_finishes_a_sentry_sdk_2_transaction", () => {});
test.skip("test_end_transaction_ends_a_sentry_sdk_3_span", () => {});
