// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rtvi_observer_config.py

/** Tests for dynamic RTVIObserver reconfiguration via RTVIConfigureObserverFrame. */

import { describe, expect, mock, test } from "bun:test";
import type { Frame } from "../src/frames/frames.ts";
import {
  FunctionCallResultFrame,
  LLMMarkerFrame,
  LLMMarkerResponseFrame,
  VADUserStartedSpeakingFrame,
} from "../src/frames/frames.ts";
import { FramePushed } from "../src/observers/base_observer.ts";
import { FrameDirection, FrameProcessor } from "../src/processors/frame_processor.ts";
import { RTVIConfigureObserverFrame } from "../src/processors/frameworks/rtvi/frames.ts";
import {
  RTVIFunctionCallReportLevel,
  RTVIObserver,
  RTVIObserverParams,
} from "../src/processors/frameworks/rtvi/observer.ts";

/** An RTVIObserver that records the messages it sends. */
class _RecordingObserver extends RTVIObserver {
  sent: any[] = [];

  constructor(options: { params?: RTVIObserverParams } = {}) {
    super(null, options);
  }

  override async sendRtviMessage(model: unknown, _excludeNone = true): Promise<void> {
    this.sent.push(model);
  }

  /** Show the observer a frame pushed in the pipeline. */
  async push(frame: Frame): Promise<void> {
    const source = new FrameProcessor();
    await this.onPushFrame(
      new FramePushed({
        source,
        destination: source,
        frame,
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
      }),
    );
  }

  /** The function name and result a finished get_weather call is reported with. */
  async reportedCall(): Promise<[string | null, unknown]> {
    this.sent.length = 0;
    await this.push(
      new FunctionCallResultFrame({
        functionName: "get_weather",
        toolCallId: "call_1",
        arguments: {},
        result: "62",
      }),
    );
    expect(this.sent.length).toBe(1);
    const message = this.sent[0];
    return [message.data.functionName, message.data.result];
  }

  /** The types of the messages the observer sends for a frame. */
  async sentTypes(frame: Frame): Promise<string[]> {
    this.sent.length = 0;
    await this.push(frame);
    return this.sent.map((m) => m.type);
  }
}

describe("TestRTVIConfigureObserver", () => {
  test("test_raises_report_level_at_runtime", async () => {
    // Agents default to the secure NONE; a config frame elevates it live.
    const observer = new _RecordingObserver({ params: new RTVIObserverParams() });
    expect(await observer.reportedCall()).toEqual([null, null]);
    await observer.push(
      new RTVIConfigureObserverFrame({
        functionCallReportLevel: { "*": RTVIFunctionCallReportLevel.FULL },
      }),
    );
    expect(await observer.reportedCall()).toEqual(["get_weather", "62"]);
  });

  test("test_none_field_leaves_config_unchanged", async () => {
    const observer = new _RecordingObserver({
      params: new RTVIObserverParams({
        functionCallReportLevel: { "*": RTVIFunctionCallReportLevel.NAME },
      }),
    });
    await observer.push(new RTVIConfigureObserverFrame({ functionCallReportLevel: null }));
    expect(await observer.reportedCall()).toEqual(["get_weather", null]);
  });

  test("test_enables_vad_user_speaking_at_runtime", async () => {
    // Off by default; a config frame enables raw VAD speaking events live.
    const observer = new _RecordingObserver({ params: new RTVIObserverParams() });
    expect(await observer.sentTypes(new VADUserStartedSpeakingFrame())).toEqual([]);
    await observer.push(new RTVIConfigureObserverFrame({ vadUserSpeakingEnabled: true }));
    expect(await observer.sentTypes(new VADUserStartedSpeakingFrame())).toEqual([
      "vad-user-started-speaking",
    ]);
    // A None field leaves it unchanged.
    await observer.push(new RTVIConfigureObserverFrame({ vadUserSpeakingEnabled: null }));
    expect(await observer.sentTypes(new VADUserStartedSpeakingFrame())).toEqual([
      "vad-user-started-speaking",
    ]);
  });

  test("test_enables_llm_markers_at_runtime", async () => {
    // Off by default; a config frame enables the LLM's sideband markers live.
    const observer = new _RecordingObserver({ params: new RTVIObserverParams() });
    const marker = new LLMMarkerResponseFrame({ raw: "● Hi", marker: "●" });
    expect(await observer.sentTypes(marker)).toEqual([]);
    await observer.push(new RTVIConfigureObserverFrame({ botLlmMarkerEnabled: true }));
    expect(await observer.sentTypes(marker)).toEqual(["bot-llm-marker"]);
    await observer.push(new RTVIConfigureObserverFrame({ botLlmMarkerEnabled: null }));
    expect(await observer.sentTypes(marker)).toEqual(["bot-llm-marker"]);
  });

  test("test_config_leaves_the_callers_params_alone", async () => {
    // Sessions sharing one params object each get their own settings.
    const params = new RTVIObserverParams();
    const observer = new _RecordingObserver({ params });
    await observer.push(
      new RTVIConfigureObserverFrame({ vadUserSpeakingEnabled: true, botLlmMarkerEnabled: true }),
    );
    expect(await observer.sentTypes(new VADUserStartedSpeakingFrame())).toEqual([
      "vad-user-started-speaking",
    ]);
    expect(params.vadUserSpeakingEnabled).toBe(false);
    expect(params.botLlmMarkerEnabled).toBe(false);
    const other = new _RecordingObserver({ params });
    expect(await other.sentTypes(new VADUserStartedSpeakingFrame())).toEqual([]);
  });
});

