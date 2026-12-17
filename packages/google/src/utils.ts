// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/google/utils.py

/**
 * Utility functions for Google services.
 *
 * Porting notes:
 * - `pipecat.version()` is `version()` from `@pipedog/core` (the pipedog
 *   version, which every @pipedog package shares). The header value keeps
 *   upstream's `pipecat/<version>` shape.
 * - Python's three cases map to: `null`/`undefined`, a plain object (a dict),
 *   and any other object with a `headers` property (an `HttpOptions`
 *   instance). In JS an `HttpOptions` is usually a plain object too, so it
 *   takes the dict branch and is copied rather than modified in place.
 * - `_vertex_credentials` (google-auth) is not ported: the JS GenAI client
 *   authenticates Vertex AI itself from `googleAuthOptions`
 *   (google-auth-library), which refreshes tokens as they expire.
 * - Python's `asyncio.wait_for` cancels the pending `__anext__`; a JS async
 *   iterator cannot cancel a pending `next()`, so the request is aborted via
 *   an AbortController instead (a `return()` would queue behind it forever).
 *   `closeStream` is the best-effort `aclose()`/`close()`/`return()` helper.
 */

import { abortable, TimeoutError, waitFor } from "@pipedog/asyncio";
import { version as pipecatVersion } from "@pipedog/core";
import { logger } from "@pipedog/core/utils/logger";

