// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/google/decisions/client.py

/**
 * Client for Google's Decisions API.
 *
 * One `GoogleDecisionsClient` holds one `google-genai` client on an HTTP/2
 * connection pool, bounds every request in time, and counts the tokens every
 * request used. Several `GoogleDecisionsClassifier` instances can share one.
 *
 * PORTING NOTES:
 * - Upstream asks through the Python `google-genai` SDK on an `httpx` pool of
 *   its own (HTTP/2, 240 s keep-alive). Here the client asks through
 *   `@google/genai`'s `GoogleGenAI`, loaded the first time it's needed: core
 *   takes no third-party dependencies, so install `@google/genai` (it comes
 *   with `@pipedog/google`) or pass a client of your own in the `genai`
 *   option. Connection reuse is left to the runtime's `fetch`.
 * - `@google/genai` has no Decisions API yet (`decisions.create`), so with the
 *   SDK as published every question fails with a ClassifierError that says
 *   so. Pass a `genai` client that has one to ask Google.
 * - Upstream adds the `x-goog-api-client` header with
 *   `pipecat.services.google.utils.update_google_client_http_options`, which
 *   lives in `@pipedog/google` and so can't be imported from core; the header
 *   is set here.
 */

import { abortable, Lock, rethrowIfCancelled, TimeoutError, waitFor } from "@pipedog/asyncio";
import { version as pipecatVersion } from "../../../index.ts";
import { ClassifierError } from "../../base_classifier.ts";
import { errorRepr, isDict, pyTruthy } from "../../http_client.ts";

/** The decision model to ask. */
export const DEFAULT_MODEL = "gemini-decision-1";
/** Seconds to wait for an answer, retries included, before giving up. */
export const DEFAULT_TIMEOUT = 10.0;

/** An answer from the Decisions API, as `google-genai` gives it. */
export type GoogleDecisionsAnswer = Record<string, unknown>;

/** A reply from the Decisions API, as `google-genai` gives it (the parts the client reads). */
export interface GoogleDecisionsResponse {
  /** The answers by question name, or null when the input was blocked. */
  answers?: Record<string, GoogleDecisionsAnswer> | null;
  /** The tokens the request used. */
  usage?: { totalInputTokens?: number | null; totalOutputTokens?: number | null } | null;
  /** Why Google's filters blocked the input, if they did. */
  promptFeedback?: { blockReason?: string | null; blockReasonMessage?: string | null } | null;
}

/**
 * The part of a `google-genai` client the Decisions client uses: `@google/genai`'s
 * `GoogleGenAI`, once it serves the Decisions API.
 */
export interface GoogleDecisionsGenAI {
  models: { get(params: { model: string }): Promise<unknown> };
  decisions?: {
    create(params: {
      model: string;
      input: string | Record<string, unknown>[];
      questions: Record<string, Record<string, unknown>>;
    }): Promise<GoogleDecisionsResponse>;
  };
}

export interface GoogleDecisionsUsageOptions {
  /** Tokens sent. */
  inputTokens?: number;
  /** Tokens received. */
  outputTokens?: number;
}

/**
 * Tokens the Decisions API used: for one request, or over every request.
 *
 * `GoogleDecisionsClient.usage` holds the total over every request.
 */
export class GoogleDecisionsUsage {
  inputTokens: number;
  outputTokens: number;

  constructor(options: GoogleDecisionsUsageOptions = {}) {
    this.inputTokens = options.inputTokens ?? 0;
    this.outputTokens = options.outputTokens ?? 0;
  }
}

export interface GoogleDecisionsClientOptions {
  /** Gemini API key. */
  apiKey: string;
  /** The decision model to ask. */
  model?: string;
  /** Seconds to wait for an answer, retries included, before giving up. */
  timeout?: number;
  /**
   * How many times to retry a request that failed for a reason that may pass,
   * such as Google being busy.
   */
  maxRetries?: number;
  /**
   * pipedog only: the `google-genai` client to ask through. By default a
   * `GoogleGenAI` from `@google/genai`, made the first time it's needed.
   */
  genai?: GoogleDecisionsGenAI | null;
}

