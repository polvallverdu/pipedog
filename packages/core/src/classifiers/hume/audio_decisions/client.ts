// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/hume/audio_decisions/client.py

/**
 * HTTP client for Hume's Audio Decisions API.
 *
 * One `HumeAudioDecisionsClient` holds one HTTP/2 connection pool, adds the
 * API key, retries when Hume is busy, and counts the input tokens every
 * request was billed. Several `HumeAudioClassifier` instances can share one.
 *
 * PORTING NOTES:
 * - Upstream uses `httpx` with HTTP/2 and a 50 s keep-alive; here requests go
 *   through `fetch` (see `../../http_client.ts`), and connection reuse is left
 *   to the runtime.
 * - DIVERGENCE: upstream's User-Agent is `pipecat/<version> python-httpx/<version>`;
 *   here it is `pipecat/<version>`, as there is no httpx. Browsers don't let a
 *   page set a User-Agent, so there it is the browser's own.
 * - The multipart body is written here, part by part, as httpx writes it for
 *   upstream's `files=`, so the `request` part carries its JSON content type.
 */

import { Lock, rethrowIfCancelled, sleep } from "@pipedog/asyncio";
import { version as pipecatVersion } from "../../../index.ts";
import { logger } from "../../../utils/logger.ts";
import { exponentialBackoffTime } from "../../../utils/network.ts";
import { pyJsonDumps } from "../../../utils/py_json.ts";
import { ClassifierError } from "../../base_classifier.ts";
import {
  errorRepr,
  HttpClient,
  HttpError,
  type HttpResponse,
  isDict,
  pyTruthy,
  toFloat,
} from "../../http_client.ts";

/**
 * Statuses Hume answers when a retry can succeed: rate limited, a server
 * error, or at capacity.
 */
const RETRY_STATUSES = [429, 500, 503];
/**
 * The longest `Retry-After` the client waits out. An answer about the user's
 * turn is no use much later, so a longer wait is reported instead.
 */
const MAX_RETRY_WAIT = 2.0;

/** Where the API is served. */
export const DEFAULT_BASE_URL = "https://api.cloud.hume.ai";
/** Seconds to wait for a reply before giving up. */
export const DEFAULT_TIMEOUT = 10.0;

export interface HumeAudioDecisionsUsageOptions {
  /** Tokens billed for the audio, questions and context. */
  inputTokens?: number;
}

/**
 * Input tokens Hume billed: for one request, or over every request in
 * `HumeAudioDecisionsClient.usage`.
 */
export class HumeAudioDecisionsUsage {
  inputTokens: number;

  constructor(options: HumeAudioDecisionsUsageOptions = {}) {
    this.inputTokens = options.inputTokens ?? 0;
  }
}

export interface HumeAudioDecisionsClientOptions {
  /** Hume API key. */
  apiKey: string;
  /** Where the API is served. */
  baseUrl?: string;
  /** Seconds to wait for a reply before giving up. */
  timeout?: number;
  /** How many times to retry a request Hume couldn't answer then. */
  maxRetries?: number;
  /** The transport requests go through; the global `fetch` by default. */
  fetch?: typeof fetch;
}

/** One part of a multipart request: a name, an optional file name, the bytes and their type. */
type MultipartPart = [
  name: string,
  file: [filename: string | null, content: Uint8Array | string, contentType: string],
];

/**
 * HTTP client for Hume's `/v0/decisions/file` endpoint.
 *
 * Holds one HTTP/2 connection pool, kept open between questions. Retries with
 * backoff when Hume answers 429, 500 or 503, waiting out its `Retry-After`
 * when it gives one that's short enough. Counts the input tokens every
 * request was billed in `usage`.
 *
 * `close()` releases the connection pool.
 */
export class HumeAudioDecisionsClient {
  protected _maxRetries: number;
  protected _usage = new HumeAudioDecisionsUsage();
  protected _connected = false;
  protected _connectLock = new Lock();
  protected _http: HttpClient;

