// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/zoom/decisions/client.py

/**
 * HTTP client for the Zoom Decisions API.
 *
 * One `ZoomDecisionsClient` holds one HTTP/2 connection pool, adds the auth
 * and tracking headers, retries when Zoom is busy, and counts the tokens
 * every request used. Several `ZoomDecisionsClassifier` instances can share
 * one.
 *
 * PORTING NOTES:
 * - Upstream uses `httpx` with HTTP/2 and a 240 s keep-alive; here requests
 *   go through `fetch` (see `../../http_client.ts`), and connection reuse is
 *   left to the runtime.
 * - Upstream imports `check_url`, `new_tracking_id` and `request_headers` from
 *   `pipecat.services.zoom_ai.utils`, which lives in `@pipedog/zoom-ai`. That
 *   package depends on core, so core can't import it; the three helpers are
 *   reproduced below, private to this module.
 */

import {
  Lock,
  monotonic,
  rethrowIfCancelled,
  sleep,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import { version as pipecatVersion } from "../../../index.ts";
import { logger } from "../../../utils/logger.ts";
import { exponentialBackoffTime } from "../../../utils/network.ts";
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

/** Zoom answers a request with this status when the caller is rate limited. */
const TOO_MANY_REQUESTS = 429;
/** Zoom answers a request with this status when it is temporarily overloaded. */
const OVERLOADED = 503;

/** Where questions are sent. */
export const DEFAULT_URL = "https://api.zoom.us/v2/aiservices/decisions/decide";
/** The decision model to ask: `zoom-decisions` or `zoom-decisions-pro`. */
export const DEFAULT_MODEL = "zoom-decisions";
/** Seconds to wait for an answer, retries included, before giving up. */
export const DEFAULT_TIMEOUT = 10.0;

export interface ZoomDecisionsUsageOptions {
  /** Tokens sent, as Zoom counts them in `input_units`. */
  inputTokens?: number;
  /** Tokens received, one per question. */
  outputTokens?: number;
  /** Tokens sent that Zoom read from its cache. */
  cachedInputTokens?: number;
}

/**
 * Tokens the Decisions API used: for one request, or over every request.
 *
 * `ZoomDecisionsClient.usage` holds the total over every request.
 */
export class ZoomDecisionsUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;

  constructor(options: ZoomDecisionsUsageOptions = {}) {
    this.inputTokens = options.inputTokens ?? 0;
    this.outputTokens = options.outputTokens ?? 0;
    this.cachedInputTokens = options.cachedInputTokens ?? 0;
  }
}

export interface ZoomDecisionsClientOptions {
  /** Zoom AI Services API key. */
  apiKey: string;
  /**
   * The `decide` endpoint. A plaintext `http://` URL to a remote host logs a
   * warning.
   */
  url?: string;
  /** The decision model to ask: `zoom-decisions` or `zoom-decisions-pro`. */
  model?: string;
  /** Seconds to wait for an answer, retries included, before giving up. */
  timeout?: number;
  /** How many times to retry a request Zoom refused because it was busy. */
  maxRetries?: number;
  /** The transport requests go through; the global `fetch` by default. */
  fetch?: typeof fetch;
}

/**
 * HTTP client for the Zoom Decisions `decide` endpoint.
 *
 * Holds one HTTP/2 connection pool, so many small requests share a
 * connection and can be in flight at the same time. The connection is kept
 * open between questions, so a gap between them does not cost a new TLS
 * handshake. Retries with backoff when Zoom answers 429 or 503, waiting at
 * least as long as Zoom's `Retry-After` asks, within one time bound for the
 * whole request. Counts the tokens every request used in `usage`. Errors
 * carry the reason Zoom gave and the request's `x-zm-trackingid`, which Zoom
 * support uses to find it.
 *
 * `connect()` opens the connection ahead of the first question, and
 * `close()` releases it.
 */