// Held in a variable so bundlers leave the import alone.
const GENAI_MODULE = "@google/genai";

/**
 * Client for Google's Decisions API, through `google-genai`.
 *
 * Gives the `google-genai` client an HTTP/2 connection pool of its own, so
 * many small requests share a connection and can be in flight at the same
 * time. The connection is kept open between questions, so a gap between them
 * does not cost a new TLS handshake. Retries with backoff when Google is busy
 * or can't be reached, within one time bound for the whole request. Counts
 * the tokens every request used in `usage`. Errors carry the reason Google
 * gave.
 *
 * `connect()` opens the connection ahead of the first question, and `close()`
 * releases it.
 */
export class GoogleDecisionsClient {
  protected _apiKey: string;
  protected _model: string;
  protected _timeout: number;
  protected _maxRetries: number;
  protected _usage = new GoogleDecisionsUsage();
  protected _connected = false;
  protected _connectLock = new Lock();
  #genai: GoogleDecisionsGenAI | null;

  constructor(options: GoogleDecisionsClientOptions) {
    if (!options.apiKey) {
      throw new Error("GoogleDecisionsClient needs an API key");
    }
    this._apiKey = options.apiKey;
    this._model = options.model ?? DEFAULT_MODEL;
    this._timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this._maxRetries = options.maxRetries ?? 3;
    this.#genai = options.genai ?? null;
  }

  /** The decision model the questions go to. */
  get model(): string {
    return this._model;
  }

  /** Tokens used so far, over every request. */
  get usage(): GoogleDecisionsUsage {
    return this._usage;
  }

  /**
   * Open the connection to Google.
   *
   * Looks up the model, a cheap request that also checks the key and whether
   * it has access to the model. Connects once: a client shared by several
   * classifiers is asked by each of them, and only the first call sends
   * anything.
   *
   * @throws ClassifierError If Google could not be reached or refused the request.
   */
  async connect(): Promise<void> {
    await this._connectLock.run(async () => {
      if (this._connected) {
        return;
      }
      try {
        await waitFor(async () => {
          const genai = await this._genai();
          await abortable(genai.models.get({ model: this._model }));
        }, this._timeout);
      } catch (e) {
        if (e instanceof TimeoutError) {
          throw new ClassifierError(`Google Decisions did not answer within ${this._timeout}s`, {
            cause: e,
          });
        }
        rethrowIfCancelled(e);
        throw new ClassifierError(`could not connect to Google Decisions: ${this._failure(e)}`, {
          cause: e,
        });
      }
      this._connected = true;
    });
  }

  /** Close the connection pool. */
  async close(): Promise<void> {
    this._connected = false;
    // `@google/genai` keeps no pool of its own to close; a client passed in
    // that has `close()` is closed, as upstream closes its client.
    const genai = this.#genai as { close?: () => unknown } | null;
    if (genai && typeof genai.close === "function") {
      await genai.close();
    }
  }

