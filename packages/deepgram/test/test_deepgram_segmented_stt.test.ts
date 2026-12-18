// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_segmented_stt.py

/**
 * Tests for the Deepgram segmented (pre-recorded API) STT service.
 *
 * Porting notes:
 * - `aiohttp_client` / `web.Application` -> a `Bun.serve` fake server, started per test and
 *   stopped after it. The service takes `fetch` in place of upstream's `aiohttp_session`, so no
 *   session is created.
 * - `hanging_connect` (patching aiohttp's connector) and `aiohttp.ClientTimeout` -> an injected
 *   `fetch` that hangs until a timer expires and then fails with the error type aiohttp raises:
 *   `ConnectionTimeoutError` (whose text is the URL) for a connect timeout and a plain
 *   `TimeoutError` (empty text) for the total timeout.
 * - The dropped-connection app closes the socket from a `node:http` server, as Deepgram closes an
 *   idle keep-alive connection. Bun's text for such a failure differs from aiohttp's
 *   "Server disconnected", so only its presence is checked.
 * - `exception.request_info.url` -> `exception.requestInfo.url` on `ClientResponseError`.
 * - `_RefusingConnector` -> an injected `fetch` that counts its calls and fails to connect.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CancelledError, createTask, Event, sleep, TimeoutError } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection } from "@pipedog/core/processors/frame_processor";
import { DEEPGRAM_SEGMENTED_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { runTest } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import {
  DeepgramSegmentedSTTService,
  type DeepgramSegmentedSTTServiceOptions,
} from "../src/stt.ts";

const WAV = new TextEncoder().encode("RIFF....WAVEfmt ");

type Dict = Record<string, any>;
type Captured = {
  headers?: Headers;
  query?: [string, string][];
  body?: Uint8Array;
};

/** A pre-recorded response body with one channel and one alternative. */
function _result(transcript = "Hello there.", channel: Dict = {}): Dict {
  return {
    metadata: { request_id: "req-1", duration: 1.0, channels: 1 },
    results: {
      channels: [{ alternatives: [{ transcript, confidence: 0.99 }], ...channel }],
    },
  };
}

type Handler = (request: Request) => Response | Promise<Response>;

const servers: { stop: (force?: boolean) => unknown }[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
});

/** An app serving /v1/listen, recording what each request carried. */
function _listenApp(
  captured: Captured,
  options: { status?: number; body?: Dict | null } = {},
): Handler {
  return async (request) => {
    captured.headers = request.headers;
    captured.query = [...new URL(request.url).searchParams.entries()];
    captured.body = new Uint8Array(await request.arrayBuffer());
    return Response.json(
      options.body !== undefined && options.body !== null ? options.body : _result(),
      {
        status: options.status ?? 200,
      },
    );
  };
}