  constructor(options: HumeAudioDecisionsClientOptions) {
    if (!options.apiKey) {
      throw new Error("HumeAudioDecisionsClient needs an API key");
    }
    this._maxRetries = options.maxRetries ?? 2;
    this._http = new HttpClient({
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      headers: {
        "X-Hume-Api-Key": options.apiKey,
        // Hume reads which client sent a request from its User-Agent.
        "User-Agent": `pipecat/${pipecatVersion()}`,
      },
      timeout: options.timeout ?? DEFAULT_TIMEOUT,
      fetch: options.fetch,
    });
  }

  /** Input tokens billed so far, over every request. */
  get usage(): HumeAudioDecisionsUsage {
    return this._usage;
  }

  /**
   * Open the connection to Hume ahead of the first question.
   *
   * Lists one run, the lightest request the API serves, so the first question
   * finds the connection open. It counts toward the rate limit like any
   * request. Connects once: a client shared by several classifiers is asked
   * by each of them, and only the first call sends anything.
   *
   * @throws ClassifierError If Hume could not be reached or refused the request.
   */
  async connect(): Promise<void> {
    await this._connectLock.run(async () => {
      if (this._connected) {
        return;
      }
      let response: HttpResponse;
      try {
        response = await this._http.get("/v0/decisions/run", { params: { page_size: "1" } });
      } catch (e) {
        if (e instanceof HttpError) {
          throw new ClassifierError(`could not connect to Hume: ${errorRepr(e)}`, { cause: e });
        }
        throw e;
      }
      if (response.statusCode !== 200) {
        throw new ClassifierError(this._rejection(response));
      }
      this._connected = true;
    });
  }

  /** Close the connection pool. */
  async close(): Promise<void> {
    this._connected = false;
    await this._http.aclose();
  }

