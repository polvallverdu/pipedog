// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_tts.py

/**
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", ...)` assigns the instance's `_websocketConnect`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 */

import { describe, expect, test } from "bun:test";
import { Event, sleep } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  type Frame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
  StartFrame,
  TTSSpeakFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { State } from "@pipedog/core/services/websocket_service";
import { Language } from "@pipedog/core/transcriptions/language";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { RimeHttpTTSService, RimeTTSService } from "../src/tts.ts";

// Tests reach into protected members.
type Any = any;
type Dict = Record<string, any>;

function frameProcessorSetup(taskManager: TaskManager): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager,
  });
}

/** Websocket that records what the service sends and never yields a message. */
class FakeWebsocket {
  sent: Dict[] = [];
  state: State = State.OPEN;
  closed = new Event();

  async send(msg: string): Promise<void> {
    this.sent.push(JSON.parse(msg));
  }

  async ping(): Promise<void> {}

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

/** The URL a service dialed and the websocket it got. */
class Connection {
  url = "";
  websocket = new FakeWebsocket();

  get query(): Record<string, string> {
    return Object.fromEntries(new URL(this.url).searchParams.entries());
  }

  texts(): string[] {
    return this.websocket.sent.filter((msg) => "text" in msg).map((msg) => msg.text);
  }

