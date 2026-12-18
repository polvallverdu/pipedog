// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_wait_reassurance_llm_extension.py

import { expect, test } from "bun:test";

import {
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMarkerResponseFrame,
  LLMMessagesAppendFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  UserWaitingFrame,
  UserWaitingTimeoutUpdateFrame,
} from "../src/frames/frames.ts";
import type { FrameDirection } from "../src/processors/frame_processor.ts";
import { LLMService, type LLMServiceOptions } from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { LLMTurnCompletionLLMExtension } from "../src/turns/user_stop/llm_turn_completion/llm_extension.ts";
import { USER_TURN_COMPLETE_MARKER } from "../src/turns/user_turn_completion.ts";
import {
  WAIT_REASSURANCE_PROMPT,
  WAIT_REASSURANCE_SILENT_MARK,
  WaitReassuranceLLMExtension,
  type WaitReassuranceLLMExtensionOptions,
} from "../src/turns/wait_reassurance/llm_extension.ts";

const INTERVAL = 7.0;
const MARK = WAIT_REASSURANCE_SILENT_MARK;

interface MockLLMServiceOptions extends LLMServiceOptions {
  systemInstruction?: string | null;
  extensions?: WaitReassuranceLLMExtension[];
}

/** Minimal LLM service that pushes every frame onward, as a concrete service does. */
class _MockLLMService extends LLMService {
  constructor(options: MockLLMServiceOptions = {}) {
    const { systemInstruction, extensions, ...rest } = options;
    const settings = new LLMSettings({
      model: "test-model",
      systemInstruction: systemInstruction ?? null,
      temperature: null,
      maxTokens: null,
      topP: null,
      topK: null,
      frequencyPenalty: null,
      presencePenalty: null,
      seed: null,
      filterIncompleteUserTurns: null,
      userTurnCompletionConfig: null,
      extensions: extensions ?? [],
    });
    super({ ...rest, settings });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }
}

function _service(options: WaitReassuranceLLMExtensionOptions = {}): _MockLLMService {
  return new _MockLLMService({
    extensions: [new WaitReassuranceLLMExtension({ intervalSecs: INTERVAL, ...options })],
  });
}

function _response(...texts: string[]): Frame[] {
  return [
    new LLMFullResponseStartFrame(),
    ...texts.map((t) => new LLMTextFrame({ text: t })),
    new LLMFullResponseEndFrame(),
  ];
}

function _texts(frames: Frame[]): string[] {
  return frames.filter((f) => f instanceof LLMTextFrame).map((f) => (f as LLMTextFrame).text);
}

function _prompts(frames: Frame[]): string[] {
  return frames
    .filter((f) => f instanceof LLMMessagesAppendFrame)
    .map((f) => (f as LLMMessagesAppendFrame).messages[0]!.content as string);
}

function _reports(frames: Frame[]): LLMMarkerResponseFrame[] {
  return frames.filter((f) => f instanceof LLMMarkerResponseFrame) as LLMMarkerResponseFrame[];
}

/** The service's settings as LLM settings. */
function _settings(service: LLMService): LLMSettings {
  return service.settings as LLMSettings;
}

/** Python's `str.format(quiet_secs=...)` for the default prompt. */
function _formatPrompt(quietSecs: number): string {
  return WAIT_REASSURANCE_PROMPT.replace("{quiet_secs}", String(quietSecs));
}

// ---------------------------------------------------------------------------
// What the LLM is told, and how the wait is configured
// ---------------------------------------------------------------------------

test("test_the_instruction_explains_the_prompt_and_the_mark", () => {
  const service = _service();

  const instruction = _settings(service).systemInstruction as string | null;
  expect(instruction).not.toBeNull();
  expect(instruction).toContain(MARK);
  expect(instruction).not.toContain("{mark}");
  // The instruction names the message by its opening.
  const opening = WAIT_REASSURANCE_PROMPT.split(",")[0]!;
  expect(instruction).toContain(`"${opening}`);
});

test("test_the_waiting_timeout_is_set_upstream_at_start", async () => {
  const [, up] = await runTest(_service(), { framesToSend: [] });

  const updates = up.filter((f) => f instanceof UserWaitingTimeoutUpdateFrame);
  expect(updates).toHaveLength(1);
  expect((updates[0] as UserWaitingTimeoutUpdateFrame).timeout).toBe(INTERVAL);
});

// ---------------------------------------------------------------------------
// When the model is asked
// ---------------------------------------------------------------------------

test("test_the_model_is_asked_when_the_user_has_waited", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: [new UserWaitingFrame({ quietSecs: 12.4 })],
  });

  const appends = down.filter((f) => f instanceof LLMMessagesAppendFrame);
  expect(appends).toHaveLength(1);
  const append = appends[0] as LLMMessagesAppendFrame;
  expect(append.runLlm).toBe(true);
  const message = append.messages[0] as { role: string; content: string };
  expect(message.role).toBe("developer");
  expect(message.content).toBe(_formatPrompt(12));
});

