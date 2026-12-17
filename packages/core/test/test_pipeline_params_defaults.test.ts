// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_pipeline_params_defaults.py

/** Tests for PipelineParams defaults. */

import { describe, expect, test } from "bun:test";
import { PipelineParams } from "../src/pipeline/worker.ts";

describe("TestMetricsDefault", () => {
  test("test_metrics_and_usage_metrics_on_by_default", () => {
    const params = new PipelineParams();
    expect(params.enableMetrics).toBe(true);
    expect(params.enableUsageMetrics).toBe(true);
  });
});
