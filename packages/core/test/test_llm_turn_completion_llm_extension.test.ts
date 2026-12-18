// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_llm_turn_completion_llm_extension.py

import { describe, expect, test } from "bun:test";

import {
  type Frame,
  FunctionCallsStartedFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMarkerFrame,
  LLMMarkerResponseFrame,
  LLMTextFrame,
  LLMUpdateSettingsFrame,
  UserTurnCompletionFrame,
  UserTurnInferenceCompletedFrame,
} from "../src/frames/frames.ts";
import { LLMContext } from "../src/processors/aggregators/llm_context.ts";
import { FrameDirection } from "../src/processors/frame_processor.ts";
import { LLMService, type LLMServiceOptions } from "../src/services/llm_service.ts";
import { LLMSettings } from "../src/services/settings.ts";
import { LLMTurnCompletionLLMExtension } from "../src/turns/user_stop/llm_turn_completion/llm_extension.ts";
import {
  USER_TURN_COMPLETE_MARKER,
  USER_TURN_COMPLETION_INSTRUCTIONS,
  USER_TURN_INCOMPLETE_LONG_MARKER,
  USER_TURN_INCOMPLETE_SHORT_MARKER,
  UserTurnCompletionConfig,
} from "../src/turns/user_turn_completion.ts";

/**
 * Runs the extension the way its service does, recording what goes out.
 *
 * `pushed` holds every frame in order, with its direction: what the
 * extension lets through or adds in `filterPushFrame`, and what it pushes or
 * broadcasts itself.
 */
class _Reader {
  extension: LLMTurnCompletionLLMExtension;
  pushed: [Frame, FrameDirection][] = [];

  constructor(config: UserTurnCompletionConfig | null = null) {
    this.extension = new LLMTurnCompletionLLMExtension({ config });
    this.extension.addEventHandler(
      "on_push_frame",
      async (_: unknown, frame: Frame, direction: FrameDirection = FrameDirection.DOWNSTREAM) => {
        this.pushed.push([frame, direction]);
      },
    );
    this.extension.addEventHandler(
      "on_broadcast_frame",
      async (_: unknown, frameCls: new (options?: unknown) => Frame, options?: unknown) => {
        this.pushed.push([new frameCls(options), FrameDirection.DOWNSTREAM]);
        this.pushed.push([new frameCls(options), FrameDirection.UPSTREAM]);
      },
    );
  }

  /** Push a frame as the service would, through the extension's filter. */
  async push(frame: Frame): Promise<void> {
    for (const filtered of await this.extension.filterPushFrame(frame, FrameDirection.DOWNSTREAM)) {
      this.pushed.push([filtered, FrameDirection.DOWNSTREAM]);
    }
  }

  async text(text: string): Promise<void> {
    await this.push(new LLMTextFrame({ text }));
  }

  async process(frame: Frame): Promise<void> {
    await this.extension.processFrame(frame, FrameDirection.DOWNSTREAM);
  }

  get frames(): Frame[] {
    return this.pushed.map(([frame]) => frame);
  }

  of<T extends Frame>(frameCls: abstract new (...args: never[]) => T): T[] {
    return this.frames.filter((frame) => frame instanceof frameCls) as T[];
  }
}