  /**
   * Send questions about one state and return Google's answers.
   *
   * @param state What the questions are about, as the request's `input`:
   *   text, or content blocks.
   * @param questions The questions by name, each in Google's own format: a
   *   `type` of `noul`, `choice` or `score`, `instructions`, and `criteria`.
   * @returns The answers by the same names, as `google-genai` answers, and the
   *   tokens the request used.
   * @throws ClassifierError If Google rejected the request, kept refusing it
   *   because it was busy, could not be reached, did not answer in time,
   *   blocked the input, or left a question unanswered.
   */
  async ask(
    state: string | Record<string, unknown>[],
    questions: Readonly<Record<string, Record<string, unknown>>>,
  ): Promise<[Record<string, GoogleDecisionsAnswer>, GoogleDecisionsUsage]> {
    let response: GoogleDecisionsResponse;
    try {
      // The state and questions come as plain objects in Google's format,
      // which google-genai validates as it builds the request.
      response = await waitFor(async () => {
        const genai = await this._genai();
        if (!genai.decisions) {
          throw new TypeError("this google-genai client has no Decisions API (decisions.create)");
        }
        return await abortable(
          genai.decisions.create({ model: this._model, input: state, questions: { ...questions } }),
        );
      }, this._timeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        throw new ClassifierError(`Google Decisions did not answer within ${this._timeout}s`, {
          cause: e,
        });
      }
      rethrowIfCancelled(e);
      // google-genai throws errors of its own, and one for a request it can't build.
      throw new ClassifierError(`Google Decisions request failed: ${this._failure(e)}`, {
        cause: e,
      });
    }
    const usage = response.usage;
    const requestUsage = new GoogleDecisionsUsage({
      inputTokens: usage?.totalInputTokens || 0,
      outputTokens: usage?.totalOutputTokens || 0,
    });
    this._usage.inputTokens += requestUsage.inputTokens;
    this._usage.outputTokens += requestUsage.outputTokens;
    const answers = response.answers;
    if (answers === null || answers === undefined) {
      throw new ClassifierError(this._noAnswers(response.promptFeedback));
    }
    const missing = Object.keys(questions).filter((name) => !Object.hasOwn(answers, name));
    if (missing.length > 0) {
      throw new ClassifierError(`Google Decisions reply has no answer for ${missing.join(", ")}`);
    }
    const result: Record<string, GoogleDecisionsAnswer> = {};
    for (const name of Object.keys(questions)) {
      result[name] = answers[name] as GoogleDecisionsAnswer;
    }
    return [result, requestUsage];
  }

  /** The `google-genai` client, made the first time it's needed. */
  protected async _genai(): Promise<GoogleDecisionsGenAI> {
    if (this.#genai === null) {
      const { GoogleGenAI } = await import(GENAI_MODULE);
      this.#genai = new GoogleGenAI({
        apiKey: this._apiKey,
        httpOptions: {
          // The Decisions API is served on v1beta only.
          apiVersion: "v1beta",
          timeout: Math.trunc(this._timeout * 1000),
          // The attempts count the first request too.
          retryOptions: { attempts: this._maxRetries + 1, initialDelay: 0.25, maxDelay: 2.0 },
          headers: { "x-goog-api-client": `pipecat/${pipecatVersion()}` },
        },
      }) as GoogleDecisionsGenAI;
    }
    return this.#genai;
  }

  /** Why a reply has no answers: the reason Google's filters blocked the input, if they did. */
  protected _noAnswers(feedback: GoogleDecisionsResponse["promptFeedback"]): string {
    const reason = feedback?.blockReason;
    if (!reason) {
      return "Google Decisions reply has no answers";
    }
    const message = feedback?.blockReasonMessage;
    return `Google Decisions blocked the input: ${reason}${message ? `: ${message}` : ""}`;
  }

  /** The HTTP status and the reason Google gave for a failed request, or the error itself. */
  protected _failure(error: unknown): string {
    const e = (isDict(error) || error instanceof Error ? error : {}) as Record<string, unknown>;
    // `@google/genai`'s ApiError carries `status`; upstream's errors `status_code` or `code`.
    const status = e.status_code || e.code || e.status;
    if (!pyTruthy(status)) {
      return errorRepr(error);
    }
    // `@google/genai` puts the reply's JSON body in its message.
    let body: unknown = e.body || e.details;
    if (!pyTruthy(body) && typeof e.message === "string") {
      try {
        body = JSON.parse(e.message);
      } catch (parseError) {
        rethrowIfCancelled(parseError);
        body = null;
      }
    }
    const details = isDict(body) ? body.error : null;
    const message = isDict(details) ? String(details.message || "").trim() : "";
    return message ? `HTTP ${status}: ${message}` : `HTTP ${status}`;
  }
}
