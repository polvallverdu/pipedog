// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_zoom_decisions.py

import { describe, expect, mock, test } from "bun:test";
import { deflateSync } from "node:zlib";

import * as asyncio from "@pipedog/asyncio";
import { Event, gather, waitFor } from "@pipedog/asyncio";
import * as wire from "../../zoom-ai/src/decisions.ts";
import {
  ChoiceQuestion,
  ClassifierError,
  ClassifierImage,
  ScoreQuestion,
  YesNoQuestion,
} from "../src/classifiers/base_classifier.ts";
import { bytesToBase64, type HttpClient } from "../src/classifiers/http_client.ts";
import {
  ZOOM_DECISIONS_MAX_CHOICE_OPTIONS,
  ZOOM_DECISIONS_MAX_IMAGES,
  ZOOM_DECISIONS_MAX_QUESTIONS,
  ZOOM_DECISIONS_MAX_SCORE_LEVELS,
  ZoomDecisionsClassifier,
  type ZoomDecisionsClassifierOptions,
} from "../src/classifiers/zoom/decisions/classifier.ts";
import {
  ZoomDecisionsClient,
  type ZoomDecisionsClientOptions,
} from "../src/classifiers/zoom/decisions/client.ts";
import {
  LLMUsageMetricsData,
  type MetricsData,
  ProcessingMetricsData,
} from "../src/metrics/metrics.ts";
import { TaskManager } from "../src/utils/asyncio/task_manager.ts";

const USAGE = { input_units: 12, output_units: 1, unit_type: "tokens", details: {} };
const PREDICATE = [{ type: "predicate", name: "answer", instructions: "?" }];

/** What a handler sees of a request (the parts of `httpx.Request` the tests read). */
interface MockRequest {
  url: URL;
  method: string;
  headers: Headers;
  content: string;
}

type Handler = (request: MockRequest) => Response | Promise<Response>;

// PORTING NOTE: core loads the Zoom wire conversions from `@pipedog/zoom-ai/decisions`, which
// core cannot resolve from its own tests, so every classifier is given them directly.
function _classifier(options: ZoomDecisionsClassifierOptions = {}): ZoomDecisionsClassifier {
  return new ZoomDecisionsClassifier({ wire, ...options });
}

/** The protected HTTP client of a decisions client. */
function http(client: ZoomDecisionsClient): HttpClient {
  return (client as unknown as { _http: HttpClient })._http;
}

/** Point a client's requests at `handler` (upstream swaps in an httpx.MockTransport). */
function mockTransport(client: ZoomDecisionsClient, handler: Handler): void {
  http(client).transport = async (input, init) => {
    const headers = new Headers(init?.headers);
    return await handler({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers,
      content: typeof init?.body === "string" ? init.body : "",
    });
  };
}

/** A client whose requests `handler` answers instead of Zoom. */
function _client(
  handler: Handler,
  options: Partial<ZoomDecisionsClientOptions> = {},
): ZoomDecisionsClient {
  const client = new ZoomDecisionsClient({ apiKey: "key", ...options });
  mockTransport(client, handler);
  return client;
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function _reply(answers: Record<string, unknown>[], usage: unknown = USAGE): Response {
  return jsonResponse(200, {
    answers,
    model: "zoom-decisions",
    request_id: "ZOAP1",
    usage,
  });
}

function _predicate(probability: number, name = "answer"): Record<string, unknown> {
  return { type: "predicate", name, probability };
}

function _failure(
  status: number,
  message: string,
  reason = "INVALID_INPUT",
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(status, { code: status, reason, message, metadata: {} }, headers);
}

/**
 * Skip the client's waits between retries, and return how long each would have been
 * (upstream monkeypatches `asyncio.sleep` in the client module).
 */
async function withNoSleep(body: (waits: number[]) => Promise<void>): Promise<void> {
  const waits: number[] = [];
  const original = { ...asyncio };
  mock.module("@pipedog/asyncio", () => ({
    ...original,
    sleep: async (seconds: number): Promise<void> => {
      waits.push(seconds);
    },
  }));
  try {
    await body(waits);
  } finally {
    mock.module("@pipedog/asyncio", () => original);
  }
}

// PORTING NOTE: upstream draws the circle with Pillow and saves a JPEG. There
// is no image library here, so the circle is encoded by hand as a PNG.

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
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
  out.set(new TextEncoder().encode(type), 4);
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
    raw[row] = 0;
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

/** `pytest.raises(E, match=...)`: the promise rejects with `E` whose message matches. */
async function expectRaises(
  promise: Promise<unknown>,
  errorType: new (...args: never[]) => Error,
  match?: RegExp | string,
): Promise<Error> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(errorType);
  if (match !== undefined) {
    expect((error as Error).message).toMatch(match);
  }
  return error as Error;
}