  async waitForTexts(count: number): Promise<Dict[]> {
    const deadline = Date.now() + 2000;
    while (this.texts().length < count) {
      if (Date.now() > deadline) throw new Error("timed out waiting for texts");
      await sleep(0.005);
    }
    return this.websocket.sent.filter((msg) => "text" in msg);
  }
}

/** Set up and start `service` against a fake Rime websocket. */
async function running(service: Any, fn: (connection: Connection) => Promise<void>): Promise<void> {
  const connection = new Connection();
  service._websocketConnect = async (uri: string) => {
    connection.url = uri;
    return connection.websocket as never;
  };
  await service.setup(frameProcessorSetup(new TaskManager()));
  await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  try {
    await fn(connection);
  } finally {
    await service.cleanup();
  }
}

async function send(service: Any, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) {
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

describe("TestRimeTTS", () => {
  test("test_coda_sampling_params_are_included_in_websocket_params", async () => {
    const service: Any = new RimeTTSService({
      apiKey: "test-api-key",
      settings: new RimeTTSService.Settings({
        model: "coda",
        voice: "luna",
        repetitionPenalty: 1.1,
        temperature: 0.5,
        topP: 0.9,
        timeScaleFactor: 1.2,
      }),
    });

    let params: Record<string, string> = {};
    await running(service, async (connection) => {
      params = connection.query;
    });

    expect(params.modelId).toBe("coda");
    expect(params.speaker).toBe("luna");
    expect(params.repetition_penalty).toBe("1.1");
    expect(params.temperature).toBe("0.5");
    expect(params.top_p).toBe("0.9");
    expect(params.timeScaleFactor).toBe("1.2");
  });

  test("test_mist_v3_receives_the_time_scale_factor", async () => {
    const service: Any = new RimeTTSService({
      apiKey: "test-api-key",
      settings: new RimeTTSService.Settings({
        model: "mistv3",
        voice: "luna",
        timeScaleFactor: 0.8,
      }),
    });

    let params: Record<string, string> = {};
    await running(service, async (connection) => {
      params = connection.query;
    });

    expect(params.modelId).toBe("mistv3");
    expect(params.timeScaleFactor).toBe("0.8");
  });

  test("test_inline_speed_lists_one_speed_per_bracketed_span", async () => {
    const service: Any = new RimeTTSService({ apiKey: "test-api-key" });

    let msg: Dict = {};
    await running(service, async (connection) => {
      const text = `${service.INLINE_SPEED("slow", 0.5)} and ${service.INLINE_SPEED("fast", 1.5)}`;
      await send(service, new TTSSpeakFrame({ text }));
      [msg] = (await connection.waitForTexts(1)) as [Dict];
    });

    expect(msg.text.trimEnd()).toBe("[slow] and [fast]");
    expect(msg.inlineSpeedAlpha).toBe("0.5,1.5");
  });

  test("test_pronounce_wraps_the_phoneme_in_braces", async () => {
    const service: Any = new RimeTTSService({ apiKey: "test-api-key" });

    let msg: Dict = {};
    await running(service, async (connection) => {
      await send(
        service,
        new TTSSpeakFrame({ text: service.PRONOUNCE("Say hello", "hello", "h'El0") }),
      );
      [msg] = (await connection.waitForTexts(1)) as [Dict];
    });

    expect(msg.text.trimEnd()).toBe("Say {h'El0}");
    expect(msg.phonemizeBetweenBrackets).toBe(true);
  });

  // DIVERGENCE: RimeNonJsonTTSService is deprecated upstream (since 0.0.102) and is
  // not ported, so its test is skipped.
  test.skip("test_non_json_service_defaults_to_coda_without_a_voice", () => {});

  /** A fetch that records the request and answers 400. */
  function capturingFetch() {
    const captured: { url?: string; payload?: Any; headers?: Record<string, string> } = {};
    const fakeFetch = (async (url: string, init: RequestInit) => {
      captured.url = url;
      captured.payload = JSON.parse(init.body as string);
      captured.headers = init.headers as Record<string, string>;
      return new Response("", { status: 400 });
    }) as unknown as typeof fetch;
    return { captured, fakeFetch };
  }

  test("test_coda_sampling_params_are_included_in_http_payload", async () => {
    const { captured, fakeFetch } = capturingFetch();
    const service: Any = new RimeHttpTTSService({
      apiKey: "test-api-key",
      fetch: fakeFetch,
      sampleRate: 24000,
      settings: new RimeHttpTTSService.Settings({
        model: "coda",
        voice: "luna",
        repetitionPenalty: 1.1,
        temperature: 0.5,
        topP: 0.9,
        timeScaleFactor: 1.2,
      }),
    });

    for await (const _ of service.runTts("Hello", "context")) {
      // drain
    }

    expect(captured.payload.modelId).toBe("coda");
    expect(captured.payload.speaker).toBe("luna");
    expect(captured.payload.repetition_penalty).toBe(1.1);
    expect(captured.payload.temperature).toBe(0.5);
    expect(captured.payload.top_p).toBe(0.9);
    expect(captured.payload.timeScaleFactor).toBe(1.2);
    expect(captured.headers?.Accept).toBe("audio/pcm");
  });

  test("test_mist_text_settings_are_included_in_http_payload", async () => {
    const { captured, fakeFetch } = capturingFetch();
    const service: Any = new RimeHttpTTSService({
      apiKey: "test-api-key",
      fetch: fakeFetch,
      sampleRate: 24000,
      settings: new RimeHttpTTSService.Settings({
        model: "mistv2",
        voice: "luna",
        pauseBetweenBrackets: true,
        phonemizeBetweenBrackets: true,
        noTextNormalization: true,
      }),
    });

    for await (const _ of service.runTts("Hello", "context")) {
      // drain
    }

    expect(captured.payload.modelId).toBe("mistv2");
    expect(captured.payload.pauseBetweenBrackets).toBe(true);
    expect(captured.payload.phonemizeBetweenBrackets).toBe(true);
    expect(captured.payload.noTextNormalization).toBe(true);
  });

  test("test_spell_tag_aggregator_keeps_the_settings_language", async () => {
    // French doesn't take "ex." as the end of a sentence, English does.
    const service: Any = new RimeTTSService({
      apiKey: "test-api-key",
      settings: new RimeTTSService.Settings({ voice: "voice", language: Language.FR }),
    });

    let texts: string[] = [];
    await running(service, async (connection) => {
      await send(
        service,
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Voir p. ex. ceci. Ok" }),
        new LLMFullResponseEndFrame(),
      );
      texts = (await connection.waitForTexts(2)).map((msg) => msg.text);
    });

    expect(texts[0]!.trim()).toBe("Voir p. ex. ceci.");
  });
});
