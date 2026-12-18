// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/openai/tts.py

/**
 * OpenAI text-to-speech service implementations.
 *
 * Provides two TTS services:
 *
 * - `OpenAIRealtimeTTSService`: WebSocket-based streaming synthesis using the
 *   Realtime API.
 * - `OpenAITTSService`: HTTP synthesis using the Speech API. Deprecated
 *   upstream, since OpenAI shuts down its Speech API models on January 6,
 *   2027.
 *
 * Porting notes:
 * - `OpenAITTSService` is deprecated upstream (since 1.18.0). It is kept
 *   because the ported upstream tests still exercise it and other pipedog
 *   packages (the CLI, examples) use it; it gets the same changes upstream
 *   made to it (24 kHz output frames, resampled by the base class).
 * - `OpenAIRealtimeTTSService` uses the global `WebSocket` through
 *   `WebsocketService._websocketConnect()`. The `Authorization` header is
 *   sent on Bun, Node, Deno and Cloudflare Workers; browsers can't send it.
 * - The client is `OpenAI` from the `openai` JS SDK (fetch based). The
 *   streamed body is read from the `Response` the SDK returns, re-chunked to
 *   `chunkSize` bytes as `iter_bytes(chunk_size)` does.
 * - `httpClient` is the SDK's `fetch` option (upstream: an httpx client).
 * - Deprecated APIs are not ported: `OpenAITTSService.InputParams` and the
 *   `voice`, `model`, `instructions`, `speed` and `params` constructor
 *   options.
 */

