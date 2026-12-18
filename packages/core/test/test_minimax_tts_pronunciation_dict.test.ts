// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_minimax_tts_pronunciation_dict.py

/** Tests for MiniMax TTS pronunciation dictionaries. */

import { describe, expect, test } from "bun:test";
import { TTSSpeakFrame } from "@pipedog/core/frames/frames";
import { runTest } from "@pipedog/core/tests/utils";
import { MiniMaxHttpTTSService, type MiniMaxTTSSettingsOptions } from "../../minimax/src/tts.ts";

type Dict = Record<string, any>;

// Upstream imports `_request` from tests/test_minimax_tts_text_normalization.py; it is
// reproduced here so this file does not register that file's tests. A `fetch` that
// records each JSON payload and rejects the request (HTTP 400), so no audio is produced.
function recordingFetch(payloads: Dict[]): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    payloads.push(JSON.parse(init?.body as string) as Dict);
    return new Response(null, { status: 400 });
  }) as typeof fetch;
}

function service(payloads: Dict[], settings: MiniMaxTTSSettingsOptions): MiniMaxHttpTTSService {
  return new MiniMaxHttpTTSService({
    apiKey: "key",
    groupId: "group",
    fetch: recordingFetch(payloads),
    settings: new MiniMaxHttpTTSService.Settings(settings),
  });
}

async function request(settings: MiniMaxTTSSettingsOptions): Promise<Dict> {
  const payloads: Dict[] = [];
  await runTest(service(payloads, settings), {
    framesToSend: [new TTSSpeakFrame({ text: "Hello." })],
  });
  return payloads[0]!;
}

describe.each([[null], [["omg/oh my god", "Pipecat/(ˈpaɪpkæt)"]]] as [string[] | null][])(
  "test_request_sends_the_pronunciation_dict_only_when_set[%j]",
  (tone) => {
    test("test_request_sends_the_pronunciation_dict_only_when_set", async () => {
      const req = await request({ pronunciationDict: tone });
      expect(req.pronunciation_dict).toEqual(tone ? { tone } : undefined);
    });
  },
);