test("test_the_instruction_prompt_and_mark_are_the_apps", async () => {
  const service = _service({
    instruction: "Say {mark} to pass.",
    prompt: "Quiet for {quiet_secs}s; say {mark} to pass.",
    silentMark: "PASS",
  });
  expect(_settings(service).systemInstruction).toBe("Say PASS to pass.");

  const [down] = await runTest(service, {
    framesToSend: [new UserWaitingFrame({ quietSecs: 3 }), ..._response("PASS")],
  });

  expect(_prompts(down)).toEqual(["Quiet for 3s; say PASS to pass."]);
  expect(_texts(down)).toEqual([]);
  const reports = _reports(down);
  expect(reports).toHaveLength(1);
  expect(reports[0]!.marker).toBe("PASS");
});

// ---------------------------------------------------------------------------
// Reading the reply for the mark
// ---------------------------------------------------------------------------

test("test_a_reply_opening_with_the_mark_is_dropped_whole_and_reported_both_ways", async () => {
  const [down, up] = await runTest(_service(), {
    framesToSend: _response(" ", MARK, " and more"),
  });

  expect(_texts(down)).toEqual([]);
  const reports = _reports(down);
  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(report.marker).toBe(MARK);
  expect(report.kind).toBe("silent");
  expect(report.raw).toBe(` ${MARK}`);
  expect(report.markers).toEqual([MARK]);
  // The user aggregator, upstream, starts its timer over on the same report.
  const upstreamReports = _reports(up);
  expect(upstreamReports).toHaveLength(1);
  expect(upstreamReports[0]!.kind).toBe("silent");
  expect(upstreamReports[0]!.broadcastSiblingId).toBe(report.id);
});

test("test_any_other_reply_goes_out_as_written", async () => {
  const [down] = await runTest(_service(), { framesToSend: _response("Still ", "on it.") });

  expect(_texts(down)).toEqual(["Still ", "on it."]);
  expect(_reports(down)).toEqual([]);
});

test("test_held_whitespace_goes_out_with_the_text_that_decided_it", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: _response(" ", "\n", "Nearly there."),
  });

  expect(_texts(down)).toEqual([" \nNearly there."]);
});

test("test_a_silent_reply_does_not_shadow_the_next", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: [..._response(MARK), ..._response("Hello.")],
  });

  expect(_texts(down)).toEqual(["Hello."]);
  expect(_reports(down)).toHaveLength(1);
});

test("test_an_interruption_forgets_a_held_opening", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: [
      new LLMFullResponseStartFrame(),
      new LLMTextFrame({ text: " " }),
      new InterruptionFrame(),
      ..._response("Hello."),
    ],
  });

  expect(_texts(down)).toEqual(["Hello."]);
});

/** With turn completion on, its marker is stripped first, so the mark after it still reads. */
test("test_a_turn_marker_before_the_mark_is_read_as_silent_too", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
      }),
      ..._response(`${USER_TURN_COMPLETE_MARKER} ${MARK}`),
    ],
  });

  expect(_texts(down)).toEqual([]);
  expect(_reports(down).map((r) => r.kind)).toEqual(["silent", "complete"]);
});

/** A reply without a turn marker, interrupted while turn completion still holds its text. */
function _interruptedWhileTurnCompletionHolds(text: string): Frame[] {
  return [
    new LLMUpdateSettingsFrame({
      delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
    }),
    new LLMFullResponseStartFrame(),
    new LLMTextFrame({ text }),
    // The interruption is a system frame: without the pause it would
    // reach the service ahead of the text.
    new SleepFrame({ sleep: 0.05 }),
    new InterruptionFrame(),
  ];
}

/** Turn completion sits closer to the service, so the text it pushes passes this extension. */
test("test_a_mark_turn_completion_lets_go_of_on_an_interruption_is_read_as_silent", async () => {
  const [down, up] = await runTest(_service(), {
    framesToSend: _interruptedWhileTurnCompletionHolds(MARK),
  });

  expect(_texts(down)).toEqual([]);
  expect(_reports(down).map((r) => r.kind)).toEqual(["silent"]);
  expect(_reports(up).map((r) => r.kind)).toEqual(["silent"]);
});

test("test_other_text_turn_completion_lets_go_of_on_an_interruption_goes_out_as_written", async () => {
  const [down, up] = await runTest(_service(), {
    framesToSend: _interruptedWhileTurnCompletionHolds("Hello there"),
  });

  expect(_texts(down)).toEqual(["Hello there"]);
  expect(_reports(down)).toEqual([]);
  expect(_reports(up)).toEqual([]);
});

test("test_a_bare_mark_under_turn_completion_is_read_as_silent_when_the_reply_ends", async () => {
  const [down] = await runTest(_service(), {
    framesToSend: [
      new LLMUpdateSettingsFrame({
        delta: new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension()] }),
      }),
      ..._response(MARK),
    ],
  });

  expect(_texts(down)).toEqual([]);
  // Turn completion reports first: its "no marker" report and the held text come
  // out together at the end of the reply, and the mark is read from the text.
  expect(_reports(down).map((r) => r.kind)).toEqual([null, "silent"]);
});
