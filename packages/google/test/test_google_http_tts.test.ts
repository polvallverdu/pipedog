// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_http_tts.py

/**
 * Unit tests for Google HTTP TTS's SSML construction.
 *
 * PORTING NOTES:
 * - `patch("...TextToSpeechAsyncClient", return_value=client)` (and `default`) →
 *   `spyOn(GoogleHttpTTSService.prototype, "_createClient")` returning the fake
 *   client, restored after construction (the `with` block scope).
 */

import { expect, mock, spyOn, test } from "bun:test";
import { TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import { GoogleHttpTTSService } from "../src/tts.ts";

type ServiceInternals = {
  _createClient: (...args: unknown[]) => unknown;
};

test("test_text_is_escaped_inside_ssml", async () => {
  // A 44-byte WAV header followed by a little silence.
  const client = {
    synthesizeSpeech: mock(async (_request: unknown) => ({
      audioContent: new Uint8Array(44 + 2 * 160),
    })),
  };
  const proto = GoogleHttpTTSService.prototype as unknown as ServiceInternals;
  const spy = spyOn(proto, "_createClient").mockReturnValue(client);
  let service: GoogleHttpTTSService;
  try {
    service = new GoogleHttpTTSService({
      settings: new GoogleHttpTTSService.Settings({ voice: "en-US-Neural2-A" }),
    });
  } finally {
    spy.mockRestore();
  }

  await runTest(service, { framesToSend: [new TTSSpeakFrame({ text: "Q&A: is 3 < 5 > 2?" })] });

  const request = client.synthesizeSpeech.mock.calls[0]?.[0] as { input: { ssml: string } };
  expect(request.input.ssml).toContain("Q&amp;A: is 3 &lt; 5 &gt; 2?");
});
