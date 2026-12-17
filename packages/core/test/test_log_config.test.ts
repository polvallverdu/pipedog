// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_log_config.py

/** Tests for how `PIPECAT_LOG_LLM_CONTEXT` is read, through the lines LLM services log. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { LLMService } from "../src/services/llm_service.ts";
import { InvalidEnvVarValueError } from "../src/utils/env.ts";
import { _resetLlmContextLogMode } from "../src/utils/log_config.ts";
import { LOG_LEVELS, logger } from "../src/utils/logger.ts";

const LLM_CONTEXT_LOG_ENV_VAR = "PIPECAT_LOG_LLM_CONTEXT";

const MESSAGES = [{ role: "user", content: "What's the weather?" }];

/** Python's `str(MESSAGES)`. */
const MESSAGES_STR = `[{'role': 'user', 'content': "What's the weather?"}]`;

/** Logs the line a service logs when it generates a response. */
class LoggingLLMService extends LLMService {
  generateResponse(): void {
    this._logLlmResponse(new LLMContext({ messages: structuredClone(MESSAGES) }));
  }
}

let savedEnv: string | undefined;

// Equivalent of the autouse `_reset` fixture (monkeypatch restores on teardown).
// The mode is read from the environment once per process, and nothing
// public forgets it, so each test clears the cached mode.
beforeEach(() => {
  savedEnv = process.env[LLM_CONTEXT_LOG_ENV_VAR];
  _resetLlmContextLogMode();
  delete process.env[LLM_CONTEXT_LOG_ENV_VAR];
});

afterEach(() => {
  _resetLlmContextLogMode();
  if (savedEnv === undefined) {
    delete process.env[LLM_CONTEXT_LOG_ENV_VAR];
  } else {
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = savedEnv;
  }
});

/** Whether a new service's response line includes the context. */
function _logsContext(): boolean {
  // loguru `logger.add(sink, level="DEBUG", format="{message}")`.
  let sink = "";
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.DEBUG) sink += `${record.message}\n`;
  });
  try {
    new LoggingLLMService().generateResponse();
  } finally {
    remove();
  }
  return sink.includes(MESSAGES_STR);
}

describe("test_log_config", () => {
  test("test_defaults_to_full", () => {
    expect(_logsContext()).toBe(true);
  });

  test.each(["", "   "])("test_empty_env_var_defaults_to_full[%p]", (raw) => {
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = raw;
    expect(_logsContext()).toBe(true);
  });

  test.each([
    [" Off ", false],
    ["FULL", true],
  ] as const)("test_reads_env_var[%p-%p]", (raw, full) => {
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = raw;
    expect(_logsContext()).toBe(full);
  });

  test("test_invalid_env_var_raises", () => {
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = "verbose";
    let error: unknown;
    try {
      new LoggingLLMService();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidEnvVarValueError);
    // `name` is taken by Error, so the variable's name is `envName`.
    expect((error as InvalidEnvVarValueError).envName).toBe(LLM_CONTEXT_LOG_ENV_VAR);
    expect((error as InvalidEnvVarValueError).value).toBe("verbose");
  });

  test("test_env_var_read_once", () => {
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = "off";
    expect(_logsContext()).toBe(false);
    process.env[LLM_CONTEXT_LOG_ENV_VAR] = "full";
    expect(_logsContext()).toBe(false);
  });
});