function _serve(handler: Handler): string {
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== "/v1/listen" || request.method !== "POST") {
        return new Response("not found", { status: 404 });
      }
      return await handler(request);
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/`;
}

/** Build a service pointed at a test server running `app`. */
function _service(
  app: Handler,
  options: Partial<DeepgramSegmentedSTTServiceOptions> = {},
): DeepgramSegmentedSTTService {
  return new DeepgramSegmentedSTTService({
    apiKey: "test-key",
    baseUrl: _serve(app),
    ...options,
  });
}

/** Transcribe one segment with `service` and return the frames yielded. */
async function _transcribeSegment(service: DeepgramSegmentedSTTService): Promise<Frame[]> {
  const frames: Frame[] = [];
  for await (const frame of service.runStt(WAV)) {
    frames.push(frame as Frame);
  }
  return frames;
}

/** Transcribe one segment against `app` and return the frames yielded. */
async function _run(
  app: Handler,
  options: Partial<DeepgramSegmentedSTTServiceOptions> = {},
): Promise<any[]> {
  return await _transcribeSegment(_service(app, options));
}

/** Apply a settings update the way the pipeline delivers it. */
async function _sendSettings(
  service: DeepgramSegmentedSTTService,
  delta: InstanceType<typeof DeepgramSegmentedSTTService.Settings>,
): Promise<void> {
  await service.processFrame(new STTUpdateSettingsFrame({ delta }), FrameDirection.DOWNSTREAM);
}

/**
 * Run a segment and return the reported error.
 *
 * Errors are classified as the base class pushes them, not as `runStt`
 * yields them, so a test reading `category` or `isUsable` has to go
 * through `processGenerator` the way the pipeline does.
 */
async function _runAndReport(service: DeepgramSegmentedSTTService): Promise<ErrorFrame> {
  const pushed: Frame[] = [];

  service.pushFrame = async (frame: Frame) => {
    pushed.push(frame);
  };
  await service.processGenerator(service.runStt(WAV));
  return pushed[pushed.length - 1] as ErrorFrame;
}

function _values(query: [string, string][], name: string): string[] {
  return query.filter(([n]) => n === name).map(([, value]) => value);
}

function _has(query: [string, string][], pair: [string, string]): boolean {
  return query.some(([n, v]) => n === pair[0] && v === pair[1]);
}

//
// Settings
//

test("test_defaults_use_nova_3_and_english", () => {
  const service = new DeepgramSegmentedSTTService({ apiKey: "k" });

  expect(service.settings.model).toBe("nova-3-general");
  expect(service.settings.language).toBe("en");
  expect(service.settings.punctuate).toBe(true);
});

test("test_ttfs_latency_defaults_to_the_service_constant", () => {
  const service = new DeepgramSegmentedSTTService({ apiKey: "k" });

  expect(service.serviceMetadataFrame().ttfsP99Latency).toBe(DEEPGRAM_SEGMENTED_TTFS_P99);
});

//
// Request construction
//

test("test_transcribe_posts_the_wav_segment_with_the_key", async () => {
  const captured: Captured = {};
  const service = _service(_listenApp(captured));

  const frames: any[] = await _transcribeSegment(service);

  expect(frames[0].result).toEqual(_result());
  expect(captured.headers?.get("Authorization")).toBe("Token test-key");
  expect(captured.headers?.get("Content-Type")).toBe("audio/wav");
  expect(captured.body).toEqual(WAV);
  expect(captured.query).toEqual([
    ["model", "nova-3-general"],
    ["language", "en"],
    ["detect_entities", "false"],
    ["dictation", "false"],
    ["numerals", "false"],
    ["punctuate", "true"],
    ["smart_format", "false"],
    ["detect_language", "false"],
    ["filler_words", "false"],
  ]);
});

test("test_settings_are_sent_as_query_parameters", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({
      model: "nova-3",
      language: Language.ES,
      punctuate: false,
      smartFormat: true,
      keyterm: ["Pipecat", "Daily"],
      version: "2025-07-31.0",
    }),
  });

  const query = captured.query as [string, string][];
  expect(_has(query, ["model", "nova-3"])).toBe(true);
  expect(_has(query, ["language", "es"])).toBe(true);
  expect(_has(query, ["punctuate", "false"])).toBe(true);
  expect(_has(query, ["smart_format", "true"])).toBe(true);
  expect(_has(query, ["version", "2025-07-31.0"])).toBe(true);
  // A list is sent as a repeated parameter.
  expect(_values(query, "keyterm")).toEqual(["Pipecat", "Daily"]);
});

test("test_settings_set_to_none_are_left_out", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({
      language: null,
      keyterm: null,
      version: null,
    }),
  });

  const names = new Set((captured.query as [string, string][]).map(([name]) => name));
  for (const name of ["language", "keyterm", "version"]) {
    expect(names.has(name)).toBe(false);
  }
});

test("test_speaker_format_is_not_sent", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
  });

  const names = new Set((captured.query as [string, string][]).map(([name]) => name));
  expect(names.has("speaker_format")).toBe(false);
});

test("test_extra_and_init_options_are_sent", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    tag: ["support", "eu"],
    mipOptOut: true,
    settings: new DeepgramSegmentedSTTService.Settings({
      extra: { utt_split: 0.5, paragraphs: true },
    }),
  });

  const query = captured.query as [string, string][];
  expect(_values(query, "tag")).toEqual(["support", "eu"]);
  expect(_has(query, ["mip_opt_out", "true"])).toBe(true);
  expect(_has(query, ["utt_split", "0.5"])).toBe(true);
  expect(_has(query, ["paragraphs", "true"])).toBe(true);
});

test("test_an_extra_key_naming_a_setting_sets_it", async () => {
  const captured: Captured = {};
  const service = _service(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({ extra: { smart_format: true } }),
  });

  await _transcribeSegment(service);

  expect(service.settings.smartFormat).toBe(true);
  expect("smart_format" in service.settings.extra).toBe(false);
  expect(_values(captured.query as [string, string][], "smart_format")).toEqual(["true"]);
});

test("test_a_settings_update_applies_to_the_next_request", async () => {
  const captured: Captured = {};
  const service = _service(_listenApp(captured));

  await _sendSettings(service, new DeepgramSegmentedSTTService.Settings({ smartFormat: true }));
  await _transcribeSegment(service);

  expect(_has(captured.query as [string, string][], ["smart_format", "true"])).toBe(true);
});

test("test_an_extra_key_naming_a_setting_updates_it_at_runtime", async () => {
  const captured: Captured = {};
  const service = _service(_listenApp(captured));

  await _sendSettings(
    service,
    new DeepgramSegmentedSTTService.Settings({ extra: { smart_format: true } }),
  );
  await _transcribeSegment(service);

  expect(service.settings.smartFormat).toBe(true);
  expect("smart_format" in service.settings.extra).toBe(false);
  expect(_values(captured.query as [string, string][], "smart_format")).toEqual(["true"]);
});

//
// Transcription
//

test("test_run_stt_yields_a_transcription_frame", async () => {
  const frames = await _run(_listenApp({}));

  expect(frames).toHaveLength(1);
  expect(frames[0]).toBeInstanceOf(TranscriptionFrame);
  expect(frames[0].text).toBe("Hello there.");
  expect(frames[0].language).toBe("en");
  expect(frames[0].result).toEqual(_result());
});

test("test_run_stt_yields_nothing_for_an_empty_transcript", async () => {
  const frames = await _run(_listenApp({}, { body: _result("") }));

  expect(frames).toEqual([]);
});

test("test_run_stt_yields_nothing_for_a_result_without_channels", async () => {
  // Deepgram's answer to a WAV with no samples.
  const body = { metadata: { duration: 0.0, channels: 0 }, results: { channels: [] } };

  const frames = await _run(_listenApp({}, { body }));

  expect(frames).toEqual([]);
});

test("test_a_detected_language_is_reported", async () => {
  const body = _result("Hola.", { detected_language: "es" });

  const frames = await _run(_listenApp({}, { body }));

  expect(frames[0].language).toBe(Language.ES);
});

test("test_a_multilingual_result_reports_its_first_language", async () => {
  const body = _result("Hola.");
  body.results.channels[0].alternatives[0].languages = ["es", "en"];

  const frames = await _run(_listenApp({}, { body }));

  expect(frames[0].language).toBe(Language.ES);
});

test("test_a_detected_language_pipecat_does_not_know_is_reported_as_is", async () => {
  const body = _result("Hello.", { detected_language: "xx" });

  const frames = await _run(_listenApp({}, { body }));

  expect(frames[0].language).toBe("xx");
});

//
// Diarization
//

function _diarizedResult(transcript: string, words: Dict[]): Dict {
  const body = _result(transcript);
  body.results.channels[0].alternatives[0].words = words;
  return body;
}

const TWO_SPEAKERS = _diarizedResult("Hi there. Hello.", [
  { word: "hi", punctuated_word: "Hi", speaker: 0 },
  { word: "there", punctuated_word: "there.", speaker: 0 },
  { word: "hello", punctuated_word: "Hello.", speaker: 1 },
]);

function _names(captured: Captured): string[] {
  return (captured.query as [string, string][]).map(([name]) => name);
}

test("test_diarization_is_requested_by_model_alone", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({ diarize: true }),
  });

  // Deepgram refuses diarize alongside diarize_model.
  expect(_has(captured.query as [string, string][], ["diarize_model", "latest"])).toBe(true);
  expect(_names(captured)).not.toContain("diarize");
});

test("test_no_diarization_parameter_is_sent_when_diarization_is_off", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({ diarizeModel: "v2" }),
  });

  const names = _names(captured);
  expect(names).not.toContain("diarize");
  expect(names).not.toContain("diarize_model");
});

test("test_a_pinned_diarize_model_is_sent", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({ diarize: true, diarizeModel: "v2" }),
  });

  expect(_values(captured.query as [string, string][], "diarize_model")).toEqual(["v2"]);
});

test("test_a_diarize_model_in_extra_is_the_one_sent", async () => {
  const captured: Captured = {};
  await _run(_listenApp(captured), {
    settings: new DeepgramSegmentedSTTService.Settings({
      diarize: true,
      extra: { diarize_model: "v1" },
    }),
  });

  expect(_values(captured.query as [string, string][], "diarize_model")).toEqual(["v1"]);
});

test("test_a_diarized_result_yields_one_frame_per_speaker_run", async () => {
  const frames = await _run(_listenApp({}, { body: TWO_SPEAKERS }), {
    settings: new DeepgramSegmentedSTTService.Settings({
      diarize: true,
      speakerFormat: "{speaker}: {text}",
    }),
  });

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "0", number: 1 }), "0: Hi there."],
    [new TranscriptionSpeaker({ label: "1", number: 2 }), "1: Hello."],
  ]);
  expect(frames.every((f) => f.language === "en")).toBe(true);
});

test("test_unpunctuated_words_are_split_by_their_plain_text", async () => {
  const body = _diarizedResult("hi there hello", [
    { word: "hi", speaker: 0 },
    { word: "there", speaker: 0 },
    { word: "hello", speaker: 1 },
  ]);

  const frames = await _run(_listenApp({}, { body }), {
    settings: new DeepgramSegmentedSTTService.Settings({ diarize: true, punctuate: false }),
  });

  expect(frames.map((f) => [f.speaker.label, f.text])).toEqual([
    ["0", "hi there"],
    ["1", "hello"],
  ]);
});

test("test_words_without_speakers_yield_one_unlabelled_frame", async () => {
  const body = _diarizedResult("Hi there.", [{ word: "hi" }, { word: "there" }]);

  const frames = await _run(_listenApp({}, { body }), {
    settings: new DeepgramSegmentedSTTService.Settings({ diarize: true }),
  });

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([[null, "Hi there."]]);
});

test("test_speakers_are_ignored_when_diarization_is_off", async () => {
  const frames = await _run(_listenApp({}, { body: TWO_SPEAKERS }));

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([[null, "Hi there. Hello."]]);
});

test("test_only_the_last_speaker_run_of_a_segment_is_finalized", async () => {
  const service = _service(_listenApp({}, { body: TWO_SPEAKERS }), {
    sampleRate: 16000,
    settings: new DeepgramSegmentedSTTService.Settings({ diarize: true }),
  });

  const [receivedDown] = await runTest(service, {
    framesToSend: [
      new VADUserStartedSpeakingFrame(),
      new InputAudioRawFrame({ audio: new Uint8Array(3200), sampleRate: 16000, numChannels: 1 }),
      new VADUserStoppedSpeakingFrame(),
    ],
  });

  const transcripts = receivedDown.filter(
    (f): f is TranscriptionFrame => f instanceof TranscriptionFrame,
  );
  // A finalized transcript ends the user's turn, so it waits for every run.
  expect(transcripts.map((f) => [f.text, f.finalized])).toEqual([
    ["Hi there.", false],
    ["Hello.", true],
  ]);
});

//
// Errors
//

test("test_run_stt_names_the_error_code_message_and_request", async () => {
  const body = {
    err_code: "Bad Request",
    err_msg: "No such model/language/tier combination found.",
    request_id: "req-42",
  };

  const frames = await _run(_listenApp({}, { status: 400, body }));

  expect(frames).toHaveLength(1);
  expect(frames[0]).toBeInstanceOf(ErrorFrame);
  expect(frames[0].error).toContain(
    "400 Bad Request - No such model/language/tier combination found.",
  );
  expect(frames[0].error).toContain("req-42");
});

test("test_an_error_does_not_carry_the_request_settings", async () => {
  const body = { err_code: "Bad Request", err_msg: "Invalid keyterm.", request_id: "r" };

  const frames = await _run(_listenApp({}, { status: 400, body }), {
    settings: new DeepgramSegmentedSTTService.Settings({
      keyterm: ["Jane Doe"],
      replace: ["foo:bar"],
    }),
  });

  // The error text reaches the client and the logs; the query it was sent
  // with stays on the exception's requestInfo.
  expect(frames[0].error).not.toContain("Jane");
  expect(frames[0].error).not.toContain("foo:bar");
  expect(String(frames[0].exception.requestInfo.url)).toContain("Jane+Doe");
});

/** A `ConnectionTimeoutError`: its text is the URL it was connecting to. */
class ConnectionTimeoutError extends TimeoutError {
  override name = "ConnectionTimeoutError";
}

/**
 * Transcribe one segment against a connect that hangs past `timeoutSecs`.
 *
 * Returns the error yielded and the name of the service that yielded it.
 */
async function _runTimedOut(
  timeoutSecs: number,
  kind: "connect" | "total",
): Promise<[ErrorFrame, string]> {
  const hangingFetch = async (input: string | URL | Request): Promise<Response> => {
    await sleep(timeoutSecs);
    // The connect timeout's text is the URL it was connecting to, query and all.
    throw kind === "connect" ? new ConnectionTimeoutError(String(input)) : new TimeoutError("");
  };
  const service = new DeepgramSegmentedSTTService({
    apiKey: "test-key",
    fetch: hangingFetch as unknown as typeof fetch,
    // An IP address, so nothing is resolved before the connect.
    baseUrl: "http://127.0.0.1:9",
    settings: new DeepgramSegmentedSTTService.Settings({
      keyterm: ["Jane Doe"],
      replace: ["foo:bar"],
    }),
  });
  const frames = await _transcribeSegment(service);
  expect(frames).toHaveLength(1);
  return [frames[0] as ErrorFrame, String(service)];
}

test("test_a_connection_timeout_does_not_carry_the_request_settings", async () => {
  const [error, service] = await _runTimedOut(0.3, "connect");

  expect(error.error).toBe(`${service} transcription error: ConnectionTimeoutError`);
  // The exception's own text is the URL it was connecting to, query and all.
  expect(String((error.exception as Error).message)).toContain("Jane+Doe");
});

test("test_a_total_timeout_is_reported_by_its_type", async () => {
  const [error, service] = await _runTimedOut(0.3, "total");

  expect(error.error).toBe(`${service} transcription error: TimeoutError`);
  expect(String((error.exception as Error).message)).toBe("");
});

describe("test_a_rejected_request_leaves_the_service_unusable", () => {
  for (const [status, category] of [
    [400, ErrorCategory.INVALID_REQUEST],
    [401, ErrorCategory.AUTHENTICATION],
    [403, ErrorCategory.AUTHORIZATION],
  ] as const) {
    test(`status ${status}`, async () => {
      const body = { err_code: "REJECTED", err_msg: "Rejected.", request_id: "r" };
      const service = _service(_listenApp({}, { status, body }));

      const error = await _runAndReport(service);

      expect(error.category).toBe(category);
      // A rejected key or setting stays rejected, so the base class stops
      // handing the service work.
      expect(service.isUsable).toBe(false);
    });
  }
});

test("test_a_settings_update_makes_a_rejected_service_usable_again", async () => {
  const body = { err_code: "INSUFFICIENT_PERMISSIONS", err_msg: "No access.", request_id: "r" };
  const service = _service(_listenApp({}, { status: 403, body }));
  await _runAndReport(service);

  await _sendSettings(service, new DeepgramSegmentedSTTService.Settings({ model: "nova-2" }));

  expect(service.isUsable).toBe(true);
});

test("test_a_rate_limit_leaves_the_service_usable", async () => {
  const body = { err_code: "TOO_MANY_REQUESTS", err_msg: "Too many requests.", request_id: "r" };
  const service = _service(_listenApp({}, { status: 429, body }));

  const error = await _runAndReport(service);

  expect(error.category).toBe(ErrorCategory.RATE_LIMIT);
  expect(service.isUsable).toBe(true);
});

test("test_a_server_error_leaves_the_service_usable", async () => {
  const service = _service(_listenApp({}, { status: 503, body: {} }));

  const error = await _runAndReport(service);

  expect(error.category).toBe(ErrorCategory.SERVER);
  expect(service.isUsable).toBe(true);
});

test("test_a_cancelled_request_leaves_the_session_usable", async () => {
  const received = new Event();
  const release = new Event();
  let requests = 0;

  const service = _service(async (request) => {
    requests += 1;
    const n = requests;
    await request.arrayBuffer();
    if (n === 1) {
      received.set();
      await release.wait();
    }
    return Response.json(_result());
  });

  const request = createTask(() => _transcribeSegment(service));
  await received.wait();
  request.cancel();
  let raised: unknown = null;
  try {
    await request;
  } catch (e) {
    raised = e;
  }
  expect(raised).toBeInstanceOf(CancelledError);
  release.set();

  const frames: any[] = await _transcribeSegment(service);

  expect(frames.map((f) => f.result)).toEqual([_result()]);
  expect(requests).toBe(2);
});

/** An app that drops the connection, without answering, for its first `drops` requests. */
function _droppingApp(drops: number): { baseUrl: Promise<string>; requests: number[] } {
  const requests: number[] = [];
  const server: HttpServer = createServer((req, res) => {
    requests.push(requests.length + 1);
    req.on("data", () => {});
    req.on("end", () => {
      if (requests.length <= drops) {
        // As Deepgram closes an idle keep-alive connection a request was sent on.
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(_result()));
    });
  });
  servers.push({
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const baseUrl = new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    });
  });
  return { baseUrl, requests };
}

test("test_a_request_on_a_dropped_connection_is_sent_again", async () => {
  const { baseUrl, requests } = _droppingApp(1);
  const service = new DeepgramSegmentedSTTService({ apiKey: "test-key", baseUrl: await baseUrl });

  const frames = await _transcribeSegment(service);

  expect(
    frames
      .filter((f) => f instanceof TranscriptionFrame)
      .map((f) => (f as TranscriptionFrame).text),
  ).toEqual(["Hello there."]);
  expect(frames.some((f) => f instanceof ErrorFrame)).toBe(false);
  expect(requests).toHaveLength(2);
});

test("test_a_request_dropped_twice_is_reported", async () => {
  const { baseUrl, requests } = _droppingApp(2);
  const service = new DeepgramSegmentedSTTService({ apiKey: "test-key", baseUrl: await baseUrl });

  const frames = await _transcribeSegment(service);

  const errors = frames.filter((f) => f instanceof ErrorFrame) as ErrorFrame[];
  expect(errors).toHaveLength(1);
  expect(errors[0]?.error).toContain("transcription error");
  expect(requests).toHaveLength(2);
});

test("test_a_failure_to_connect_is_not_retried", async () => {
  let connects = 0;
  const refusingFetch = async (): Promise<Response> => {
    connects += 1;
    throw Object.assign(new TypeError("Unable to connect"), {
      cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    });
  };
  const service = new DeepgramSegmentedSTTService({
    apiKey: "test-key",
    fetch: refusingFetch as unknown as typeof fetch,
    baseUrl: "http://deepgram.invalid",
  });

  const frames = await _transcribeSegment(service);

  expect(frames.filter((f) => f instanceof ErrorFrame)).toHaveLength(1);
  expect(connects).toBe(1);
});