describe("TestZoomDecisionsClient", () => {
  test("test_sends_questions_to_the_decide_endpoint_with_auth_and_tracking", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.headers = request.headers;
      seen.body = JSON.parse(request.content);
      return _reply([_predicate(0.9)]);
    };

    const client = _client(handler);
    const [answers, usage] = await client.ask("hello", PREDICATE);

    expect(answers.answer).toEqual(_predicate(0.9));
    expect([usage.inputTokens, usage.outputTokens]).toEqual([12, 1]);
    expect(seen.url).toBe("https://api.zoom.us/v2/aiservices/decisions/decide");
    const headers = seen.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer key");
    expect(headers.get("x-zm-trackingid")?.startsWith("zoom_ai_community_pipecat_")).toBe(true);
    expect(seen.body).toEqual({ model: "zoom-decisions", input: "hello", questions: PREDICATE });
    await client.close();
  });

  test("test_the_url_model_and_options_shape_the_request", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.body = JSON.parse(request.content);
      return _reply([_predicate(0.9)]);
    };

    const client = _client(handler, {
      url: "https://example.com/decide",
      model: "zoom-decisions-pro",
    });
    await client.ask("hello", PREDICATE, { enable_image_input: true });

    const body = seen.body as Record<string, unknown>;
    expect(seen.url).toBe("https://example.com/decide");
    expect(body.model).toBe("zoom-decisions-pro");
    expect(body.enable_image_input).toBe(true);
    await client.close();
  });

  test("test_answers_are_matched_to_questions_by_name", async () => {
    const client = _client(() => _reply([_predicate(0.2, "b"), _predicate(0.8, "a")]));
    const [answers] = await client.ask("x", [
      { type: "predicate", name: "a", instructions: "?" },
      { type: "predicate", name: "b", instructions: "?" },
    ]);

    expect(Object.keys(answers)).toEqual(["a", "b"]);
    expect(answers.a?.probability).toBe(0.8);
    expect(answers.b?.probability).toBe(0.2);
    await client.close();
  });

  test("test_counts_tokens_over_requests_cached_ones_too", async () => {
    const usage = { ...USAGE, details: { cached_input_tokens: 8 } };
    const client = _client(() => _reply([_predicate(0.5)], usage));
    await client.ask("a", PREDICATE);
    await client.ask("b", PREDICATE);

    expect(client.usage.inputTokens).toBe(24);
    expect(client.usage.outputTokens).toBe(2);
    expect(client.usage.cachedInputTokens).toBe(16);
    await client.close();
  });

  for (const [index, usage] of ["none", { input_units: "12", details: [] }].entries()) {
    test(`test_usage_that_cant_be_read_counts_as_none[${index}]`, async () => {
      const client = _client(() => _reply([_predicate(0.5)], usage));
      const [, requestUsage] = await client.ask("a", PREDICATE);

      expect(requestUsage.inputTokens).toBe(0);
      expect(client.usage.cachedInputTokens).toBe(0);
      await client.close();
    });
  }

  for (const busy of [429, 503]) {
    test(`test_retries_when_busy[${busy}]`, async () => {
      await withNoSleep(async (waits) => {
        const statuses = [busy, busy];

        const handler = (_request: MockRequest): Response => {
          const status = statuses.shift();
          if (status !== undefined) {
            return _failure(status, "busy", "SERVICE_UNAVAILABLE");
          }
          return _reply([_predicate(0.7)]);
        };

        const client = _client(handler);
        const [answers] = await client.ask("a", PREDICATE);

        expect(answers.answer?.probability).toBe(0.7);
        expect(waits).toEqual([0.25, 0.5]);
        await client.close();
      });
    });
  }

  test("test_waits_as_long_as_retry_after_asks", async () => {
    await withNoSleep(async (waits) => {
      const statuses = [503];

      const handler = (_request: MockRequest): Response => {
        if (statuses.shift()) {
          return _failure(503, "busy", "SERVICE_UNAVAILABLE", { "Retry-After": "1.5" });
        }
        return _reply([_predicate(0.7)]);
      };

      const client = _client(handler);
      await client.ask("a", PREDICATE);

      expect(waits).toEqual([1.5]);
      await client.close();
    });
  });

  test("test_gives_up_at_once_when_retry_after_is_past_the_timeout", async () => {
    await withNoSleep(async (waits) => {
      const client = _client(
        () =>
          _failure(503, "temporarily unavailable", "SERVICE_UNAVAILABLE", { "Retry-After": "10" }),
        { timeout: 2.0 },
      );

      await expectRaises(
        client.ask("a", PREDICATE),
        ClassifierError,
        /busy \(HTTP 503: temporarily unavailable/,
      );
      expect(waits).toEqual([]);
      await client.close();
    });
  });

  test("test_gives_up_after_max_retries_with_zooms_reason", async () => {
    await withNoSleep(async () => {
      const client = _client(() => _failure(429, "Too many requests"), { maxRetries: 2 });

      await expectRaises(
        client.ask("a", PREDICATE),
        ClassifierError,
        /busy \(HTTP 429: Too many requests .*3 attempts/,
      );
      await client.close();
    });
  });

  test("test_a_rejected_request_carries_zooms_reason_and_the_tracking_id", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.tracking_id = request.headers.get("x-zm-trackingid");
      return _failure(400, "questions[0].instructions is required");
    };

    const client = _client(handler);

    const error = await expectRaises(client.ask("a", PREDICATE), ClassifierError);
    expect(error.message).toContain(
      "rejected the request: HTTP 400: questions[0].instructions is required",
    );
    expect(error.message).toContain(`tracking_id=${seen.tracking_id}`);
    await client.close();
  });

  test("test_a_rejected_request_without_a_reason_has_only_the_status", async () => {
    const client = _client(() => new Response("<html>bad gateway</html>", { status: 502 }));

    await expectRaises(
      client.ask("a", PREDICATE),
      ClassifierError,
      /rejected the request: HTTP 502 \(tracking_id=/,
    );
    await client.close();
  });

  test("test_a_reply_that_is_not_json_is_an_error", async () => {
    const client = _client(() => new Response("<html>busy</html>", { status: 200 }));

    await expectRaises(client.ask("a", PREDICATE), ClassifierError, "not valid JSON");
    await client.close();
  });

  test("test_a_reply_that_is_not_an_object_is_an_error", async () => {
    const client = _client(() => jsonResponse(200, []));

    await expectRaises(client.ask("a", PREDICATE), ClassifierError, "not a JSON object");
    await client.close();
  });

  test("test_a_reply_without_answers_is_an_error", async () => {
    const client = _client(() => jsonResponse(200, { model: "zoom-decisions" }));

    await expectRaises(client.ask("a", PREDICATE), ClassifierError, "no answers");
    await client.close();
  });

  test("test_a_question_left_unanswered_is_an_error", async () => {
    const client = _client(() => _reply([_predicate(0.5, "other"), { name: null }]));

    await expectRaises(client.ask("a", PREDICATE), ClassifierError, "no answer for answer");
    await client.close();
  });

  test("test_no_answer_in_time_is_an_error", async () => {
    const slow = async (_request: MockRequest): Promise<Response> => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return _reply([_predicate(0.5)]);
    };

    const client = _client(slow, { timeout: 0.05 });

    await expectRaises(client.ask("a", PREDICATE), ClassifierError, "did not answer within 0.05s");
    await client.close();
  });

  // Upstream parametrizes over httpx.ConnectError and ssl.SSLError; fetch reports both as a
  // thrown error.
  for (const [index, error] of [new TypeError("down"), new Error("bad record mac")].entries()) {
    test(`test_unreachable_is_an_error[${index}]`, async () => {
      const handler = (_request: MockRequest): Response => {
        throw error;
      };

      const client = _client(handler);

      await expectRaises(client.ask("a", PREDICATE), ClassifierError, "request failed");
      await expectRaises(client.connect(), ClassifierError, "could not connect");
      await client.close();
    });
  }

  test("test_connect_opens_the_connection_once_without_asking", async () => {
    const seen: [string, string][] = [];

    const handler = (request: MockRequest): Response => {
      seen.push([request.method, request.url.pathname]);
      return new Response(null, { status: 200 });
    };

    const client = _client(handler);
    await client.connect();
    await client.connect();

    expect(seen).toEqual([["OPTIONS", "/v2/aiservices/decisions/decide"]]);
    await client.close();
  });

  // DIVERGENCE: upstream reads the keepalive_expiry of its httpx connection limits. Requests go
  // through fetch here, which leaves connection reuse to the runtime.
  test.skip("test_keeps_idle_connections_open_between_questions", () => {});

  test("test_needs_an_api_key", () => {
    expect(() => new ZoomDecisionsClient({ apiKey: "" })).toThrow(Error);
  });
});

