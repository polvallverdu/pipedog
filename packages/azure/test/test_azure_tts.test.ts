// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_tts.py

/**
 * Tests for the Azure TTS services.
 *
 * Upstream's Speech SDK fires its synthesis callbacks from native threads, and
 * they must reach the awaiting `runTts` even when the loop is otherwise idle.
 * pipedog has no threads: the fake synthesizer fires the callbacks from another
 * task after a delay. The tests keep the intent: `runTts` parks first, and the
 * frame must arrive promptly rather than after the `waitFor` timer.
 */

import { describe, expect, test } from "bun:test";

import { monotonic, waitFor } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  StartFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { runTest } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import { AzureHttpTTSService, AzureTTSService } from "../src/tts.ts";
import { AUDIO, fakeAzure } from "./azure_tts_helpers.ts";

const SSML_SERVICE_CLASSES = [AzureTTSService, AzureHttpTTSService] as const;

// The synthesizer answers after this delay, by which point the awaiting
// runTts has parked.
const FIRE_DELAY = 0.1;
// Generous wait so a callback that doesn't wake the getter blocks on the timer;
// tight bound so one that does (~ms after FIRE_DELAY) passes.
const WAIT = 5.0;
const MAX_DELIVERY = 1.0;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

async function _started(service: AzureTTSService, body: () => Promise<void>): Promise<void> {
  await service.setup(frameProcessorSetup(new TaskManager()));
  try {
    await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await body();
  } finally {
    await service.cleanup();
  }
}

/** The first frame runTts yields, or null if it ends; it must arrive promptly. */
async function _firstFrameOnIdleLoop(service: AzureTTSService) {
  const frames = service.runTts("Hello there.", "ctx-1");
  const t0 = monotonic();
  const frame = await waitFor(async () => {
    const r = await frames.next();
    return r.done ? null : r.value;
  }, WAIT);
  expect(monotonic() - t0).toBeLessThan(MAX_DELIVERY);
  await frames.return(undefined);
  return frame;
}

/** The SSML the service sends for one spoken sentence. */
async function _ssml(service: AzureTTSService | AzureHttpTTSService): Promise<string> {
  const ssml = fakeAzure(service);
  await runTest(service, { framesToSend: [new TTSSpeakFrame({ text: "Hello there." })] });
  expect(ssml.length).toBe(1);
  return ssml[0]!;
}

test("test_synthesizing_audio_wakes_idle_loop", async () => {
  // Audio pushed from an SDK callback reaches a parked runTts on an idle loop.
  const service = new AzureTTSService({ apiKey: "test-key", region: "eastus" });
  fakeAzure(service, (synthesizer) => synthesizer.sendAudio(), FIRE_DELAY);

  let frame: unknown;
  await _started(service, async () => {
    frame = await _firstFrameOnIdleLoop(service);
  });

  expect(frame).toBeInstanceOf(TTSAudioRawFrame);
  expect((frame as TTSAudioRawFrame).audio).toEqual(AUDIO);
});

test("test_canceled_error_wakes_idle_loop", async () => {
  // A non-user cancellation delivers its error to a parked runTts on an idle loop.
  const service = new AzureTTSService({ apiKey: "test-key", region: "eastus" });
  fakeAzure(service, (synthesizer) => synthesizer.fail("boom"), FIRE_DELAY);

  let frame: unknown;
  await _started(service, async () => {
    frame = await _firstFrameOnIdleLoop(service);
  });

  expect(frame).toBeInstanceOf(ErrorFrame);
  expect((frame as ErrorFrame).error).toContain("boom");
});

test("test_completion_sentinel_wakes_idle_loop", async () => {
  // Completion from an SDK callback ends a parked runTts on an idle loop.
  //
  // Completion goes through the word-boundary queue, whose getter is the
  // service's word-processor task, so that handoff must wake an idle loop too.
  const service = new AzureTTSService({ apiKey: "test-key", region: "eastus" });
  fakeAzure(service, (synthesizer) => synthesizer.complete(), FIRE_DELAY);

  let frame: unknown;
  await _started(service, async () => {
    frame = await _firstFrameOnIdleLoop(service);
  });

  expect(frame).toBeNull();
});

describe.each(SSML_SERVICE_CLASSES.map((cls) => [cls.name, cls] as const))(
  "%s",
  (_name, serviceClass) => {
    test("test_construct_ssml_default_has_no_lang_element", async () => {
      // Default settings emit no <lang> element anywhere in the output.
      const service = new serviceClass({ apiKey: "test-key", region: "eastus" });

      const ssml = await _ssml(service);

      expect(ssml).not.toContain("<lang");
      expect(ssml).toEqual(
        "<speak version='1.0' xml:lang='en-US' " +
          "xmlns='http://www.w3.org/2001/10/synthesis' " +
          "xmlns:mstts='http://www.w3.org/2001/mstts'>" +
          "<voice name='en-US-SaraNeural'>" +
          "<mstts:silence type='Sentenceboundary' value='20ms' />" +
          "Hello there." +
          "</voice></speak>",
      );
    });

    test("test_construct_ssml_force_locale_false_matches_default", async () => {
      // forceLocale=false explicitly must match the unset default byte-for-byte.
      const defaultService = new serviceClass({ apiKey: "test-key", region: "eastus" });
      const explicitFalseService = new serviceClass({
        apiKey: "test-key",
        region: "eastus",
        settings: new serviceClass.Settings({ forceLocale: false }),
      });

      expect(await _ssml(defaultService)).toEqual(await _ssml(explicitFalseService));
    });

    test("test_construct_ssml_force_locale_wraps_text_in_lang_element", async () => {
      // forceLocale=true wraps the text in <lang xml:lang> inside <voice>.
      const service = new serviceClass({
        apiKey: "test-key",
        region: "eastus",
        settings: new serviceClass.Settings({ language: "en-GB", forceLocale: true }),
      });

      const ssml = await _ssml(service);

      expect(ssml).toEqual(
        "<speak version='1.0' xml:lang='en-GB' " +
          "xmlns='http://www.w3.org/2001/10/synthesis' " +
          "xmlns:mstts='http://www.w3.org/2001/mstts'>" +
          "<voice name='en-US-SaraNeural'>" +
          "<mstts:silence type='Sentenceboundary' value='20ms' />" +
          "<lang xml:lang='en-GB'>" +
          "Hello there." +
          "</lang>" +
          "</voice></speak>",
      );
    });

    test("test_construct_ssml_force_locale_wraps_nested_style_and_prosody", async () => {
      // forceLocale=true wraps the entire nested style/prosody/emphasis block,
      // not just the raw text.
      const service = new serviceClass({
        apiKey: "test-key",
        region: "eastus",
        settings: new serviceClass.Settings({
          language: "en-GB",
          forceLocale: true,
          style: "cheerful",
          rate: "slow",
          emphasis: "strong",
        }),
      });

      const ssml = await _ssml(service);

      expect(ssml).toEqual(
        "<speak version='1.0' xml:lang='en-GB' " +
          "xmlns='http://www.w3.org/2001/10/synthesis' " +
          "xmlns:mstts='http://www.w3.org/2001/mstts'>" +
          "<voice name='en-US-SaraNeural'>" +
          "<mstts:silence type='Sentenceboundary' value='20ms' />" +
          "<lang xml:lang='en-GB'>" +
          "<mstts:express-as style='cheerful'>" +
          "<prosody rate='slow'>" +
          "<emphasis level='strong'>" +
          "Hello there." +
          "</emphasis>" +
          "</prosody>" +
          "</mstts:express-as>" +
          "</lang>" +
          "</voice></speak>",
      );
    });
  },
);