  /**
   * Send questions about one audio file and return Hume's answers.
   *
   * @param wav The audio, as a WAV file.
   * @param questions The questions by name, each in Hume's own format: a
   *   `type` of `noul`, `choice` or `score`, `instructions`, and `criteria`.
   * @param context A description of the recording, such as who is speaking
   *   and a transcript.
   * @returns The answers by the same names, in Hume's own format, and the
   *   input tokens the request was billed.
   * @throws ClassifierError If Hume rejected the request, couldn't answer it
   *   after retrying, could not be reached, or left a question unanswered.
   */
  async ask(
    wav: Uint8Array,
    questions: Readonly<Record<string, Record<string, unknown>>>,
    context: string | null = null,
  ): Promise<[Record<string, Record<string, unknown>>, HumeAudioDecisionsUsage]> {
    const request: Record<string, unknown> = { questions: { ...questions } };
    if (context) {
      request.context = context;
    }
    // Hume reads the parts in this order: the request, then the file.
    const files: MultipartPart[] = [
      ["request", [null, pyJsonDumps(request), "application/json"]],
      ["file", ["audio.wav", wav, "audio/wav"]],
    ];
    const data = this._reply(await this._post(files));
    const received = data.received;
    const usage = new HumeAudioDecisionsUsage({
      inputTokens: isDict(received)
        ? pyInt(Object.hasOwn(received, "input_tokens") ? received.input_tokens : 0)
        : 0,
    });
    this._usage.inputTokens += usage.inputTokens;
    const answers = data.answers;
    if (!isDict(answers)) {
      throw new ClassifierError("Hume reply has no answers");
    }
    const missing = Object.keys(questions).filter((name) => !isDict(answers[name]));
    if (missing.length > 0) {
      throw new ClassifierError(`Hume reply has no answer for ${missing.join(", ")}`);
    }
    const result: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(questions)) {
      result[name] = answers[name] as Record<string, unknown>;
    }
    return [result, usage];
  }

  /** The reply to the request, retried while Hume can't answer it, or a ClassifierError. */
  protected async _post(files: MultipartPart[]): Promise<HttpResponse> {
    let response = await this._send(files);
    let attempt = 0;
    while (RETRY_STATUSES.includes(response.statusCode) && attempt < this._maxRetries) {
      attempt += 1;
      const wait = this._retryWait(response, attempt);
      logger.debug(`Hume answered ${response.statusCode}, retrying in ${wait}s`);
      await sleep(wait);
      response = await this._send(files);
    }
    if (response.statusCode !== 200) {
      throw new ClassifierError(this._rejection(response));
    }
    return response;
  }

  /** One POST of the request, or a ClassifierError if Hume can't be reached. */
  protected async _send(files: MultipartPart[]): Promise<HttpResponse> {
    const [contentType, content] = multipart(files);
    try {
      return await this._http.post("/v0/decisions/file", {
        content,
        headers: { "Content-Type": contentType },
      });
    } catch (e) {
      if (e instanceof HttpError) {
        // Some errors, such as a timeout, carry no useful message, and a
        // broken TLS connection also comes through as an HttpError.
        throw new ClassifierError(`Hume request failed: ${errorRepr(e)}`, { cause: e });
      }
      throw e;
    }
  }

  /** Seconds to wait before retrying, or a ClassifierError when Hume asks for too long. */
  protected _retryWait(response: HttpResponse, attempt: number): number {
    const retryAfter = response.headers.get("Retry-After");
    let wait: number | null;
    try {
      wait = retryAfter ? toFloat(retryAfter) : null;
    } catch (e) {
      rethrowIfCancelled(e);
      wait = null;
    }
    if (wait === null) {
      wait = exponentialBackoffTime(attempt, 0.25, 2.0, 0.25);
    }
    if (wait > MAX_RETRY_WAIT) {
      throw new ClassifierError(
        `Hume can't answer now (HTTP ${response.statusCode}), retry after ${wait}s`,
      );
    }
    return wait;
  }

  /** The reply's JSON object, or a ClassifierError. */
  protected _reply(response: HttpResponse): Record<string, unknown> {
    let data: unknown;
    try {
      data = response.json();
    } catch (e) {
      rethrowIfCancelled(e);
      throw new ClassifierError(`Hume reply is not valid JSON: ${(e as Error).message}`, {
        cause: e,
      });
    }
    if (!isDict(data)) {
      throw new ClassifierError("Hume reply is not a JSON object");
    }
    return data;
  }

  /** Why Hume rejected the request, from its error body when it has one. */
  protected _rejection(response: HttpResponse): string {
    let message = `Hume rejected the request: HTTP ${response.statusCode}`;
    let error: unknown;
    try {
      error = response.json();
    } catch (e) {
      rethrowIfCancelled(e);
      error = null;
    }
    if (isDict(error)) {
      const details = ["code", "message", "param"]
        .filter((key) => pyTruthy(error[key]))
        .map((key) => String(error[key]));
      if (details.length > 0) {
        message += `: ${details.join(" ")}`;
      }
    }
    return message;
  }
}

/** Python's `int()` of a JSON value: truncates a float, parses a string, else a TypeError. */
function pyInt(value: unknown): number {
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`cannot convert float ${value} to integer`);
    }
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\s*[+-]?\d+(_\d+)*\s*$/.test(value)) {
    return Number.parseInt(value.replaceAll("_", ""), 10);
  }
  if (typeof value === "string") {
    throw new RangeError(`invalid literal for int() with base 10: '${value}'`);
  }
  throw new TypeError(
    `int() argument must be a string, a bytes-like object or a real number, not '${value === null ? "NoneType" : typeof value}'`,
  );
}

/** A multipart/form-data body, written as httpx writes `files=`: its Content-Type and bytes. */
function multipart(files: MultipartPart[]): [string, Uint8Array<ArrayBuffer>] {
  const random = crypto.getRandomValues(new Uint8Array(16));
  const boundary = [...random].map((b) => b.toString(16).padStart(2, "0")).join("");
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [name, [filename, content, contentType]] of files) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`;
    if (filename !== null) {
      header += `; filename="${filename}"`;
    }
    header += `\r\nContent-Type: ${contentType}\r\n\r\n`;
    chunks.push(encoder.encode(header));
    chunks.push(typeof content === "string" ? encoder.encode(content) : content);
    chunks.push(encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return [`multipart/form-data; boundary=${boundary}`, body];
}
