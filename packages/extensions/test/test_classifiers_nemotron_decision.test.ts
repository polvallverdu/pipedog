// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_classifiers_nemotron_decision.py

import { describe, expect, mock, test } from "bun:test";

import * as asyncio from "@pipedog/asyncio";
import { Event, gather, sleep, waitFor } from "@pipedog/asyncio";
import {
  ChoiceQuestion,
  ClassifierAudio,
  ClassifierError,
  ClassifierImage,
  ScoreQuestion,
  YesNoQuestion,
} from "@pipedog/core/classifiers/base_classifier";
import { type HttpClient, HttpError } from "@pipedog/core/classifiers/http_client";
import {
  NEMOTRON_DECISION_MAX_OPTIONS,
  NEMOTRON_DECISION_MAX_QUESTIONS,
  NemotronDecisionClassifier,
} from "@pipedog/core/classifiers/nvidia/nemotron_decision/classifier";
import {
  DEFAULT_MODEL,
  NemotronDecisionClient,
  type NemotronDecisionClientOptions,
} from "@pipedog/core/classifiers/nvidia/nemotron_decision/client";
import {
  TranscriptionFrame,
  UserStartedSpeakingFrame,
  UserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  LLMUsageMetricsData,
  type MetricsData,
  ProcessingMetricsData,
} from "@pipedog/core/metrics/metrics";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TURN_COMPLETION_QUESTION } from "@pipedog/core/turns/user_stop/classifier_user_turn_stop_strategy";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

import { VOICEMAIL_QUESTION, VoicemailDetector } from "../src/voicemail_detector.ts";

const USAGE = { input_tokens: 12, output_tokens: 0 };
const NOUL = { answer: { type: "noul", instructions: "?" } };

/** What a handler sees of a request (the parts of `httpx.Request` the tests read). */
interface MockRequest {
  url: URL;
  method: string;
  headers: Headers;
  content: string;
}

type Handler = (request: MockRequest) => Response | Promise<Response>;

/** The protected HTTP client of a Nemotron Decision client. */
function http(client: NemotronDecisionClient): HttpClient {
  return (client as unknown as { _http: HttpClient })._http;
}

