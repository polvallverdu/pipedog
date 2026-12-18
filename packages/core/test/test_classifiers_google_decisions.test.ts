// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_google_decisions.py

import { describe, expect, mock, test } from "bun:test";
import { deflateSync } from "node:zlib";

import { Event, gather, sleep, waitFor } from "@pipedog/asyncio";

import {
  ChoiceQuestion,
  type ChoiceResult,
  ClassifierAudio,
  ClassifierError,
  ClassifierFile,
  ClassifierImage,
  ScoreQuestion,
  type ScoreResult,
  YesNoQuestion,
  type YesNoResult,
} from "../src/classifiers/base_classifier.ts";
import {
  GOOGLE_DECISIONS_FILE_TYPES,
  GOOGLE_DECISIONS_MAX_CHOICE_OPTIONS,
  GoogleDecisionsClassifier,
} from "../src/classifiers/google/decisions/classifier.ts";
import {
  GoogleDecisionsClient,
  type GoogleDecisionsClientOptions,
} from "../src/classifiers/google/decisions/client.ts";
import { bytesToBase64 } from "../src/classifiers/http_client.ts";
import {
  LLMUsageMetricsData,
  type MetricsData,
  ProcessingMetricsData,
} from "../src/metrics/metrics.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";

const USAGE = { total_input_tokens: 12, total_output_tokens: 0, total_tokens: 12 };
const NOUL = { answer: { type: "noul", instructions: "?" } };
/** A short public video of a fire, from Google's own Decisions examples. */
const FIRE_VIDEO =
  "https://storage.googleapis.com/generativeai-downloads/videos/ForBiggerBlazes.mp4";

/** What a handler sees of a request (the parts of `httpx.Request` the tests read). */
interface MockRequest {
  url: URL;
  method: string;
  headers: Headers;
  content: string;
}

type Handler = (request: MockRequest) => Response | Promise<Response>;

// PORTING NOTE: upstream swaps an `httpx.MockTransport` into the `httpx` client
// that `google-genai` builds. Here the client asks through `@google/genai`
// (which has no Decisions API yet), so `@google/genai` is replaced by a fake
// `GoogleGenAI` that sends the requests the real SDK would send (URL, API key
// and client headers, JSON body, retries on a busy status, errors carrying
// the reply's body as their message) to `currentHandler` instead of Google.
// The client builds the fake from the options it would build the SDK with.

let currentHandler: Handler = () => _model();

interface FakeOptions {
  apiKey: string;
  httpOptions: {
    apiVersion: string;
    timeout: number;
    retryOptions: { attempts: number };
    headers: Record<string, string>;
  };
}

/** Every fake `GoogleGenAI` built, like upstream's `_http_clients`. */
let built: FakeGenAI[] = [];

