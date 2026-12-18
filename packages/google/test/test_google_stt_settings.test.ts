// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_stt_settings.py

/** Tests for runtime settings updates applied by GoogleSTTService. */

import { expect, test } from "bun:test";
import { InputAudioRawFrame, STTUpdateSettingsFrame } from "@pipedog/core/frames/frames";
import { STTSettings } from "@pipedog/core/services/settings";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  type GoogleSTTClient,
  GoogleSTTService,
  type GoogleSTTStreamingCall,
  type StreamingRecognizeRequest,
  type StreamingRecognizeResponse,
} from "../src/stt.ts";

/** Stands in for `SpeechAsyncClient`, recording the languages of each stream. */
class FakeSpeechClient implements GoogleSTTClient {
  codes: string[][] = [];

  async getProjectId(): Promise<string> {
    return "project";
  }

  streamingRecognize(): GoogleSTTStreamingCall {
    const codes = this.codes;
    let first = true;
    let cancelled: () => void = () => {};
    const stopped = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    return {
      write(request: StreamingRecognizeRequest) {
        if (first) {
          first = false;
          const config = (request.streamingConfig as any).config;
          codes.push([...config.languageCodes]);
        }
      },
      end() {},
      cancel() {
        cancelled();
      },
      // Keep reading audio until the stream is torn down; nothing comes back.
      // A hand-written iterator: an async generator parked on `stopped` would
      // queue `return()` behind its pending `next()` and never finish.
      [Symbol.asyncIterator](): AsyncIterator<StreamingRecognizeResponse> {
        return {
          next: async () => {
            await stopped;
            return { done: true, value: undefined };
          },
          return: async () => ({ done: true, value: undefined }),
        };
      },
    };
  }
}

function audio(): InputAudioRawFrame {
  return new InputAudioRawFrame({
    audio: new Uint8Array(160 * 2).map((_, i) => (i % 2 === 0 ? 1 : 2)),
    sampleRate: 16000,
    numChannels: 1,
  });
}

/** Open a stream, apply the delta, then send audio on whatever stream follows. */
async function update(service: GoogleSTTService, delta: STTSettings): Promise<void> {
  await runTest(service, {
    framesToSend: [
      audio(),
      new SleepFrame({ sleep: 0.05 }),
      new STTUpdateSettingsFrame({ delta }),
      new SleepFrame({ sleep: 0.05 }),
      audio(),
      new SleepFrame({ sleep: 0.05 }),
    ],
  });
}

for (const language of [Language.ES, "es-ES"]) {
  test(`test_base_settings_delta_changes_the_languages[${language}]`, async () => {
    const client = new FakeSpeechClient();
    const delta = new STTSettings({ language });

    await update(new GoogleSTTService({ sampleRate: 16000, client }), delta);

    expect(client.codes).toEqual([["en-US"], ["es-ES"]]);
    // A switcher hands this same delta to its other services.
    expect(delta.language).toBe(language);
    expect("languages" in delta).toBe(false);
  });
}

test("test_base_settings_delta_changes_the_model", async () => {
  const client = new FakeSpeechClient();
  const service = new GoogleSTTService({ sampleRate: 16000, client });

  await update(service, new STTSettings({ model: "telephony" }));

  expect(service.settings.model).toBe("telephony");
});

test("test_none_language_leaves_the_languages_unchanged", async () => {
  const client = new FakeSpeechClient();
  await update(
    new GoogleSTTService({ sampleRate: 16000, client }),
    new STTSettings({ language: null }),
  );

  expect(client.codes).toEqual([["en-US"]]);
});