/** A client whose requests `handler` answers instead of the server. */
function _client(
  handler: Handler,
  options: NemotronDecisionClientOptions = {},
): NemotronDecisionClient {
  const opts: NemotronDecisionClientOptions = { ...options };
  // Python's `kwargs.setdefault("api_key", "key")`: only a missing key gets the default.
  if (!("apiKey" in opts)) {
    opts.apiKey = "key";
  }
  const client = new NemotronDecisionClient(opts);
  // Upstream swaps in an httpx.MockTransport.
  http(client).transport = async (input, init) => {
    const headers = new Headers(init?.headers);
    return await handler({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers,
      content: typeof init?.body === "string" ? init.body : "",
    });
  };
  return client;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function _reply(answers: unknown, usage: unknown = USAGE): Response {
  const body: Record<string, unknown> = { model: DEFAULT_MODEL, answers };
  if (usage !== null) {
    body.usage = usage;
  }
  return jsonResponse(200, body);
}

function _noul(probability: number): Record<string, unknown> {
  return {
    type: "noul",
    noul: probability,
    probabilities: { yes: probability, no: 1 - probability },
    confidence: Math.max(probability, 1 - probability),
  };
}

function _failure(status: number, message: string, param: string | null = null): Response {
  return jsonResponse(status, {
    error: { message, type: "invalid_request_error", param, code: null },
  });
}

function _models(_request: MockRequest): Response {
  return jsonResponse(200, { object: "list", data: [{ id: DEFAULT_MODEL }] });
}

/** Upstream raises `httpx.ConnectError`, an `httpx.HTTPError`. */
class ConnectError extends HttpError {
  override name = "ConnectError";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

/** Equivalent of `monkeypatch.setattr("...client.asyncio.sleep", fn)`. */
async function withPatchedSleep(
  fn: (seconds: number) => Promise<void>,
  body: () => Promise<void>,
): Promise<void> {
  const original = { ...asyncio };
  mock.module("@pipedog/asyncio", () => ({ ...original, sleep: fn }));
  try {
    await body();
  } finally {
    mock.module("@pipedog/asyncio", () => original);
  }
}

/** The classifier's protected client's protected fields. */
function internals(client: NemotronDecisionClient): { _timeout: number } {
  return client as unknown as { _timeout: number };
}

describe("TestNemotronDecisionClient", () => {
  test("test_sends_questions_to_the_systemone_endpoint_with_auth", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.auth = request.headers.get("Authorization");
      seen.body = JSON.parse(request.content);
      return _reply({ answer: _noul(0.9) });
    };

    const client = _client(handler);
    const [answers, usage] = await client.ask("hello", {
      answer: { type: "noul", instructions: "a greeting?" },
    });

    expect(answers.answer?.noul).toBe(0.9);
    expect([usage.inputTokens, usage.outputTokens]).toEqual([12, 0]);
    expect(seen.url).toBe("https://integrate.api.nvidia.com/v1/systemone");
    expect(seen.auth).toBe("Bearer key");
    expect(seen.body).toEqual({
      model: "nvidia/nemotron-3.5-decision-8b",
      state: "hello",
      questions: { answer: { type: "noul", instructions: "a greeting?" } },
    });
    await client.close();
  });

  test("test_the_base_url_and_model_pick_where_questions_go", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.model = (JSON.parse(request.content) as Record<string, unknown>).model;
      return _reply({ answer: _noul(0.9) });
    };

    const client = _client(handler, {
      baseUrl: "https://api.deepinfra.com/v1",
      model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4",
    });
    await client.ask("a", NOUL);

    expect(seen).toEqual({
      url: "https://api.deepinfra.com/v1/systemone",
      model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4",
    });
    await client.close();
  });

  test("test_a_self_hosted_server_needs_no_api_key", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.auth = request.headers.get("Authorization");
      return _reply({ answer: _noul(0.4) });
    };

    const client = _client(handler, { apiKey: null, baseUrl: "http://localhost:30000/v1" });
    const [answers] = await client.ask("a", NOUL);

    expect(answers.answer?.noul).toBe(0.4);
    expect(seen).toEqual({ url: "http://localhost:30000/v1/systemone", auth: null });
    await client.close();
  });

  for (const baseUrl of [
    "https://integrate.api.nvidia.com/v1",
    "https://integrate.api.nvidia.com/v1/",
  ]) {
    test(`test_nvidias_api_catalog_needs_an_api_key[${baseUrl}]`, () => {
      expect(() => new NemotronDecisionClient({ baseUrl })).toThrow(/API key/);
      expect(() => new NemotronDecisionClient({ apiKey: "", baseUrl })).toThrow(/API key/);
    });
  }

  test("test_answers_are_matched_to_questions_by_name", async () => {
    const client = _client(() => _reply({ b: _noul(0.2), a: _noul(0.8) }));
    const [answers] = await client.ask("x", {
      a: { type: "noul", instructions: "a?" },
      b: { type: "noul", instructions: "b?" },
    });

    expect(Object.keys(answers)).toEqual(["a", "b"]);
    expect(answers.a?.noul).toBe(0.8);
    expect(answers.b?.noul).toBe(0.2);
    await client.close();
  });

  test("test_counts_tokens_over_requests", async () => {
    const client = _client(() => _reply({ answer: _noul(0.5) }));
    await client.ask("a", NOUL);
    await client.ask("b", NOUL);

    expect(client.usage.inputTokens).toBe(24);
    expect(client.usage.outputTokens).toBe(0);
    await client.close();
  });

  for (const [id, usage] of [
    ["None", null],
    ["lots", "lots"],
    ["usage2", { input_tokens: "12" }],
  ] as const) {
    test(`test_usage_that_is_missing_or_unusable_counts_as_zero[${id}]`, async () => {
      const client = _client(() => _reply({ answer: _noul(0.5) }, usage));
      const [, requestUsage] = await client.ask("a", NOUL);

      expect([requestUsage.inputTokens, requestUsage.outputTokens]).toEqual([0, 0]);
      await client.close();
    });
  }

  for (const busy of [429, 503]) {
    test(`test_retries_when_busy[${busy}]`, async () => {
      const statuses = [busy, busy];
      const waits: number[] = [];

      const noSleep = async (seconds: number): Promise<void> => {
        waits.push(seconds);
      };

      await withPatchedSleep(noSleep, async () => {
        const handler = (_request: MockRequest): Response => {
          const status = statuses.shift();
          if (status !== undefined) {
            return _failure(status, "Rate limit reached");
          }
          return _reply({ answer: _noul(0.7) });
        };

        const client = _client(handler);
        const [answers] = await client.ask("a", NOUL);

        expect(answers.answer?.noul).toBe(0.7);
        expect(waits).toEqual([0.25, 0.5]);
        await client.close();
      });
    });
  }

  test("test_waits_as_long_as_retry_after_asks", async () => {
    const statuses = [429];
    const waits: number[] = [];

    const noSleep = async (seconds: number): Promise<void> => {
      waits.push(seconds);
    };

    await withPatchedSleep(noSleep, async () => {
      const handler = (_request: MockRequest): Response => {
        if (statuses.shift()) {
          return new Response(null, { status: 429, headers: { "Retry-After": "1.5" } });
        }
        return _reply({ answer: _noul(0.7) });
      };

      const client = _client(handler);
      await client.ask("a", NOUL);

      expect(waits).toEqual([1.5]);
      await client.close();
    });
  });

  test("test_gives_up_when_retry_after_runs_past_the_timeout", async () => {
    const noSleep = async (_seconds: number): Promise<void> => {};

    await withPatchedSleep(noSleep, async () => {
      const client = _client(
        () => new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
        { timeout: 5 },
      );

      await expectRaises(client.ask("a", NOUL), ClassifierError, /busy .* after 1 attempts/);
      await client.close();
    });
  });

  test("test_gives_up_after_max_retries_with_the_servers_reason", async () => {
    const noSleep = async (_seconds: number): Promise<void> => {};

    await withPatchedSleep(noSleep, async () => {
      const client = _client(() => _failure(429, "Rate limit reached"), { maxRetries: 2 });

      await expectRaises(
        client.ask("a", NOUL),
        ClassifierError,
        /busy \(HTTP 429: Rate limit reached\) after 3 attempts/,
      );
      await client.close();
    });
  });

  test("test_a_rejected_request_carries_nvidias_reason", async () => {
    const client = _client(() =>
      _failure(400, "Noul question must have criteria or instructions", "questions.q.noul"),
    );

    await expectRaises(
      client.ask("a", NOUL),
      ClassifierError,
      /rejected the request: HTTP 400: Noul question must have criteria or instructions/,
    );
    await client.close();
  });

  for (const [body, reason] of [
    [{ detail: "Too many options" }, "HTTP 422: Too many options"],
    [{ message: "Model is loading" }, "HTTP 422: Model is loading"],
    [{ error: "bad request" }, "HTTP 422: bad request"],
    [{ detail: [{ loc: ["body", "state"], msg: "field required" }] }, "HTTP 422: [{"],
  ] as const) {
    test(`test_a_self_hosted_servers_reason_is_read_too[${reason}]`, async () => {
      const client = _client(() => jsonResponse(422, body));

      await expectRaises(
        client.ask("a", NOUL),
        ClassifierError,
        new RegExp(escapeRegExp(`rejected the request: ${reason}`)),
      );
      await client.close();
    });
  }

  test("test_a_rejected_request_without_a_reason_has_only_the_status", async () => {
    const client = _client(() => new Response("oops", { status: 500 }));

    await expectRaises(client.ask("a", NOUL), ClassifierError, /rejected the request: HTTP 500$/);
    await client.close();
  });

  test("test_a_reply_that_is_not_json_is_an_error", async () => {
    const client = _client(() => new Response("not json", { status: 200 }));

    await expectRaises(client.ask("a", NOUL), ClassifierError, /not valid JSON/);
    await client.close();
  });

  test("test_a_reply_that_is_not_an_object_is_an_error", async () => {
    const client = _client(() => jsonResponse(200, [1, 2]));

    await expectRaises(client.ask("a", NOUL), ClassifierError, /not a JSON object/);
    await client.close();
  });

  for (const [id, answers] of [
    ["None", null],
    ["answers1", []],
    ["yes", "yes"],
  ] as const) {
    test(`test_a_reply_without_answers_is_an_error[${id}]`, async () => {
      const client = _client(() => jsonResponse(200, { answers }));

      await expectRaises(client.ask("a", NOUL), ClassifierError, /no answers/);
      await client.close();
    });
  }

  test("test_a_question_left_unanswered_is_an_error", async () => {
    const client = _client(() => _reply({ a: _noul(0.5), c: "nope" }));

    await expectRaises(
      client.ask("x", {
        a: { type: "noul", instructions: "a?" },
        b: { type: "noul", instructions: "b?" },
        c: { type: "noul", instructions: "c?" },
      }),
      ClassifierError,
      /no answer for b, c/,
    );
    await client.close();
  });

  test("test_unreachable_is_an_error", async () => {
    const handler = (_request: MockRequest): Response => {
      throw new ConnectError("Connection refused");
    };

    const client = _client(handler);
    await expectRaises(client.ask("a", NOUL), ClassifierError, /request failed: ConnectError/);
    await client.close();
  });

  test("test_a_broken_tls_connection_is_an_error", async () => {
    const handler = (_request: MockRequest): Response => {
      // Upstream raises ssl.SSLError; fetch rejects with a plain error.
      throw new Error("bad record mac");
    };

    const client = _client(handler);
    await expectRaises(client.ask("a", NOUL), ClassifierError, /request failed/);
    await client.close();
  });

  test("test_a_slow_server_is_an_error_within_the_timeout", async () => {
    const client = new NemotronDecisionClient({ apiKey: "key", timeout: 0.05 });
    http(client).transport = async () => {
      await sleep(5);
      return _reply({ answer: _noul(0.5) });
    };

    await expectRaises(
      waitFor(() => client.ask("a", NOUL), 1),
      ClassifierError,
      /did not answer within 0.05s/,
    );
    await client.close();
  });

  test("test_connect_lists_the_models", async () => {
    const seen: [string, string, string | null][] = [];

    const handler = (request: MockRequest): Response => {
      seen.push([request.method, request.url.pathname, request.headers.get("Authorization")]);
      return _models(request);
    };

    const client = _client(handler);
    await client.connect();

    expect(seen).toEqual([["GET", "/v1/models", "Bearer key"]]);
    await client.close();
  });

  test("test_connect_sends_only_once", async () => {
    const seen: string[] = [];

    const handler = (request: MockRequest): Response => {
      seen.push(request.url.pathname);
      return _models(request);
    };

    const client = _client(handler);
    await gather(
      () => client.connect(),
      () => client.connect(),
    );
    await client.connect();

    expect(seen.length).toBe(1);
    await client.close();
  });

  test("test_a_refused_connect_carries_nvidias_reason", async () => {
    const client = _client(() => _failure(401, "Authentication failed"));

    await expectRaises(
      client.connect(),
      ClassifierError,
      /refused the connection: HTTP 401: Authentication failed/,
    );
    await client.close();
  });

  test("test_a_broken_tls_connection_at_connect_is_an_error", async () => {
    const handler = (_request: MockRequest): Response => {
      // Upstream raises ssl.SSLError; fetch rejects with a plain error.
      throw new Error("bad record mac");
    };

    const client = _client(handler);
    await expectRaises(client.connect(), ClassifierError, /could not connect/);
    await client.close();
  });

  test("test_close_releases_the_connection_pool", async () => {
    const seen: string[] = [];

    const handler = (request: MockRequest): Response => {
      seen.push(request.url.pathname);
      return _models(request);
    };

    const client = _client(handler);
    await client.connect();
    await client.close();
    expect(http(client).isClosed).toBe(true);
  });

  // DIVERGENCE: upstream reaches into httpx's connection pool for the 240 s
  // keep-alive and HTTP/2. Requests go through `fetch` here, which leaves
  // connection reuse to the runtime.
  test.skip("test_keeps_idle_connections_open_between_questions", () => {});
});

