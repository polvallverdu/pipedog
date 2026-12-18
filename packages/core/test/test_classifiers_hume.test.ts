// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_hume.py

/** Tests for the classifier backed by Hume's Audio Decisions API. */

import { afterEach, expect, mock, test } from "bun:test";

import * as asyncio from "@pipedog/asyncio";

import {
  ChoiceQuestion,
  ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  ScoreLevel,
  ScoreQuestion,
  ScoreResult,
  YesNoQuestion,
  YesNoResult,
} from "../src/classifiers/base_classifier.ts";
import type { HttpClient } from "../src/classifiers/http_client.ts";
import { HumeAudioClassifier } from "../src/classifiers/hume/audio_decisions/classifier.ts";
import {
  HumeAudioDecisionsClient,
  type HumeAudioDecisionsClientOptions,
} from "../src/classifiers/hume/audio_decisions/client.ts";
import { version as pipecatVersion } from "../src/index.ts";
import { LLMUsageMetricsData, type MetricsData } from "../src/metrics/metrics.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";
import { pyJsonDumps } from "../src/utils/py_json.ts";

const TONE = new ChoiceQuestion({
  instructions: "How does the speaker sound?",
  options: { calm: null, frustrated: "Annoyed, short or raised voice." },
});
const HESITANT = new YesNoQuestion({
  instructions: "Does the speaker sound unsure?",
  yes: "They pause or trail off.",
});
const ENERGY = new ScoreQuestion({
  instructions: "How energetic is the speaker?",
  levels: ["low", "medium", "high"],
});

const ANSWERS: Record<string, Record<string, unknown>> = {
  tone: {
    type: "choice",
    choice: "frustrated",
    confidence: 0.41,
    probabilities: { calm: 0.3, frustrated: 0.7 },
  },
  hesitant: { type: "noul", noul: 0.62 },
  energy: {
    type: "score",
    score: 1.4,
    confidence: 0.5,
    probabilities: { "0": 0.1, "1": 0.4, "2": 0.5 },
    legend: { "0": "low", "1": "medium", "2": "high" },
  },
};

/** What a handler sees of a request (the parts of `httpx.Request` the tests read). */
interface MockRequest {
  url: URL;
  method: string;
  headers: Headers;
  content: Uint8Array;
}

type Handler = (request: MockRequest) => Response;

/** The protected HTTP client of a Hume client (upstream reads the httpx clients it built). */
function http(client: HumeAudioDecisionsClient): HttpClient {
  return (client as unknown as { _http: HttpClient })._http;
}

/** A client whose requests `handler` answers instead of Hume. */
function _client(
  handler: Handler,
  options: Partial<HumeAudioDecisionsClientOptions> = {},
): HumeAudioDecisionsClient {
  // Upstream swaps in an httpx.MockTransport.
  const transport: typeof fetch = async (input, init) => {
    const body = init?.body;
    return handler({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      content:
        body instanceof Uint8Array
          ? body
          : typeof body === "string"
            ? new TextEncoder().encode(body)
            : new Uint8Array(0),
    });
  };
  return new HumeAudioDecisionsClient({ apiKey: "key", ...options, fetch: transport });
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function _reply(answers: Record<string, unknown>, inputTokens = 1200): Response {
  return jsonResponse(200, { run_id: "run", answers, received: { input_tokens: inputTokens } });
}

/** The multipart parts of a request, in order, as [name, content]. */
async function _parts(request: MockRequest): Promise<[string, Uint8Array | string][]> {
  const contentType = request.headers.get("content-type") ?? "";
  const form = await new Response(request.content, {
    headers: { "Content-Type": contentType },
  }).formData();
  const parts: [string, Uint8Array | string][] = [];
  for (const [name, value] of form.entries()) {
    parts.push([
      name,
      typeof value === "string" ? value : new Uint8Array(await (value as Blob).arrayBuffer()),
    ]);
  }
  return parts;
}

async function _requestJson(request: MockRequest): Promise<Record<string, unknown>> {
  const parts = Object.fromEntries(await _parts(request));
  return JSON.parse(parts.request as string);
}

function _clip(secs = 6.0, sampleRate = 16000): ClassifierAudio {
  return new ClassifierAudio({
    audio: new Uint8Array(Math.trunc(secs * sampleRate) * 2),
    sampleRate,
  });
}

/** `pytest.raises(E, match=...)`: the promise rejects with `E` whose message matches. */
async function expectRaises(
  promise: Promise<unknown>,
  errorType: new (...args: never[]) => Error,
  match?: RegExp,
): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(errorType);
  if (match) {
    expect((error as Error).message).toMatch(match);
  }
}