/** HTTP options as accepted by the Google SDK clients (`headers` is the only key read here). */
export interface GoogleClientHttpOptions {
  headers?: Record<string, string> | null;
  [key: string]: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Updates httpOptions with the x-goog-api-client header.
 *
 * @param httpOptions The existing httpOptions, which can be null, a
 *   dictionary, or an object with a `headers` attribute.
 * @returns The updated httpOptions.
 */
export function updateGoogleClientHttpOptions<T>(httpOptions: T): T | GoogleClientHttpOptions {
  const clientHeader: Record<string, string> = {
    "x-goog-api-client": `pipecat/${pipecatVersion()}`,
  };

  if (httpOptions === null || httpOptions === undefined) {
    return { headers: clientHeader };
  }
  if (isPlainObject(httpOptions)) {
    // Create a copy to avoid modifying the original dictionary if it's reused elsewhere
    const copy: Record<string, unknown> = { ...httpOptions };
    if ("headers" in copy) {
      // Python's dict.copy() is shallow, so the headers dict is updated in place.
      Object.assign(copy.headers as Record<string, string>, clientHeader);
    } else {
      copy.headers = clientHeader;
    }
    return copy as T;
  }
  if (typeof httpOptions === "object" && "headers" in httpOptions) {
    // We can't easily copy an arbitrary object, so we modify it in place.
    // This assumes the object is mutable and it's safe to do so.
    const obj = httpOptions as { headers: Record<string, string> | null | undefined };
    if (obj.headers === null || obj.headers === undefined) {
      obj.headers = clientHeader;
    } else {
      Object.assign(obj.headers, clientHeader);
    }
  }

  return httpOptions;
}

/**
 * The lowest thinking setting Google documents for each model, sent when the
 * caller doesn't configure `thinking`, keyed by model name. The 2.5 models
 * take a budget, where 0 turns thinking off; later models take a level. 3.7
 * Flash, 3.8 Flash, 3.1 Pro and the Gemini 4 models reject "minimal", and the
 * Flash-Lite models already default to it. Aliases such as
 * `gemini-flash-latest` are left out, since the model they name changes.
 */
const _THINKING_DEFAULTS: Record<string, Record<string, unknown>> = {
  "gemini-2.5-flash-lite": { thinking_budget: 0 },
  "gemini-3-flash-preview": { thinking_level: "minimal" },
  "gemini-3.1-flash-lite": { thinking_level: "minimal" },
  "gemini-3.1-pro-preview": { thinking_level: "low" },
  "gemini-3.1-pro-preview-customtools": { thinking_level: "low" },
  "gemini-3.5-flash": { thinking_level: "minimal" },
  "gemini-3.5-flash-lite": { thinking_level: "minimal" },
  "gemini-3.6-flash": { thinking_level: "minimal" },
  "gemini-3.7-flash": { thinking_level: "low" },
  "gemini-3.8-flash": { thinking_level: "low" },
  "gemini-4-argon": { thinking_level: "low" },
  "gemini-4-carbon": { thinking_level: "low" },
  "gemini-4-hydrogen": { thinking_level: "low" },
  "gemini-4-neon": { thinking_level: "low" },
  "gemma-4-26b-a4b-it": { thinking_level: "minimal" },
  "gemma-4-31b-it": { thinking_level: "minimal" },
};

/** Model names Google serves with a later model, mapped to that model. */
const _REROUTED_MODELS: Record<string, string> = {
  "gemini-2.5-flash": "gemini-3.5-flash-lite",
  "gemini-2.5-pro": "gemini-3.8-flash",
};

/**
 * The name of the model serving a model id, for looking the model up.
 *
 * `_THINKING_DEFAULTS` and `_MODELS_SUPPORTING_THINKING_LEVEL` are keyed by
 * name. Ids can name a model by resource path (`models/gemini-3.6-flash`,
 * `publishers/google/models/gemini-3.6-flash`) or by version
 * (`gemini-2.5-flash-lite-001`), and a name in `_REROUTED_MODELS` stands for
 * the model Google serves it with.
 */
export function _modelName(model: string): string {
  const parts = model.toLowerCase().split("/");
  const name = (parts[parts.length - 1] as string).replace(/-\d{3}$/, "");
  return Object.hasOwn(_REROUTED_MODELS, name) ? (_REROUTED_MODELS[name] as string) : name;
}

/**
 * Models that take their thinking configuration from thinking_level, keyed by
 * model name prefix. Whether one of these honors a thinking_budget set
 * alongside it varies by model and by backend, so such a budget can't be
 * relied on.
 */
export const _MODELS_SUPPORTING_THINKING_LEVEL = ["gemini-3", "gemini-4", "gemma-4"] as const;

/**
 * Whether a model name belongs to a Gemini or Gemma text model that can think.
 *
 * Covers Gemini 2.5 and later, Gemma 4, and aliases such as
 * `gemini-flash-latest`. Image, speech and embedding models are excluded.
 */
export function _canThink(name: string): boolean {
  if (["image", "tts", "audio", "live", "embedding"].some((kind) => name.includes(kind))) {
    return false;
  }
  return /^(?:gemini-(2\.5|[3-9])|gemma-4|gemini-[a-z-]+-latest$)/.test(name);
}

/**
 * A model's thinking default, and whether it can think.
 *
 * @param model The model id, in any form `_modelName` recognizes.
 * @param options.levelsOnly Whether the API takes thinking as a level only.
 *   Gemini 2.5 takes a budget, so such an API has no default to send it and no
 *   setting to suggest.
 * @returns The model's thinking config fields from `_THINKING_DEFAULTS`, or
 *   null when it has none, and whether the model can think, which decides
 *   whether a model with no default is warned about.
 */
export function _thinkingDefault(
  model: string,
  options: { levelsOnly?: boolean } = {},
): [Record<string, unknown> | null, boolean] {
  const name = _modelName(model);
  if (options.levelsOnly && name.startsWith("gemini-2.5")) {
    return [null, false];
  }
  const thinking = Object.hasOwn(_THINKING_DEFAULTS, name) ? _THINKING_DEFAULTS[name] : undefined;
  return [thinking ?? null, _canThink(name)];
}

/**
 * The Gemini Developer API version clients use unless their httpOptions name
 * one. google-genai 3 defaults to v1, which doesn't serve the Gemini Live
 * models or preview models such as the default TTS model.
 */
export const GEMINI_API_VERSION = "v1beta";

/**
 * The httpOptions for a Gemini Developer API client, on v1beta unless they
 * name a version.
 *
 * When `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_ENTERPRISE` makes
 * google-genai build a Vertex AI client instead (express mode, with an API
 * key), the httpOptions are returned as given, so the client keeps the SDK's
 * Vertex default: Vertex AI serves no `v1beta`.
 *
 * @param httpOptions The client's httpOptions: null, a dictionary, or an
 *   object with an `apiVersion` attribute, which is set in place.
 * @returns The httpOptions with an API version, or as given for a Vertex AI
 *   client.
 */
export function geminiApiHttpOptions<T>(httpOptions: T): T | Record<string, unknown> {
  // google-genai's precedence: GOOGLE_GENAI_USE_ENTERPRISE, when set, wins.
  const env = (name: string): string | undefined =>
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  const useVertex = env("GOOGLE_GENAI_USE_ENTERPRISE") ?? env("GOOGLE_GENAI_USE_VERTEXAI") ?? "";
  if (["true", "1"].includes(useVertex.toLowerCase())) {
    return httpOptions;
  }
  if (httpOptions === null || httpOptions === undefined) {
    return { apiVersion: GEMINI_API_VERSION };
  }
  if (isPlainObject(httpOptions)) {
    return {
      ...httpOptions,
      apiVersion: (httpOptions.apiVersion as string | undefined) || GEMINI_API_VERSION,
    };
  }
  const obj = httpOptions as { apiVersion?: string | null };
  if (!obj.apiVersion) {
    obj.apiVersion = GEMINI_API_VERSION;
  }
  return httpOptions;
}

/**
 * Yield a streamed response's chunks, re-issuing the request once if it
 * stalls.
 *
 * A request that is accepted and then produces nothing shows up as a first
 * chunk that never arrives. Re-issuing is safe only up to that point: once a
 * chunk has been yielded, its content is already on its way downstream.
 *
 * @param openStream Sends the request and returns its streamed response. It
 *   gets an abort signal, aborted when the stream is left, to release the
 *   request's HTTP resources.
 * @param options.idleTimeout How long to wait for each chunk, and for the
 *   first one when the request isn't retried. `null` waits indefinitely.
 * @param options.retryTimeout How long to wait for the first chunk before
 *   re-issuing the request, when `retryOnTimeout` is set.
 * @param options.retryOnTimeout Whether to re-issue the request once if its
 *   first chunk doesn't arrive within `retryTimeout`.
 * @param options.timeoutErrors Predicate for the errors that mean the first
 *   chunk timed out. Defaults to `TimeoutError`.
 * @param options.label Names the stream's owner in the retry's log line.
 * @throws TimeoutError If the stream stalls past the timeout it is bounded by.
 */
export async function* streamWithRetry<T>(
  openStream: (abortSignal: AbortSignal) => Promise<AsyncIterator<T>>,
  options: {
    idleTimeout: number | null;
    retryTimeout: number | null;
    retryOnTimeout: boolean;
    timeoutErrors?: (error: unknown) => boolean;
    label?: string;
  },
): AsyncGenerator<T, void, unknown> {
  const isTimeout = options.timeoutErrors ?? ((e: unknown) => e instanceof TimeoutError);
  if (options.retryOnTimeout) {
    const controller = new AbortController();
    const stream = iterWithTimeouts(await openStream(controller.signal), {
      firstTimeout: options.retryTimeout,
      idleTimeout: options.idleTimeout,
      abortController: controller,
    });
    try {
      let first: IteratorResult<T, void> | null = null;
      try {
        first = await stream.next();
      } catch (e) {
        if (!isTimeout(e)) throw e;
        logger.debug(`${options.label ?? ""}: retrying content generation due to timeout`);
      }
      if (first !== null) {
        if (first.done) {
          return;
        }
        yield first.value;
        for await (const chunk of stream) {
          yield chunk;
        }
        return;
      }
    } finally {
      await stream.return(undefined);
    }
  }

  // Either retries are disabled, or the initial attempt timed out.
  const controller = new AbortController();
  const stream = iterWithTimeouts(await openStream(controller.signal), {
    firstTimeout: options.idleTimeout,
    idleTimeout: options.idleTimeout,
    abortController: controller,
  });
  try {
    for await (const chunk of stream) {
      yield chunk;
    }
  } finally {
    await stream.return(undefined);
  }
}

/**
 * Yield streamed chunks, giving up if the stream stalls between them.
 *
 * A stream that stops producing without closing would otherwise leave the
 * response open indefinitely, since the API clients apply no timeout of their
 * own. The timeout covers the gap between chunks rather than the response as a
 * whole, so a slow but healthy stream is never cut short.
 *
 * @param response The streamed response to consume.
 * @param options.firstTimeout How long to wait for the first chunk.
 * @param options.idleTimeout How long to wait for every later chunk.
 * @param options.abortController Aborted when the stream is left, to release
 *   its HTTP resources. Aborting the request is the JS counterpart of
 *   upstream's best-effort `aclose()`; a pending `next()` would block
 *   `return()`.
 * @throws TimeoutError If the next chunk doesn't arrive in time.
 */
export async function* iterWithTimeouts<T>(
  response: AsyncIterator<T>,
  options: {
    firstTimeout: number | null;
    idleTimeout: number | null;
    abortController?: AbortController | null;
  },
): AsyncGenerator<T, void, unknown> {
  let timeout = options.firstTimeout;
  // Whether a `next()` is still outstanding (a timeout or cancellation left
  // it behind): `return()` would queue behind it, so only the abort applies.
  let pending = false;
  try {
    while (true) {
      let result: IteratorResult<T>;
      pending = true;
      if (timeout === null) {
        result = await abortable(response.next());
      } else {
        result = await waitFor(() => abortable(response.next()), timeout);
      }
      pending = false;
      if (result.done) {
        return;
      }
      yield result.value;
      timeout = options.idleTimeout;
    }
  } finally {
    // Release the HTTP resources held by a stream we walk away from, whether
    // that's because it stalled, was interrupted, or is being re-issued.
    options.abortController?.abort();
    if (!pending) {
      await closeStream(response);
    }
  }
}

/**
 * Close a streamed response, releasing its HTTP resources.
 *
 * Closing is best-effort: a stream type may only promise `AsyncIterable`.
 * A stream with a `generator` (the Interactions API's event generator) has
 * that closed first, then the stream's own `aclose()`, `close()` or `return()`.
 *
 * @param stream The streamed response.
 */
export async function closeStream(stream: unknown): Promise<void> {
  const s = stream as {
    generator?: { aclose?: () => unknown; return?: () => unknown } | null;
    aclose?: () => unknown;
    close?: () => unknown;
    return?: () => unknown;
  };
  const generator = s.generator;
  if (generator) {
    if (typeof generator.aclose === "function") {
      await generator.aclose();
    } else if (typeof generator.return === "function") {
      await generator.return();
    }
  }
  for (const name of ["aclose", "close", "return"] as const) {
    if (typeof s[name] === "function") {
      await s[name]?.call(stream);
      return;
    }
  }
}