describe("TestLLMTurnCompletionLLMExtension", () => {
  // Tests for reading the marker from the model's text.

  test("test_complete_marker_pushes_text", async () => {
    // Test that ● marker is detected and text after it is pushed normally.
    const reader = new _Reader();

    // Simulate LLM generating: "● Hello there!"
    await reader.text(`${USER_TURN_COMPLETE_MARKER} Hello there!`);

    // The marker rides as LLMMarkerFrame(append_to_context_immediately=False);
    // only the spoken text is pushed as an LLMTextFrame.
    const textFrames = reader.of(LLMTextFrame);
    expect(textFrames.length).toEqual(1);
    expect(textFrames[0]!.text).toEqual("Hello there!");
    expect(textFrames[0]!.skipTts).toBeFalsy();

    const markerFrames = reader.of(LLMMarkerFrame);
    expect(markerFrames.length).toEqual(1);
    expect(markerFrames[0]!.marker).toEqual(USER_TURN_COMPLETE_MARKER);
    expect(markerFrames[0]!.appendToContextImmediately).toBe(false);

    // UserTurnInferenceCompletedFrame broadcast in both directions.
    expect(reader.of(UserTurnInferenceCompletedFrame).length).toEqual(2);
  });

  test("test_incomplete_short_marker_suppresses_text", async () => {
    // Test that ◐ marker suppresses text and is emitted as a stand-alone marker frame.
    const reader = new _Reader();

    await reader.text(USER_TURN_INCOMPLETE_SHORT_MARKER);

    // No LLMTextFrame: response is suppressed.
    expect(reader.of(LLMTextFrame)).toEqual([]);

    const markerFrames = reader.of(LLMMarkerFrame);
    expect(markerFrames.length).toEqual(1);
    expect(markerFrames[0]!.marker).toEqual(USER_TURN_INCOMPLETE_SHORT_MARKER);
    expect(markerFrames[0]!.appendToContextImmediately).toBe(true);

    // Incomplete markers do not emit UserTurnInferenceCompletedFrame.
    expect(reader.of(UserTurnInferenceCompletedFrame)).toEqual([]);
  });

  test("test_incomplete_long_marker_suppresses_text", async () => {
    // Test that ○ marker suppresses text and is emitted as a stand-alone marker frame.
    const reader = new _Reader();

    await reader.text(USER_TURN_INCOMPLETE_LONG_MARKER);

    expect(reader.of(LLMTextFrame)).toEqual([]);

    const markerFrames = reader.of(LLMMarkerFrame);
    expect(markerFrames.length).toEqual(1);
    expect(markerFrames[0]!.marker).toEqual(USER_TURN_INCOMPLETE_LONG_MARKER);
    expect(markerFrames[0]!.appendToContextImmediately).toBe(true);

    expect(reader.of(UserTurnInferenceCompletedFrame)).toEqual([]);
  });

  test("test_text_buffered_until_marker_found", async () => {
    // Test that text is buffered until a marker is detected.
    const reader = new _Reader();

    // Simulate token-by-token streaming without marker
    await reader.text("Hello");
    await reader.text(" there");

    // No frames should be pushed yet (buffering)
    expect(reader.frames).toEqual([]);

    // Now send the complete marker
    await reader.text(` ${USER_TURN_COMPLETE_MARKER} How are you?`);

    // One LLMTextFrame for the spoken portion; one LLMMarkerFrame for
    // the marker.
    expect(reader.of(LLMTextFrame).length).toEqual(1);
    expect(reader.of(LLMMarkerFrame).length).toEqual(1);
  });

  test("test_turn_state_reset_after_llm_full_response_end_frame", async () => {
    // Test that the turn marker is reset when LLMFullResponseEndFrame is pushed.
    const reader = new _Reader();

    // A complete marker lets the rest of the response stream straight through.
    await reader.text(`${USER_TURN_COMPLETE_MARKER} Hello!`);
    await reader.text(" Bye.");
    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello!", " Bye."]);

    await reader.push(new LLMFullResponseEndFrame());

    // The next responses have no marker, so their text is held back, and
    // each one's own text goes out when it ends.
    await reader.text("Next");
    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello!", " Bye."]);
    await reader.push(new LLMFullResponseEndFrame());
    await reader.text("Last");
    await reader.push(new LLMFullResponseEndFrame());
    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello!", " Bye.", "Next", "Last"]);
  });

  test("test_response_end_reports_the_raw_text_and_marker", async () => {
    // When the response ends, the extension reports what the LLM wrote and the marker it read.
    const reader = new _Reader();
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text("Well, ");
    await reader.text(`${USER_TURN_INCOMPLETE_SHORT_MARKER} go on`);
    await reader.text(" please");
    await reader.push(new LLMFullResponseEndFrame());

    const reports = reader.of(LLMMarkerResponseFrame);
    expect(reports.length).toEqual(1);
    const report = reports[0]!;
    // Everything the LLM produced, including what the extension held back.
    expect(report.raw).toEqual(`Well, ${USER_TURN_INCOMPLETE_SHORT_MARKER} go on please`);
    expect([report.marker, report.kind]).toEqual([USER_TURN_INCOMPLETE_SHORT_MARKER, "short"]);
    expect(report.markers).toEqual([
      USER_TURN_COMPLETE_MARKER,
      USER_TURN_INCOMPLETE_SHORT_MARKER,
      USER_TURN_INCOMPLETE_LONG_MARKER,
    ]);
    // The report precedes the end-of-response frame.
    const frames = reader.frames;
    expect(frames.indexOf(report)).toBeLessThan(
      frames.findIndex((f) => f instanceof LLMFullResponseEndFrame),
    );
  });

  test("test_a_response_without_a_marker_is_reported_as_such", async () => {
    const reader = new _Reader();
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text("Hello there");
    await reader.push(new LLMFullResponseEndFrame());

    const reports = reader.of(LLMMarkerResponseFrame);
    expect(reports.length).toEqual(1);
    const report = reports[0]!;
    expect([report.raw, report.marker, report.kind]).toEqual(["Hello there", null, null]);
  });

  test("test_a_response_the_extension_never_saw_is_not_reported", async () => {
    const reader = new _Reader();
    await reader.push(new LLMFullResponseStartFrame());
    await reader.push(new LLMFullResponseEndFrame());
    expect(reader.of(LLMMarkerResponseFrame)).toEqual([]);
  });

  test("test_text_after_a_complete_marker_streams_straight_through", async () => {
    const reader = new _Reader();

    await reader.text(`${USER_TURN_COMPLETE_MARKER} Hello`);
    await reader.text(" there!");

    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello", " there!"]);
  });

  test("test_unmarked_text_is_pushed_when_the_response_ends", async () => {
    // Text the model wrote without a marker is not lost: it goes out at the end.
    const reader = new _Reader();
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text("Hello there");
    expect(reader.of(LLMTextFrame)).toEqual([]);

    await reader.push(new LLMFullResponseEndFrame());

    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello there"]);
  });
});