// Like upstream's monkeypatch of `asyncio.sleep` in the client module. Replace
// the module rather than spying on a namespace object.
const originalAsyncio = { ...asyncio };
let sleepPatched = false;

function patchSleep(fn: (seconds: number) => Promise<void>) {
  sleepPatched = true;
  mock.module("@pipedog/asyncio", () => ({ ...originalAsyncio, sleep: fn }));
}

afterEach(() => {
  if (sleepPatched) {
    mock.module("@pipedog/asyncio", () => originalAsyncio);
    sleepPatched = false;
  }
});

test("test_the_request_goes_before_the_file_with_the_api_key", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] });

  expect(seen.length).toBe(1);
  const request = seen[0] as MockRequest;
  expect(request.url.pathname).toBe("/v0/decisions/file");
  expect(request.headers.get("X-Hume-Api-Key")).toBe("key");
  expect((await _parts(request)).map(([name]) => name)).toEqual(["request", "file"]);
});

test("test_requests_name_pipecat_and_its_version", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] });

  expect(seen.length).toBe(1);
  const request = seen[0] as MockRequest;
  // DIVERGENCE: upstream's User-Agent is `pipecat/<version> python-httpx/<version>`;
  // here there is no httpx, so it is `pipecat/<version>` alone (see client.ts).
  expect(request.headers.get("User-Agent")?.startsWith(`pipecat/${pipecatVersion()}`)).toBe(true);
  expect(request.headers.has("X-Hume-Client-Name")).toBe(false);
});

test("test_questions_are_sent_in_humes_own_format", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply(ANSWERS);
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask(
    "A caller.",
    { tone: TONE, hesitant: HESITANT, energy: ENERGY },
    { inputs: [_clip()] },
  );

  const json = await _requestJson(seen[0] as MockRequest);
  expect(json.questions).toEqual({
    tone: {
      type: "choice",
      instructions: "How does the speaker sound?",
      criteria: [
        { name: "calm" },
        { name: "frustrated", description: "Annoyed, short or raised voice." },
      ],
    },
    hesitant: {
      type: "noul",
      instructions: "Does the speaker sound unsure?",
      criteria: { true: "They pause or trail off." },
    },
    energy: {
      type: "score",
      instructions: "How energetic is the speaker?",
      criteria: ["low", "medium", "high"],
    },
  });
});

test("test_a_yes_no_question_without_criteria_sends_none", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask(
    "A caller.",
    { hesitant: new YesNoQuestion({ instructions: { ask: "Unsure?", about: "the speaker" } }) },
    { inputs: [_clip()] },
  );

  const json = await _requestJson(seen[0] as MockRequest);
  expect((json.questions as Record<string, unknown>).hesitant).toEqual({
    type: "noul",
    instructions: pyJsonDumps({ ask: "Unsure?", about: "the speaker" }),
  });
});

test("test_answers_become_typed_results", async () => {
  const classifier = new HumeAudioClassifier({ client: _client(() => _reply(ANSWERS)) });

  const results = await classifier.ask(
    "A caller.",
    { tone: TONE, hesitant: HESITANT, energy: ENERGY },
    { inputs: [_clip()] },
  );

  expect(results).toEqual({
    tone: new ChoiceResult({
      choice: "frustrated",
      probabilities: { calm: 0.3, frustrated: 0.7 },
      confidence: 0.41,
    }),
    hesitant: new YesNoResult({ probability: 0.62 }),
    energy: new ScoreResult({
      score: 1.4,
      levels: [
        new ScoreLevel({ level: "low", probability: 0.1 }),
        new ScoreLevel({ level: "medium", probability: 0.4 }),
        new ScoreLevel({ level: "high", probability: 0.5 }),
      ],
      confidence: 0.5,
    }),
  });
});