export class ZoomDecisionsClient {
  protected _apiKey: string;
  protected _url: string;
  protected _model: string;
  protected _timeout: number;
  protected _maxRetries: number;
  protected _usage = new ZoomDecisionsUsage();
  protected _connected = false;
  protected _connectLock = new Lock();
  protected _http: HttpClient;

  constructor(options: ZoomDecisionsClientOptions) {
    if (!options.apiKey) {
      throw new Error("ZoomDecisionsClient needs an API key");
    }
    this._apiKey = options.apiKey;
    this._url = checkUrl(options.url ?? DEFAULT_URL, {
      service: "Zoom Decisions",
      data: "questions",
    });
    this._model = options.model ?? DEFAULT_MODEL;
    this._timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this._maxRetries = options.maxRetries ?? 3;
    this._http = new HttpClient({ timeout: this._timeout, fetch: options.fetch });
  }

  /** The decision model the questions go to. */
  get model(): string {
    return this._model;
  }

  /** Tokens used so far, over every request. */
  get usage(): ZoomDecisionsUsage {
    return this._usage;
  }

  /**
   * Open the connection to Zoom.
   *
   * Sends an `OPTIONS` request to the endpoint, which opens the connection
   * without asking anything. Zoom has no request that checks the key without
   * asking a question, so a bad key shows on the first question. Connects
   * once: a client shared by several classifiers is asked by each of them,
   * and only the first call sends anything.
   *
   * @throws ClassifierError If Zoom could not be reached.
   */
  async connect(): Promise<void> {
    await this._connectLock.run(async () => {
      if (this._connected) {
        return;
      }
      try {
        await this._http.options(this._url);
      } catch (e) {
        // A broken TLS connection also comes through as an HttpError.
        if (e instanceof HttpError) {
          throw new ClassifierError(`could not connect to Zoom Decisions: ${errorRepr(e)}`, {
            cause: e,
          });
        }
        throw e;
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
   * Send questions about one state and return Zoom's answers.
   *
   * @param state What the questions are about, as the request's `input`:
   *   text, or user messages.
   * @param questions The questions in Zoom's own format, each with a distinct
   *   `name`.
   * @param options Other request fields, such as `{ enable_image_input: true }`.
   * @returns The answers by question name, in Zoom's own format, and the
   *   tokens the request used.
   * @throws ClassifierError If Zoom rejected the request, kept refusing it
   *   because it was busy, could not be reached, did not answer in time, or
   *   left a question unanswered.
   */
  async ask(
    state: string | Record<string, unknown>[],
    questions: Record<string, unknown>[],
    options: Record<string, unknown> = {},
  ): Promise<[Record<string, Record<string, unknown>>, ZoomDecisionsUsage]> {
    const body = { model: this._model, input: state, questions, ...options };
    let data: Record<string, unknown>;
    try {
      data = await waitFor(() => this._post(body), this._timeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        throw new ClassifierError(`Zoom Decisions did not answer within ${this._timeout}s`, {
          cause: e,
        });
      }
      throw e;
    }
    const usage = isDict(data.usage) ? data.usage : {};
    const details = isDict(usage.details) ? usage.details : {};
    const requestUsage = new ZoomDecisionsUsage({
      inputTokens: count(usage.input_units),
      outputTokens: count(usage.output_units),
      cachedInputTokens: count(details.cached_input_tokens),
    });
    this._usage.inputTokens += requestUsage.inputTokens;
    this._usage.outputTokens += requestUsage.outputTokens;
    this._usage.cachedInputTokens += requestUsage.cachedInputTokens;
    const answers = data.answers;
    if (!Array.isArray(answers)) {
      throw new ClassifierError("Zoom Decisions reply has no answers");
    }
    // Answers come back as a list, each carrying its question's name.
    const byName = new Map<string, Record<string, unknown>>();
    for (const answer of answers) {
      if (isDict(answer) && typeof answer.name === "string") {
        byName.set(answer.name, answer);
      }
    }
    const names = questions.map((question) => question.name as string);
    const missing = names.filter((name) => !byName.has(name));
    if (missing.length > 0) {
      throw new ClassifierError(`Zoom Decisions reply has no answer for ${missing.join(", ")}`);
    }
    const result: Record<string, Record<string, unknown>> = {};
    for (const name of names) {
      result[name] = byName.get(name) as Record<string, unknown>;
    }
    return [result, requestUsage];
  }

  /** Send the request, retrying while Zoom is busy, and return the reply. */
  protected async _post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const deadline = monotonic() + this._timeout;
    let attempt = 0;
    while (true) {
      attempt += 1;
      const trackingId = newTrackingId();
      let response: HttpResponse;
      try {
        response = await this._http.post(this._url, {
          json: body,
          headers: requestHeaders(this._apiKey, trackingId),
        });
      } catch (e) {
        if (e instanceof HttpError) {
          // Some errors, such as a timeout, carry no useful message, and a
          // broken TLS connection also comes through as an HttpError.
          throw new ClassifierError(
            `Zoom Decisions request failed: ${errorRepr(e)} (tracking_id=${trackingId})`,
            { cause: e },
          );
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
            `Zoom Decisions is busy (${this._failure(response, trackingId)}) ` +
              `after ${attempt} attempts`,
          );
        }
        logger.debug(`Zoom Decisions answered ${response.statusCode}, retrying in ${wait}s`);
        await sleep(wait);
        continue;
      }
      if (response.statusCode !== 200) {
        throw new ClassifierError(
          `Zoom Decisions rejected the request: ${this._failure(response, trackingId)}`,
        );
      }
      let data: unknown;
      try {
        data = response.json();
      } catch (e) {
        rethrowIfCancelled(e);
        throw new ClassifierError(
          `Zoom Decisions reply is not valid JSON: ${(e as Error).message}`,
          {
            cause: e,
          },
        );
      }
      if (!isDict(data)) {
        throw new ClassifierError("Zoom Decisions reply is not a JSON object");
      }
      return data;
    }
  }

  /** A failed response's HTTP status, the reason Zoom gave, and the tracking ID. */
  protected _failure(response: HttpResponse, trackingId: string): string {
    const status = `HTTP ${response.statusCode}`;
    let message: unknown = null;
    try {
      const data = response.json();
      if (isDict(data)) {
        message = data.message;
      }
    } catch (e) {
      rethrowIfCancelled(e);
      message = null;
    }
    const reason = pyTruthy(message) ? `${status}: ${message}` : status;
    return `${reason} (tracking_id=${trackingId})`;
  }
}

/** The seconds Zoom's `Retry-After` header asks to wait, or 0. */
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

// The three helpers below reproduce `pipecat.services.zoom_ai.utils` (see the
// module's porting notes).

const PLAINTEXT_SCHEMES = ["http", "ws"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

/** A new `x-zm-trackingid`, which Zoom support uses to find a request or session. */
function newTrackingId(): string {
  return `zoom_ai_community_pipecat_${crypto.randomUUID()}`;
}

/** The headers every Zoom AI Services request carries. */
function requestHeaders(apiKey: string, trackingId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": `pipecat/${pipecatVersion()}`,
    "x-zm-trackingid": trackingId,
  };
}

/** `url`, after warning if it sends the API key unencrypted to a remote host. */
function checkUrl(url: string, options: { service: string; data: string }): string {
  let scheme = "";
  let hostname: string | null = null;
  try {
    const parsed = new URL(url);
    scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    // Python's urlparse gives an IPv6 host without its brackets, lowercased.
    hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase() || null;
  } catch (e) {
    rethrowIfCancelled(e);
  }
  if (PLAINTEXT_SCHEMES.includes(scheme) && !LOOPBACK_HOSTS.includes(hostname ?? "")) {
    logger.warning(
      `${options.service} url is not encrypted (${scheme}://); ` +
        `the API key and ${options.data} are sent in plaintext`,
    );
  }
  return url;
}
