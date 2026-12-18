// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/azure_tts_helpers.py

/**
 * A fake Azure synthesizer for the Azure TTS tests.
 *
 * Upstream replaces the Speech SDK's `SpeechSynthesizer`. pipedog's
 * `AzureTTSService` speaks the service protocol itself, so the fake replaces
 * the service's `_speakSsml` instead: it records the SSML and, after a delay,
 * fires the same SDK-shaped handlers the receive task would.
 */

import { sleep } from "@pipedog/asyncio";

import { CancellationReason } from "../src/tts.ts";

export const AUDIO = (() => {
  const audio = new Uint8Array(512);
  for (let i = 0; i < 256; i++) audio[i * 2 + 1] = 1;
  return audio;
})();

/** The service handlers the fake drives. */
export interface AzureHandlers {
  _handleWordBoundary(evt: { text: string; audioOffset: number }): void;
  _handleSynthesizing(evt: { result: { audioData: Uint8Array } }): void;
  _handleCompleted(evt: { result: { audioDuration: number | null } }): void;
  _handleCanceled(evt: {
    result: { cancellationDetails: { reason: unknown; errorDetails: string } };
  }): void;
}

/** Answers a request by firing the service's handlers. */
export class FakeSpeechSynthesizer {
  constructor(private readonly _service: AzureHandlers) {}

  /** Report each word's boundary, then the audio and its completion. */
  say(...words: string[]): void {
    this.sayWithAudio(words, AUDIO);
  }

  sayWithAudio(words: string[], audio: Uint8Array = AUDIO): void {
    words.forEach((text, i) => {
      this._service._handleWordBoundary({ text, audioOffset: i * 1_000_000 });
    });
    this.sendAudio(audio);
    this.complete();
  }

  sendAudio(audio: Uint8Array = AUDIO): void {
    this._service._handleSynthesizing({ result: { audioData: audio } });
  }

  complete(): void {
    this._service._handleCompleted({ result: { audioDuration: 1 } });
  }

  fail(details: string): void {
    this._service._handleCanceled({
      result: { cancellationDetails: { reason: CancellationReason.Error, errorDetails: details } },
    });
  }
}

/**
 * Give an Azure service a fake synthesizer and return the SSML it speaks.
 *
 * @param service The service to fake.
 * @param script What the synthesizer does once asked to speak. Defaults to
 *   speaking one audio chunk.
 * @param delay Seconds the synthesizer waits before running the script.
 * @returns The SSML of every request, in order.
 */
export function fakeAzure(
  service: object,
  script: (synthesizer: FakeSpeechSynthesizer) => void = (s) => s.say(),
  delay = 0,
): string[] {
  const ssml: string[] = [];
  const target = service as { _speakSsml?: unknown; _fetch?: unknown };
  if (typeof target._speakSsml !== "function") {
    // The HTTP service posts the SSML with fetch; answer with one audio body.
    target._fetch = async (_url: unknown, init?: { body?: unknown }) => {
      ssml.push(String(init?.body));
      await sleep(delay);
      return new Response(AUDIO, { status: 200 });
    };
    return ssml;
  }
  const synthesizer = new FakeSpeechSynthesizer(service as unknown as AzureHandlers);
  (service as { _speakSsml: (ssml: string) => Promise<void> })._speakSsml = async (text) => {
    ssml.push(text);
    void (async () => {
      await sleep(delay);
      script(synthesizer);
    })();
  };
  return ssml;
}