class ApiError extends Error {
  override name = "ApiError";
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** The camelCase reply `@google/genai` would give for a Decisions reply's JSON. */
function toReply(body: Record<string, unknown>): Record<string, unknown> {
  const reply: Record<string, unknown> = { answers: body.answers };
  const usage = body.usage as Record<string, unknown> | undefined;
  if (usage) {
    reply.usage = {
      totalInputTokens: usage.total_input_tokens,
      totalOutputTokens: usage.total_output_tokens,
    };
  }
  const feedback = body.prompt_feedback as Record<string, unknown> | undefined;
  if (feedback) {
    reply.promptFeedback = {
      blockReason: feedback.block_reason,
      blockReasonMessage: feedback.block_reason_message,
    };
  }
  return reply;
}

class FakeGenAI {
  options: FakeOptions;
  closed = false;
  models = {
    get: async (params: { model: string }): Promise<unknown> =>
      await this.#send("GET", `models/${params.model}`, undefined),
  };
  decisions = {
    create: async (params: Record<string, unknown>): Promise<unknown> =>
      toReply((await this.#send("POST", "decisions", params)) as Record<string, unknown>),
  };

  constructor(options: FakeOptions) {
    this.options = options;
    built.push(this);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async #send(method: string, path: string, body: unknown): Promise<unknown> {
    const { apiVersion, retryOptions, headers } = this.options.httpOptions;
    for (let attempt = 1; ; attempt++) {
      const response = await currentHandler({
        url: new URL(`https://generativelanguage.googleapis.com/${apiVersion}/${path}`),
        method,
        headers: new Headers({ "x-goog-api-key": this.options.apiKey, ...headers }),
        content: body === undefined ? "" : JSON.stringify(body),
      });
      if (response.ok) {
        return await response.json();
      }
      const retryable =
        response.status === 408 || response.status === 429 || response.status >= 500;
      if (retryable && attempt < retryOptions.attempts) {
        continue;
      }
      throw new ApiError(await response.text(), response.status);
    }
  }
}

mock.module("@google/genai", () => ({ GoogleGenAI: FakeGenAI }));

/** Collect the fake SDK clients built inside `body`, as upstream's `_http_clients` collects httpx ones. */
function httpClients(): FakeGenAI[] {
  built = [];
  currentHandler = () => _model();
  return built;
}

/** A client whose requests `handler` answers instead of Google. */
function _client(
  handler: Handler,
  options: Partial<GoogleDecisionsClientOptions> = {},
): GoogleDecisionsClient {
  currentHandler = handler;
  return new GoogleDecisionsClient({ apiKey: "key", ...options });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function _b64(data: Uint8Array): string {
  return bytesToBase64(data);
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function _reply(answer: Record<string, unknown>): Response {
  return _replies({ answer });
}

function _replies(answers: Record<string, Record<string, unknown>>): Response {
  return jsonResponse(200, { answers, usage: USAGE });
}

function _noul(probability: number): Record<string, unknown> {
  return { type: "noul", noul: probability, confidence: Math.max(probability, 1 - probability) };
}

function _failure(status: number, message: string): Response {
  return jsonResponse(status, {
    error: { code: status, message, status: "INVALID_ARGUMENT" },
  });
}

function _model(_request?: MockRequest): Response {
  return jsonResponse(200, { name: "models/gemini-decision-1" });
}

/** The one question a request sent. */
function _question(request: MockRequest): Record<string, unknown> {
  const questions = JSON.parse(request.content).questions as Record<
    string,
    Record<string, unknown>
  >;
  const values = Object.values(questions);
  expect(values.length).toBe(1);
  return values[0] as Record<string, unknown>;
}

// PORTING NOTE: upstream draws the circle with Pillow and saves a JPEG. There
// is no image library here, so the circle is encoded by hand as a PNG.

function crc32(data: Uint8Array): number {
  let c = ~0;
  for (const b of data) {
    c ^= b;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(bytes(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const COLORS: Record<string, [number, number, number]> = {
  red: [255, 0, 0],
  blue: [0, 0, 255],
};

/** A camera-sized image with a circle in the middle. */
function _circle(color: string): ClassifierImage {
  const width = 640;
  const height = 480;
  const fill = COLORS[color] as [number, number, number];
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      const inside = (x - 320) ** 2 + (y - 240) ** 2 <= 100 ** 2;
      const [r, g, b] = inside ? fill : [255, 255, 255];
      const p = row + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return new ClassifierImage({ data, contentType: "image/png" });
}

/** A 440 Hz tone as 16-bit mono PCM. */
function _tone(secs: number, sampleRate = 16000): ClassifierAudio {
  const samples = Math.trunc(secs * sampleRate);
  const pcm = new Uint8Array(samples * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, Math.trunc(8000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)), true);
  }
  return new ClassifierAudio({ audio: pcm, sampleRate });
}

/** `pytest.raises(E, match=...)`: the promise rejects with `E` whose message matches. */
async function expectRaises(
  promise: Promise<unknown>,
  errorType: new (...args: never[]) => Error,
  match?: RegExp,
): Promise<Error> {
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
  return error as Error;
}

describe("TestGoogleDecisionsClient", () => {
  test("test_sends_questions_to_the_decisions_endpoint_with_the_key", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.url = String(request.url);
      seen.key = request.headers.get("x-goog-api-key");
      seen.api_client = request.headers.get("x-goog-api-client");
      seen.body = JSON.parse(request.content);
      return _reply(_noul(0.9));
    };

    const client = _client(handler);
    const [answers, usage] = await client.ask("hello", {
      answer: { type: "noul", instructions: "a greeting?" },
    });

    expect(answers.answer?.noul).toBe(0.9);
    expect([usage.inputTokens, usage.outputTokens]).toEqual([12, 0]);
    expect(seen.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(seen.key).toBe("key");
    expect(seen.api_client as string).toMatch(/(^| )pipecat\/\S+/);
    expect(seen.body).toEqual({
      model: "gemini-decision-1",
      input: "hello",
      questions: { answer: { type: "noul", instructions: "a greeting?" } },
    });
    await client.close();
  });

  test("test_the_model_picks_where_questions_go", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.model = JSON.parse(request.content).model;
      return _reply(_noul(0.9));
    };

    const client = _client(handler, { model: "gemini-decision-next" });
    await client.ask("a", NOUL);

    expect(seen).toEqual({ model: "gemini-decision-next" });
    await client.close();
  });

  test("test_answers_are_matched_to_questions_by_name", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.names = Object.keys(JSON.parse(request.content).questions);
      return _replies({ b: _noul(0.2), a: _noul(0.8) });
    };

    const client = _client(handler);
    const [answers] = await client.ask("x", {
      a: { type: "noul", instructions: "a?" },
      b: { type: "noul", instructions: "b?" },
    });

    expect(seen.names).toEqual(["a", "b"]);
    expect(answers.a?.noul).toBe(0.8);
    expect(answers.b?.noul).toBe(0.2);
    await client.close();
  });

  test("test_counts_tokens_over_requests", async () => {
    const client = _client(() => _reply(_noul(0.5)));
    await client.ask("a", NOUL);
    await client.ask("b", NOUL);

    expect(client.usage.inputTokens).toBe(24);
    await client.close();
  });

  test("test_retries_when_busy", async () => {
    const statuses = [429];
    const requests: MockRequest[] = [];

    const handler: Handler = (request) => {
      requests.push(request);
      const status = statuses.shift();
      if (status !== undefined) {
        return _failure(status, "Resource has been exhausted");
      }
      return _reply(_noul(0.7));
    };

    const client = _client(handler);
    const [answers] = await client.ask("a", NOUL);

    expect(answers.answer?.noul).toBe(0.7);
    expect(requests.length).toBe(2);
    await client.close();
  });

  test("test_gives_up_after_max_retries_with_googles_reason", async () => {
    const requests: MockRequest[] = [];

    const handler: Handler = (request) => {
      requests.push(request);
      return _failure(429, "Resource has been exhausted");
    };

    const client = _client(handler, { maxRetries: 1 });

    await expectRaises(
      client.ask("a", NOUL),
      ClassifierError,
      /HTTP 429: Resource has been exhausted/,
    );
    expect(requests.length).toBe(2);
    await client.close();
  });

  test("test_a_rejected_request_carries_googles_reason", async () => {
    const client = _client(() => _failure(400, "Question key 'a b' is invalid"));

    await expectRaises(
      client.ask("a", NOUL),
      ClassifierError,
      /request failed: HTTP 400: Question key 'a b' is invalid/,
    );
    await client.close();
  });

  test("test_googles_reason_is_stripped", async () => {
    const client = _client(() => _failure(400, " question IDs must match [A-Za-z0-9_-]+\n"));

    const error = await expectRaises(client.ask("a", NOUL), ClassifierError);
    expect(error.message).toBe(
      "Google Decisions request failed: HTTP 400: question IDs must match [A-Za-z0-9_-]+",
    );
    await client.close();
  });

  test("test_a_rejected_request_without_a_reason_has_only_the_status", async () => {
    const client = _client(() => new Response("<html>not found</html>", { status: 404 }));

    await expectRaises(client.ask("a", NOUL), ClassifierError, /request failed: HTTP 404$/);
    await client.close();
  });

  test("test_a_blocked_input_is_an_error_with_googles_reason", async () => {
    const client = _client(() =>
      jsonResponse(200, {
        prompt_feedback: { block_reason: "safety", block_reason_message: "unsafe input" },
        usage: { total_input_tokens: 3 },
      }),
    );

    await expectRaises(
      client.ask("a", NOUL),
      ClassifierError,
      /blocked the input: safety: unsafe input/,
    );
    expect(client.usage.inputTokens).toBe(3);
    await client.close();
  });

  test("test_a_reply_without_answers_is_an_error", async () => {
    const client = _client(() => jsonResponse(200, { usage: USAGE }));

    await expectRaises(client.ask("a", NOUL), ClassifierError, /no answers/);
    await client.close();
  });

  test("test_a_question_left_unanswered_is_an_error_naming_it", async () => {
    const client = _client(() => _reply(_noul(0.5)));

    await expectRaises(
      client.ask("a", {
        answer: { type: "noul", instructions: "?" },
        other: { type: "noul", instructions: "?" },
      }),
      ClassifierError,
      /no answer for other/,
    );
    await client.close();
  });

  test("test_a_reply_without_usage_counts_no_tokens", async () => {
    const client = _client(() => jsonResponse(200, { answers: { answer: _noul(0.5) } }));
    await client.ask("a", NOUL);

    expect(client.usage.inputTokens).toBe(0);
    await client.close();
  });

  test("test_unreachable_is_an_error", async () => {
    const handler: Handler = () => {
      // Upstream raises httpx.ConnectError.
      throw new TypeError("down");
    };

    const client = _client(handler, { maxRetries: 0 });

    await expectRaises(client.ask("a", NOUL), ClassifierError, /request failed/);
    await client.close();
  });

  test("test_a_broken_tls_connection_is_an_error", async () => {
    const handler: Handler = () => {
      // Upstream raises ssl.SSLError.
      throw new Error("bad record mac");
    };

    const client = _client(handler, { maxRetries: 0 });

    await expectRaises(client.ask("a", NOUL), ClassifierError, /request failed/);
    await client.close();
  });

  test("test_no_answer_in_time_is_an_error", async () => {
    const handler: Handler = async () => {
      await sleep(1);
      return _reply(_noul(0.5));
    };

    const client = _client(handler, { timeout: 0.05 });

    await expectRaises(client.ask("a", NOUL), ClassifierError, /did not answer within 0.05s/);
    await client.close();
  });

  test("test_connect_looks_up_the_model", async () => {
    const seen: [string, string][] = [];

    const handler: Handler = (request) => {
      seen.push([request.method, request.url.pathname]);
      return _model(request);
    };

    const client = _client(handler, { model: "gemini-decision-next" });
    await client.connect();

    expect(seen).toEqual([["GET", "/v1beta/models/gemini-decision-next"]]);
    await client.close();
  });

  test("test_connect_sends_only_once", async () => {
    const seen: string[] = [];

    const handler: Handler = (request) => {
      seen.push(request.url.pathname);
      return _model(request);
    };

    const client = _client(handler);
    await client.connect();
    await client.connect();

    expect(seen.length).toBe(1);
    await client.close();
  });

  test("test_a_refused_connect_carries_googles_reason", async () => {
    const client = _client(() => _failure(404, "models/gemini-decision-1 is not found"));

    await expectRaises(
      client.connect(),
      ClassifierError,
      /could not connect.*HTTP 404: models\/gemini-decision-1/,
    );
    await client.close();
  });

  test("test_a_broken_tls_connection_at_connect_is_an_error", async () => {
    const handler: Handler = () => {
      throw new Error("bad record mac");
    };

    const client = _client(handler, { maxRetries: 0 });

    await expectRaises(client.connect(), ClassifierError, /could not connect/);
    await client.close();
  });

  // DIVERGENCE: upstream reads the `httpx` limits it gives google-genai. The
  // TS client asks through `fetch`, which keeps connections open on its own
  // and has no keep-alive setting to pass (see the client's PORTING NOTES).
  test.skip("test_keeps_idle_connections_open_between_questions", () => {});

  test("test_close_closes_the_connection_pool", async () => {
    // PORTING NOTE: the SDK client is made the first time it's needed, so
    // connect first; upstream checks the httpx client's `is_closed`.
    const clients = httpClients();
    const client = new GoogleDecisionsClient({ apiKey: "key" });
    await client.connect();
    await client.close();
    expect(clients[0]?.closed).toBe(true);
  });

  test("test_needs_an_api_key", () => {
    expect(() => new GoogleDecisionsClient({ apiKey: "" })).toThrow(Error);
  });
});

describe("TestGoogleDecisionsClassifier", () => {
  test("test_yes_no", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.question = _question(request);
      return _reply(_noul(0.95));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const result = (
      await classifier.yesNo("Please leave a message", {
        answer: new YesNoQuestion({ instructions: "is this a voicemail greeting?" }),
      })
    ).answer as YesNoResult;

    expect(result.probability).toBe(0.95);
    expect(seen.question).toEqual({ type: "noul", instructions: "is this a voicemail greeting?" });
    await classifier.client.close();
  });

  test("test_yes_no_says_what_counts_as_each_answer_in_its_criteria", async () => {
    const questions: Record<string, unknown>[] = [];

    const handler: Handler = (request) => {
      questions.push(_question(request));
      return _reply(_noul(0.2));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const both = new YesNoQuestion({
      instructions: "voicemail?",
      yes: "a recording",
      no: "a person",
    });
    await classifier.yesNo("Hello?", { answer: both });
    await classifier.yesNo("Hello?", {
      answer: new YesNoQuestion({ instructions: "voicemail?", yes: "a recording" }),
    });

    expect(questions[0]?.criteria).toEqual({
      true_description: "a recording",
      false_description: "a person",
    });
    expect(questions[1]?.criteria).toEqual({ true_description: "a recording" });
    await classifier.client.close();
  });

  test("test_structured_state_and_instructions_are_sent_as_json", async () => {
    const seen: Record<string, string> = {};

    const handler: Handler = (request) => {
      const body = JSON.parse(request.content);
      seen.input = body.input;
      seen.instructions = body.questions.answer.instructions;
      return _reply(_noul(0.5));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const state = [{ role: "user", content: "hi" }];
    const instructions = { question: "did they greet?", speaker: "user" };
    await classifier.yesNo(state, { answer: new YesNoQuestion({ instructions }) });

    expect(JSON.parse(seen.input as string)).toEqual(state);
    expect(JSON.parse(seen.instructions as string)).toEqual(instructions);
    await classifier.client.close();
  });

  test("test_choice", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.question = _question(request);
      return _reply({
        type: "choice",
        choice: "technical",
        probabilities: { billing: 0.16, technical: 0.83 },
        confidence: 0.83,
      });
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const options = { billing: "payments", technical: { covers: ["outages"] }, sales: null };
    const result = (
      await classifier.choice("Checkout is down", {
        answer: new ChoiceQuestion({ instructions: "which team?", options }),
      })
    ).answer as ChoiceResult;

    expect(result.choice).toBe("technical");
    expect(result.probabilities).toEqual({ billing: 0.16, technical: 0.83, sales: 0.0 });
    expect(result.confidence).toBe(0.83);
    expect(seen.question).toEqual({
      type: "choice",
      instructions: "which team?",
      criteria: {
        billing: "payments",
        technical: '{"covers": ["outages"]}',
        sales: "",
      },
    });
    await classifier.client.close();
  });

  test("test_too_many_options_is_an_error_before_any_request", async () => {
    const sent: MockRequest[] = [];

    const handler: Handler = (request) => {
      sent.push(request);
      return _reply(_noul(1.0));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const options: Record<string, null> = {};
    for (let i = 0; i < GOOGLE_DECISIONS_MAX_CHOICE_OPTIONS + 1; i++) {
      options[`o${i}`] = null;
    }
    await expectRaises(
      classifier.choice("hmm", {
        answer: new ChoiceQuestion({ instructions: "?", options }),
      }),
      ClassifierError,
      /at most 255 options/,
    );
    expect(sent).toEqual([]);
    await classifier.client.close();
  });

  test("test_images_go_after_the_state", async () => {
    const bodies: Record<string, unknown>[] = [];

    const handler: Handler = (request) => {
      bodies.push(JSON.parse(request.content));
      return _reply(_noul(0.99));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const png = new ClassifierImage({ data: bytes("png bytes"), contentType: "image/png" });
    const question = { answer: new YesNoQuestion({ instructions: "is there a red circle?" }) };
    expect(classifier.supportsImages).toBe(true);
    await classifier.yesNo("a camera frame", question, { inputs: [png] });
    await classifier.yesNo("no frame", question);

    expect(bodies[0]?.input).toEqual([
      { type: "text", text: "a camera frame" },
      {
        type: "image",
        data: _b64(bytes("png bytes")),
        mime_type: "image/png",
      },
    ]);
    expect(bodies[1]?.input).toBe("no frame");
    await classifier.client.close();
  });

  test("test_a_clip_goes_where_it_is_given_as_16_khz_wav", async () => {
    const bodies: Record<string, unknown>[] = [];

    const handler: Handler = (request) => {
      bodies.push(JSON.parse(request.content));
      return _reply(_noul(0.1));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const png = new ClassifierImage({ data: bytes("png bytes"), contentType: "image/png" });
    const question = {
      answer: new YesNoQuestion({ instructions: "does the caller sound upset?" }),
    };
    expect(classifier.supportsAudio).toBe(true);

    await classifier.yesNo("a caller", question, { inputs: [_tone(1, 8000), png] });

    const [text, audio, image] = (bodies[0] as { input: Record<string, string>[] }).input;
    expect(text).toEqual({ type: "text", text: "a caller" });
    expect(image?.type).toBe("image");
    expect([audio?.type, audio?.mime_type]).toEqual(["audio", "audio/wav"]);
    // Read the WAV header: channels, sample rate, bits per sample and data size.
    const wav = Uint8Array.from(atob(audio?.data as string), (c) => c.charCodeAt(0));
    const view = new DataView(wav.buffer);
    expect([
      view.getUint32(24, true),
      view.getUint16(22, true),
      view.getUint16(34, true) / 8,
    ]).toEqual([16000, 1, 2]);
    expect(Math.abs(view.getUint32(40, true) / 2 - 16000)).toBeLessThanOrEqual(800);
    await classifier.client.close();
  });

  test("test_each_file_goes_in_the_block_for_its_type", async () => {
    const bodies: Record<string, unknown>[] = [];

    const handler: Handler = (request) => {
      bodies.push(JSON.parse(request.content));
      return _reply(_noul(0.5));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const files = [
      new ClassifierFile({ contentType: "application/pdf", data: bytes("%PDF-1.4") }),
      new ClassifierFile({ contentType: "video/mp4", url: "https://example.com/clip.mp4" }),
      new ClassifierFile({ contentType: "audio/mp3", data: bytes("ID3") }),
      new ClassifierFile({ contentType: "image/gif", data: bytes("GIF89a") }),
    ];

    await classifier.yesNo(
      "a ticket",
      { answer: new YesNoQuestion({ instructions: "?" }) },
      { inputs: files },
    );

    expect((bodies[0] as { input: unknown[] }).input.slice(1)).toEqual([
      { type: "document", mime_type: "application/pdf", data: _b64(bytes("%PDF-1.4")) },
      { type: "video", mime_type: "video/mp4", uri: "https://example.com/clip.mp4" },
      { type: "audio", mime_type: "audio/mp3", data: _b64(bytes("ID3")) },
      { type: "image", mime_type: "image/gif", data: _b64(bytes("GIF89a")) },
    ]);
    await classifier.client.close();
  });

  test("test_the_file_types_are_the_ones_google_reads", async () => {
    const classifier = new GoogleDecisionsClassifier({ client: _client(() => _reply(_noul(0.5))) });

    for (const type of ["application/pdf", "video/mp4", "audio/mp3", "image/gif"]) {
      expect(classifier.fileTypes.has(type)).toBe(true);
    }
    expect(new Set(classifier.fileTypes)).toEqual(
      new Set(Object.keys(GOOGLE_DECISIONS_FILE_TYPES)),
    );
    await classifier.client.close();
  });

  test("test_a_file_of_another_type_is_refused_before_any_request", async () => {
    const sent: MockRequest[] = [];

    const handler: Handler = (request) => {
      sent.push(request);
      return _reply(_noul(0.5));
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const notes = new ClassifierFile({ contentType: "text/plain", data: bytes("notes") });

    await expectRaises(
      classifier.yesNo(
        "notes",
        { answer: new YesNoQuestion({ instructions: "?" }) },
        { inputs: [notes] },
      ),
      ClassifierError,
      /doesn't take text\/plain files/,
    );
    expect(sent).toEqual([]);
    await classifier.client.close();
  });

  test("test_a_choice_outside_the_options_is_an_error", async () => {
    const classifier = new GoogleDecisionsClassifier({
      client: _client(() => _reply({ type: "choice", choice: "maybe", confidence: 0.8 })),
    });
    const question = new ChoiceQuestion({ instructions: "?", options: { yes: null, no: null } });
    await expectRaises(
      classifier.choice("hmm", { answer: question }),
      ClassifierError,
      /Google Decisions chose 'maybe'/,
    );
    await classifier.client.close();
  });

  test("test_an_unusable_probability_is_an_error", async () => {
    const classifier = new GoogleDecisionsClassifier({
      client: _client(() =>
        _reply({
          type: "choice",
          choice: "yes",
          probabilities: { yes: "high", no: 0.1 },
          confidence: 0.8,
        }),
      ),
    });
    const question = new ChoiceQuestion({ instructions: "?", options: { yes: null, no: null } });
    await expectRaises(
      classifier.choice("hmm", { answer: question }),
      ClassifierError,
      /unusable probability/,
    );
    await classifier.client.close();
  });

  test("test_score_keys_probabilities_by_level", async () => {
    const seen: Record<string, unknown> = {};

    const handler: Handler = (request) => {
      seen.question = _question(request);
      return _reply({
        type: "score",
        score: 1.97,
        legend: { "0": "calm", "1": "impatient", "2": '{"level": "angry"}' },
        probabilities: { "0": 0.01, "1": 0.01, "2": 0.98 },
        confidence: 0.98,
      });
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const levels = ["calm", "impatient", { level: "angry" }];
    const result = (
      await classifier.score("This is the third time!", {
        answer: new ScoreQuestion({ instructions: "how upset?", levels }),
      })
    ).answer as ScoreResult;

    expect(result.score).toBe(1.97);
    expect(result.levels.map((level) => [level.level, level.probability])).toEqual([
      ["calm", 0.01],
      ["impatient", 0.01],
      [{ level: "angry" }, 0.98],
    ]);
    expect(result.confidence).toBe(0.98);
    expect(seen.question).toEqual({
      type: "score",
      instructions: "how upset?",
      criteria: ["calm", "impatient", '{"level": "angry"}'],
    });
    await classifier.client.close();
  });

  test("test_a_missing_answer_field_is_an_error", async () => {
    const classifier = new GoogleDecisionsClassifier({
      client: _client(() => _reply({ type: "noul" })),
    });

    await expectRaises(
      classifier.yesNo("a", { answer: new YesNoQuestion({ instructions: "?" }) }),
      ClassifierError,
      /noul/,
    );
    await classifier.client.close();
  });

  test("test_an_answer_of_another_kind_is_an_error", async () => {
    const classifier = new GoogleDecisionsClassifier({
      client: _client(() => _reply({ type: "choice", choice: "yes", confidence: 0.9 })),
    });

    await expectRaises(
      classifier.yesNo("a", { answer: new YesNoQuestion({ instructions: "?" }) }),
      ClassifierError,
      /noul/,
    );
    await classifier.client.close();
  });

  test("test_ask_sends_every_question_in_one_request", async () => {
    const requests: Record<string, unknown>[] = [];

    const handler: Handler = (request) => {
      requests.push(JSON.parse(request.content));
      return _replies({
        greeting: _noul(0.9),
        mood: {
          type: "score",
          score: 0.2,
          probabilities: { "0": 0.8, "1": 0.2 },
          confidence: 0.8,
        },
      });
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    const results = await classifier.ask("Hello there!", {
      greeting: new YesNoQuestion({ instructions: "is this a greeting?" }),
      mood: new ScoreQuestion({ instructions: "how upset?", levels: ["calm", "upset"] }),
    });

    expect(requests.length).toBe(1);
    const questions = (requests[0] as { questions: Record<string, { type: string }> }).questions;
    expect(Object.fromEntries(Object.entries(questions).map(([n, q]) => [n, q.type]))).toEqual({
      greeting: "noul",
      mood: "score",
    });
    expect((results.greeting as YesNoResult).probability).toBe(0.9);
    expect((results.mood as ScoreResult).probability("calm")).toBe(0.8);
    await classifier.client.close();
  });

  test("test_needs_an_api_key_or_a_client", () => {
    expect(() => new GoogleDecisionsClassifier()).toThrow(Error);
  });

  test("test_a_client_of_its_own_takes_the_model_and_timeout", async () => {
    // PORTING NOTE: upstream reads the timeout off the httpx client it built;
    // here the SDK client is made the first time it's needed, so connect
    // first and read the timeout (milliseconds) it was built with.
    const clients = httpClients();
    const classifier = new GoogleDecisionsClassifier({
      apiKey: "key",
      model: "gemini-decision-next",
      timeout: 1.5,
    });
    await classifier.client.connect();
    expect(classifier.model).toBe("gemini-decision-next");
    expect(clients[0]?.options.httpOptions.timeout).toBe(1500);
    await classifier.cleanup();
  });

  test("test_cleanup_closes_only_an_owned_client", async () => {
    let clients = httpClients();
    const owned = new GoogleDecisionsClassifier({ apiKey: "key" });
    await owned.client.connect();
    await owned.cleanup();
    expect(clients[0]?.closed).toBe(true);

    clients = httpClients();
    const shared = new GoogleDecisionsClient({ apiKey: "key" });
    await shared.connect();
    const classifier = new GoogleDecisionsClassifier({ client: shared });
    await classifier.cleanup();
    expect(clients[0]?.closed).toBe(false);
    await shared.close();
  });

  test("test_setup_opens_the_connection", async () => {
    const seen: string[] = [];

    const handler: Handler = (request) => {
      seen.push(request.url.pathname);
      return _model(request);
    };

    const classifier = new GoogleDecisionsClassifier({ client: _client(handler) });
    await classifier.setup(new TaskManager());

    expect(seen).toEqual(["/v1beta/models/gemini-decision-1"]);
    await classifier.client.close();
  });

  test("test_a_failed_connect_at_setup_is_only_a_warning", async () => {
    const handler: Handler = () => {
      throw new TypeError("down");
    };

    const classifier = new GoogleDecisionsClassifier({
      client: _client(handler, { maxRetries: 0 }),
    });
    await classifier.setup(new TaskManager());
    await classifier.client.close();
  });

  test("test_a_shared_client_connects_once", async () => {
    const connects: string[] = [];

    const handler: Handler = (request) => {
      connects.push(request.url.pathname);
      return _model(request);
    };

    const client = _client(handler);
    const first = new GoogleDecisionsClassifier({ client });
    const second = new GoogleDecisionsClassifier({ client });
    const taskManager = new TaskManager();
    await gather(
      () => first.setup(taskManager),
      () => second.setup(taskManager),
    );
    await first.setup(taskManager);

    expect(connects.length).toBe(1);
    await client.close();
  });

  test("test_every_call_reports_its_time_and_tokens", async () => {
    const client = _client(() => _reply(_noul(0.9)));
    const classifier = new GoogleDecisionsClassifier({ client, name: "voicemail" });
    const reported = new Event();
    const seen: MetricsData[] = [];

    classifier.eventHandler("on_metrics", async (_classifier: unknown, data: MetricsData[]) => {
      seen.push(...data);
      reported.set();
    });

    await classifier.yesNo("hello", {
      answer: new YesNoQuestion({ instructions: "a greeting?" }),
    });
    await waitFor(() => reported.wait(), 1);

    expect(seen.length).toBe(2);
    const [processing, usage] = seen as [ProcessingMetricsData, LLMUsageMetricsData];
    expect(processing).toBeInstanceOf(ProcessingMetricsData);
    expect([processing.processor, processing.model]).toEqual(["voicemail", "gemini-decision-1"]);
    expect(usage).toBeInstanceOf(LLMUsageMetricsData);
    expect([usage.value.promptTokens, usage.value.totalTokens]).toEqual([12, 12]);
    await client.close();
  });
});

// Live tests need a Google key, as upstream (skipped when GOOGLE_API_KEY is not set).
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

describe.skipIf(!GOOGLE_API_KEY)("TestGoogleDecisionsLive", () => {
  test("test_three_questions", async () => {
    const classifier = new GoogleDecisionsClassifier({ apiKey: GOOGLE_API_KEY as string });
    try {
      await classifier.client.connect();
      const results = await classifier.ask(
        "Hi, you've reached Sam. I can't take your call right now, leave a message.",
        {
          voicemail: new YesNoQuestion({ instructions: "is this a voicemail greeting?" }),
          turn: new ChoiceQuestion({
            instructions: "is the speaker's turn over?",
            options: { complete: "finished", short: "a brief pause" },
          }),
          mood: new ScoreQuestion({
            instructions: "how upset is the speaker?",
            levels: ["calm", "impatient", "angry"],
          }),
        },
      );
      expect((results.voicemail as YesNoResult).probability).toBeGreaterThan(0.5);
      const turn = results.turn as ChoiceResult;
      expect(["complete", "short"]).toContain(turn.choice);
      const total = Object.values(turn.probabilities).reduce((a, b) => a + b, 0);
      expect(Math.abs(total - 1.0)).toBeLessThan(0.05);
      const score = (results.mood as ScoreResult).score;
      expect(score >= 0 && score <= 2).toBe(true);
      expect(classifier.client.usage.inputTokens).toBeGreaterThan(0);
    } finally {
      await classifier.cleanup();
    }
  });

  test("test_a_question_about_an_image", async () => {
    const classifier = new GoogleDecisionsClassifier({ apiKey: GOOGLE_API_KEY as string });
    const question = {
      red: new YesNoQuestion({ instructions: "Is there a red circle in the image?" }),
    };
    try {
      const red = await classifier.yesNo("A camera frame.", question, {
        inputs: [_circle("red")],
      });
      const blue = await classifier.yesNo("A camera frame.", question, {
        inputs: [_circle("blue")],
      });
      expect(red.red?.isYes).toBe(true);
      expect(blue.red?.isYes).toBe(false);
    } finally {
      await classifier.cleanup();
    }
  });

  test("test_a_question_about_a_clip", async () => {
    const classifier = new GoogleDecisionsClassifier({ apiKey: GOOGLE_API_KEY as string });
    const question = {
      speech: new YesNoQuestion({ instructions: "Is a person speaking in this clip?" }),
    };
    try {
      const results = await classifier.yesNo("A clip of audio.", question, {
        inputs: [_tone(2)],
      });
      expect(results.speech?.isYes).toBe(false);
    } finally {
      await classifier.cleanup();
    }
  });

  // The invoice PDF is drawn with Pillow upstream; there is no image or PDF library here.
  test.skip("test_questions_about_a_pdf_and_a_video", () => {
    void FIRE_VIDEO;
  });
});