/** A WAV file's frame rate, channels, sample width and frame count (upstream's `wave.open`). */
function readWav(data: Uint8Array): [number, number, number, number] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const text = (offset: number) => String.fromCharCode(...data.subarray(offset, offset + 4));
  expect(text(0)).toBe("RIFF");
  expect(text(8)).toBe("WAVE");
  let offset = 12;
  let channels = 0;
  let rate = 0;
  let width = 0;
  let frames = 0;
  while (offset + 8 <= data.length) {
    const id = text(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(offset + 10, true);
      rate = view.getUint32(offset + 12, true);
      width = view.getUint16(offset + 22, true) / 8;
    } else if (id === "data") {
      frames = size / (channels * width);
    }
    offset += 8 + size + (size % 2);
  }
  return [rate, channels, width, frames];
}

test("test_the_clip_is_sent_as_a_16khz_mono_wav", async () => {
  const seen: (Uint8Array | string)[] = [];
  const pending: Promise<void>[] = [];

  const handler = (request: MockRequest): Response => {
    pending.push(
      _parts(request).then((parts) => {
        seen.push(Object.fromEntries(parts).file as Uint8Array);
      }),
    );
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip(6, 8000)] });
  await Promise.all(pending);

  const [rate, channels, width, frames] = readWav(seen[0] as Uint8Array);
  expect([rate, channels, width]).toEqual([16000, 1, 2]);
  expect(Math.abs(frames / 16000 - 6)).toBeLessThanOrEqual(0.05);
});

test("test_a_clip_shorter_than_a_second_is_refused_without_a_request", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });

  await expectRaises(
    classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip(0.5)] }),
    ClassifierError,
  );

  expect(seen).toEqual([]);
});

test("test_hume_hears_a_second_to_five_minutes_and_answers_best_from_five_seconds", () => {
  const classifier = new HumeAudioClassifier({ client: _client(() => _reply({})) });

  expect(classifier.minAudioSecs).toBe(1.0);
  expect(classifier.maxAudioSecs).toBe(300.0);
  expect(classifier.preferredAudioSecs).toBe(5.0);
});

test("test_questions_without_a_clip_are_refused_without_a_request", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });

  expect(classifier.supportsAudio).toBeTruthy();
  await expectRaises(
    classifier.ask("A caller.", { hesitant: HESITANT }),
    ClassifierError,
    /clip of audio/,
  );

  expect(seen).toEqual([]);
});

test("test_two_clips_are_refused_without_a_request", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });

  await expectRaises(
    classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip(), _clip()] }),
    ClassifierError,
    /one clip of audio, got 2/,
  );

  expect(seen).toEqual([]);
});

test.each([
  ["A caller.", "A caller."],
  [{ assistant: "What's your order number?" }, '{"assistant": "What\'s your order number?"}'],
  ["x".repeat(500) + "y".repeat(1000), "y".repeat(1000)],
  [{}, null],
] as const)("test_the_state_is_sent_as_the_context", async (state, context) => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.ask(state, { hesitant: HESITANT }, { inputs: [_clip()] });

  const json = await _requestJson(seen[0] as MockRequest);
  expect(json.context ?? null).toEqual(context);
});

test("test_the_billed_input_tokens_are_counted_and_reported", async () => {
  const client = _client(() => _reply({ hesitant: ANSWERS.hesitant }, 900));
  const classifier = new HumeAudioClassifier({ client });
  const reported: MetricsData[] = [];

  classifier.eventHandler("on_metrics", async (_classifier: unknown, data: MetricsData[]) => {
    reported.push(...data);
  });

  for (let i = 0; i < 2; i++) {
    await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] });
  }
  await classifier.cleanup();

  expect(client.usage.inputTokens).toBe(1800);
  const usage = reported
    .filter((d) => d instanceof LLMUsageMetricsData)
    .map((d) => (d as LLMUsageMetricsData).value);
  expect(usage.map((u) => u.promptTokens)).toEqual([900, 900]);
});