interface MockLLMServiceOptions extends LLMServiceOptions {
  systemInstruction?: string | null;
}

/** Minimal LLM service for testing system_instruction composition. */
class MockLLMService extends LLMService {
  constructor(options: MockLLMServiceOptions = {}) {
    const { systemInstruction, ...rest } = options;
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
    });
    super({ ...rest, settings });
  }
}

/** The service's settings as LLM settings. */
function _settings(service: LLMService): LLMSettings {
  return service.settings as LLMSettings;
}

async function _updateSettings(service: LLMService, delta: LLMSettings): Promise<void> {
  await service.processFrame(new LLMUpdateSettingsFrame({ delta }), FrameDirection.DOWNSTREAM);
}

/** Install the extension the way the stop strategy does: over a settings update. */
async function _enableTurnCompletion(
  service: LLMService,
  config: UserTurnCompletionConfig | null = null,
): Promise<LLMTurnCompletionLLMExtension> {
  await _updateSettings(
    service,
    new LLMSettings({ extensions: [() => new LLMTurnCompletionLLMExtension({ config })] }),
  );
  const extension = service.getExtension(LLMTurnCompletionLLMExtension);
  expect(extension).toBeTruthy();
  return extension!;
}

describe("TestSystemInstructionComposition", () => {
  // Tests for turn completion system_instruction composition in LLMService.

  test("test_enable_turn_completion_sets_system_instruction", async () => {
    // Enabling turn completion should set system_instruction to completion instructions.
    const service = new MockLLMService();
    expect(_settings(service).systemInstruction).toBeNull();

    await _enableTurnCompletion(service);

    expect(_settings(service).systemInstruction).toEqual(USER_TURN_COMPLETION_INSTRUCTIONS);
  });

  test("test_enable_turn_completion_appends_to_existing_system_instruction", async () => {
    // Enabling turn completion should append instructions to existing system_instruction.
    const service = new MockLLMService({ systemInstruction: "You are a helpful assistant." });

    await _enableTurnCompletion(service);

    const expected = `You are a helpful assistant.\n\n${USER_TURN_COMPLETION_INSTRUCTIONS}`;
    expect(_settings(service).systemInstruction).toEqual(expected);
  });

  test("test_update_system_instruction_while_turn_completion_active", async () => {
    // Changing system_instruction while turn completion is active should recompose.
    const service = new MockLLMService({ systemInstruction: "Original prompt." });

    await _enableTurnCompletion(service);
    let expected = `Original prompt.\n\n${USER_TURN_COMPLETION_INSTRUCTIONS}`;
    expect(_settings(service).systemInstruction).toEqual(expected);

    // Now update system_instruction
    await _updateSettings(service, new LLMSettings({ systemInstruction: "New prompt." }));
    expected = `New prompt.\n\n${USER_TURN_COMPLETION_INSTRUCTIONS}`;
    expect(_settings(service).systemInstruction).toEqual(expected);
  });

  test("test_custom_instructions_compose_in_place_of_the_default", async () => {
    const service = new MockLLMService({ systemInstruction: "Base prompt." });

    await _enableTurnCompletion(
      service,
      new UserTurnCompletionConfig({ instructions: "Custom turn instructions." }),
    );

    expect(_settings(service).systemInstruction).toEqual(
      "Base prompt.\n\nCustom turn instructions.",
    );
  });

  test("test_simultaneous_enable_and_system_instruction_change", async () => {
    // Enabling turn completion and changing system_instruction in the same delta
    // should use the new system_instruction as the base.
    const service = new MockLLMService({ systemInstruction: "Original prompt." });

    // Python passes the class itself, a callable that builds the extension.
    await _updateSettings(
      service,
      new LLMSettings({
        extensions: [() => new LLMTurnCompletionLLMExtension()],
        systemInstruction: "New prompt.",
      }),
    );

    const expected = `New prompt.\n\n${USER_TURN_COMPLETION_INSTRUCTIONS}`;
    expect(_settings(service).systemInstruction).toEqual(expected);
  });
});