describe("TestNemotronDecisionClassifier", () => {
  test("test_yes_no", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.body = JSON.parse(request.content);
      return _reply({ voicemail: _noul(0.93) });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const results = await classifier.yesNo(
      "Hi, you've reached Sam, leave a message after the tone.",
      { voicemail: new YesNoQuestion({ instructions: "Is this a voicemail greeting?" }) },
    );

    expect(results.voicemail?.probability).toBe(0.93);
    expect(results.voicemail?.isYes).toBe(true);
    const body = seen.body as Record<string, unknown>;
    expect(body.state).toBe("Hi, you've reached Sam, leave a message after the tone.");
    expect(body.questions).toEqual({
      voicemail: { type: "noul", instructions: "Is this a voicemail greeting?" },
    });
    await classifier.client.close();
  });

  test("test_yes_no_with_both_answers_described_sends_criteria", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.question = (
        JSON.parse(request.content) as { questions: Record<string, unknown> }
      ).questions.refund;
      return _reply({ refund: _noul(0.2) });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const result = await classifier.yesNo("I'd like to change my address.", {
      refund: new YesNoQuestion({
        instructions: "Does the customer want money back?",
        yes: "asks for a refund or a credit",
        no: "anything else",
      }),
    });

    expect(result.refund?.isYes).toBe(false);
    expect(seen.question).toEqual({
      type: "noul",
      instructions: "Does the customer want money back?",
      criteria: { true: "asks for a refund or a credit", false: "anything else" },
    });
    await classifier.client.close();
  });

  for (const [yes, no, instructions] of [
    ["asks for a person", null, "Escalate?\nYes means: asks for a person"],
    [null, "is happy with the bot", "Escalate?\nNo means: is happy with the bot"],
  ] as const) {
    test(`test_yes_no_with_one_answer_described_says_so_in_the_instructions[${yes}-${no}]`, async () => {
      const seen: Record<string, unknown> = {};

      const handler = (request: MockRequest): Response => {
        seen.question = (
          JSON.parse(request.content) as { questions: Record<string, unknown> }
        ).questions.q;
        return _reply({ q: _noul(0.6) });
      };

      const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
      await classifier.yesNo("x", {
        q: new YesNoQuestion({ instructions: "Escalate?", yes, no }),
      });

      expect(seen.question).toEqual({ type: "noul", instructions });
      await classifier.client.close();
    });
  }

  test("test_structured_state_instructions_and_criteria_are_sent_as_json", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.body = JSON.parse(request.content);
      return _reply({ q: _noul(0.5) });
    };

    const transcript = [
      { role: "assistant", content: "How can I help?" },
      { role: "user", content: "My card was declined." },
    ];
    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    await classifier.yesNo(transcript, {
      q: new YesNoQuestion({
        instructions: { question: "Is this about payments?", about: "the user" },
        yes: ["card", "invoice"],
        no: { other: true },
      }),
    });

    const body = seen.body as {
      state: string;
      questions: { q: { instructions: string; criteria: { true: string; false: string } } };
    };
    expect(body.state).toBe(pyJsonDumps(transcript, { indent: 2 }));
    const question = body.questions.q;
    expect(JSON.parse(question.instructions)).toEqual({
      question: "Is this about payments?",
      about: "the user",
    });
    expect(JSON.parse(question.criteria.true)).toEqual(["card", "invoice"]);
    expect(JSON.parse(question.criteria.false)).toEqual({ other: true });
    await classifier.client.close();
  });

  test("test_choice", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.question = (
        JSON.parse(request.content) as { questions: Record<string, unknown> }
      ).questions.department;
      return _reply({
        department: {
          type: "choice",
          choice: "billing",
          probabilities: { billing: 0.91, technical: 0.06, other: 0.03 },
          confidence: 0.91,
        },
      });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const results = await classifier.choice("I was charged twice for March.", {
      department: new ChoiceQuestion({
        instructions: "Which team should take this call?",
        options: {
          billing: "invoices, payments, refunds",
          technical: { covers: ["bugs", "outages"] },
          other: null,
        },
      }),
    });

    const result = results.department;
    expect(result?.choice).toBe("billing");
    expect(result?.confidence).toBe(0.91);
    expect(result?.probabilities).toEqual({ billing: 0.91, technical: 0.06, other: 0.03 });
    expect(seen.question).toEqual({
      type: "choice",
      instructions: "Which team should take this call?",
      criteria: {
        billing: "invoices, payments, refunds",
        technical: pyJsonDumps({ covers: ["bugs", "outages"] }, { indent: 2 }),
        other: "other",
      },
    });
    await classifier.client.close();
  });

  test("test_options_left_out_of_the_probabilities_count_as_zero", async () => {
    const classifier = new NemotronDecisionClassifier({
      client: _client(() =>
        _reply({
          q: { type: "choice", choice: "a", probabilities: { a: 1.0 }, confidence: 1.0 },
        }),
      ),
    });
    const results = await classifier.choice("x", {
      q: new ChoiceQuestion({ instructions: "?", options: { a: null, b: null } }),
    });

    expect(results.q?.probabilities).toEqual({ a: 1.0, b: 0.0 });
    await classifier.client.close();
  });

  test("test_a_choice_outside_the_options_is_an_error", async () => {
    const classifier = new NemotronDecisionClassifier({
      client: _client(() =>
        _reply({ q: { type: "choice", choice: "sales", probabilities: {}, confidence: 1 } }),
      ),
    });

    await expectRaises(
      classifier.choice("x", {
        q: new ChoiceQuestion({ instructions: "?", options: { a: null, b: null } }),
      }),
      ClassifierError,
      /chose 'sales' for 'q', which is not an option/,
    );
    await classifier.client.close();
  });

  for (const probabilities of [
    { a: "high", b: 0.1 },
    { a: null, b: 0.1 },
  ]) {
    test(`test_an_unusable_probability_is_an_error[${JSON.stringify(probabilities)}]`, async () => {
      const classifier = new NemotronDecisionClassifier({
        client: _client(() =>
          _reply({ q: { type: "choice", choice: "a", probabilities, confidence: 0.9 } }),
        ),
      });

      await expectRaises(
        classifier.choice("x", {
          q: new ChoiceQuestion({ instructions: "?", options: { a: null, b: null } }),
        }),
        ClassifierError,
        /unusable probability/,
      );
      await classifier.client.close();
    });
  }

  test("test_score_keys_probabilities_by_level_position", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.question = (
        JSON.parse(request.content) as { questions: Record<string, unknown> }
      ).questions.mood;
      return _reply({
        mood: {
          type: "score",
          score: 1.7,
          legend: { "0": "calm", "1": "frustrated", "2": "angry" },
          probabilities: { "0": 0.05, "1": 0.2, "2": 0.75 },
          confidence: 0.75,
        },
      });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const levels = ["calm", "frustrated", { level: "angry", signs: ["shouting"] }];
    const results = await classifier.score("If this isn't fixed today I'm cancelling!", {
      mood: new ScoreQuestion({ instructions: "How upset is the customer?", levels }),
    });

    const result = results.mood;
    expect(result?.score).toBe(1.7);
    expect(result?.confidence).toBe(0.75);
    expect(result?.levels.map((level) => level.level)).toEqual(levels);
    expect(result?.levels.map((level) => level.probability)).toEqual([0.05, 0.2, 0.75]);
    expect(result?.probability("calm")).toBe(0.05);
    expect(result?.probability({ level: "angry", signs: ["shouting"] })).toBe(0.75);
    expect(seen.question).toEqual({
      type: "score",
      instructions: "How upset is the customer?",
      criteria: [
        "calm",
        "frustrated",
        pyJsonDumps({ level: "angry", signs: ["shouting"] }, { indent: 2 }),
      ],
    });
    await classifier.client.close();
  });

  for (const [id, question, answer, field] of [
    ["noul-missing", new YesNoQuestion({ instructions: "?" }), { type: "noul" }, "noul"],
    [
      "noul-text",
      new YesNoQuestion({ instructions: "?" }),
      { type: "noul", noul: "likely" },
      "noul",
    ],
    [
      "choice",
      new ChoiceQuestion({ instructions: "?", options: { a: null } }),
      { type: "choice", choice: "a", probabilities: { a: 1.0 } },
      "confidence",
    ],
    [
      "score",
      new ScoreQuestion({ instructions: "?", levels: ["low", "high"] }),
      { type: "score", probabilities: { "0": 0.5, "1": 0.5 }, confidence: 0.5 },
      "score",
    ],
  ] as const) {
    test(`test_a_missing_answer_field_is_an_error[${id}]`, async () => {
      const classifier = new NemotronDecisionClassifier({
        client: _client(() => _reply({ q: answer })),
      });

      await expectRaises(
        classifier.ask("x", { q: question }),
        ClassifierError,
        new RegExp(`no usable '${field}'`),
      );
      await classifier.client.close();
    });
  }

  test("test_ask_sends_every_question_in_one_request", async () => {
    const requests: { questions: Record<string, { type: string }> }[] = [];

    const handler = (request: MockRequest): Response => {
      requests.push(JSON.parse(request.content));
      return _reply({
        voicemail: _noul(0.1),
        turn: {
          type: "choice",
          choice: "complete",
          probabilities: { complete: 0.8, incomplete: 0.2 },
          confidence: 0.8,
        },
        mood: {
          type: "score",
          score: 0.3,
          probabilities: { "0": 0.7, "1": 0.3 },
          confidence: 0.7,
        },
      });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const results = await classifier.ask("Yes, that works for me.", {
      voicemail: new YesNoQuestion({ instructions: "voicemail?" }),
      turn: new ChoiceQuestion({
        instructions: "turn over?",
        options: { complete: null, incomplete: null },
      }),
      mood: new ScoreQuestion({ instructions: "upset?", levels: ["calm", "upset"] }),
    });

    expect(requests.length).toBe(1);
    expect(Object.values(requests[0]?.questions ?? {}).map((q) => q.type)).toEqual([
      "noul",
      "choice",
      "score",
    ]);
    expect((results.voicemail as { isYes: boolean }).isYes).toBe(false);
    expect((results.turn as { choice: string }).choice).toBe("complete");
    expect((results.mood as { score: number }).score).toBe(0.3);
    await classifier.client.close();
  });

  test("test_the_turn_completion_question_fits_the_wire_format", async () => {
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.question = (
        JSON.parse(request.content) as { questions: Record<string, unknown> }
      ).questions.turn;
      const options = Object.keys(TURN_COMPLETION_QUESTION.options);
      return _reply({
        turn: {
          type: "choice",
          choice: options[0],
          probabilities: Object.fromEntries(options.map((option) => [option, 1 / options.length])),
          confidence: 0.5,
        },
      });
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const results = await classifier.choice("I'd go to Japan because I", {
      turn: TURN_COMPLETION_QUESTION,
    });

    const question = seen.question as { type: string; criteria: Record<string, unknown> };
    expect(question.type).toBe("choice");
    expect(Object.keys(question.criteria)).toEqual(Object.keys(TURN_COMPLETION_QUESTION.options));
    expect(Object.values(question.criteria).every((text) => typeof text === "string")).toBe(true);
    expect(Object.keys(TURN_COMPLETION_QUESTION.options)).toContain(results.turn?.choice as string);
    await classifier.client.close();
  });

  test("test_a_typed_method_refuses_a_question_of_another_kind_in_the_reply", async () => {
    const classifier = new NemotronDecisionClassifier({
      client: _client(() => _reply({ q: _noul(0.5) })),
    });

    await expectRaises(
      classifier.choice("x", {
        q: new YesNoQuestion({ instructions: "?" }) as unknown as ChoiceQuestion,
      }),
      ClassifierError,
      /expected a ChoiceResult/,
    );
    await classifier.client.close();
  });

  test("test_too_many_questions_is_an_error_before_any_request", async () => {
    const requests: MockRequest[] = [];

    const handler = (request: MockRequest): Response => {
      requests.push(request);
      return _reply({});
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const questions: Record<string, YesNoQuestion> = {};
    for (let index = 0; index < NEMOTRON_DECISION_MAX_QUESTIONS + 1; index++) {
      questions[`q${index}`] = new YesNoQuestion({ instructions: "?" });
    }

    await expectRaises(
      classifier.yesNo("x", questions),
      ClassifierError,
      /at most 512 questions per request, got 513/,
    );
    expect(requests).toEqual([]);
    await classifier.client.close();
  });

  const indexes = Array.from({ length: NEMOTRON_DECISION_MAX_OPTIONS + 1 }, (_, i) => String(i));
  for (const [id, makeQuestion] of [
    [
      "choice",
      () =>
        new ChoiceQuestion({
          instructions: "?",
          options: Object.fromEntries(indexes.map((index) => [index, null])),
        }),
    ],
    ["score", () => new ScoreQuestion({ instructions: "?", levels: indexes })],
  ] as const) {
    test(`test_too_many_options_is_an_error_before_any_request[${id}]`, async () => {
      const requests: MockRequest[] = [];

      const handler = (request: MockRequest): Response => {
        requests.push(request);
        return _reply({});
      };

      const classifier = new NemotronDecisionClassifier({ client: _client(handler) });

      await expectRaises(
        classifier.ask("x", { q: makeQuestion() }),
        ClassifierError,
        /at most 256 options or levels, got 257 for 'q'/,
      );
      expect(requests).toEqual([]);
      await classifier.client.close();
    });
  }

  test("test_the_most_options_allowed_is_sent", async () => {
    const options: Record<string, null> = {};
    for (let index = 0; index < NEMOTRON_DECISION_MAX_OPTIONS; index++) {
      options[String(index)] = null;
    }

    const handler = (_request: MockRequest): Response =>
      _reply({
        q: { type: "choice", choice: "0", probabilities: { "0": 1.0 }, confidence: 1.0 },
      });

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    const results = await classifier.choice("x", {
      q: new ChoiceQuestion({ instructions: "?", options }),
    });

    expect(Object.keys(results.q?.probabilities ?? {}).length).toBe(NEMOTRON_DECISION_MAX_OPTIONS);
    await classifier.client.close();
  });

  test("test_it_cannot_see_images_or_hear_audio", async () => {
    const requests: MockRequest[] = [];

    const handler = (request: MockRequest): Response => {
      requests.push(request);
      return _reply({});
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    // PORTING NOTE: upstream draws an 8x8 red square with Pillow. The
    // classifier rejects any image before reading it, so the PNG signature is
    // all the image needs.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const question = { q: new YesNoQuestion({ instructions: "?" }) };

    expect(classifier.supportsImages).toBe(false);
    expect(classifier.supportsAudio).toBe(false);
    await expectRaises(
      classifier.yesNo("x", question, { inputs: [new ClassifierImage({ data: png })] }),
      ClassifierError,
      /cannot see images/,
    );
    await expectRaises(
      classifier.yesNo("x", question, {
        inputs: [new ClassifierAudio({ audio: new Uint8Array(32000), sampleRate: 16000 })],
      }),
      ClassifierError,
      /cannot hear audio/,
    );
    expect(requests).toEqual([]);
    await classifier.client.close();
  });

  test("test_a_rejected_request_is_a_classifier_error", async () => {
    const classifier = new NemotronDecisionClassifier({
      client: _client(() => _failure(422, "Rejected by content screening")),
    });

    await expectRaises(
      classifier.yesNo("x", { q: new YesNoQuestion({ instructions: "?" }) }),
      ClassifierError,
      /HTTP 422: Rejected by content screening/,
    );
    await classifier.client.close();
  });

  test("test_needs_an_api_key_for_nvidias_api_catalog", () => {
    expect(() => new NemotronDecisionClassifier()).toThrow(/API key/);
  });

  test("test_a_self_hosted_server_needs_no_api_key", () => {
    const classifier = new NemotronDecisionClassifier({ baseUrl: "http://localhost:8000/v1" });
    // httpx normalizes `base_url` with a trailing slash; the fetch client keeps it without.
    expect((http(classifier.client) as unknown as { _baseUrl: string })._baseUrl).toBe(
      "http://localhost:8000/v1",
    );
    expect(
      "Authorization" in (http(classifier.client) as unknown as { _headers: object })._headers,
    ).toBe(false);
  });

  test("test_a_client_of_its_own_takes_the_model_base_url_and_timeout", () => {
    const classifier = new NemotronDecisionClassifier({
      apiKey: "key",
      model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4",
      baseUrl: "https://api.deepinfra.com/v1",
      timeout: 3,
    });

    expect(classifier.model).toBe("nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4");
    expect((http(classifier.client) as unknown as { _baseUrl: string })._baseUrl).toBe(
      "https://api.deepinfra.com/v1",
    );
    expect(internals(classifier.client)._timeout).toBe(3);
    expect((http(classifier.client) as unknown as { _timeout: number })._timeout).toBe(3);
  });

  test("test_the_default_model_is_nemotron_decision", () => {
    expect(new NemotronDecisionClassifier({ apiKey: "key" }).model).toBe(
      "nvidia/nemotron-3.5-decision-8b",
    );
  });

  test("test_cleanup_closes_only_an_owned_client", async () => {
    const owned = new NemotronDecisionClassifier({ apiKey: "key" });
    await owned.cleanup();
    expect(http(owned.client).isClosed).toBe(true);

    const shared = new NemotronDecisionClient({ apiKey: "key" });
    const classifier = new NemotronDecisionClassifier({ client: shared });
    await classifier.cleanup();
    expect(http(shared).isClosed).toBe(false);
    await shared.close();
  });

  test("test_setup_opens_the_connection", async () => {
    const seen: string[] = [];

    const handler = (request: MockRequest): Response => {
      seen.push(request.url.pathname);
      return _models(request);
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    await classifier.setup(new TaskManager());
    expect(seen).toEqual(["/v1/models"]);
    await classifier.client.close();
  });

  test("test_a_failed_connect_at_setup_is_only_a_warning", async () => {
    const handler = (_request: MockRequest): Response => {
      throw new ConnectError("down");
    };

    const classifier = new NemotronDecisionClassifier({ client: _client(handler) });
    await classifier.setup(new TaskManager());
    await classifier.client.close();
  });

  test("test_a_shared_client_connects_once", async () => {
    const connects: string[] = [];

    const handler = (request: MockRequest): Response => {
      connects.push(request.url.pathname);
      return _models(request);
    };

    const client = _client(handler);
    const first = new NemotronDecisionClassifier({ client });
    const second = new NemotronDecisionClassifier({ client });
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
    const client = _client(() => _reply({ answer: _noul(0.9) }));
    const classifier = new NemotronDecisionClassifier({ client, name: "escalation" });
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
    expect([processing.processor, processing.model]).toEqual(["escalation", DEFAULT_MODEL]);
    expect(usage).toBeInstanceOf(LLMUsageMetricsData);
    expect([usage.value.promptTokens, usage.value.completionTokens]).toEqual([12, 0]);
    expect(usage.value.totalTokens).toBe(12);
    await client.close();
  });

  test("test_reads_a_reply_from_llama_server", async () => {
    // llama.cpp's llama-server, run locally, sends its own model name and a bare noul.
    const reply = {
      model: "nemotron-decision",
      answers: {
        route: {
          type: "choice",
          choice: "billing",
          probabilities: { billing: 0.9993, technical: 0.0003, sales: 0.0004 },
          confidence: 0.9989,
        },
        angry: { type: "noul", noul: 0.5402 },
        urgency: {
          type: "score",
          score: 0.1619,
          legend: { "0": "can wait", "1": "today", "2": "right now" },
          probabilities: { "0": 0.8617, "1": 0.1147, "2": 0.0236 },
          confidence: 0.7572,
        },
      },
      usage: { input_tokens: 428, output_tokens: 0 },
    };
    const seen: Record<string, unknown> = {};

    const handler = (request: MockRequest): Response => {
      seen.url = String(request.url);
      seen.auth = request.headers.get("Authorization");
      return jsonResponse(200, reply);
    };

    const client = _client(handler, { apiKey: null, baseUrl: "http://127.0.0.1:8080/v1" });
    const classifier = new NemotronDecisionClassifier({ client });
    const results = await classifier.ask(
      "Customer: I was charged twice this month and I want a refund.",
      {
        route: new ChoiceQuestion({
          instructions: "Which team?",
          options: { billing: null, technical: null, sales: null },
        }),
        angry: new YesNoQuestion({ instructions: "Is the customer angry?" }),
        urgency: new ScoreQuestion({
          instructions: "How urgent?",
          levels: ["can wait", "today", "right now"],
        }),
      },
    );

    expect(seen).toEqual({ url: "http://127.0.0.1:8080/v1/systemone", auth: null });
    expect((results.route as { choice: string }).choice).toBe("billing");
    expect((results.angry as { probability: number }).probability).toBe(0.5402);
    const urgency = results.urgency as { score: number; levels: { probability: number }[] };
    expect(urgency.score).toBe(0.1619);
    expect(urgency.levels.map((level) => level.probability)).toEqual([0.8617, 0.1147, 0.0236]);
    expect(client.usage.inputTokens).toBe(428);
    await client.close();
  });

  test("test_reads_llama_servers_reason_for_a_rejection", async () => {
    const handler = (_request: MockRequest): Response =>
      jsonResponse(400, {
        error: {
          code: 400,
          message: 'questions.q: "type" must be one of: choice, score, noul',
          type: "invalid_request_error",
        },
      });

    const client = _client(handler, { apiKey: null, baseUrl: "http://127.0.0.1:8080/v1" });
    const classifier = new NemotronDecisionClassifier({ client });
    await expectRaises(
      classifier.yesNo("a", { q: new YesNoQuestion({ instructions: "?" }) }),
      ClassifierError,
      /must be one of: choice, score, noul/,
    );
    await client.close();
  });
});

// Long enough for the detector's silence timer and its voicemail handler to fire.
const VERDICT_SETTLE = 1.0;

function _said(text: string): TranscriptionFrame {
  return new TranscriptionFrame({ text, userId: "", timestamp: "" });
}

/**
 * A server answering the voicemail question with `replies`, one per request.
 *
 * Each request's body is added to `asked`. A reply is the option to choose,
 * or a response to send as it is.
 */
function _voicemailServer(replies: (string | Response)[], asked: unknown[]): Handler {
  const pending = [...replies];

  return (request: MockRequest): Response => {
    if (request.method === "GET") {
      return _models(request);
    }
    asked.push(JSON.parse(request.content));
    const reply = pending.shift() as string | Response;
    if (reply instanceof Response) {
      return reply;
    }
    const probabilities = Object.fromEntries(
      Object.keys(VOICEMAIL_QUESTION.options).map((option) => [option, option === reply ? 1 : 0]),
    );
    return _reply({
      voicemail: { type: "choice", choice: reply, probabilities, confidence: 1.0 },
    });
  };
}

/** A detector asking Nemotron through `handler`, and the verdicts it fires. */
function _voicemailDetector(
  handler: Handler,
): [VoicemailDetector, NemotronDecisionClient, { voicemail: number; conversation: number }] {
  const client = _client(handler);
  const detector = new VoicemailDetector({
    classifier: new NemotronDecisionClassifier({ client }),
    decisionTimeout: 0.2,
    voicemailResponseDelay: 0.1,
  });
  const fired = { voicemail: 0, conversation: 0 };

  detector.eventHandler("on_voicemail_detected", async (_processor) => {
    fired.voicemail += 1;
  });

  detector.eventHandler("on_conversation_detected", async (_processor) => {
    fired.conversation += 1;
  });

  return [detector, client, fired];
}

// VoicemailDetector deciding with Nemotron, from what speech-to-text heard.
describe("TestNemotronDecisionVoicemail", () => {
  test("test_detects_a_voicemail_greeting_from_the_transcript", async () => {
    const asked: unknown[] = [];
    const greeting = "Hi, you've reached Dana. Please leave a message after the beep.";
    const [detector, client, fired] = _voicemailDetector(_voicemailServer(["voicemail"], asked));

    await runTest(detector, {
      framesToSend: [_said(greeting), new SleepFrame({ sleep: VERDICT_SETTLE })],
      startTimeout: 5.0,
    });

    expect(fired).toEqual({ voicemail: 1, conversation: 0 });
    expect(asked).toEqual([
      {
        model: DEFAULT_MODEL,
        state: greeting,
        questions: {
          voicemail: {
            type: "choice",
            instructions: VOICEMAIL_QUESTION.instructions,
            criteria: { ...VOICEMAIL_QUESTION.options },
          },
        },
      },
    ]);
    await client.close();
  });

  test("test_detects_a_person", async () => {
    const asked: unknown[] = [];
    const [detector, client, fired] = _voicemailDetector(_voicemailServer(["conversation"], asked));

    await runTest(detector, {
      framesToSend: [_said("Hello? Who's calling?"), new SleepFrame({ sleep: VERDICT_SETTLE })],
      startTimeout: 5.0,
    });

    expect(fired).toEqual({ voicemail: 0, conversation: 1 });
    await client.close();
  });

  test("test_asks_again_as_the_greeting_goes_on", async () => {
    // 'Hi, this is Sam' could be a person; the rest of the greeting decides.
    const asked: unknown[] = [];
    const [detector, client, fired] = _voicemailDetector(
      _voicemailServer(["conversation", "voicemail"], asked),
    );

    await runTest(detector, {
      framesToSend: [
        new UserStartedSpeakingFrame(),
        _said("Hi, this is Sam."),
        new SleepFrame({ sleep: 0.2 }),
        _said("I'm not available right now. Leave a message."),
        new UserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: VERDICT_SETTLE }),
      ],
      startTimeout: 5.0,
    });

    expect((asked as { state: string }[]).map((body) => body.state)).toEqual([
      "Hi, this is Sam.",
      "Hi, this is Sam. I'm not available right now. Leave a message.",
    ]);
    expect(fired).toEqual({ voicemail: 1, conversation: 0 });
    await client.close();
  });

  test("test_a_rejected_request_lets_the_call_go_on", async () => {
    // With no answer, the detector assumes a person, so the bot still speaks.
    const asked: unknown[] = [];
    const [detector, client, fired] = _voicemailDetector(
      _voicemailServer([_failure(500, "internal error")], asked),
    );

    await runTest(detector, {
      framesToSend: [_said("Hello?"), new SleepFrame({ sleep: VERDICT_SETTLE })],
      startTimeout: 5.0,
    });

    expect(asked.length).toBe(1);
    expect(fired).toEqual({ voicemail: 0, conversation: 1 });
    await client.close();
  });
});

