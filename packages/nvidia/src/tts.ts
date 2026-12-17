// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/nvidia/tts.py
// Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES.

/**
 * NVIDIA text-to-speech service implementation.
 *
 * This module provides integration with NVIDIA TTS through
 * gRPC API for high-quality speech synthesis.
 *
 * Refer to the NVIDIA TTS NIM documentation for usage, customization,
 * and local deployment steps:
 * https://docs.nvidia.com/nim/speech/latest/tts/
 *
 * Porting notes:
 * - Riva is gRPC only and has no edge-compatible JS client, so the gRPC client is
 *   behind the interfaces in `riva_client.ts` and `clientFactory`. The default
 *   factory is a STUB that throws "not ported yet".
 * - DIVERGENCE: upstream runs the blocking gRPC calls in worker threads, with a
 *   thread-safe text queue and `threading.Event`s. Here the calls are async
 *   iterations in tasks, and the queues and events are asyncio's. A request is
 *   copied before it is yielded, since the client may serialize it later.
 * - The zero-shot prompt file is read through `fs` (`node:fs/promises` when not
 *   given), in `setup()`.
 * - Deprecated upstream APIs are not ported: `InputParams` and the `params`
 *   constructor argument, the `voice_id` argument, and `set_model`.
 */

import { abortable, Event, Queue, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  type CancelFrame,
  type EndFrame,
  ErrorFrame,
  type Frame,
  TTSAudioRawFrame,
  TTSStartedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import { TTSService, type TTSServiceOptions } from "@pipedog/core/services/tts_service";
import { Language } from "@pipedog/core/transcriptions/language";
import type { LocalFileSystem } from "@pipedog/core/utils/file_storage";
import { logger } from "@pipedog/core/utils/logger";
import { isAlnum } from "@pipedog/core/utils/text/alnum_utils";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { isGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import {
  AudioEncoding,
  abortableIterate,
  createRivaSpeechSynthesisClient,
  RivaAuth,
  type RivaMetadata,
  type RivaSpeechSynthesisClientFactory,
  type RivaSpeechSynthesisService,
  type RivaSynthesisCall,
  type RivaSynthesizeSpeechRequest,
  type RivaSynthesizeSpeechResponse,
  RpcError,
} from "./riva_client.ts";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Whether `text` has an alphanumeric character (`any(c.isalnum() for c in text)`). */
function hasAlnumChar(text: string): boolean {
  for (const c of text) {
    if (isAlnum(c)) {
      return true;
    }
  }
  return false;
}

/**
 * Controls how text is sent to NVIDIA TTS.
 *
 * - `PER_SENTENCE`: Open a separate `SynthesizeOnline` call for each
 *   `runTts` invocation. This is the default mode and can be used
 *   with all supported NVIDIA TTS NIMs, including Chatterbox,
 *   Magpie multilingual, and Magpie zero-shot. Text may still be
 *   chunked within that call to satisfy model request length limits.
 * - `STITCHED`: Reuse one `SynthesizeOnline` stream across multiple
 *   `runTts` calls within the same LLM response. Enable this only
 *   for models with cross-sentence stitching support, such as Magpie
 *   multilingual and Magpie zero-shot v1.7.0 or later. Compatible
 *   models can still use `per_sentence`, but `stitched` can improve
 *   multi-sentence synthesis quality. Individual `runTts` inputs may
 *   still be chunked within the shared stream to satisfy model request
 *   length limits.
 */
export const NvidiaTTSSynthesisMode = {
  PER_SENTENCE: "per_sentence",
  STITCHED: "stitched",
} as const;
export type NvidiaTTSSynthesisMode =
  (typeof NvidiaTTSSynthesisMode)[keyof typeof NvidiaTTSSynthesisMode];

export interface NvidiaTTSSettingsOptions extends TTSSettingsOptions {
  /**
   * Audio quality setting (0-100). For Magpie zero-shot, NVIDIA expects
   * values in the range `1` to `40`.
   */
  quality?: number | NotGiven;
  /**
   * Whether to synthesize one sentence per request or stitch multiple
   * sentences across a single streaming request.
   */
  synthesisMode?: NvidiaTTSSynthesisMode | NotGiven;
  /**
   * Model-specific key/value parameters forwarded to the synthesizer, e.g.
   * Magpie's streaming controls `flush`, `chunk_len_threshold` and
   * `max_chunk_threshold`, or Chatterbox's `exaggeration_factor`. See
   * https://docs.nvidia.com/nim/speech/latest/tts/customization.html
   */
  customConfiguration?: Record<string, string> | null | NotGiven;
}

/**
 * Settings for NvidiaTTSService.
 *
 * See `NvidiaTTSSettingsOptions` for each field.
 */
export class NvidiaTTSSettings extends TTSSettings {
  quality: number | NotGiven = NOT_GIVEN;
  synthesisMode: NvidiaTTSSynthesisMode | NotGiven = NOT_GIVEN;
  customConfiguration: Record<string, string> | null | NotGiven = NOT_GIVEN;

  constructor(options: NvidiaTTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** Runtime state for one active synthesis stream. */
export class _SynthesisStreamState {
  contextId: string;
  textQueue: Queue<string | null>;
  responseQueue: Queue<RivaSynthesizeSpeechResponse | Error | null>;
  stopEvent: Event;
  rpcCall: RivaSynthesisCall | null = null;
  synthTask: Task<unknown> | null = null;
  responseTask: Task<unknown> | null = null;

  constructor(options: {
    contextId: string;
    textQueue: Queue<string | null>;
    responseQueue: Queue<RivaSynthesizeSpeechResponse | Error | null>;
    stopEvent: Event;
  }) {
    this.contextId = options.contextId;
    this.textQueue = options.textQueue;
    this.responseQueue = options.responseQueue;
    this.stopEvent = options.stopEvent;
  }
}

/** Python's `str.expandtabs(8)`. */
function expandTabs(text: string, tabSize = 8): string {
  let column = 0;
  let out = "";
  for (const ch of text) {
    if (ch === "\t") {
      const spaces = tabSize - (column % tabSize);
      out += " ".repeat(spaces);
      column += spaces;
    } else {
      out += ch;
      column = ch === "\n" || ch === "\r" ? 0 : column + 1;
    }
  }
  return out;
}

/**
 * Python's `textwrap.wrap(text, width, break_long_words=True, break_on_hyphens=False)`
 * (tabs expanded, whitespace replaced by spaces, whitespace dropped at line edges).
 */
function textWrap(text: string, width: number): string[] {
  const replaced = expandTabs(text).replace(/[\t\n\v\f\r]/g, " ");
  // wordsep_simple_re is `([\t\n\x0b\x0c\r ]+)` (ASCII whitespace only):
  // whitespace runs and the words between them.
  const chunks = replaced
    .split(/([\t\n\v\f\r ]+)/)
    .filter((c) => c !== "")
    .reverse();
  const len = (s: string): number => [...s].length;
  const lines: string[] = [];

  while (chunks.length > 0) {
    let curLine: string[] = [];
    let curLen = 0;

    // First chunk on the line is whitespace -- drop it, unless this is the
    // very beginning of the text.
    if ((chunks[chunks.length - 1] as string).trim() === "" && lines.length > 0) {
      chunks.pop();
    }

    while (chunks.length > 0) {
      const l = len(chunks[chunks.length - 1] as string);
      if (curLen + l <= width) {
        curLine.push(chunks.pop() as string);
        curLen += l;
      } else {
        break;
      }
    }

    // The current line is full, and the next chunk is too big to fit on
    // *any* line (not just this one).
    if (chunks.length > 0 && len(chunks[chunks.length - 1] as string) > width) {
      const spaceLeft = width >= 1 ? width - curLen : 1;
      const chars = [...(chunks[chunks.length - 1] as string)];
      curLine.push(chars.slice(0, spaceLeft).join(""));
      chunks[chunks.length - 1] = chars.slice(spaceLeft).join("");
      curLen = curLine.reduce((n, c) => n + len(c), 0);
    }

    // If the last chunk on this line is all whitespace, drop it.
    if (curLine.length > 0 && (curLine[curLine.length - 1] as string).trim() === "") {
      curLen -= len(curLine[curLine.length - 1] as string);
      curLine = curLine.slice(0, -1);
    }

    if (curLine.length > 0) {
      lines.push(curLine.join(""));
    }
  }
  return lines;
}

/** Default `modelFunctionMap` of NvidiaTTSService. */
const NVIDIA_TTS_MODEL_FUNCTION_MAP: Readonly<Record<string, string>> = {
  // The function id identifies NVIDIA's hosted deployment of the model
  // and changes when NVIDIA redeploys it. The current id is on
  // https://build.nvidia.com/nvidia/magpie-tts-multilingual/api
  function_id: "877104f7-e885-42b9-8de8-f6e4c6303969",
  model_name: "magpie-tts-multilingual",
};

export interface NvidiaTTSServiceOptions extends TTSServiceOptions {
  /**
   * NVIDIA API key for authentication. Required when using the cloud
   * endpoint. Not needed for local deployments.
   */
  apiKey?: string | null;
  /**
   * gRPC server endpoint. Defaults to NVIDIA's cloud endpoint. For local
   * deployments, pass the local address (e.g. `localhost:50051`).
   */
  server?: string;
  /** Dictionary containing function_id and model_name for the TTS model. */
  modelFunctionMap?: Readonly<Record<string, string>>;
  /** Runtime-updatable settings. */
  settings?: NvidiaTTSSettings | null;
  /**
   * Whether to use SSL for the gRPC connection. Defaults to true for the
   * NVIDIA cloud endpoint. Set to false for local deployments.
   */
  useSsl?: boolean;
  /**
   * Custom pronunciation dictionary mapping words (graphemes) to IPA
   * phonetic representations (phonemes), e.g. `{ NVIDIA: "ɛn.vɪ.diː.ʌ" }`.
   * See https://docs.nvidia.com/nim/speech/latest/tts/phoneme-support.html
   * for the list of supported IPA phonemes.
   *
   * Another way to guide pronunciation is to pass `replaceText`
   * find-and-replace rules through the `textTransforms` option. Pipecat
   * applies them before the text reaches the provider, so the same rules
   * can work across TTS services and depend less on what each provider
   * supports.
   */
  customDictionary?: Record<string, string> | null;
  /**
   * Optional audio prompt file for Magpie zero-shot voice cloning. NVIDIA
   * recommends a 16-bit mono WAV prompt, sample rate 22.05 kHz or higher, and
   * duration 3 to 10 seconds. Access to NVIDIA's hosted zero-shot models
   * requires approval through: https://developer.nvidia.com/riva-tts-zeroshot-models
   */
  zeroShotAudioPromptFile?: string | null;
  /**
   * Audio encoding for `zeroShotAudioPromptFile`. Use this when the server
   * expects a specific prompt encoding for Magpie zero-shot voice cloning.
   * Defaults to `AudioEncoding.ENCODING_UNSPECIFIED`.
   */
  audioPromptEncoding?: AudioEncoding | null;
  /** Output audio encoding format. Defaults to `AudioEncoding.LINEAR_PCM`. */
  encoding?: AudioEncoding | null;
  /**
   * Builds the Riva speech synthesis gRPC client (pipedog addition; the
   * default is a stub that throws "not ported yet").
   */
  clientFactory?: RivaSpeechSynthesisClientFactory;
  /**
   * Filesystem used to read `zeroShotAudioPromptFile` (pipedog addition;
   * defaults to `node:fs/promises`).
   */
  fs?: Pick<LocalFileSystem, "readFile">;
}

/**
 * NVIDIA TTS service.
 *
 * Provides high-quality text-to-speech synthesis using both locally deployed and cloud-based
 * NVIDIA TTS models. Supports multiple voices, languages, and configurable quality settings.
 */
export class NvidiaTTSService extends TTSService {
  static Settings: typeof NvidiaTTSSettings = NvidiaTTSSettings;
  declare protected _settings: NvidiaTTSSettings;
  static readonly _MAX_CHUNK_LEN = 200;

  static {
    installTracedTts(NvidiaTTSService.prototype, "runTts");
  }

  protected _server: string;
  protected _apiKey: string | null;
  protected _functionId: string | undefined;
  protected _useSsl: boolean;
  protected _clientFactory: RivaSpeechSynthesisClientFactory;
  protected _fs: Pick<LocalFileSystem, "readFile"> | null;

  protected _customDictionary: string | null = null;
  protected _zeroShotAudioPromptFile: string | null = null;
  protected _zeroShotAudioPromptData: Uint8Array | null = null;
  protected _audioPromptEncoding: AudioEncoding | null;
  protected _encoding: AudioEncoding | null;

  protected _service: RivaSpeechSynthesisService | null = null;
  protected _config: unknown = null;

  // Runtime state for the active streaming turn.
  protected _streamState: _SynthesisStreamState | null = null;
  // In-flight gRPC call for per-sentence mode (used for cancellation).
  protected _perSentenceRpcCall: RivaSynthesisCall | null = null;

  /**
   * Initialize the NVIDIA TTS service.
   *
   * @param options.apiKey NVIDIA API key for authentication.
   * @param options.server gRPC server endpoint. Defaults to
   *   `"grpc.nvcf.nvidia.com:443"`.
   * @param options.sampleRate Audio sample rate. If null, uses service default.
   * @param options.modelFunctionMap Dictionary containing function_id and model_name
   *   for the TTS model.
   * @param options.settings Runtime-updatable settings.
   * @param options.useSsl Whether to use SSL for the gRPC connection.
   * @param options.customDictionary Custom pronunciation dictionary (graphemes to IPA phonemes).
   * @param options.zeroShotAudioPromptFile Optional audio prompt file for Magpie zero-shot
   *   voice cloning.
   * @param options.audioPromptEncoding Audio encoding for `zeroShotAudioPromptFile`.
   * @param options.encoding Output audio encoding format.
   *   Other options are passed to TTSService.
   */
  constructor(options: NvidiaTTSServiceOptions = {}) {
    const modelFunctionMap = options.modelFunctionMap ?? NVIDIA_TTS_MODEL_FUNCTION_MAP;

    // 1. Initialize default settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof NvidiaTTSService).Settings({
      model: modelFunctionMap.model_name,
      voice: "Magpie-Multilingual.EN-US.Aria",
      language: Language.EN_US,
      quality: 20,
      synthesisMode: NvidiaTTSSynthesisMode.PER_SENTENCE,
      customConfiguration: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: false,
      pushStopFrames: true,
      settings: defaultSettings,
    });

    this._server = options.server ?? "grpc.nvcf.nvidia.com:443";
    this._apiKey = options.apiKey ?? null;
    this._functionId = modelFunctionMap.function_id;
    this._useSsl = options.useSsl ?? true;
    this._clientFactory = options.clientFactory ?? createRivaSpeechSynthesisClient;
    this._fs = options.fs ?? null;

    if (options.customDictionary && Object.keys(options.customDictionary).length > 0) {
      const entries = Object.entries(options.customDictionary).map(([k, v]) => `${k}  ${v}`);
      this._customDictionary = entries.join(",");
    }
    if (options.zeroShotAudioPromptFile !== undefined && options.zeroShotAudioPromptFile !== null) {
      this._zeroShotAudioPromptFile = NvidiaTTSService._expandUser(options.zeroShotAudioPromptFile);
    }
    this._audioPromptEncoding =
      options.audioPromptEncoding === undefined
        ? AudioEncoding.ENCODING_UNSPECIFIED
        : options.audioPromptEncoding;
    this._encoding = options.encoding === undefined ? AudioEncoding.LINEAR_PCM : options.encoding;
  }

  /** Python's `Path.expanduser()` for a leading `~`. */
  protected static _expandUser(path: string): string {
    if (path === "~" || path.startsWith("~/")) {
      const home = (globalThis as { process?: { env?: Record<string, string | undefined> } })
        .process?.env?.HOME;
      if (home) {
        return home + path.slice(1);
      }
    }
    return path;
  }

  /**
   * Check if this service can generate metrics.
   *
   * @returns True as this service supports metric generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Apply a settings delta.
   *
   * Settings are stored and will take effect on the next synthesis turn.
   * Mid-stream changes cannot be applied to the active gRPC connection.
   */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);
    const names = Object.keys(changed);
    if (names.length > 0) {
      const fields = names.sort().join(", ");
      logger.debug(`${this.name}: settings updated [${fields}], will apply on next turn`);
    }
    return changed;
  }

  protected _initializeClient(): void {
    if (this._service !== null) {
      return;
    }

    const metadata: RivaMetadata = [];
    if (this._functionId) {
      metadata.push(["function-id", this._functionId]);
    }
    if (this._apiKey) {
      metadata.push(["authorization", `Bearer ${this._apiKey}`]);
    }
    const auth = new RivaAuth(null, this._useSsl, this._server, metadata);

    this._service = this._clientFactory(auth);
  }

  /** Fetch and validate synthesis configuration from the server. */
  protected async _createSynthesisConfig(): Promise<unknown> {
    if (!this._service) {
      throw new Error("TTS service not initialized");
    }

    try {
      return await abortable(this._service.getRivaSynthesisConfig());
    } catch (e) {
      if (e instanceof RpcError) {
        logger.error(
          `${this} failed to get synthesis config from server (gRPC ${e.codeName}): ${e.details}`,
        );
        throw new Error(
          `${this}: startup failed while fetching synthesis config (gRPC ${e.codeName})`,
          {
            cause: e,
          },
        );
      }
      throw e;
    }
  }

  /** Load and cache zero-shot prompt audio bytes, if configured. */
  protected async _loadZeroShotAudioPrompt(): Promise<void> {
    if (this._zeroShotAudioPromptFile === null || this._zeroShotAudioPromptData !== null) {
      return;
    }

    try {
      // A variable specifier keeps bundlers and `types: []` from resolving the Node-only module.
      const nodeFs = "node:fs/promises";
      const fs = this._fs ?? ((await import(nodeFs)) as Pick<LocalFileSystem, "readFile">);
      this._zeroShotAudioPromptData = await fs.readFile(this._zeroShotAudioPromptFile);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(
        `${this}: failed to read zero-shot audio prompt file ${this._zeroShotAudioPromptFile}`,
        { cause: e },
      );
    }
  }

  /**
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._initializeClient();
    this._config = await this._createSynthesisConfig();
    await this._loadZeroShotAudioPrompt();
    logger.debug(`Initialized NvidiaTTSService with model: ${this._settings.model}`);
  }

  /**
   * Stop the NVIDIA TTS service.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._teardown();
  }

  /**
   * Cancel the NVIDIA TTS service.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._teardown();
  }

  /** Release all resources held by the service. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._teardown();
  }

  /**
   * Abort the active synthesis stream and close the gRPC client.
   *
   * Idempotent so it can run from `stop()`, `cancel()`, and
   * `cleanup()` without duplicating teardown work.
   */
  protected async _teardown(): Promise<void> {
    await this._abortSynthesisStream();
    this._closeClient();
  }

  /**
   * Start a persistent gRPC synthesis stream for the current turn.
   *
   * Creates a queue-backed generator that feeds text to
   * `synthesizeOnline`. The gRPC stream stays open until a `null`
   * sentinel is pushed into the queue.
   */
  protected _startSynthesisStream(contextId: string): void {
    const state = new _SynthesisStreamState({
      contextId,
      textQueue: new Queue<string | null>(),
      responseQueue: new Queue<RivaSynthesizeSpeechResponse | Error | null>(),
      stopEvent: new Event(),
    });
    this._streamState = state;
    logger.debug(`${this}: starting synthesis stream`);

    state.synthTask = this.createTask(() => this._synthTaskHandler(state), "nvidia-tts-synth");
    state.responseTask = this.createTask(
      () => this._processResponses(state),
      "nvidia-tts-response",
    );
  }

  /** Build a reusable `SynthesizeSpeechRequest` with current settings. */
  protected _buildBaseRequest(): RivaSynthesizeSpeechRequest {
    const req: RivaSynthesizeSpeechRequest = {
      text: "",
      language_code: String(this._settings.language || "en-US"),
      sample_rate_hz: this.sampleRate,
      encoding: this._encoding,
    };
    const voice = this._settings.voice;
    if (voice) {
      req.voice_name = voice as string;
    }
    if (this._customDictionary) {
      req.custom_dictionary = this._customDictionary;
    }
    const customConfiguration = this._settings.customConfiguration;
    if (customConfiguration && Object.keys(customConfiguration).length > 0) {
      req.custom_configuration = {};
      for (const [key, value] of Object.entries(customConfiguration)) {
        req.custom_configuration[key] = String(value);
      }
    }
    if (this._zeroShotAudioPromptData !== null) {
      const zeroShotQuality = isGiven(this._settings.quality) ? this._settings.quality : 20;
      req.zero_shot_data = {
        audio_prompt: this._zeroShotAudioPromptData,
        ...(this._audioPromptEncoding !== null ? { encoding: this._audioPromptEncoding } : {}),
        quality: Math.trunc(zeroShotQuality),
      };
    }
    return req;
  }

  /**
   * Run the `SynthesizeOnline` gRPC stream.
   *
   * Uses a queue-backed generator to feed text chunks into a single
   * `SynthesizeOnline` call, enabling Magpie's cross-sentence stitching.
   * Audio responses are forwarded to the async response queue.
   */
  protected async _synthesisHandler(state: _SynthesisStreamState): Promise<void> {
    if (this._service === null) {
      throw new Error("AssertionError: TTS service not initialized");
    }
    const service = this._service;
    const baseReq = this._buildBaseRequest();

    async function* requestGenerator(): AsyncGenerator<RivaSynthesizeSpeechRequest> {
      while (true) {
        if (state.stopEvent.isSet()) {
          break;
        }
        const text = await state.textQueue.get();
        if (text === null || state.stopEvent.isSet()) {
          break;
        }
        yield { ...baseReq, text };
      }
    }

    try {
      const call = service.synthesizeOnline(requestGenerator(), service.auth.getAuthMetadata());
      state.rpcCall = call;

      for await (const resp of abortableIterate(call)) {
        if (state.stopEvent.isSet()) {
          break;
        }
        state.responseQueue.putNowait(resp);
      }
    } catch (e) {
      rethrowIfCancelled(e);
      if (!state.stopEvent.isSet()) {
        logger.error(`${this} gRPC synthesis stream error: ${errorMessage(e)}`);
        state.responseQueue.putNowait(e instanceof Error ? e : new Error(String(e)));
      }
    } finally {
      state.rpcCall = null;
      state.responseQueue.putNowait(null);
    }
  }

  /** Wrap `_synthesisHandler` as a managed task. */
  protected async _synthTaskHandler(state: _SynthesisStreamState): Promise<void> {
    await this._synthesisHandler(state);
  }

  /** Best-effort cancellation of in-flight gRPC call. */
  protected _cancelStreamCall(state: _SynthesisStreamState): void {
    const call = state.rpcCall;
    if (call !== null && typeof call.cancel === "function") {
      try {
        call.cancel();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`${this}: failed to cancel gRPC stream call: ${errorMessage(e)}`);
      }
    }
  }

  /** Close the underlying gRPC channel and release client references. */
  protected _closeClient(): void {
    const channel = this._service?.auth?.channel;
    if (channel !== null && channel !== undefined && typeof channel.close === "function") {
      try {
        channel.close();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`${this}: failed to close gRPC channel: ${errorMessage(e)}`);
      }
    }

    this._service = null;
    this._config = null;
  }

  /** Consume gRPC responses and append audio to the active audio context. */
  protected async _processResponses(state: _SynthesisStreamState): Promise<void> {
    while (true) {
      const item = await state.responseQueue.get();
      if (item === null) {
        if (this.audioContextAvailable(state.contextId)) {
          await this.removeAudioContext(state.contextId);
        }
        break;
      }
      if (item instanceof Error) {
        // Treat stream exceptions as terminal for this stream. Once
        // SynthesizeOnline raises, no further reliable audio is expected.
        // Ignore stale or interruption-driven exceptions to avoid noisy
        // errors during handoff to a new stream.
        if (this._streamState === state && !state.stopEvent.isSet()) {
          await this.pushError(`${this} synthesis error: ${item.message}`);
        }
        break;
      }

      // Stale stream responses must never leak into a newer stream context.
      if (this._streamState !== state) {
        continue;
      }

      await this.stopTtfbMetrics();
      const frame = new TTSAudioRawFrame({
        audio: item.audio,
        sampleRate: this.sampleRate,
        numChannels: 1,
        contextId: state.contextId,
      });
      await this.appendToAudioContext(state.contextId, frame);
    }

    // Finalize ownership once the stream drains naturally.
    if (this._streamState === state && !state.stopEvent.isSet()) {
      this._streamState = null;
    }
  }

  /** Signal the active synthesis request generator to close. */
  protected _signalSynthesisClose(state: _SynthesisStreamState): void {
    state.textQueue.putNowait(null);
  }

  /**
   * Abort the active gRPC synthesis stream immediately.
   *
   * Cancels the response task first to stop delivering audio, then
   * drains the text queue and signals the synthesis handler to stop.
   * Pending audio is discarded.
   */
  protected async _abortSynthesisStream(): Promise<void> {
    this._cancelPerSentenceCall();

    const state = this._streamState;
    if (state === null) {
      return;
    }

    state.stopEvent.set();

    if (state.responseTask !== null) {
      await this.cancelTask(state.responseTask);
      state.responseTask = null;
    }

    while (!state.textQueue.empty()) {
      state.textQueue.getNowait();
    }
    this._signalSynthesisClose(state);

    this._cancelStreamCall(state);

    if (state.synthTask !== null) {
      await this.cancelTask(state.synthTask);
      state.synthTask = null;
    }

    if (this._streamState === state) {
      this._streamState = null;
    }
  }

  /** Best-effort cancellation of an in-flight per-sentence gRPC call. */
  protected _cancelPerSentenceCall(): void {
    const call = this._perSentenceRpcCall;
    if (call !== null && typeof call.cancel === "function") {
      try {
        call.cancel();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`${this}: failed to cancel per-sentence gRPC call: ${errorMessage(e)}`);
      }
    }
    this._perSentenceRpcCall = null;
  }

  /**
   * Flush any pending audio and finalize the current context.
   *
   * @param contextId The specific context to flush. If null, falls back to the
   *   currently active context.
   */
  override async flushAudio(contextId: string | null = null): Promise<void> {
    const state = this._streamState;
    if (state !== null) {
      this._signalSynthesisClose(state);
    }
    await super.flushAudio(contextId);
  }

  /**
   * Cancel the active gRPC synthesis stream when the bot is interrupted.
   *
   * @param contextId The ID of the audio context that was interrupted.
   */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    await this.stopAllMetrics();
    await this._abortSynthesisStream();
    await super.onAudioContextInterrupted(contextId);
  }

  /**
   * Split text into <=200-character chunks at whitespace boundaries.
   *
   * Magpie stitches chunks seamlessly in the gRPC stream, so splitting
   * conservatively at 200 chars avoids max char limits without affecting audio
   * quality.
   *
   * @param text Input text to split.
   * @returns List of text chunks, each at most 200 characters.
   */
  static _splitTextIntoChunks(text: string): string[] {
    text = text.trim();
    if (!text) {
      return [];
    }
    return textWrap(text, NvidiaTTSService._MAX_CHUNK_LEN);
  }

  /**
   * Generate speech from text using NVIDIA TTS.
   *
   * On the first call for a turn, starts a persistent `synthesizeOnline`
   * gRPC stream. Subsequent calls within the same turn feed text into the
   * existing stream, enabling Magpie's cross-sentence stitching.
   *
   * Text is split into chunks respecting Magpie's per-request limits. Each chunk becomes
   * a separate request in the gRPC stream, stitched seamlessly by Magpie.
   *
   * In `per_sentence` mode, opens a fresh `SynthesizeOnline` call per
   * invocation and yields audio directly before returning.
   *
   * @param text The text to synthesize into speech.
   * @param contextId The context ID for tracking audio frames.
   * @returns null on success in `stitched` mode. `TTSAudioRawFrame` objects
   *   in `per_sentence` mode. `ErrorFrame` on failure.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    text = text.trim();
    if (!text || !hasAlnumChar(text)) {
      return;
    }

    try {
      if (this._service === null) {
        throw new Error("AssertionError: TTS service not initialized");
      }
      if (this._settings.synthesisMode === NvidiaTTSSynthesisMode.PER_SENTENCE) {
        for await (const frame of this._runTtsPerSentence(text, contextId)) {
          yield frame;
        }
        return;
      }

      // First call for this turn: create audio context and start gRPC stream
      if (!this.audioContextAvailable(contextId)) {
        await this.createAudioContext(contextId);
        await this.startTtfbMetrics();
        yield new TTSStartedFrame({ contextId });
        this._startSynthesisStream(contextId);
        logger.trace(`${this}: Started synthesis stream for context ${contextId}`);
      }

      const state = this._streamState;
      if (state === null) {
        throw new Error("Synthesis stream not started");
      }

      for (const chunk of NvidiaTTSService._splitTextIntoChunks(text)) {
        if (hasAlnumChar(chunk)) {
          state.textQueue.putNowait(chunk);
        }
      }

      await this.startTtsUsageMetrics(text);
      yield null;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} exception: ${errorMessage(e)}`);
      yield new ErrorFrame({ error: `${this} error: ${errorMessage(e)}` });
    }
  }

  /** Open one fresh `SynthesizeOnline` call per split chunk. */
  protected async *_runTtsPerSentence(
    text: string,
    contextId: string,
  ): AsyncGenerator<Frame | null, void> {
    if (!this.audioContextAvailable(contextId)) {
      await this.createAudioContext(contextId);
      await this.startTtfbMetrics();
      yield new TTSStartedFrame({ contextId });
    }

    const chunks = NvidiaTTSService._splitTextIntoChunks(text).filter((chunk) =>
      hasAlnumChar(chunk),
    );
    if (chunks.length === 0) {
      return;
    }

    await this.startTtsUsageMetrics(text);

    const responseQueue = new Queue<RivaSynthesizeSpeechResponse | Error | null>();
    const stopEvent = new Event();

    const runGrpc = async (): Promise<void> => {
      if (this._service === null) {
        throw new Error("AssertionError: TTS service not initialized");
      }
      const service = this._service;

      try {
        for (const chunk of chunks) {
          if (stopEvent.isSet()) {
            break;
          }

          const req = this._buildBaseRequest();
          req.text = chunk;

          const call = service.synthesizeOnline(
            (async function* () {
              yield req;
            })(),
            service.auth.getAuthMetadata(),
          );
          this._perSentenceRpcCall = call;
          try {
            for await (const resp of abortableIterate(call)) {
              if (stopEvent.isSet()) {
                break;
              }
              responseQueue.putNowait(resp);
            }
          } finally {
            if (this._perSentenceRpcCall === call) {
              this._perSentenceRpcCall = null;
            }
          }
        }
      } catch (e) {
        rethrowIfCancelled(e);
        if (!stopEvent.isSet()) {
          responseQueue.putNowait(e instanceof Error ? e : new Error(String(e)));
        }
      } finally {
        this._perSentenceRpcCall = null;
        responseQueue.putNowait(null);
      }
    };

    const grpcTask = this.createTask(() => runGrpc(), "nvidia-tts-per-sentence");
    try {
      while (true) {
        const item = await responseQueue.get();
        if (item === null) {
          break;
        }
        if (item instanceof Error) {
          throw item;
        }
        await this.stopTtfbMetrics();
        yield new TTSAudioRawFrame({
          audio: item.audio,
          sampleRate: this.sampleRate,
          numChannels: 1,
          contextId,
        });
      }
    } finally {
      stopEvent.set();
      this._cancelPerSentenceCall();
      await this.cancelTask(grpcTask);
    }
  }
}