describe("TestDeprecatedTurnCompletionSettings", () => {
  // The deprecated settings fields still switch the extension on and off, with a warning.
  // Deprecated upstream APIs are not ported (docs/CONVENTIONS.md).

  test.skip("test_the_flag_attaches_and_detaches_the_extension", () => {
    // Deprecated: `LLMSettings.filter_incomplete_user_turns` (since 1.7.0) is not ported.
  });

  test.skip("test_disable_turn_completion_restores_none", () => {
    // Deprecated: `LLMSettings.filter_incomplete_user_turns` (since 1.7.0) is not ported.
  });

  test.skip("test_the_config_field_reconfigures_the_extension", () => {
    // Deprecated: `LLMSettings.user_turn_completion_config` (since 1.7.0) is not ported.
  });
});

describe("TestConfigurableMarkers", () => {
  // Markers are configurable, and the prompts follow whatever is configured.

  test("test_default_markers_are_the_fill_gradient", () => {
    // Full is a finished turn, half is cut off mid-thought, empty is not started.
    expect(USER_TURN_COMPLETE_MARKER).toEqual("●");
    expect(USER_TURN_INCOMPLETE_SHORT_MARKER).toEqual("◐");
    expect(USER_TURN_INCOMPLETE_LONG_MARKER).toEqual("○");
  });

  test("test_prompts_follow_configured_markers", () => {
    // Custom markers reach the instructions and both re-prompts.
    const config = new UserTurnCompletionConfig({
      completeMarker: "Y",
      incompleteShortMarker: "N",
      incompleteLongMarker: "W",
    });

    for (const prompt of [config.completionInstructions, config.shortPrompt, config.longPrompt]) {
      for (const dflt of [
        USER_TURN_COMPLETE_MARKER,
        USER_TURN_INCOMPLETE_SHORT_MARKER,
        USER_TURN_INCOMPLETE_LONG_MARKER,
      ]) {
        expect(prompt).not.toContain(dflt);
      }
    }

    expect(config.completionInstructions).toContain("Write Y, a space, then your full reply");
    expect(config.completionInstructions).toContain("Respond with only N");
    expect(config.completionInstructions).toContain("Respond with only W");
    expect(config.shortPrompt).toContain("respond with Y");
    expect(config.longPrompt).toContain("respond with Y");
  });

  test("test_custom_instructions_still_win", () => {
    // An explicit instructions string overrides the rendered default.
    const config = new UserTurnCompletionConfig({ instructions: "do it my way" });
    expect(config.completionInstructions).toEqual("do it my way");
  });

  test("test_parser_detects_configured_markers", async () => {
    // The detector matches the configured markers, not the defaults.
    const reader = new _Reader(
      new UserTurnCompletionConfig({
        completeMarker: "Y",
        incompleteShortMarker: "N",
        incompleteLongMarker: "W",
      }),
    );

    await reader.text("Y Hello there!");

    expect(reader.of(LLMTextFrame).map((f) => f.text)).toEqual(["Hello there!"]);
    expect(reader.of(LLMMarkerFrame).map((f) => f.marker)).toEqual(["Y"]);
  });
});