describe("TestRTVIObserverLLMMarkers", () => {
  async function _push(observer: RTVIObserver, frame: Frame): Promise<any[]> {
    const sent: any[] = [];
    observer.sendRtviMessage = mock(async (m: unknown) => {
      sent.push(m);
    });
    const source = new FrameProcessor();
    await observer.onPushFrame(
      new FramePushed({
        source,
        destination: source,
        frame,
        direction: FrameDirection.DOWNSTREAM,
        timestamp: 0,
      }),
    );
    return sent;
  }

  test("test_markers_are_not_sent_by_default", async () => {
    const observer = new RTVIObserver(null, { params: new RTVIObserverParams() });
    const sent = await _push(observer, new LLMMarkerResponseFrame({ raw: "● Hi", marker: "●" }));
    expect(sent).toEqual([]);
  });

  test("test_marker_is_sent_when_enabled", async () => {
    const observer = new RTVIObserver(null, {
      params: new RTVIObserverParams({ botLlmMarkerEnabled: true }),
    });
    const frame = new LLMMarkerResponseFrame({
      raw: "● Hi there",
      marker: "●",
      kind: "complete",
      markers: ["●", "◐", "○"],
    });
    const sent = await _push(observer, frame);
    expect(sent.length).toEqual(1);
    expect(sent[0].type).toEqual("bot-llm-marker");
    expect(sent[0].data.text).toEqual("●");
    expect(sent[0].data.kind).toEqual("complete");
    expect(sent[0].data.raw).toEqual("● Hi there");
    expect(sent[0].data.markers).toEqual(["●", "◐", "○"]);
  });

  test("test_a_response_without_a_marker_is_reported_too", async () => {
    const observer = new RTVIObserver(null, {
      params: new RTVIObserverParams({ botLlmMarkerEnabled: true }),
    });
    const sent = await _push(observer, new LLMMarkerResponseFrame({ raw: "Hi there" }));
    expect([sent[0].data.text, sent[0].data.kind]).toEqual(["", null]);
  });

  test("test_the_marker_frame_itself_is_not_sent", async () => {
    // The context aggregator's marker frame is not the report; the report
    // comes once per response, when it ends.
    const observer = new RTVIObserver(null, {
      params: new RTVIObserverParams({ botLlmMarkerEnabled: true }),
    });
    const sent = await _push(observer, new LLMMarkerFrame({ marker: "●" }));
    expect(sent).toEqual([]);
  });
});