function _questions(request: MockRequest): Record<string, unknown>[] {
  return JSON.parse(request.content).questions;
}

describe("TestZoomDecisionsClassifier", () => {
  test("test_yes_no", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.questions = _questions(request);
      return _reply([_predicate(0.95)]);
    };

    const classifier = _classifier({ client: _client(handler) });
    const result = (
      await classifier.yesNo("Please leave a message", {
        answer: new YesNoQuestion({ instructions: "is this a voicemail greeting?" }),
      })
    ).answer;

    expect(result?.probability).toBe(0.95);
    expect(seen.questions).toEqual([
      {
        type: "predicate",
        name: "answer",
        instructions: "is this a voicemail greeting?",
      },
    ]);
    await classifier.client.close();
  });

  test("test_structured_state_is_sent_as_json", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.input = JSON.parse(request.content).input;
      return _reply([_predicate(0.5)]);
    };

    const classifier = _classifier({ client: _client(handler) });
    const state = [{ role: "user", content: "hi" }];
    await classifier.yesNo(state, { answer: new YesNoQuestion({ instructions: "a greeting?" }) });

    expect(JSON.parse(seen.input as string)).toEqual(state);
    await classifier.client.close();
  });

  test("test_choice", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.questions = _questions(request);
      return _reply([
        {
          type: "choice",
          name: "answer",
          choice: "technical",
          probabilities: [
            { value: "billing", probability: 0.16 },
            { value: "technical", probability: 0.83 },
          ],
        },
      ]);
    };

    const classifier = _classifier({ client: _client(handler) });
    const options = { billing: "payments", technical: null, sales: null };
    const result = (
      await classifier.choice("Checkout is down", {
        answer: new ChoiceQuestion({ instructions: "which team?", options }),
      })
    ).answer;

    expect(result?.choice).toBe("technical");
    expect(result?.probabilities).toEqual({ billing: 0.16, technical: 0.83, sales: 0.0 });
    expect(result?.confidence).toBe(0.83);
    expect((seen.questions as Record<string, unknown>[])[0]?.choices).toEqual([
      { value: "billing", description: "payments" },
      { value: "technical" },
      { value: "sales" },
    ]);
    await classifier.client.close();
  });

  test("test_score", async () => {
    const classifier = _classifier({
      client: _client(() =>
        _reply([
          {
            type: "score",
            name: "answer",
            score: 1.9,
            probabilities: [
              { value: 0, probability: 0.05 },
              { value: 1, probability: 0.0 },
              { value: 2, probability: 0.95 },
            ],
          },
        ]),
      ),
    });
    const levels = ["calm", "impatient", "angry"];
    const result = (
      await classifier.score("This is the third time!", {
        answer: new ScoreQuestion({ instructions: "how upset?", levels }),
      })
    ).answer;

    expect(result?.score).toBe(1.9);
    expect(result?.probability("angry")).toBe(0.95);
    expect(result?.confidence).toBe(0.95);
    await classifier.client.close();
  });

  test("test_images_go_in_a_user_message_and_turn_on_image_input", async () => {
    const bodies: Record<string, unknown>[] = [];

    const handler = (request: MockRequest): Response => {
      bodies.push(JSON.parse(request.content));
      return _reply([_predicate(0.99)]);
    };

    const classifier = _classifier({ client: _client(handler) });
    const pngBytes = new TextEncoder().encode("png bytes");
    const png = new ClassifierImage({ data: pngBytes, contentType: "image/png" });
    const question = {
      answer: new YesNoQuestion({ instructions: "is there a red circle?" }),
    };
    expect(classifier.supportsImages).toBe(true);

    await classifier.yesNo("a camera frame", question, { inputs: [png] });
    await classifier.yesNo("no frame", question);

    expect(bodies[0]?.enable_image_input).toBe(true);
    expect(bodies[0]?.input).toEqual([
      {
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: `data:image/png;base64,${bytesToBase64(pngBytes)}`,
          },
          { type: "input_text", text: "a camera frame" },
        ],
      },
    ]);
    expect("enable_image_input" in (bodies[1] as object)).toBe(false);
    expect(bodies[1]?.input).toBe("no frame");
    await classifier.client.close();
  });

  const limitCases: [
    string,
    Record<string, YesNoQuestion | ChoiceQuestion | ScoreQuestion>,
    ClassifierImage[],
    string,
  ][] = [
    [
      "questions",
      Object.fromEntries(
        Array.from({ length: 11 }, (_, i) => [`q${i}`, new YesNoQuestion({ instructions: "?" })]),
      ),
      [],
      `at most ${ZOOM_DECISIONS_MAX_QUESTIONS} questions`,
    ],
    [
      "options",
      {
        answer: new ChoiceQuestion({
          instructions: "?",
          options: Object.fromEntries(
            Array.from({ length: ZOOM_DECISIONS_MAX_CHOICE_OPTIONS + 1 }, (_, i) => [
              `o${i}`,
              null,
            ]),
          ),
        }),
      },
      [],
      "at most 255 options, got 256 for 'answer'",
    ],
    [
      "levels",
      {
        answer: new ScoreQuestion({
          instructions: "?",
          levels: Array.from({ length: ZOOM_DECISIONS_MAX_SCORE_LEVELS + 1 }, (_, i) => `l${i}`),
        }),
      },
      [],
      "at most 10 levels, got 11 for 'answer'",
    ],
    [
      "images",
      { answer: new YesNoQuestion({ instructions: "?" }) },
      Array.from(
        { length: ZOOM_DECISIONS_MAX_IMAGES + 1 },
        () =>
          new ClassifierImage({ data: new TextEncoder().encode("x"), contentType: "image/png" }),
      ),
      "at most 4 images",
    ],
  ];
  for (const [id, questions, images, match] of limitCases) {
    test(`test_a_request_past_zooms_limits_is_an_error_before_any_request[${id}]`, async () => {
      const sent: MockRequest[] = [];

      const handler = (request: MockRequest): Response => {
        sent.push(request);
        return _reply([_predicate(1.0)]);
      };

      const classifier = _classifier({ client: _client(handler) });
      await expectRaises(
        classifier.ask("hmm", questions, { inputs: images }),
        ClassifierError,
        match,
      );
      expect(sent).toEqual([]);
      await classifier.client.close();
    });
  }

  test("test_a_refusal_is_an_error_naming_the_question", async () => {
    const classifier = _classifier({
      client: _client(() => _reply([{ type: "refusal", name: "answer" }])),
    });

    await expectRaises(
      classifier.yesNo("a", { answer: new YesNoQuestion({ instructions: "?" }) }),
      ClassifierError,
      "refused to answer 'answer'",
    );
    await classifier.client.close();
  });

  test("test_ask_sends_every_question_in_one_request", async () => {
    const requests: Record<string, unknown>[] = [];

    const handler = (request: MockRequest): Response => {
      requests.push(JSON.parse(request.content));
      return _reply([
        _predicate(0.9, "greeting"),
        {
          type: "score",
          name: "mood",
          score: 0.2,
          probabilities: [
            { value: 0, probability: 0.8 },
            { value: 1, probability: 0.2 },
          ],
        },
      ]);
    };

    const classifier = _classifier({ client: _client(handler) });
    const results = await classifier.ask("Hello there!", {
      greeting: new YesNoQuestion({ instructions: "is this a greeting?" }),
      mood: new ScoreQuestion({ instructions: "how upset?", levels: ["calm", "upset"] }),
    });

    expect(requests.length).toBe(1);
    expect(
      ((requests[0] as Record<string, unknown>).questions as Record<string, unknown>[]).map(
        (q) => q.name,
      ),
    ).toEqual(["greeting", "mood"]);
    expect((results.greeting as { probability: number }).probability).toBe(0.9);
    expect((results.mood as { probability(level: string): number }).probability("calm")).toBe(0.8);
    await classifier.client.close();
  });

  test("test_needs_an_api_key_or_a_client", () => {
    expect(() => _classifier()).toThrow(Error);
  });

  test("test_a_client_of_its_own_takes_the_model_url_and_timeout", async () => {
    const seen: string[] = [];

    const classifier = _classifier({
      apiKey: "key",
      model: "zoom-decisions-pro",
      url: "https://example.com/decide",
      timeout: 1.5,
    });
    mockTransport(classifier.client, (request) => {
      seen.push(String(request.url));
      return new Response(null, { status: 200 });
    });
    await classifier.client.connect();

    expect(classifier.model).toBe("zoom-decisions-pro");
    expect(seen).toEqual(["https://example.com/decide"]);
    // Upstream reads the timeout off the httpx client it built.
    expect((http(classifier.client) as unknown as { _timeout: number })._timeout).toBe(1.5);
    await classifier.cleanup();
  });

  test("test_cleanup_closes_only_an_owned_client", async () => {
    const owned = _classifier({ apiKey: "key" });
    await owned.cleanup();
    expect(http(owned.client).isClosed).toBe(true);

    const shared = new ZoomDecisionsClient({ apiKey: "key" });
    const classifier = _classifier({ client: shared });
    await classifier.cleanup();
    expect(http(shared).isClosed).toBe(false);
    await shared.close();
  });

  test("test_setup_opens_the_connection_and_a_shared_client_connects_once", async () => {
    const connects: string[] = [];

    const handler = (request: MockRequest): Response => {
      connects.push(request.method);
      return new Response(null, { status: 200 });
    };

    const client = _client(handler);
    const first = _classifier({ client });
    const second = _classifier({ client });
    const taskManager = new TaskManager();
    await gather(
      () => first.setup(taskManager),
      () => second.setup(taskManager),
    );

    expect(connects).toEqual(["OPTIONS"]);
    await client.close();
  });

  test("test_a_failed_connect_at_setup_is_only_a_warning", async () => {
    const handler = (_request: MockRequest): Response => {
      throw new TypeError("down");
    };

    const classifier = _classifier({ client: _client(handler) });
    await classifier.setup(new TaskManager());
    await classifier.client.close();
  });

  test("test_every_call_reports_its_time_and_tokens", async () => {
    const usage = { ...USAGE, details: { cached_input_tokens: 8 } };
    const client = _client(() => _reply([_predicate(0.9)], usage));
    const classifier = _classifier({ client, name: "voicemail" });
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
    const [processing, usageMetrics] = seen as [ProcessingMetricsData, LLMUsageMetricsData];
    expect(processing).toBeInstanceOf(ProcessingMetricsData);
    expect([processing.processor, processing.model]).toEqual(["voicemail", "zoom-decisions"]);
    expect(usageMetrics).toBeInstanceOf(LLMUsageMetricsData);
    const value = usageMetrics.value;
    expect([value.promptTokens, value.completionTokens, value.totalTokens]).toEqual([12, 1, 13]);
    expect(value.cacheReadInputTokens).toBe(8);
    await client.close();
  });
});

