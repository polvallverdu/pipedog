// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/nvidia/nemotron_decision/client.py

/**
 * HTTP client for NVIDIA Nemotron Decision.
 *
 * One `NemotronDecisionClient` holds one HTTP/2 connection pool, adds the
 * auth header, retries when the server is busy, and counts the tokens every
 * request used. Several `NemotronDecisionClassifier` instances can share one.
 *
 * The client speaks the `systemone` format, which NVIDIA's API catalog serves
 * and which llama.cpp (`llama-server`), SGLang and vLLM serve for a model
 * you run yourself.
 *
 * PORTING NOTE: upstream uses `httpx` with HTTP/2 and a 240 s keep-alive;
 * here requests go through `fetch` (see `../../http_client.ts`), and
 * connection reuse is left to the runtime.
 */

import {
  Lock,
  monotonic,
  rethrowIfCancelled,
  sleep,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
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

/** The server answers a request with this status when the caller is rate limited. */
const TOO_MANY_REQUESTS = 429;
/** The server answers a request with this status when it is temporarily overloaded. */
const OVERLOADED = 503;

/** Where NVIDIA's API catalog serves the model. */
export const DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
/** The decision model to ask. */
export const DEFAULT_MODEL = "nvidia/nemotron-3.5-decision-8b";
/** Seconds to wait for an answer, retries included, before giving up. */
export const DEFAULT_TIMEOUT = 10.0;

export interface NemotronDecisionUsageOptions {
  /** Tokens read. */
  inputTokens?: number;
  /**
   * Tokens generated. The model scores options rather than writing text, so
   * this is usually 0.
   */
  outputTokens?: number;
}

/**
 * Tokens Nemotron Decision used: for one request, or over every request.
 *
 * `NemotronDecisionClient.usage` holds the total over every request.
 */
export class NemotronDecisionUsage {
  inputTokens: number;
  outputTokens: number;

  constructor(options: NemotronDecisionUsageOptions = {}) {
    this.inputTokens = options.inputTokens ?? 0;
    this.outputTokens = options.outputTokens ?? 0;
  }
}

export interface NemotronDecisionClientOptions {
  /**
   * NVIDIA API key. Required for NVIDIA's API catalog; a self-hosted server
   * that checks no key needs none.
   */
  apiKey?: string | null;
  /**
   * Where the model is served: NVIDIA's API catalog by default, or a server
   * you run yourself, such as llama.cpp's `llama-server` at
   * `http://localhost:8080/v1` or SGLang at `http://localhost:30000/v1`.
   */
  baseUrl?: string;
  /** The decision model to ask. */
  model?: string;
  /** Seconds to wait for an answer, retries included, before giving up. */
  timeout?: number;
  /** How many times to retry a request the server refused because it was busy. */
  maxRetries?: number;
  /** The transport requests go through; the global `fetch` by default. */
  fetch?: typeof fetch;
}

/**
 * HTTP client for the Nemotron Decision `systemone` endpoint.
 *
 * Holds one HTTP/2 connection pool, so many small requests share a
 * connection and can be in flight at the same time. The connection is kept
 * open between questions, so a gap between them does not cost a new TLS
 * handshake. Retries with backoff when the server answers 429 or 503, waiting
 * at least as long as its `Retry-After` asks, within one time bound for the
 * whole request. Counts the tokens every request used in `usage`. Errors
 * carry the reason the server gave.
 *
 * `connect()` opens the connection ahead of the first question, and
 * `close()` releases it.
 */
export class NemotronDecisionClient {
  protected _model: string;
  protected _timeout: number;
  protected _maxRetries: number;
  protected _usage = new NemotronDecisionUsage();
  protected _connected = false;
  protected _connectLock = new Lock();
  protected _http: HttpClient;

  /**
   * @throws Error If there is no API key for NVIDIA's API catalog.
   */
  constructor(options: NemotronDecisionClientOptions = {}) {
    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    if (!options.apiKey && baseUrl.replace(/\/+$/, "") === DEFAULT_BASE_URL) {
      throw new Error("NemotronDecisionClient needs an API key for NVIDIA's API catalog");
    }
    this._model = options.model ?? DEFAULT_MODEL;
    this._timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this._maxRetries = options.maxRetries ?? 3;
    this._http = new HttpClient({
      baseUrl,
      headers: options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {},
      timeout: this._timeout,
      fetch: options.fetch,
    });
  }

  /** The decision model the questions go to. */
  get model(): string {
    return this._model;
  }

  /** Tokens used so far, over every request. */
  get usage(): NemotronDecisionUsage {
    return this._usage;
  }

  /**
   * Open the connection to the server.
   *
   * Lists the server's models, a cheap request that asks nothing. Connects
   * once: a client shared by several classifiers is asked by each of them,
   * and only the first call sends anything.
   *
   * @throws ClassifierError If the server could not be reached or refused the
   *   request.
   */
  async connect(): Promise<void> {
    await this._connectLock.run(async () => {
      if (this._connected) {
        return;
      }
      let response: HttpResponse;
      try {
        response = await this._http.get("/models");
      } catch (e) {
        // A broken TLS connection also comes through as an HttpError.
        if (e instanceof HttpError) {
          throw new ClassifierError(`could not connect to Nemotron Decision: ${errorRepr(e)}`, {
            cause: e,
          });
        }
        throw e;
      }
      if (response.statusCode !== 200) {
        throw new ClassifierError(
          `Nemotron Decision refused the connection: ${this._failure(response)}`,
        );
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
   * Send questions about one state and return the model's answers.
   *
   * @param state What the questions are about, as text.
   * @param questions The questions by name, each in the `systemone` format: a
   *   `type` of `noul`, `choice` or `score`, `instructions`, and `criteria`.
   * @returns The answers by the same names, in the `systemone` format, and
   *   the tokens the request used.
   * @throws ClassifierError If the server rejected the request, kept refusing
   *   it because it was busy, could not be reached, did not answer in time,
   *   or left a question unanswered.
   */
  async ask(
    state: string,
    questions: Readonly<Record<string, Record<string, unknown>>>,
  ): Promise<[Record<string, Record<string, unknown>>, NemotronDecisionUsage]> {
    const body = { model: this._model, state, questions: { ...questions } };
    let data: Record<string, unknown>;
    try {
      data = await waitFor(() => this._post(body), this._timeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        throw new ClassifierError(`Nemotron Decision did not answer within ${this._timeout}s`, {
          cause: e,
        });
      }
      throw e;
    }
    const usage = data.usage;
    const requestUsage = isDict(usage)
      ? new NemotronDecisionUsage({
          inputTokens: count(usage.input_tokens),
          outputTokens: count(usage.output_tokens),
        })
      : new NemotronDecisionUsage();
    this._usage.inputTokens += requestUsage.inputTokens;
    this._usage.outputTokens += requestUsage.outputTokens;
    const answers = data.answers;
    if (!isDict(answers)) {
      throw new ClassifierError("Nemotron Decision reply has no answers");
    }
    const missing = Object.keys(questions).filter((name) => !isDict(answers[name]));
    if (missing.length > 0) {
      throw new ClassifierError(`Nemotron Decision reply has no answer for ${missing.join(", ")}`);
    }
    const result: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(questions)) {
      result[name] = answers[name] as Record<string, unknown>;
    }
    return [result, requestUsage];
  }

  /** Send the request, retrying while the server is busy, and return the reply. */
  protected async _post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const deadline = monotonic() + this._timeout;
    let attempt = 0;
    while (true) {
      attempt += 1;
      let response: HttpResponse;
      try {
        response = await this._http.post("/systemone", { json: body });
      } catch (e) {
        if (e instanceof HttpError) {
          // Some errors, such as a timeout, carry no useful message, and a
          // broken TLS connection also comes through as an HttpError.
          throw new ClassifierError(`Nemotron Decision request failed: ${errorRepr(e)}`, {
            cause: e,
          });
        }
        throw e;
      }
      if (response.statusCode === TOO_MANY_REQUESTS || response.statusCode === OVERLOADED) {
        const wait = Math.max(
          exponentialBackoffTime(attempt, 0.25, 2.0, 0.25),
          retryAfter(response),
        );
        if (attempt > this._maxRetries || monotonic() + wait > deadline) {
          throw new ClassifierError(
            `Nemotron Decision is busy (${this._failure(response)}) after ${attempt} attempts`,
          );
        }
        logger.debug(`Nemotron Decision answered ${response.statusCode}, retrying in ${wait}s`);
        await sleep(wait);
        continue;
      }
      if (response.statusCode !== 200) {
        throw new ClassifierError(
          `Nemotron Decision rejected the request: ${this._failure(response)}`,
        );
      }
      let data: unknown;
      try {
        data = response.json();
      } catch (e) {
        rethrowIfCancelled(e);
        throw new ClassifierError(
          `Nemotron Decision reply is not valid JSON: ${(e as Error).message}`,
          { cause: e },
        );
      }
      if (!isDict(data)) {
        throw new ClassifierError("Nemotron Decision reply is not a JSON object");
      }
      return data;
    }
  }

  /**
   * A failed response's HTTP status and the reason the server gave.
   *
   * NVIDIA's API catalog writes the reason under `error.message`; a
   * self-hosted server may write it under `message` or `detail`.
   */
  protected _failure(response: HttpResponse): string {
    const status = `HTTP ${response.statusCode}`;
    let data: unknown;
    try {
      data = response.json();
    } catch (e) {
      rethrowIfCancelled(e);
      return status;
    }
    let message: unknown = null;
    if (isDict(data)) {
      const error = data.error;
      if (isDict(error)) {
        message = error.message;
      } else if (typeof error === "string") {
        message = error;
      }
      if (!pyTruthy(message)) {
        message = pyTruthy(data.message) ? data.message : data.detail;
      }
    }
    if (!pyTruthy(message)) {
      return status;
    }
    // A validation failure can come back as structured data.
    const reason = typeof message === "string" ? message : pyJsonDumps(message);
    return `${status}: ${reason}`;
  }
}

/** The seconds the server's `Retry-After` header asks to wait, or 0. */
function retryAfter(response: HttpResponse): number {
  try {
    return Math.max(toFloat(response.headers.get("Retry-After") ?? 0), 0.0);
  } catch (e) {
    rethrowIfCancelled(e);
    return 0.0;
  }
}

/** A token count from the reply, or 0 if there is none. */
function count(value: unknown): number {
  // Python's isinstance(value, int) takes a bool as 0 or 1.
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return Number.isInteger(value) ? (value as number) : 0;
}