import { abortable, currentSignal, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  ErrorFrame,
  type Frame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import {
  TTSService,
  type TTSServiceOptions,
  WebsocketTTSService,
  type WebsocketTTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import { State } from "@pipedog/core/services/websocket_service";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads, pyNumberRepr } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import OpenAI, { BadRequestError } from "openai";
import { OPENAI_SAMPLE_RATE } from "./_constants.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's `repr()` of a JSON value (`str(dict)` in an f-string), for error messages. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return pyNumberRepr(value);
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = "";
    for (const ch of value) {
      if (ch === "\\") out += "\\\\";
      else if (ch === quote) out += `\\${ch}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += ch;
    }
    return `${quote}${out}${quote}`;
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Dict).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return String(value);
}

export type ValidVoice =
  | "alloy"
  | "ash"
  | "ballad"
  | "cedar"
  | "coral"
  | "echo"
  | "fable"
  | "marin"
  | "nova"
  | "onyx"
  | "sage"
  | "shimmer"
  | "verse";

export const VALID_VOICES: Readonly<Record<string, ValidVoice>> = {
  alloy: "alloy",
  ash: "ash",
  ballad: "ballad",
  cedar: "cedar",
  coral: "coral",
  echo: "echo",
  fable: "fable",
  marin: "marin",
  nova: "nova",
  onyx: "onyx",
  sage: "sage",
  shimmer: "shimmer",
  verse: "verse",
};

export interface OpenAITTSSettingsOptions extends TTSSettingsOptions {
  /** Instructions to guide voice synthesis behavior. */
  instructions?: string | null | NotGiven;
  /** Voice speed control (0.25 to 4.0, default 1.0). */
  speed?: number | null | NotGiven;
}

/**
 * Settings for OpenAITTSService.
 *
 * - `instructions`: instructions to guide voice synthesis behavior.
 * - `speed`: voice speed control (0.25 to 4.0, default 1.0).
 */
export class OpenAITTSSettings extends TTSSettings {
  instructions: string | null | NotGiven = NOT_GIVEN;
  speed: number | null | NotGiven = NOT_GIVEN;

  constructor(options: OpenAITTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface OpenAITTSServiceOptions extends TTSServiceOptions {
  /** OpenAI API key for authentication. If null, uses environment variable. */
  apiKey?: string | null;
  /** Custom base URL for OpenAI API. If null, uses default. */
  baseUrl?: string | null;
  /**
   * Custom `fetch` for API requests, e.g. one with a longer request timeout.
   * Defaults to null, which lets the SDK use its own.
   *
   * DIVERGENCE: upstream takes an httpx client here.
   */
  httpClient?: typeof fetch | null;
  /** Runtime-updatable settings. */
  settings?: OpenAITTSSettings | null;
}

/** Yield the bytes of a body stream in chunks of exactly `chunkSize` (the last may be shorter). */
async function* iterBytes(
  body: ReadableStream<Uint8Array> | null,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  try {
    while (true) {
      const { done, value } = await abortable(reader.read());
      if (done) break;
      if (!value || value.length === 0) continue;
      // No chunk size yet (an unstarted service reports 0): pass bytes through
      // instead of spinning on an empty slice.
      if (chunkSize <= 0) {
        yield value;
        continue;
      }
      const merged = new Uint8Array(buffer.length + value.length);
      merged.set(buffer);
      merged.set(value, buffer.length);
      buffer = merged;
      while (buffer.length >= chunkSize) {
        yield buffer.slice(0, chunkSize);
        buffer = buffer.slice(chunkSize);
      }
    }
    if (buffer.length > 0) {
      yield buffer;
    }
  } finally {
    try {
      await reader.cancel();
    } catch (e) {
      rethrowIfCancelled(e);
    }
  }
}

/**
 * OpenAI Text-to-Speech service that generates audio from text.
 *
 * This service uses the OpenAI TTS API to generate PCM-encoded audio at
 * 24kHz. Supports multiple voice models and configurable parameters for
 * high-quality speech synthesis with streaming audio output.
 *
 * Deprecated since 1.18.0: use `OpenAIRealtimeTTSService` instead. OpenAI
 * shuts down every Speech API model (`gpt-4o-mini-tts`, `tts-1` and
 * `tts-1-hd`) on January 6, 2027.
 */
export class OpenAITTSService extends TTSService {
  static Settings: typeof OpenAITTSSettings = OpenAITTSSettings;
  declare protected _settings: OpenAITTSSettings;

  static {
    installTracedTts(OpenAITTSService.prototype, "runTts");
  }

  protected _client: OpenAI;

  /**
   * Initialize OpenAI TTS service.
   *
   * @param options.apiKey OpenAI API key for authentication. If null, uses
   *   environment variable.
   * @param options.baseUrl Custom base URL for OpenAI API. If null, uses default.
   * @param options.httpClient Custom `fetch` for API requests.
   * @param options.sampleRate Output audio sample rate in Hz. OpenAI's 24 kHz
   *   audio is resampled to it. If null, uses the pipeline's output rate.
   * @param options.settings Runtime-updatable settings. Its given fields
   *   override the defaults (model "gpt-4o-mini-tts", voice "alloy").
   *   Other options are passed to TTSService.
   */
  constructor(options: OpenAITTSServiceOptions = {}) {
    // 1. Initialize default_settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof OpenAITTSService).Settings({
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      language: null,
      instructions: null,
      speed: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      pushStartFrame: true,
      pushStopFrames: true,
      settings: defaultSettings,
    });

    this._client = new OpenAI({
      apiKey: options.apiKey ?? undefined,
      baseURL: options.baseUrl ?? undefined,
      ...(options.httpClient ? { fetch: options.httpClient } : {}),
    });
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as OpenAI TTS service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Generate speech from text using OpenAI's TTS API.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns Audio frames containing the synthesized speech data.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame, void> {
    const voice = assertGiven(this._settings.voice);
    if (voice === null) {
      yield new ErrorFrame({ error: "OpenAI TTS voice must be specified" });
      return;
    }
    if (!Object.hasOwn(VALID_VOICES, voice)) {
      yield new ErrorFrame({
        error:
          `OpenAI TTS voice '${voice}' is not supported ` +
          `(must be one of: ${Object.keys(VALID_VOICES).sort().join(", ")})`,
      });
      return;
    }
    try {
      // Setup API parameters
      const createParams: Record<string, unknown> = {
        input: text,
        model: this._settings.model,
        voice: VALID_VOICES[voice],
        response_format: "pcm",
      };

      if (this._settings.instructions) {
        createParams.instructions = this._settings.instructions;
      }

      if (this._settings.speed) {
        createParams.speed = this._settings.speed;
      }

      const r = await abortable(
        this._client.audio.speech.create(
          createParams as unknown as OpenAI.Audio.SpeechCreateParams,
          { signal: currentSignal() },
        ),
      );
      if (r.status !== 200) {
        const error = await abortable(r.text());
        logger.error(`${this} error getting audio (status: ${r.status}, error: ${error})`);
        yield new ErrorFrame({
          error: `Error getting audio (status: ${r.status}, error: ${error})`,
        });
        return;
      }

      await this.startTtsUsageMetrics(text);

      const CHUNK_SIZE = this.chunkSize;

      for await (const chunk of iterBytes(r.body, CHUNK_SIZE)) {
        if (chunk.length > 0) {
          await this.stopTtfbMetrics();
          // The audio is always 24 kHz, and the base class resamples it to
          // the pipeline's rate.
          const frame = new TTSAudioRawFrame({
            audio: chunk,
            sampleRate: OPENAI_SAMPLE_RATE,
            numChannels: 1,
            contextId,
          });
          yield frame;
        }
      }
    } catch (e) {
      if (e instanceof BadRequestError) {
        yield new ErrorFrame({ error: `Unknown error occurred: ${e.message}` });
        return;
      }
      throw e;
    }
  }
}

export const OPENAI_REALTIME_TTS_INSTRUCTIONS =
  "You are a text-to-speech engine. Read the user's message aloud exactly as written, " +
  "word for word, in the language it is written in. Do not answer it, comment on it, " +
  "translate it, or add or leave out any words.";

/**
 * Whether a Realtime model takes a reasoning effort (`gpt-realtime-2` and later).
 *
 * Matched by prefix, since the dated `gpt-realtime-2025-08-28` snapshot of
 * the original `gpt-realtime` contains `gpt-realtime-2` too.
 */
function _isReasoningModel(model: string): boolean {
  return (
    model === "gpt-realtime-2" ||
    model.startsWith("gpt-realtime-2.") ||
    model.startsWith("gpt-realtime-2-")
  );
}

export interface OpenAIRealtimeTTSSettingsOptions extends TTSSettingsOptions {
  /**
   * How to deliver the speech (tone, pace, accent, emotion). Added to the
   * service's own instructions, which keep the model reading the text word
   * for word.
   */
  instructions?: string | null | NotGiven;
  /** Speech speed as a multiple of the voice's normal speed (0.25 to 1.5). */
  speed?: number | null | NotGiven;
  /**
   * Reasoning effort for reasoning-capable models (`gpt-realtime-2` and
   * later), which reading text aloud needs little of. Not sent for other
   * models. `null` leaves the server's default in place.
   */
  reasoningEffort?: string | null | NotGiven;
}

/**
 * Settings for OpenAIRealtimeTTSService.
 *
 * - `instructions`: how to deliver the speech (tone, pace, accent, emotion).
 *   Added to the service's own instructions, which keep the model reading the
 *   text word for word.
 * - `speed`: speech speed as a multiple of the voice's normal speed (0.25 to
 *   1.5).
 * - `reasoningEffort`: reasoning effort for reasoning-capable models
 *   (`gpt-realtime-2` and later), which reading text aloud needs little of.
 *   Not sent for other models. `null` leaves the server's default in place.
 */
export class OpenAIRealtimeTTSSettings extends TTSSettings {
  instructions: string | null | NotGiven = NOT_GIVEN;
  speed: number | null | NotGiven = NOT_GIVEN;
  reasoningEffort: string | null | NotGiven = NOT_GIVEN;

  constructor(options: OpenAIRealtimeTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface OpenAIRealtimeTTSServiceOptions extends WebsocketTTSServiceOptions {
  /** OpenAI API key for authentication. */
  apiKey: string;
  /** WebSocket base URL for the Realtime API. */
  baseUrl?: string;
  /** Runtime-updatable settings. */
  settings?: OpenAIRealtimeTTSSettings | null;
}

/**
 * OpenAI text-to-speech service using the Realtime API.
 *
 * Each sentence is sent as an out-of-band response (`conversation: "none"`)
 * with instructions to read it aloud word for word, so the text never becomes
 * part of a conversation and the model sees nothing but the text it is
 * reading. Every sentence gets an audio context of its own, named in its
 * response's metadata, so responses run in parallel and their 24 kHz PCM
 * audio still plays in order.
 *
 * @example
 * const tts = new OpenAIRealtimeTTSService({
 *   apiKey: process.env.OPENAI_API_KEY!,
 *   settings: new OpenAIRealtimeTTSService.Settings({
 *     voice: "marin",
 *     instructions: "Speak in a warm, friendly tone.",
 *   }),
 * });
 */
export class OpenAIRealtimeTTSService extends WebsocketTTSService {
  static Settings: typeof OpenAIRealtimeTTSSettings = OpenAIRealtimeTTSSettings;
  declare protected _settings: OpenAIRealtimeTTSSettings;

  static {
    installTracedTts(OpenAIRealtimeTTSService.prototype, "runTts");
  }

  protected _apiKey: string;
  protected _baseUrl: string;
  protected _receiveTask: Task<unknown> | null = null;
  /** The audio context each response in flight speaks into. */
  protected _responseContexts: Map<string, string> = new Map();

  /**
   * Initialize the OpenAI Realtime TTS service.
   *
   * @param options.apiKey OpenAI API key for authentication.
   * @param options.baseUrl WebSocket base URL for the Realtime API. Defaults
   *   to "wss://api.openai.com/v1/realtime".
   * @param options.sampleRate Output audio sample rate in Hz. The Realtime
   *   API's 24 kHz audio is resampled to it. If null, uses the pipeline's
   *   output rate.
   * @param options.settings Runtime-updatable settings. Its given fields
   *   override the defaults (model "gpt-realtime-2.1-mini", voice "marin").
   *   Other options are passed to WebsocketTTSService.
   */
  constructor(options: OpenAIRealtimeTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof OpenAIRealtimeTTSService).Settings({
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      language: null,
      instructions: null,
      speed: null,
      reasoningEffort: "minimal",
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      pushStartFrame: true,
      // Responses run in parallel, so each sentence needs its own audio
      // context to keep its audio from interleaving with the others.
      reuseContextIdWithinTurn: false,
      settings: defaultSettings,
    });

    if (this._isStreamingTokens) {
      logger.warning(
        `${this} speaks each piece of text as its own response, so streaming tokens ` +
          "makes every token a separate utterance. Use TextAggregationMode.SENTENCE.",
      );
    }

    this._apiKey = options.apiKey;
    this._baseUrl = options.baseUrl ?? "wss://api.openai.com/v1/realtime";
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as this service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Apply a settings delta.
   *
   * The model is part of the connection URL, so changing it reconnects. Speed
   * is a session setting, sent with a `session.update`. The rest apply to the
   * next response.
   *
   * @param delta A TTSSettings (or `OpenAIRealtimeTTSService.Settings`) delta.
   * @returns Record mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);
    if (Object.hasOwn(changed, "model")) {
      await this._disconnect();
      await this._connect();
    } else if (Object.hasOwn(changed, "speed")) {
      await this._sendSessionUpdate();
    }
    return changed;
  }

  /**
   * Set up the service and connect.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._connect();
  }

  // ------------------------------------------------------------------
  // WebSocket connection management
  // ------------------------------------------------------------------

  /** Connect to the Realtime API and start receiving. */
  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
    if (this._websocket && !this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  /** Disconnect and clean up background tasks. */
  override async _disconnect(): Promise<void> {
    await super._disconnect();
    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask, 1.0);
      this._receiveTask = null;
    }
    await this._disconnectWebsocket();
  }

  /** Establish the WebSocket connection to the Realtime API and configure it. */
  override async _connectWebsocket(): Promise<void> {
    try {
      if (this._websocket && this._websocket.state === State.OPEN) {
        return;
      }

      this._responseContexts.clear();
      this._websocket = await this._websocketConnect(
        `${this._baseUrl}?model=${this._settings.model}`,
        { additionalHeaders: { Authorization: `Bearer ${this._apiKey}` } },
      );
      // The server handles events in order, so responses requested from here
      // on use this configuration.
      await this._sendSessionUpdate();
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Error connecting to OpenAI Realtime TTS: ${errorMessage(e)}`, {
        exception: e,
      });
      this._websocket = null;
      await this._callEventHandler("on_connection_error", `${errorMessage(e)}`);
    }
  }

  /** Close the WebSocket connection. */
  override async _disconnectWebsocket(): Promise<void> {
    try {
      await this.stopAllMetrics();
      this._responseContexts.clear();
      if (this._websocket) {
        await this._websocket.close();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Error disconnecting: ${errorMessage(e)}`, { exception: e });
    } finally {
      this._websocket = null;
      await this._callEventHandler("on_disconnected");
    }
  }

  /**
   * Send a JSON message over the WebSocket.
   *
   * @param message The message object to serialize and send.
   */
  protected async _wsSend(message: Dict): Promise<void> {
    try {
      if (!this._disconnecting && this._websocket) {
        await this._websocket.send(pyJsonDumps(message));
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (this._disconnecting || !this._websocket) {
        return;
      }
      await this.pushError(`Error sending message: ${errorMessage(e)}`, { exception: e });
    }
  }

  // ------------------------------------------------------------------
  // Client events
  // ------------------------------------------------------------------

  /** Configure the session for audio-only output. */
  protected async _sendSessionUpdate(): Promise<void> {
    // session.update keeps any field it leaves out, so speed is always sent:
    // clearing it has to reset the server to its default.
    const speed = this._settings.speed;
    const output: Dict = {
      format: { type: "audio/pcm", rate: OPENAI_SAMPLE_RATE },
      speed: speed !== null && speed !== NOT_GIVEN ? speed : 1.0,
    };
    await this._wsSend({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions: OPENAI_REALTIME_TTS_INSTRUCTIONS,
        audio: { input: { turn_detection: null }, output },
      },
    });
  }

  /** Build the instructions for a response, with any delivery instructions. */
  protected _responseInstructions(): string {
    if (this._settings.instructions) {
      return (
        `${OPENAI_REALTIME_TTS_INSTRUCTIONS}\n\n` +
        `Delivery instructions: ${this._settings.instructions}`
      );
    }
    return OPENAI_REALTIME_TTS_INSTRUCTIONS;
  }

  /**
   * Request speech for a sentence, to be spoken into its audio context.
   *
   * @param text The text to speak.
   * @param contextId The audio context its audio goes to.
   */
  protected async _sendResponseCreate(text: string, contextId: string): Promise<void> {
    const response: Dict = {
      conversation: "none",
      output_modalities: ["audio"],
      instructions: this._responseInstructions(),
      audio: { output: { voice: this._settings.voice } },
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      ],
      metadata: { context_id: contextId },
    };
    if (this._settings.reasoningEffort && _isReasoningModel(String(this._settings.model))) {
      response.reasoning = { effort: this._settings.reasoningEffort };
    }
    await this._wsSend({ type: "response.create", response });
  }

  /**
   * Cancel a response and forget its context.
   *
   * @param responseId The response to cancel.
   */
  protected async _cancelResponse(responseId: string): Promise<void> {
    this._responseContexts.delete(responseId);
    await this._wsSend({ type: "response.cancel", response_id: responseId });
  }

  // ------------------------------------------------------------------
  // Server event handling
  // ------------------------------------------------------------------

  /**
   * Receive and dispatch server events.
   *
   * Called by `WebsocketService._receiveTaskHandler`, which reconnects on
   * connection errors.
   */
  override async _receiveMessages(): Promise<void> {
    if (!this._websocket) {
      throw new Error("Websocket not connected");
    }
    for await (const message of this._websocket) {
      let evt: Dict;
      try {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        evt = pyJsonLoads(text) as Dict;
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this} failed to parse WebSocket message`);
        continue;
      }

      const evtType = evt.type ?? "";

      if (evtType === "response.created") {
        await this._handleResponseCreated(evt);
      } else if (evtType === "response.output_audio.delta") {
        await this._handleAudioDelta(evt);
      } else if (evtType === "response.done") {
        await this._handleResponseDone(evt);
      } else if (evtType === "error") {
        await this._handleError(evt);
      } else {
        logger.trace(`${this} unhandled event: ${evtType}`);
      }
    }
  }

  /**
   * Map a new response to the audio context named in its metadata.
   *
   * A response whose context was interrupted before the response existed is
   * cancelled here.
   *
   * @param evt The `response.created` event.
   */
  protected async _handleResponseCreated(evt: Dict): Promise<void> {
    const response = evt.response ?? {};
    const responseId = response.id;
    const contextId = response.metadata?.context_id;
    if (!responseId || !contextId) {
      return;
    }
    this._responseContexts.set(responseId, contextId);
    if (!this.audioContextAvailable(contextId)) {
      await this._cancelResponse(responseId);
    }
  }

  /**
   * Append a chunk of a response's audio to its audio context.
   *
   * @param evt The `response.output_audio.delta` event.
   */
  protected async _handleAudioDelta(evt: Dict): Promise<void> {
    const contextId = this._responseContexts.get(evt.response_id ?? "");
    const delta = evt.delta;
    if (!contextId || !delta || !this.audioContextAvailable(contextId)) {
      return;
    }
    await this.stopTtfbMetrics();
    // The session's audio is always 24 kHz, and the base class resamples it
    // to the pipeline's rate.
    const frame = new TTSAudioRawFrame({
      audio: base64ToBytes(delta),
      sampleRate: OPENAI_SAMPLE_RATE,
      numChannels: 1,
      contextId,
    });
    await this.appendToAudioContext(contextId, frame);
  }

  /**
   * Close the audio context of a finished response.
   *
   * @param evt The `response.done` event.
   */
  protected async _handleResponseDone(evt: Dict): Promise<void> {
    const response = evt.response ?? {};
    const responseId: string = response.id ?? "";
    const contextId = this._responseContexts.get(responseId);
    this._responseContexts.delete(responseId);
    if (!contextId) {
      return;
    }

    const status = response.status;
    if (status === "failed" || status === "incomplete") {
      const details = response.status_details ?? {};
      await this.pushError(`OpenAI Realtime TTS response ${status}: ${pyRepr(details)}`);
    }

    if (this.audioContextAvailable(contextId)) {
      await this.appendToAudioContext(contextId, new TTSStoppedFrame({ contextId }));
      await this.removeAudioContext(contextId);
    }
  }

  /**
   * Report an error event.
   *
   * Error events leave the session open, so the service keeps going. A
   * rejected request produces no audio, and its audio context ends once it
   * has been quiet for the stop frame timeout.
   *
   * @param evt The error event.
   */
  protected async _handleError(evt: Dict): Promise<void> {
    const error = evt.error ?? {};
    const errorMsg = error.message ?? "Unknown error";
    const errorCode = error.code ?? "";
    if (errorCode === "response_cancel_not_active") {
      // The response ended before its cancel arrived.
      logger.debug(`${this} ${errorMsg}`);
      return;
    }
    await this.pushError(`OpenAI Realtime TTS error [${errorCode}]: ${errorMsg}`);
  }

  // ------------------------------------------------------------------
  // Interruption handling
  // ------------------------------------------------------------------

  /**
   * Cancel the response speaking into an interrupted audio context.
   *
   * @param contextId The ID of the audio context that was interrupted.
   */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    await this.stopAllMetrics();
    for (const [responseId, responseContextId] of [...this._responseContexts.entries()]) {
      if (responseContextId === contextId) {
        await this._cancelResponse(responseId);
      }
    }
    await super.onAudioContextInterrupted(contextId);
  }

  // ------------------------------------------------------------------
  // TTS generation
  // ------------------------------------------------------------------

  /**
   * Request speech for text.
   *
   * Audio arrives on the WebSocket receive task.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns null, as audio is delivered by the receive task.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    try {
      if (!this._websocket || this._websocket.state === State.CLOSED) {
        await this._connect();
      }
      await this._sendResponseCreate(text, contextId);
      await this.startTtsUsageMetrics(text);
      yield null;
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `OpenAI Realtime TTS error: ${errorMessage(e)}` });
    }
  }
}