// Live tests need a Zoom key, as upstream (skipped when ZOOM_AI_API_KEY is not set).
const ZOOM_AI_API_KEY = process.env.ZOOM_AI_API_KEY;

describe.skipIf(!ZOOM_AI_API_KEY)("TestZoomDecisionsLive", () => {
  for (const model of ["zoom-decisions", "zoom-decisions-pro"]) {
    test(`test_three_questions[${model}]`, async () => {
      const classifier = _classifier({
        apiKey: ZOOM_AI_API_KEY as string,
        model,
      });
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
        const voicemail = results.voicemail as { probability: number };
        const turn = results.turn as { choice: string; probabilities: Record<string, number> };
        const mood = results.mood as { score: number };
        expect(voicemail.probability).toBeGreaterThan(0.5);
        expect(["complete", "short"]).toContain(turn.choice);
        const total = Object.values(turn.probabilities).reduce((a, b) => a + b, 0);
        expect(Math.abs(total - 1.0)).toBeLessThan(0.05);
        expect(mood.score).toBeGreaterThanOrEqual(0);
        expect(mood.score).toBeLessThanOrEqual(2);
        expect(classifier.client.usage.inputTokens).toBeGreaterThan(0);
      } finally {
        await classifier.cleanup();
      }
    });
  }

  test("test_a_question_about_an_image", async () => {
    const classifier = _classifier({ apiKey: ZOOM_AI_API_KEY as string });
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
});
