// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_stt.py

/** Tests for the Azure STT service init parameters and recognized handler. */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { InputAudioRawFrame, TranscriptionFrame } from "@pipedog/core/frames/frames";
import { BaseObserver, type FramePushed } from "@pipedog/core/observers/base_observer";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { buildTextMessage, parseSpeechMessage } from "../src/speech_protocol.ts";
import {
  type AzureProfanity,
  AzureSpeechConfig,
  AzureSTTService,
  ProfanityOption,
  PropertyId,
} from "../src/stt.ts";

afterEach(() => {
  mock.restore();
});

/**
 * The `profanity` setting surfaces `AzureSpeechConfig.setProfanity` as a
 * runtime-updatable `AzureSTTSettings` field.
 */
describe("TestAzureSTTProfanitySetting", () => {
  function _setProfanityCalls(profanity: AzureProfanity): unknown[][] {
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProfanity");
    new AzureSTTService({
      apiKey: "fake",
      region: "eastus",
      settings: new AzureSTTService.Settings({ profanity }),
    });
    return mockSet.mock.calls as unknown[][];
  }

  test("test_profanity_omitted_is_no_op", () => {
    // Omitted keeps the Azure default (Masked).
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProfanity");
    const service = new AzureSTTService({ apiKey: "fake", region: "eastus" });
    expect(mockSet).not.toHaveBeenCalled();
    expect(service.settings.profanity).toBeNull();
  });

  test("test_profanity_raw_accepted", () => {
    expect(_setProfanityCalls("raw")).toEqual([[ProfanityOption.Raw]]);
  });

  test("test_profanity_masked_accepted", () => {
    expect(_setProfanityCalls("masked")).toEqual([[ProfanityOption.Masked]]);
  });

  test("test_profanity_removed_accepted", () => {
    expect(_setProfanityCalls("removed")).toEqual([[ProfanityOption.Removed]]);
  });

  test("test_profanity_invalid_value_rejected", () => {
    // Out-of-range value fails fast at init instead of silently falling back
    // to the default.
    expect(
      () =>
        new AzureSTTService({
          apiKey: "fake",
          region: "eastus",
          settings: new AzureSTTService.Settings({ profanity: "nope" as AzureProfanity }),
        }),
    ).toThrow("KeyError");
  });
});

/**
 * The `segmentationSilenceTimeoutMs` setting surfaces Azure's
 * `Speech_SegmentationSilenceTimeoutMs` property, which decides how long a
 * pause has to be before Azure finalizes a phrase.
 */
describe("TestAzureSTTSegmentationSilenceTimeout", () => {
  function _segmentationCalls(mockSet: ReturnType<typeof spyOn>): unknown[][] {
    // Look only at the segmentation property.
    return (mockSet.mock.calls as unknown[][]).filter(
      (call) => call[0] === PropertyId.Speech_SegmentationSilenceTimeoutMs,
    );
  }

  test("test_timeout_sets_speech_config_property", () => {
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProperty");
    new AzureSTTService({
      apiKey: "fake",
      region: "eastus",
      settings: new AzureSTTService.Settings({ segmentationSilenceTimeoutMs: 1200 }),
    });
    const calls = _segmentationCalls(mockSet);
    expect(calls.length).toEqual(1);
    expect(calls[0]![1]).toEqual("1200");
  });

  test("test_timeout_omitted_is_no_op", () => {
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProperty");
    new AzureSTTService({ apiKey: "fake", region: "eastus" });
    expect(_segmentationCalls(mockSet)).toEqual([]);
  });
});

/**
 * The `postProcessingOption` setting surfaces Azure's
 * `SpeechServiceResponse_PostProcessingOption` property, which selects
 * display formatting (`TrueText`) or post-stream refinement
 * (`PostRefinement`) of final results.
 */
describe("TestAzureSTTPostProcessingOption", () => {
  function _postProcessingCalls(mockSet: ReturnType<typeof spyOn>): unknown[][] {
    // Look only at the post-processing property.
    return (mockSet.mock.calls as unknown[][]).filter(
      (call) => call[0] === PropertyId.SpeechServiceResponse_PostProcessingOption,
    );
  }

  test("test_option_sets_speech_config_property", () => {
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProperty");
    new AzureSTTService({
      apiKey: "fake",
      region: "eastus",
      settings: new AzureSTTService.Settings({ postProcessingOption: "PostRefinement" }),
    });
    const calls = _postProcessingCalls(mockSet);
    expect(calls.length).toEqual(1);
    expect(calls[0]![1]).toEqual("PostRefinement");
  });

  test("test_option_omitted_is_no_op", () => {
    const mockSet = spyOn(AzureSpeechConfig.prototype, "setProperty");
    new AzureSTTService({ apiKey: "fake", region: "eastus" });
    expect(_postProcessingCalls(mockSet)).toEqual([]);
  });
});

/**
 * Stands in for the Azure recognition WebSocket: every audio chunk is
 * recognized as speech.
 *
 * DIVERGENCE: upstream fakes the SDK's `PushAudioInputStream` and
 * `SpeechRecognizer`; this port talks to the service protocol over a
 * WebSocket, so the fake is the socket.
 */
class FakeWebSocket extends EventTarget {
  readyState = 0;
  binaryType = "arraybuffer";
  bufferedAmount = 0;

  constructor(readonly url: string) {
    super();
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }

  send(data: string | Uint8Array): void {
    if (typeof data === "string") return;
    const message = parseSpeechMessage(data);
    // Only audio chunks, not the WAV header or the end-of-stream message.
    if (message.path !== "audio" || !message.binary || message.headers["content-type"]) return;
    const body = JSON.stringify({
      RecognitionStatus: "Success",
      DisplayText: "hello world",
    });
    const reply = buildTextMessage("speech.phrase", message.requestId, "application/json", body);
    setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: reply })), 0);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    const event = new Event("close") as Event & { code: number; reason: string };
    event.code = code;
    event.reason = reason;
    this.dispatchEvent(event);
  }
}

/** Records the transcription frames pushed in the pipeline. */
class TranscriptionObserver extends BaseObserver {
  frames: TranscriptionFrame[] = [];

  override async onPushFrame(data: FramePushed): Promise<void> {
    if (data.frame instanceof TranscriptionFrame) {
      this.frames.push(data.frame);
    }
  }
}

/**
 * Azure's `RecognizedSpeech` event is the final recognition for an utterance,
 * so the emitted `TranscriptionFrame` carries `finalized=true` and downstream
 * user-turn stop strategies can take their fast-path.
 */
describe("TestAzureSTTFinalizedFlag", () => {
  test("test_recognized_speech_emits_finalized_transcription_frame", async () => {
    const service = new AzureSTTService({
      apiKey: "fake",
      region: "eastus",
      webSocketFactory: (uri) => new FakeWebSocket(uri) as unknown as WebSocket,
    });
    const transcriptions = new TranscriptionObserver();

    const [receivedDown] = await runTest(service, {
      framesToSend: [
        new InputAudioRawFrame({
          audio: new Uint8Array(320),
          sampleRate: 16000,
          numChannels: 1,
        }),
        new WaitUntilFrame({ condition: () => transcriptions.frames.length > 0 }),
      ],
      observers: [transcriptions],
    });

    const transcripts = receivedDown.filter((f) => f instanceof TranscriptionFrame);
    expect(transcripts.map((f) => f.text)).toEqual(["hello world"]);
    expect(transcripts[0]!.finalized).toBe(true);
  });
});
