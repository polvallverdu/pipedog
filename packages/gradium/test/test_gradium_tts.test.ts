// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gradium_tts.py

/**
 * GradiumTTSService: the setup message selects the configured model.
 *
 * Porting notes:
 * - The `warnings` fixture (loguru `logger.add(..., level="WARNING")`) becomes
 *   a helper over `logger.addSink`.
 * - Protected members (`_buildSetupMsg`, `_updateSettings`) are reached through
 *   a cast, as Python has no access control.
 */

import { expect, test } from "bun:test";
import { logger } from "@pipedog/core/utils/logger";
import { GradiumTTSService } from "../src/tts.ts";

type Internals = {
  _buildSetupMsg(contextId: string): Record<string, unknown>;
  _updateSettings(delta: unknown): Promise<unknown>;
};

const internals = (service: GradiumTTSService): Internals => service as unknown as Internals;

/** The warning messages logged while `fn` runs. */
async function withWarnings(fn: (warnings: string[]) => Promise<void>): Promise<void> {
  const records: string[] = [];
  const remove = logger.addSink((record) => {
    if (record.level === "WARNING" || record.level === "ERROR" || record.level === "CRITICAL") {
      records.push(record.message);
    }
  });
  try {
    await fn(records);
  } finally {
    remove();
  }
}

test("test_setup_message_selects_the_default_model", () => {
  const service = new GradiumTTSService({ apiKey: "test-key" });

  expect(internals(service)._buildSetupMsg("ctx").model_name).toBe("default");
});

test("test_setup_message_selects_the_configured_model", () => {
  const service = new GradiumTTSService({
    apiKey: "test-key",
    settings: new GradiumTTSService.Settings({ model: "gradium-tts-beta-202611" }),
  });

  expect(internals(service)._buildSetupMsg("ctx").model_name).toBe("gradium-tts-beta-202611");
});

test("test_a_model_update_applies_to_the_next_context", async () => {
  await withWarnings(async (warnings) => {
    const service = new GradiumTTSService({ apiKey: "test-key" });

    await internals(service)._updateSettings(
      new GradiumTTSService.Settings({ model: "gradium-tts-beta-202611" }),
    );

    expect(internals(service)._buildSetupMsg("ctx").model_name).toBe("gradium-tts-beta-202611");
    expect(warnings.some((w) => w.includes("not currently supported"))).toBe(false);
  });
});