test("test_a_busy_hume_is_retried_after_its_retry_after", async () => {
  const waits: number[] = [];
  const replies = [
    new Response(null, { status: 503, headers: { "Retry-After": "0.5" } }),
    _reply(ANSWERS),
  ];

  patchSleep(async (seconds: number) => {
    waits.push(seconds);
  });
  const classifier = new HumeAudioClassifier({
    client: _client(() => replies.shift() as Response),
  });

  const results = await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] });

  expect(results.hesitant).toEqual(new YesNoResult({ probability: 0.62 }));
  expect(waits).toEqual([0.5]);
});

test("test_a_long_retry_after_is_reported_without_waiting", async () => {
  const seen: MockRequest[] = [];

  const handler = (request: MockRequest): Response => {
    seen.push(request);
    return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });

  await expectRaises(
    classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] }),
    ClassifierError,
    /retry after 30s/,
  );

  expect(seen.length).toBe(1);
});

test("test_a_rejection_reports_humes_code_and_message", async () => {
  const error = {
    type: "error",
    code: "question_invalid",
    message: "Option names must be unique.",
    param: "questions.tone",
    request_id: "req",
  };
  const classifier = new HumeAudioClassifier({
    client: _client(() => jsonResponse(400, error)),
  });

  await expectRaises(
    classifier.ask("A caller.", { tone: TONE }, { inputs: [_clip()] }),
    ClassifierError,
    /question_invalid Option names must be unique/,
  );
});

test("test_a_choice_that_isnt_an_option_is_an_error", async () => {
  const answer = { ...ANSWERS.tone, choice: "elated" };
  const classifier = new HumeAudioClassifier({ client: _client(() => _reply({ tone: answer })) });

  await expectRaises(
    classifier.ask("A caller.", { tone: TONE }, { inputs: [_clip()] }),
    ClassifierError,
  );
});

test("test_a_question_left_unanswered_is_an_error", async () => {
  const classifier = new HumeAudioClassifier({
    client: _client(() => _reply({ tone: ANSWERS.tone })),
  });

  await expectRaises(
    classifier.ask("A caller.", { tone: TONE, hesitant: HESITANT }, { inputs: [_clip()] }),
    ClassifierError,
    /no answer for hesitant/,
  );
});

test("test_setup_opens_the_connection_once_for_a_shared_client", async () => {
  const seen: [string, string, Record<string, string>][] = [];

  const handler = (request: MockRequest): Response => {
    seen.push([
      request.method,
      request.url.pathname,
      Object.fromEntries(request.url.searchParams.entries()),
    ]);
    return jsonResponse(200, { runs: [] });
  };

  const client = _client(handler);
  for (const classifier of [
    new HumeAudioClassifier({ client }),
    new HumeAudioClassifier({ client }),
  ]) {
    await classifier.setup(new TaskManager());
  }

  expect(seen).toEqual([["GET", "/v0/decisions/run", { page_size: "1" }]]);
});

test("test_a_connection_that_cant_be_opened_at_setup_is_only_a_warning", async () => {
  const handler = (request: MockRequest): Response => {
    if (request.method === "GET") {
      return new Response(null, { status: 503 });
    }
    return _reply({ hesitant: ANSWERS.hesitant });
  };

  const classifier = new HumeAudioClassifier({ client: _client(handler) });
  await classifier.setup(new TaskManager());

  const results = await classifier.ask("A caller.", { hesitant: HESITANT }, { inputs: [_clip()] });

  expect(results.hesitant).toEqual(new YesNoResult({ probability: 0.62 }));
});

test("test_a_client_of_its_own_is_closed_and_a_shared_one_is_not", async () => {
  // Upstream records the httpx clients built; here each client's HttpClient is read directly.
  const own = new HumeAudioClassifier({ apiKey: "key" });
  const sharedClient = new HumeAudioDecisionsClient({ apiKey: "key" });
  const shared = new HumeAudioClassifier({ client: sharedClient });

  await own.cleanup();
  await shared.cleanup();

  const ownHttp = http(own.client);
  const sharedHttp = http(sharedClient);
  expect(ownHttp.isClosed).toBe(true);
  expect(sharedHttp.isClosed).toBe(false);
  await sharedClient.close();
});