function _liveClassifier(): NemotronDecisionClassifier {
  // A classifier asking NVIDIA's API catalog, or the self-hosted server named in the env.
  const baseUrl = process.env.NEMOTRON_DECISION_BASE_URL;
  if (baseUrl) {
    return new NemotronDecisionClassifier({
      apiKey: process.env.NVIDIA_API_KEY ?? null,
      baseUrl,
      model: process.env.NEMOTRON_DECISION_MODEL ?? DEFAULT_MODEL,
    });
  }
  return new NemotronDecisionClassifier({ apiKey: process.env.NVIDIA_API_KEY as string });
}

describe.skipIf(!(process.env.NVIDIA_API_KEY || process.env.NEMOTRON_DECISION_BASE_URL))(
  "TestNemotronDecisionLive",
  () => {
    test("test_three_questions", async () => {
      const classifier = _liveClassifier();
      try {
        await classifier.client.connect();
        const results = await classifier.ask(
          "Hi, you've reached Sam. I can't take your call right now, leave a message.",
          {
            voicemail: new YesNoQuestion({ instructions: "Is this a voicemail greeting?" }),
            turn: new ChoiceQuestion({
              instructions: "Is the speaker's turn over?",
              options: { complete: "finished", short: "a brief pause" },
            }),
            mood: new ScoreQuestion({
              instructions: "How upset is the speaker?",
              levels: ["calm", "impatient", "angry"],
            }),
          },
        );
        const voicemail = results.voicemail as { probability: number };
        const turn = results.turn as { choice: string; probabilities: Record<string, number> };
        const mood = results.mood as { score: number; probability(level: string): number };
        expect(voicemail.probability).toBeGreaterThan(0.5);
        expect(["complete", "short"]).toContain(turn.choice);
        expect(
          Math.abs(Object.values(turn.probabilities).reduce((a, b) => a + b, 0) - 1.0),
        ).toBeLessThan(0.05);
        expect(mood.score).toBeGreaterThanOrEqual(0);
        expect(mood.score).toBeLessThanOrEqual(2);
        expect(mood.probability("calm")).toBeGreaterThan(mood.probability("angry"));
        expect(classifier.client.usage.inputTokens).toBeGreaterThan(0);
      } finally {
        await classifier.cleanup();
      }
    });

    test("test_routes_a_support_call", async () => {
      const classifier = _liveClassifier();
      const transcript = [
        { role: "assistant", content: "Thanks for calling Acme. How can I help?" },
        { role: "user", content: "I was charged twice for March. I want my money back." },
      ];
      try {
        const results = await classifier.ask(transcript, {
          department: new ChoiceQuestion({
            instructions: "Which team should take this call?",
            options: {
              billing: "invoices, payments, refunds",
              technical: "bugs, outages, errors",
              sales: "pricing, new contracts",
            },
          }),
          refund: new YesNoQuestion({
            instructions: "Does the customer want money back?",
            yes: "asks for a refund, a credit, or a charge to be reversed",
            no: "anything else",
          }),
        });
        expect((results.department as { choice: string }).choice).toBe("billing");
        expect((results.refund as { isYes: boolean }).isYes).toBe(true);
      } finally {
        await classifier.cleanup();
      }
    });

    for (const [heard, expected] of [
      ["Hi, you've reached Dana. Please leave a message after the beep.", "voicemail"],
      ["The mailbox is full and cannot accept any messages at this time.", "voicemail"],
      ["The number you have dialed is not in service.", "voicemail"],
      ["Thank you for calling. Our office is currently closed.", "voicemail"],
      ["Hello?", "conversation"],
      ["Yeah, this is Dana, who's calling?", "conversation"],
      ["Bright Smile Dental, this is Karen, how can I help you?", "conversation"],
    ] as const) {
      test(`test_answers_the_voicemail_question[${heard}-${expected}]`, async () => {
        const classifier = _liveClassifier();
        try {
          const results = await classifier.choice(heard, { voicemail: VOICEMAIL_QUESTION });
          expect(results.voicemail?.choice).toBe(expected);
        } finally {
          await classifier.cleanup();
        }
      });
    }

    test("test_a_greeting_reads_as_voicemail_once_it_says_so", async () => {
      const classifier = _liveClassifier();
      const heard = [
        "Hi, this is Sam.",
        "Hi, this is Sam. I'm not available right now.",
        "Hi, this is Sam. I'm not available right now. Leave a message and I'll call you back.",
      ];
      try {
        const answers = [];
        for (const text of heard) {
          answers.push(
            (await classifier.choice(text, { voicemail: VOICEMAIL_QUESTION })).voicemail,
          );
        }
        expect(answers[0]?.choice).toBe("conversation");
        expect(answers[answers.length - 1]?.choice).toBe("voicemail");
        expect(answers[0]?.probabilities.voicemail as number).toBeLessThan(
          answers[answers.length - 1]?.probabilities.voicemail as number,
        );
      } finally {
        await classifier.cleanup();
      }
    });

    for (const [heard, verdict] of [
      ["Hi, you've reached Dana. Please leave a message after the beep.", "voicemail"],
      ["Hello? Who's this?", "conversation"],
    ] as const) {
      test(`test_voicemail_detector_decides[${heard}-${verdict}]`, async () => {
        const detector = new VoicemailDetector({
          classifier: _liveClassifier(),
          decisionTimeout: 0.5,
          voicemailResponseDelay: 0.1,
        });
        const fired: string[] = [];

        detector.eventHandler("on_voicemail_detected", async (_processor) => {
          fired.push("voicemail");
        });

        detector.eventHandler("on_conversation_detected", async (_processor) => {
          fired.push("conversation");
        });

        await runTest(detector, {
          framesToSend: [_said(heard), new SleepFrame({ sleep: 3.0 })],
          startTimeout: 10.0,
        });

        expect(fired).toEqual([verdict]);
      });
    }
  },
);

// The eval suites' `evals.judges.nemotron_classifier` factory. It lives in
// upstream's `evals/judges.py`, outside `src/pipecat`, and is not ported
// (upstream skips these tests when `evals.judges` cannot be imported).
describe("TestNemotronDecisionJudge", () => {
  test.todo(
    "test_asks_nvidias_api_catalog_with_the_key_from_the_env: needs evals/judges.py (nemotron_classifier), not ported",
  );
  test.todo(
    "test_needs_a_key_for_nvidias_api_catalog: needs evals/judges.py (nemotron_classifier), not ported",
  );
  test.todo(
    "test_a_self_hosted_endpoint_needs_no_key: needs evals/judges.py (nemotron_classifier), not ported",
  );
});
