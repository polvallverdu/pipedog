// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_together_tts.py

/**
 * Unit tests for TogetherTTSService's WebSocket URL.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` assigns the instance's `_websocketConnect`.
 * - `FakeWebsocket` parks on an asyncio `Event` so the receive task stays cancellable.
 */

import { expect, test } from "bun:test";
import { Event } from "@pipedog/asyncio";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { TogetherTTSService, type TogetherTTSSettingsOptions } from "../src/tts.ts";

class FakeWebsocket {
  state: State = State.OPEN;
  closed = new Event();

  async send(_data: string): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.closed.set();
  }

  [Symbol.asyncIterator]() {
    return this;
  }

  async next(): Promise<IteratorResult<string>> {
    await this.closed.wait();
    return { done: true, value: undefined };
  }
}

function query(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

/** Run the service and return the URL it connected to. */
async function connectedUrl(settings?: TogetherTTSSettingsOptions): Promise<string> {
  const urls: string[] = [];

  const service = new TogetherTTSService({
    apiKey: "test-key",
    settings: settings ? new TogetherTTSService.Settings(settings) : null,
  });
  service._websocketConnect = async (url: string) => {
    urls.push(url);
    return new FakeWebsocket() as never;
  };
  await runTest(service, { framesToSend: [] });
  expect(urls.length).toBe(1);
  return urls[0]!;
}

test("test_websocket_url_sends_default_language", async () => {
  const q = query(await connectedUrl());

  expect(q.getAll("model")).toEqual(["hexgrad/Kokoro-82M"]);
  expect(q.getAll("voice")).toEqual(["af_heart"]);
  expect(q.getAll("language")).toEqual(["en"]);
  expect(q.has("max_partial_length")).toBe(false);
});

test("test_websocket_url_escapes_blended_voice", async () => {
  const url = await connectedUrl({ voice: "af_bella(2)+af_heart(1)" });

  expect(url).toContain("voice=af_bella%282%29%2Baf_heart%281%29");
  expect(url).toContain("model=hexgrad/Kokoro-82M");
});

test.each([
  [Language.FR, "fr"],
  [Language.EN_US, "en"],
  [Language.ZH_HK, "zh-hk"],
  ["pt-BR", "pt"],
])("test_language_resolves_to_together_code[%s]", async (language, expected) => {
  const q = query(await connectedUrl({ language: language as Language }));

  expect(q.getAll("language")).toEqual([expected]);
});

test("test_language_none_is_omitted", async () => {
  const q = query(await connectedUrl({ language: null }));

  expect(q.has("language")).toBe(false);
});