describe("TestUserTurnCompletionReports", () => {
  // The turn-completion judgment pushed upstream as UserTurnCompletionFrame.

  function _reports(reader: _Reader): UserTurnCompletionFrame[] {
    return reader.of(UserTurnCompletionFrame);
  }

  test("test_each_marker_is_reported_upstream", async () => {
    for (const [marker, kind] of [
      [USER_TURN_COMPLETE_MARKER, "complete"],
      [USER_TURN_INCOMPLETE_SHORT_MARKER, "short"],
      [USER_TURN_INCOMPLETE_LONG_MARKER, "long"],
    ] as const) {
      // subTest(kind=kind)
      const reader = new _Reader();

      await reader.text(`${marker} Hello`);

      const reports = reader.pushed.filter(([f]) => f instanceof UserTurnCompletionFrame) as [
        UserTurnCompletionFrame,
        FrameDirection,
      ][];
      expect(reports.length).toEqual(1);
      const [report, direction] = reports[0]!;
      expect([report.kind, report.marker]).toEqual([kind, marker]);
      expect(direction).toEqual(FrameDirection.UPSTREAM);
    }
  });

  test("test_reports_carry_the_context_frame_id", async () => {
    const reader = new _Reader();
    const contextFrame = new LLMContextFrame({ context: new LLMContext() });
    await reader.process(contextFrame);

    await reader.text(`${USER_TURN_COMPLETE_MARKER} Hello`);

    const reports = _reports(reader);
    expect(reports.length).toEqual(1);
    expect(reports[0]!.contextFrameId).toEqual(contextFrame.id);
  });

  test("test_a_tool_call_is_reported_as_complete", async () => {
    const reader = new _Reader();
    await reader.push(new FunctionCallsStartedFrame({ functionCalls: [] }));

    const reports = _reports(reader);
    expect(reports.length).toEqual(1);
    expect([reports[0]!.kind, reports[0]!.marker]).toEqual(["complete", null]);
    expect(reader.of(UserTurnInferenceCompletedFrame).length).toEqual(2);
  });

  test("test_a_response_without_a_marker_is_reported_with_no_kind", async () => {
    const reader = new _Reader();
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text("Hello there");
    await reader.push(new LLMFullResponseEndFrame());

    const reports = _reports(reader);
    expect(reports.length).toEqual(1);
    expect([reports[0]!.kind, reports[0]!.marker]).toEqual([null, null]);
  });

  test("test_each_inference_is_reported_once", async () => {
    const reader = new _Reader();
    await reader.process(new LLMContextFrame({ context: new LLMContext() }));
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text(`${USER_TURN_COMPLETE_MARKER} Let me check`);
    await reader.push(new FunctionCallsStartedFrame({ functionCalls: [] }));
    await reader.push(new LLMFullResponseEndFrame());

    // The next inference is reported afresh.
    await reader.process(new LLMContextFrame({ context: new LLMContext() }));
    await reader.push(new LLMFullResponseStartFrame());
    await reader.text(USER_TURN_INCOMPLETE_SHORT_MARKER);
    await reader.push(new LLMFullResponseEndFrame());

    expect(_reports(reader).map((r) => r.kind)).toEqual(["complete", "short"]);
  });
});
