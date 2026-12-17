// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/zoom_ai/tts.py

/**
 * Zoom text-to-speech service.
 *
 * `ZoomAIHttpTTSService` synthesizes speech with the Zoom AI Services Text-to-Speech
 * API in Fast mode: each sentence is one HTTPS request, and the audio streams back in
 * the response, so playback starts before synthesis finishes.
 *
 * For voices, limits and errors, see https://developers.zoom.us/docs/ai-services/tts/
 * and https://www.zoom.ai/
 *
 * Porting notes:
 * - DIVERGENCE: upstream's required `aiohttp_session` becomes an optional `fetch`
 *   function (defaults to the global `fetch`), as in the other HTTP services.
 * - `aiohttp.ClientPayloadError` (the response body failing mid-stream) is a read error of
 *   the body stream, which `iterChunked()` rethrows as `PayloadError`.
 * - `len(text)` counts Unicode code points, so `splitText()` works on code points too.
 */

import { abortable, currentSignal, rethrowIfCancelled } from "@pipedog/asyncio";
import type { Frame } from "@pipedog/core/frames/frames";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import { TTSService, type TTSServiceOptions } from "@pipedog/core/services/tts_service";
import { classifyHttpStatusCode, ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import { checkUrl, newTrackingId, requestHeaders } from "./utils.ts";

/** Zoom TTS returns signed 16-bit little-endian mono PCM at 44.1 kHz only. */
export const ZOOM_TTS_SAMPLE_RATE = 44100;
/** The longest input one request accepts, in Unicode code points. */
export const MAX_INPUT_CHARS = 4000;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The response body failed while streaming (`aiohttp.ClientPayloadError`). */
class PayloadError extends Error {
  override name = "PayloadError";
}

/**
 * Split `text` into pieces of at most `limit` code points, at whitespace if possible.
 *
 * @param text The text to split.
 * @param limit The most code points in a piece.
 * @returns The pieces.
 */
export function splitText(text: string, limit: number = MAX_INPUT_CHARS): string[] {
  const pieces: string[] = [];
  let chars = Array.from(text);
  while (chars.length > limit) {
    let cut = chars.lastIndexOf(" ", limit);
    if (cut <= 0) {
      cut = limit;
    }
    pieces.push(chars.slice(0, cut).join(""));
    chars = Array.from(chars.slice(cut).join("").trimStart());
  }
  if (chars.length > 0) {
    pieces.push(chars.join(""));
  }
  return pieces;
}

/** Describe an error response, with Zoom's reason and message when its body has them. */
async function describeError(response: Response): Promise<string> {
  const body = await abortable(response.text());
  let parts: unknown[];
  try {
    const error = pyJsonLoads(body);
    if (typeof error !== "object" || error === null || Array.isArray(error)) {
      throw new TypeError("not a JSON object");
    }
    parts = [(error as Record<string, unknown>).reason, (error as Record<string, unknown>).message];
  } catch (e) {
    // no body, or not a JSON object
    rethrowIfCancelled(e);
    parts = [body.trim()];
  }
  return [
    `HTTP ${response.status}`,
    ...parts.filter((p) => pyTruthy(p)).map((p) => String(p)),
  ].join(" ");
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Yield a body stream's bytes as they arrive, in chunks of at most `chunkSize` bytes. */
async function* iterChunked(
  body: ReadableStream<Uint8Array> | null,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  try {
    while (true) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await abortable(reader.read());
      } catch (e) {
        rethrowIfCancelled(e);
        throw new PayloadError(errorMessage(e), { cause: e });
      }
      if (result.done) break;
      const value = result.value;
      if (!value || value.length === 0) continue;
      for (let offset = 0; offset < value.length; offset += chunkSize) {
        yield value.subarray(offset, Math.min(offset + chunkSize, value.length));
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (e) {
      rethrowIfCancelled(e);
    }
  }
}

export interface ZoomAITTSSettingsOptions extends TTSSettingsOptions {
  speed?: number | null | NotGiven;
  volume?: number | null | NotGiven;
}

/**
 * Settings for `ZoomAIHttpTTSService`.
 *
 * `voice` is a Zoom TTS voice ID, such as `jenna` (the default) or `ava`; see
 * https://developers.zoom.us/docs/ai-services/tts/#language-and-voices for the list.
 * The API has no language or model field, so `language` and `model` are
 * `null`.
 *
 * - `speed`: Speaking rate multiplier, from 0.5 to 2.0. `null` uses the voice's
 *   normal rate.
 * - `volume`: Volume multiplier, greater than 0 and up to 10. `null` uses the
 *   voice's normal volume.
 */
export class ZoomAITTSSettings extends TTSSettings {
  speed: number | null | NotGiven = NOT_GIVEN;
  volume: number | null | NotGiven = NOT_GIVEN;

  constructor(options: ZoomAITTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface ZoomAIHttpTTSServiceOptions extends TTSServiceOptions {
  /** Zoom AI Services API key or JWT, from https://www.zoom.ai/ */
  apiKey: string;
  /**
   * `fetch` used for HTTP requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: upstream takes a required shared `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /**
   * Text-to-Speech synthesize endpoint URL. A plaintext `http://` URL to a host
   * other than localhost logs a warning.
   */
  baseUrl?: string;
  /** Output sample rate in Hz. If null, uses the pipeline's output rate. */
  sampleRate?: number | null;
  /** Runtime-updatable settings. */
  settings?: ZoomAITTSSettings | null;
}

/**
 * Zoom AI Services text-to-speech service.
 *
 * Sends each sentence to the Zoom TTS API in its own request and streams the
 * audio into the pipeline as it arrives. Zoom TTS returns 44.1 kHz audio, which
 * is resampled to the pipeline's output rate. An interruption closes the request,
 * which stops synthesis on the server.
 *
 * @example
 * const tts = new ZoomAIHttpTTSService({
 *   apiKey: process.env.ZOOM_AI_API_KEY!,
 *   settings: new ZoomAIHttpTTSService.Settings({ voice: "ava" }),
 * });
 */
export class ZoomAIHttpTTSService extends TTSService {
  static Settings: typeof ZoomAITTSSettings = ZoomAITTSSettings;
  declare protected _settings: ZoomAITTSSettings;

  static {
    installTracedTts(ZoomAIHttpTTSService.prototype, "runTts");
  }

  protected _apiKey: string;
  protected _fetch: typeof fetch;
  protected _baseUrl: string;

  /**
   * Initialize the Zoom TTS service.
   *
   * @param options.apiKey Zoom AI Services API key or JWT, from https://www.zoom.ai/
   * @param options.fetch `fetch` used for HTTP requests (upstream: an aiohttp session).
   * @param options.baseUrl Text-to-Speech synthesize endpoint URL. A plaintext
   *   `http://` URL to a host other than localhost logs a warning.
   * @param options.sampleRate Output sample rate in Hz. If null, uses the pipeline's
   *   output rate.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent TTSService.
   */
  constructor(options: ZoomAIHttpTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof ZoomAIHttpTTSService).Settings({
      model: null,
      voice: "jenna",
      language: null,
      speed: null,
      volume: null,
    });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      settings: defaultSettings,
    });
    this._apiKey = options.apiKey;
    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this._baseUrl = checkUrl(
      options.baseUrl ?? "https://api.zoom.us/v2/aiservices/tts/synthesize",
      { service: "Zoom TTS", data: "text" },
    );
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as this service supports metrics.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  protected _payload(text: string): Record<string, unknown> {
    const payload: Record<string, unknown> = { input: text, response_format: "pcm_44100" };
    const settings = this._settings as unknown as Record<string, unknown>;
    for (const name of ["voice", "speed", "volume"]) {
      const value = settings[name];
      if (isGiven(value) && value !== null && value !== undefined) {
        payload[name] = value;
      }
    }
    return payload;
  }

  /**
   * Synthesize `text` with Zoom TTS and stream its audio.
   *
   * Text longer than one request accepts is sent in several requests, split at
   * whitespace.
   *
   * @param text The text to synthesize.
   * @param contextId The context ID for the audio frames.
   * @returns An async generator of audio frames with the synthesized speech.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    if (!text.trim()) {
      return;
    }
    try {
      for (const piece of splitText(text)) {
        for await (const frame of this._synthesize(piece, contextId)) {
          yield frame;
        }
      }
    } finally {
      await this.stopAllMetrics();
    }
  }

  protected async *_synthesize(text: string, contextId: string): AsyncGenerator<Frame, void> {
    const trackingId = newTrackingId();
    const headers = {
      ...requestHeaders(this._apiKey, trackingId),
      "Content-Type": "application/json",
    };
    // Non-ASCII text stays UTF-8 rather than \u escapes, which keeps a request
    // of the longest input within the API's 32 KiB body limit.
    const body = new TextEncoder().encode(pyJsonDumps(this._payload(text), { ensureAscii: false }));
    let response: Response | null = null;
    try {
      response = await abortable(
        this._fetch(this._baseUrl, {
          method: "POST",
          headers,
          body,
          signal: currentSignal(),
        }),
      );
      if (response.status !== 200) {
        const detail = await describeError(response);
        await this.pushError(`Zoom TTS error: ${detail} (x-zm-trackingid ${trackingId})`, {
          category: classifyHttpStatusCode(response.status),
        });
        return;
      }
      logger.debug(`${this}: synthesizing (x-zm-trackingid ${trackingId})`);
      await this.startTtsUsageMetrics(text);
      for await (const frame of this._streamAudioFramesFromIterator(
        iterChunked(response.body, this.chunkSize),
        { inSampleRate: ZOOM_TTS_SAMPLE_RATE, contextId },
      )) {
        await this.stopTtfbMetrics();
        yield frame;
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof PayloadError) {
        // Once audio is streaming the status can't change, so a synthesis failure
        // ends the response early instead.
        await this.pushError(
          `Zoom TTS stream ended early (x-zm-trackingid ${trackingId}): ${errorMessage(e)}`,
          { exception: e, category: ErrorCategory.SERVER },
        );
      } else {
        await this.pushError(
          `Zoom TTS request failed (x-zm-trackingid ${trackingId}): ${errorMessage(e)}`,
          { exception: e },
        );
      }
    } finally {
      // Leaving this block mid-stream, as an interruption or a failed stream does,
      // closes the connection, which stops synthesis on the server.
      try {
        await response?.body?.cancel();
      } catch (e) {
        rethrowIfCancelled(e);
      }
    }
  }
}
