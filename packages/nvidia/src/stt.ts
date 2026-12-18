// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/nvidia/stt.py
// Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES.

/**
 * NVIDIA Nemotron Speech-to-Text service implementations for real-time and batch transcription.
 *
 * Refer to the NVIDIA ASR NIM documentation for usage, customization,
 * and local deployment steps:
 * https://docs.nvidia.com/nim/speech/latest/asr/
 *
 * Porting notes:
 * - Riva is gRPC only and has no edge-compatible JS client, so the gRPC client is
 *   behind the interfaces in `riva_client.ts` and `clientFactory`. The default
 *   factory is a STUB that throws "not ported yet".
 * - DIVERGENCE: upstream feeds the stream from a worker thread
 *   (`asyncio.to_thread` + `run_coroutine_threadsafe`). Here the stream is an async
 *   iteration in a task, the `AudioChunkIterator` is an async iterable over an asyncio
 *   `Queue`, and each response is handled inline instead of as a separate scheduled
 *   coroutine (an error while handling one is logged and the stream goes on).
 * - Deprecated upstream APIs are not ported: `InputParams` and the `params` constructor
 *   argument, `set_model`, and the `diarization_max_speakers` setting (use `maxSpeakers`).
 */

import { Queue, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  type CancelFrame,
  type EndFrame,
  ErrorFrame,
  type Frame,
  InterimTranscriptionFrame,
  type StartFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { NVIDIA_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import {
  SegmentedSTTService,
  type SegmentedSTTServiceOptions,
  STTService,
  type STTServiceOptions,
} from "@pipedog/core/services/stt_service";
import { Language, resolveLanguage } from "@pipedog/core/transcriptions/language";
import { logger } from "@pipedog/core/utils/logger";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import {
  AudioEncoding,
  abortableIterate,
  addCustomConfigurationToConfig,
  addEndpointParametersToConfig,
  addSpeakerDiarizationToConfig,
  addWordBoostingToConfig,
  createRivaASRClient,
  type RivaASRClientFactory,
  type RivaASRService,
  RivaAuth,
  type RivaMetadata,
  type RivaRecognitionConfig,
  type RivaRecognitionResult,
  type RivaRecognizeResponse,
  type RivaSpeechRecognitionAlternative,
  type RivaStreamingRecognitionConfig,
  RpcError,
} from "./riva_client.ts";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Maps Language enum to NVIDIA Nemotron Speech ASR language codes.
 *
 * Source:
 * https://docs.nvidia.com/nim/speech/latest/reference/support-matrix/asr.html#supported-languages-by-model-type
 *
 * @param language Language enum value.
 * @returns The NVIDIA Nemotron Speech language code. If `language` is not in
 *   the verified mapping, falls back to the full language code string and
 *   logs a warning (via `resolveLanguage(..., false)`).
 */
export function languageToNvidiaNemotronSpeechLanguage(language: Language): string {
  const LANGUAGE_MAP: Partial<Record<Language, string>> = {
    // Arabic
    [Language.AR]: "ar-AR",
    // English
    [Language.EN]: "en-US", // Default to US
    [Language.EN_US]: "en-US",
    [Language.EN_GB]: "en-GB",
    // French
    [Language.FR]: "fr-FR",
    [Language.FR_FR]: "fr-FR",
    // German
    [Language.DE]: "de-DE",
    [Language.DE_DE]: "de-DE",
    // Hindi
    [Language.HI]: "hi-IN",
    [Language.HI_IN]: "hi-IN",
    // Italian
    [Language.IT]: "it-IT",
    [Language.IT_IT]: "it-IT",
    // Japanese
    [Language.JA]: "ja-JP",
    [Language.JA_JP]: "ja-JP",
    // Korean
    [Language.KO]: "ko-KR",
    [Language.KO_KR]: "ko-KR",
    // Portuguese
    [Language.PT]: "pt-BR", // Default to Brazilian
    [Language.PT_BR]: "pt-BR",
    // Russian
    [Language.RU]: "ru-RU",
    [Language.RU_RU]: "ru-RU",
    // Spanish
    [Language.ES]: "es-ES", // Default to Spain
    [Language.ES_ES]: "es-ES",
    [Language.ES_US]: "es-US", // US Spanish
  };

  return resolveLanguage(language, LANGUAGE_MAP, false);
}

/** Return an alternative's `[word, speakerTag]` pairs, or `null` without words. */
function _speakerTaggedWords(
  alternative: RivaSpeechRecognitionAlternative,
): [string, number | null][] | null {
  // Some models return no words, so there is nothing to split.
  const words = alternative.words;
  if (!words || words.length === 0) {
    return null;
  }
  // NVIDIA numbers speakers from 1; 0 is the protobuf default for a word the
  // server did not tag.
  return words.map((word) => [word.word ?? "", word.speaker_tag || null]);
}

export interface _NvidiaBaseSTTSettingsOptions extends STTSettingsOptions {
  /** Whether to filter profanity from results. */
  profanityFilter?: boolean | NotGiven;
  /** Whether to add automatic punctuation. */
  automaticPunctuation?: boolean | NotGiven;
  /** Whether to return verbatim transcripts. */
  verbatimTranscripts?: boolean | NotGiven;
  /** List of words to boost in language model. */
  boostedLmWords?: string[] | null | NotGiven;
  /** Score boost for specified words. */
  boostedLmScore?: number | NotGiven;
  /** Maximum number of recognition alternatives. */
  maxAlternatives?: number | NotGiven;
  /** Whether to include word-level time offsets. */
  wordTimeOffsets?: boolean | NotGiven;
  /** Whether to enable speaker diarization. */
  speakerDiarization?: boolean | NotGiven;
  /** Maximum number of speakers for diarization. */
  maxSpeakers?: number | NotGiven;
  /** Optional format string for diarized speaker runs. */
  speakerFormat?: string | null | NotGiven;
}

/**
 * Shared settings for NVIDIA Nemotron Speech STT services.
 *
 * - `profanityFilter`: whether to filter profanity from results.
 * - `automaticPunctuation`: whether to add automatic punctuation.
 * - `verbatimTranscripts`: whether to return verbatim transcripts.
 * - `boostedLmWords`: list of words to boost in language model.
 * - `boostedLmScore`: score boost for specified words.
 * - `maxAlternatives`: maximum number of recognition alternatives.
 * - `wordTimeOffsets`: whether to include word-level time offsets.
 * - `speakerDiarization`: whether to enable speaker diarization. Each
 *   contiguous speaker run of a final result is emitted as its own frame
 *   with NVIDIA's speaker tag (numbered from `1`) as `speaker.label`.
 *   A result with an untagged word, no word information, or words that
 *   can't be located in its transcript is emitted whole, with no label.
 * - `maxSpeakers`: maximum number of speakers for diarization.
 * - `speakerFormat`: optional format string for diarized speaker runs. Use
 *   `{speaker}` for the speaker tag, `{text}` for the transcript text, and
 *   `{speaker_number}` for the speaker's order of first appearance in the
 *   session (`1`, `2`, ...). If `null`, transcript text is not modified.
 */
export class _NvidiaBaseSTTSettings extends STTSettings {
  profanityFilter: boolean | NotGiven = NOT_GIVEN;
  automaticPunctuation: boolean | NotGiven = NOT_GIVEN;
  verbatimTranscripts: boolean | NotGiven = NOT_GIVEN;
  boostedLmWords: string[] | null | NotGiven = NOT_GIVEN;
  boostedLmScore: number | NotGiven = NOT_GIVEN;
  maxAlternatives: number | NotGiven = NOT_GIVEN;
  wordTimeOffsets: boolean | NotGiven = NOT_GIVEN;
  speakerDiarization: boolean | NotGiven = NOT_GIVEN;
  maxSpeakers: number | NotGiven = NOT_GIVEN;
  speakerFormat: string | null | NotGiven = NOT_GIVEN;

  constructor(options: _NvidiaBaseSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface NvidiaSTTSettingsOptions extends _NvidiaBaseSTTSettingsOptions {
  /** Whether to return interim (partial) results. */
  interimResults?: boolean | NotGiven;
}

/**
 * Settings for NvidiaSTTService.
 *
 * - `interimResults`: whether to return interim (partial) results. They
 *   carry no word information, so they are never split by speaker.
 */
export class NvidiaSTTSettings extends _NvidiaBaseSTTSettings {
  interimResults: boolean | NotGiven = NOT_GIVEN;

  /** Fields that are purely local (formatting templates): no reconnect needed. */
  static readonly LOCAL_FIELDS: ReadonlySet<string> = new Set(["speakerFormat"]);

  constructor(options: NvidiaSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

/** Settings for NvidiaSegmentedSTTService. */
export class NvidiaSegmentedSTTSettings extends _NvidiaBaseSTTSettings {}

/**
 * Per-stream iterator that feeds audio chunks to NVIDIA's gRPC stream.
 *
 * Upstream bridges Pipecat's async audio to the NVIDIA client's synchronous
 * consumer on a worker thread. Here the consumer is async, so this is an async
 * iterable over a queue, and it owns the logic for unblocking and closing a
 * single stream cleanly.
 */
export class AudioChunkIterator implements AsyncIterable<Uint8Array> {
  static readonly _QUEUE_SENTINEL: unique symbol = Symbol("queue-sentinel");

  #queue = new Queue<Uint8Array | typeof AudioChunkIterator._QUEUE_SENTINEL>();
  #closed = false;

  /** Whether the iterator has been closed intentionally. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Enqueue audio for the active stream.
   *
   * @param audio Raw PCM audio bytes to send to the server.
   */
  async put(audio: Uint8Array): Promise<void> {
    if (this.#closed) {
      return;
    }
    await this.#queue.put(audio);
  }

  /** Close the iterator and unblock any pending read. */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await this.#queue.put(AudioChunkIterator._QUEUE_SENTINEL);
  }

  /** Get the next audio chunk for the active stream; done once the iterator is closed. */
  async next(): Promise<IteratorResult<Uint8Array, undefined>> {
    if (this.#closed) {
      return { done: true, value: undefined };
    }

    const audio = await this.#queue.get();

    if (audio === AudioChunkIterator._QUEUE_SENTINEL) {
      this.#closed = true;
      return { done: true, value: undefined };
    }

    // Only put() (bytes) and close() (the sentinel, excluded above) write
    // to the queue.
    return { done: false, value: audio };
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array, undefined> {
    return { next: () => this.next() };
  }
}

/** Default `modelFunctionMap` of NvidiaSTTService. */
const NVIDIA_STT_MODEL_FUNCTION_MAP: Readonly<Record<string, string>> = {
  // The function id identifies NVIDIA's hosted deployment of the model
  // and changes when NVIDIA redeploys it. The current id is on
  // https://build.nvidia.com/nvidia/nemotron-asr-streaming/api
  function_id: "bb0837de-8c7b-481f-9ec8-ef5663e9c1fa",
  model_name: "nemotron-asr-streaming",
};

export interface NvidiaSTTServiceOptions extends STTServiceOptions {
  /**
   * NVIDIA API key for authentication. Required when using the cloud
   * endpoint. Not needed for local deployments.
   */
  apiKey?: string | null;
  /**
   * NVIDIA Nemotron Speech server address. Defaults to NVIDIA Cloud Function
   * endpoint. For local deployments, pass the local address (e.g.
   * `localhost:50051`).
   */
  server?: string;
  /** Mapping containing `function_id` and `model_name` for the ASR model. */
  modelFunctionMap?: Readonly<Record<string, string>>;
  /** Whether to use SSL for the gRPC connection. Defaults to true. */
  useSsl?: boolean;
  /** Number of audio channels. */
  audioChannelCount?: number;
  /** VAD start history in frames. Use -1 for Nemotron Speech default. */
  startHistory?: number;
  /** VAD start threshold. Use -1.0 for Nemotron Speech default. */
  startThreshold?: number;
  /** VAD stop history in frames. Use -1 for Nemotron Speech default. */
  stopHistory?: number;
  /** VAD stop threshold. Use -1.0 for Nemotron Speech default. */
  stopThreshold?: number;
  /** End-of-utterance stop history in frames. Use -1 for Nemotron Speech default. */
  stopHistoryEou?: number;
  /** End-of-utterance stop threshold. Use -1.0 for Nemotron Speech default. */
  stopThresholdEou?: number;
  /**
   * Custom Nemotron Speech configuration string
   * (e.g. `"enable_vad_endpointing:true,neural_vad.onset:0.65"`).
   */
  customConfiguration?: string;
  /** Runtime-updatable settings. */
  settings?: NvidiaSTTSettings | null;
  /**
   * Builds the Riva ASR gRPC client (pipedog addition; the default is a stub
   * that throws "not ported yet").
   */
  clientFactory?: RivaASRClientFactory;
}

/**
 * Real-time speech-to-text service using NVIDIA Nemotron Speech streaming ASR.
 *
 * Provides real-time transcription capabilities using NVIDIA's Nemotron Speech ASR models
 * through streaming recognition. Supports interim results and continuous audio
 * processing for low-latency applications. When speaker diarization is enabled, each
 * contiguous speaker run of a final result is emitted as a separate frame with its speaker
 * tag as `speaker.label`.
 */
export class NvidiaSTTService extends STTService {
  static Settings: typeof NvidiaSTTSettings = NvidiaSTTSettings;
  declare protected _settings: NvidiaSTTSettings;

  static {
    installTracedStt(NvidiaSTTService.prototype, "_handleTranscription");
  }

  protected _server: string;
  protected _apiKey: string | null;
  protected _useSsl: boolean;
  protected _audioChannelCount: number;
  protected _startHistory: number;
  protected _startThreshold: number;
  protected _stopHistory: number;
  protected _stopThreshold: number;
  protected _stopHistoryEou: number;
  protected _stopThresholdEou: number;
  protected _customConfiguration: string;
  protected _functionId: string | undefined;
  protected _clientFactory: RivaASRClientFactory;

  protected _asrService: RivaASRService | null = null;
  protected _audioIterator: AudioChunkIterator | null = null;
  protected _config: RivaStreamingRecognitionConfig | null = null;
  protected _threadTask: Task<unknown> | null = null;

  /**
   * Initialize the NVIDIA Nemotron Speech STT service.
   *
   * @param options.apiKey NVIDIA API key for authentication. Required when using the
   *   cloud endpoint. Not needed for local deployments.
   * @param options.server NVIDIA Nemotron Speech server address. Defaults to
   *   `"grpc.nvcf.nvidia.com:443"`.
   * @param options.modelFunctionMap Mapping containing 'function_id' and 'model_name'
   *   for the ASR model.
   * @param options.sampleRate Audio sample rate in Hz. If null, uses pipeline default.
   * @param options.useSsl Whether to use SSL for the gRPC connection. Defaults to true
   *   for the NVIDIA cloud endpoint. Set to false for local deployments.
   * @param options.audioChannelCount Number of audio channels.
   * @param options.startHistory VAD start history in frames. Use -1 for Nemotron Speech default.
   * @param options.startThreshold VAD start threshold. Use -1.0 for Nemotron Speech default.
   * @param options.stopHistory VAD stop history in frames. Defaults to 320.
   * @param options.stopThreshold VAD stop threshold. Use -1.0 for Nemotron Speech default.
   * @param options.stopHistoryEou End-of-utterance stop history in frames.
   * @param options.stopThresholdEou End-of-utterance stop threshold.
   * @param options.customConfiguration Custom Nemotron Speech configuration string.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final transcript in
   *   seconds. Override for your deployment. See https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to STTService.
   */
  constructor(options: NvidiaSTTServiceOptions = {}) {
    const modelFunctionMap = options.modelFunctionMap ?? NVIDIA_STT_MODEL_FUNCTION_MAP;

    // 1. Initialize default settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof NvidiaSTTService).Settings({
      model: modelFunctionMap.model_name,
      language: Language.EN_US,
      profanityFilter: false,
      automaticPunctuation: true,
      verbatimTranscripts: true,
      boostedLmWords: null,
      boostedLmScore: 4.0,
      maxAlternatives: 1,
      interimResults: true,
      wordTimeOffsets: false,
      speakerDiarization: false,
      maxSpeakers: 0,
      speakerFormat: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      ttfsP99Latency:
        options.ttfsP99Latency === undefined ? NVIDIA_TTFS_P99 : options.ttfsP99Latency,
      keepaliveTimeout: 30.0,
      keepaliveInterval: 5.0,
      settings: defaultSettings,
    });

    this._server = options.server ?? "grpc.nvcf.nvidia.com:443";
    this._apiKey = options.apiKey ?? null;
    this._useSsl = options.useSsl ?? true;
    this._audioChannelCount = options.audioChannelCount ?? 1;
    this._startHistory = options.startHistory ?? -1;
    this._startThreshold = options.startThreshold ?? -1.0;
    this._stopHistory = options.stopHistory ?? 320;
    this._stopThreshold = options.stopThreshold ?? -1.0;
    this._stopHistoryEou = options.stopHistoryEou ?? -1;
    this._stopThresholdEou = options.stopThresholdEou ?? -1.0;
    this._customConfiguration = options.customConfiguration ?? "";
    this._functionId = modelFunctionMap.function_id;
    this._clientFactory = options.clientFactory ?? createRivaASRClient;
  }

  /** Initialize the NVIDIA Nemotron Speech ASR client with authentication metadata. */
  protected _initializeClient(): void {
    const metadata: RivaMetadata = [];
    if (this._functionId) {
      metadata.push(["function-id", this._functionId]);
    }
    if (this._apiKey) {
      metadata.push(["authorization", `Bearer ${this._apiKey}`]);
    }
    const auth = new RivaAuth(null, this._useSsl, this._server, metadata);

    this._asrService = this._clientFactory(auth);
  }

  /** Create the NVIDIA Nemotron Speech ASR recognition configuration. */
  protected _createRecognitionConfig(): RivaStreamingRecognitionConfig {
    const s = this._settings;
    const config: RivaStreamingRecognitionConfig = {
      config: {
        encoding: AudioEncoding.LINEAR_PCM,
        language_code: s.language as string,
        model: "",
        max_alternatives: assertGiven(s.maxAlternatives),
        profanity_filter: assertGiven(s.profanityFilter),
        enable_automatic_punctuation: assertGiven(s.automaticPunctuation),
        verbatim_transcripts: assertGiven(s.verbatimTranscripts),
        sample_rate_hertz: this.sampleRate,
        audio_channel_count: this._audioChannelCount,
        enable_word_time_offsets: assertGiven(s.wordTimeOffsets),
      },
      interim_results: assertGiven(s.interimResults),
    };

    const boostedLmWords = assertGiven(s.boostedLmWords);
    if (boostedLmWords && boostedLmWords.length > 0) {
      addWordBoostingToConfig(config, boostedLmWords, assertGiven(s.boostedLmScore));
    }

    addEndpointParametersToConfig(
      config,
      this._startHistory,
      this._startThreshold,
      this._stopHistory,
      this._stopHistoryEou,
      this._stopThreshold,
      this._stopThresholdEou,
    );

    if (this._customConfiguration) {
      addCustomConfigurationToConfig(config, this._customConfiguration);
    }

    const speakerDiarization = assertGiven(s.speakerDiarization);
    if (speakerDiarization) {
      addSpeakerDiarizationToConfig(config, speakerDiarization, assertGiven(s.maxSpeakers));
    }

    return config;
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True - this service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Apply a settings delta, then reconnect so the stream picks it up.
   *
   * @param delta A `STTSettings` (or `NvidiaSTTService.Settings`) delta.
   * @returns Dict mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);

    const changedNames = Object.keys(changed);
    if (changedNames.length === 0) {
      return changed;
    }

    const serverSettingsChanged = changedNames.some(
      (name) => !(this.constructor as typeof NvidiaSTTService).Settings.LOCAL_FIELDS.has(name),
    );
    if (this._config !== null && serverSettingsChanged) {
      this._config = this._createRecognitionConfig();
    }

    // streamingResponseGenerator() receives streamingConfig once, when the
    // gRPC stream is opened, so rebuilding the config alone leaves the running
    // stream transcribing with the previous settings. _requestReconnect()
    // defers until the user stops speaking, so this cannot cut into a turn.
    if (serverSettingsChanged) {
      await this._requestReconnect();
    }

    return changed;
  }

  /**
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._initializeClient();
    this._config = this._createRecognitionConfig();
    this._audioIterator = new AudioChunkIterator();
    this._createKeepaliveTask();
    logger.debug(`Initialized NvidiaSTTService with model: ${this._settings.model}`);
  }

  /**
   * Start the NVIDIA Nemotron Speech STT service and initialize streaming configuration.
   *
   * @param frame StartFrame indicating pipeline start.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    if (!this._threadTask) {
      this._threadTask = this.createTask(() => this._threadTaskHandler());
    }
  }

  /**
   * Stop the NVIDIA Nemotron Speech STT service and clean up resources.
   *
   * @param frame EndFrame indicating pipeline stop.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._stopTasks();
  }

  /**
   * Cancel the NVIDIA Nemotron Speech STT service operation.
   *
   * @param frame CancelFrame indicating operation cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._stopTasks();
  }

  /** Release the streaming ASR resources at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._stopTasks();
  }

  /**
   * Stop the active stream task and optionally close the shared iterator.
   *
   * `closeIterator = false` is used during reconnect so we can tear down the
   * current gRPC stream but keep buffering audio on the same iterator until
   * the replacement stream starts consuming it.
   */
  protected async _stopTasks(closeIterator = true): Promise<void> {
    if (closeIterator) {
      await this._cancelKeepaliveTask();
    }

    const iterator = this._audioIterator;
    if (closeIterator) {
      this._audioIterator = null;
    }
    if (closeIterator && iterator !== null) {
      await iterator.close();
    }

    if (this._threadTask) {
      await this.cancelTask(this._threadTask);
      this._threadTask = null;
    }
  }

  protected override async _doReconnect(): Promise<void> {
    const iterator = this._audioIterator;
    if (iterator === null || iterator.closed) {
      return;
    }

    await this._stopTasks(false);
    this._initializeClient();
    this._config = this._createRecognitionConfig();
    this._threadTask = this.createTask(() => this._threadTaskHandler());
  }

  protected async _handleStreamDrop(iterator: AudioChunkIterator, reason: string): Promise<void> {
    if (iterator.closed || iterator !== this._audioIterator) {
      return;
    }

    logger.warning(`${this} stream dropped: ${reason}`);
    await this._requestReconnect();
  }

  protected async _responseHandler(
    iterator: AudioChunkIterator,
    config: RivaStreamingRecognitionConfig | null,
  ): Promise<void> {
    let dropReason: string | null = null;
    try {
      const asrService = this._asrService;
      if (asrService === null) {
        throw new Error("AssertionError: ASR service not initialized");
      }
      const speakerDiarization = Boolean(
        config?.config.diarization_config?.enable_speaker_diarization,
      );
      const responses = asrService.streamingResponseGenerator(
        iterator,
        config as RivaStreamingRecognitionConfig,
      );
      for await (const response of abortableIterate(responses)) {
        if (!response.results || response.results.length === 0) {
          continue;
        }
        try {
          await this._handleResponse(response, { speakerDiarization });
        } catch (e) {
          rethrowIfCancelled(e);
          logger.error(`${this} error handling response: ${errorMessage(e)}`);
        }
      }
      dropReason = "server closed the gRPC stream";
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof RpcError) {
        dropReason = `gRPC ${e.codeName}: ${e.details}`;
      } else {
        dropReason = errorMessage(e);
        logger.error(`${this} unexpected streaming error: ${errorMessage(e)}`);
      }
    }

    if (dropReason) {
      // A separate task, as upstream schedules it on the loop: a reconnect
      // cancels the stream task, which must not be the one running it.
      const reason = dropReason;
      this.createTask(() => this._handleStreamDrop(iterator, reason), "stream-drop");
    }
  }

  protected async _threadTaskHandler(): Promise<void> {
    const iterator = this._audioIterator;
    if (iterator === null) {
      return;
    }

    const config = this._config;
    await this._responseHandler(iterator, config);
  }

  /** Check if there is an active NVIDIA audio stream for keepalive. */
  protected override _isKeepaliveReady(): boolean {
    const iterator = this._audioIterator;
    return iterator !== null && !iterator.closed;
  }

  /** Send silent audio through the active NVIDIA stream iterator. */
  protected override async _sendKeepalive(silence: Uint8Array): Promise<void> {
    const iterator = this._audioIterator;
    if (iterator !== null && !iterator.closed) {
      await iterator.put(silence);
    }
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  /** Push one frame per speaker run, or one frame for the full result. */
  protected async _pushResultFrames(
    result: RivaRecognitionResult,
    language: Language | null,
    options: { speakerDiarization: boolean },
  ): Promise<void> {
    const alternative = result.alternatives[0] as RivaSpeechRecognitionAlternative;
    if (!alternative.transcript) {
      return;
    }

    // NVIDIA sends word information, and so speaker tags, only on final results.
    if (!result.is_final) {
      await this.pushFrame(
        new InterimTranscriptionFrame({
          text: alternative.transcript,
          userId: this._userId,
          timestamp: timeNowIso8601(),
          language,
          result,
        }),
      );
      return;
    }

    const words = options.speakerDiarization ? _speakerTaggedWords(alternative) : null;
    const runs = this._diarizedRuns(alternative.transcript, words);
    await this._pushTranscriptionRuns(runs, { language, result, finalized: true });
  }

  protected async _handleResponse(
    response: RivaRecognizeResponse,
    options: { speakerDiarization?: boolean } = {},
  ): Promise<void> {
    const speakerDiarization = options.speakerDiarization ?? false;
    for (const result of response.results) {
      if (result && (!result.alternatives || result.alternatives.length === 0)) {
        continue;
      }

      const transcript = (result.alternatives[0] as RivaSpeechRecognitionAlternative).transcript;
      if (transcript && transcript.length > 0) {
        // Technically `_settings.language` could be a raw string, but
        // Language is a string enum so downstream handles either.
        const language = assertGiven(this._settings.language) as Language | null;
        if (result.is_final) {
          logger.debug(`Transcription: [${transcript}]`);
          // Report usage before the transcription frame so tracing
          // can attach it to the STT span the frame closes.
          await this.emitSttUsageMetrics();
          await this._pushResultFrames(result, language, { speakerDiarization });
          await this._handleTranscription(transcript, Boolean(result.is_final), language);
        } else {
          await this._pushResultFrames(result, language, { speakerDiarization });
          logger.trace(`Interim Transcription: [${transcript}]`);
        }
      }
    }
  }

  /**
   * Process audio data for speech-to-text transcription.
   *
   * @param audio Raw audio bytes to transcribe.
   * @returns null - transcription results are pushed to the pipeline via frames.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    const iterator = this._audioIterator;
    if (iterator !== null && !iterator.closed) {
      await iterator.put(audio);
    }
    yield null;
  }
}

/** Default `modelFunctionMap` of NvidiaSegmentedSTTService. */
const NVIDIA_SEGMENTED_STT_MODEL_FUNCTION_MAP: Readonly<Record<string, string>> = {
  // The function id identifies NVIDIA's hosted deployment of the model
  // and changes when NVIDIA redeploys it. The current id is on
  // https://build.nvidia.com/nvidia/parakeet-1_1b-rnnt-multilingual-asr/api
  function_id: "71203149-d3b7-4460-8231-1be2543a1fca",
  model_name: "parakeet-1.1b-rnnt-multilingual",
};

export interface NvidiaSegmentedSTTServiceOptions extends SegmentedSTTServiceOptions {
  /**
   * NVIDIA API key for authentication. Required when using the cloud
   * endpoint. Not needed for local deployments.
   */
  apiKey?: string | null;
  /** NVIDIA Nemotron Speech server address. Defaults to NVIDIA Cloud Function endpoint. */
  server?: string;
  /** Mapping of model name and its corresponding NVIDIA Cloud Function ID. */
  modelFunctionMap?: Readonly<Record<string, string>>;
  /** Whether to use SSL for the gRPC connection. Defaults to true. */
  useSsl?: boolean;
  /** Custom Nemotron Speech configuration string. */
  customConfiguration?: string;
  /** Runtime-updatable settings. */
  settings?: NvidiaSegmentedSTTSettings | null;
  /**
   * Builds the Riva ASR gRPC client (pipedog addition; the default is a stub
   * that throws "not ported yet").
   */
  clientFactory?: RivaASRClientFactory;
}

/**
 * Speech-to-text service using NVIDIA Nemotron Speech's offline/batch models.
 *
 * By default, this service uses NVIDIA's hosted multilingual Parakeet ASR API to perform
 * speech-to-text transcription on audio segments. It inherits from SegmentedSTTService to
 * handle audio buffering and speech detection.
 *
 * Speaker diarization needs a model that both returns word-level results and
 * tags them with a speaker. A model that returns no words, or returns them
 * untagged, has every segment emitted whole, with no `speaker`. To use a
 * different model, pass its `model_name` and `function_id` (from the
 * model's page on https://build.nvidia.com) in `modelFunctionMap`.
 */
export class NvidiaSegmentedSTTService extends SegmentedSTTService {
  static Settings: typeof NvidiaSegmentedSTTSettings = NvidiaSegmentedSTTSettings;
  declare protected _settings: NvidiaSegmentedSTTSettings;

  static {
    installTracedStt(NvidiaSegmentedSTTService.prototype, "_handleTranscription");
  }

  protected _apiKey: string | null;
  protected _server: string;
  protected _useSsl: boolean;
  protected _functionId: string | undefined;
  protected _customConfiguration: string;
  protected _clientFactory: RivaASRClientFactory;

  protected _config: RivaRecognitionConfig | null = null;
  protected _asrService: RivaASRService | null = null;

  /**
   * Initialize the NVIDIA Nemotron Speech segmented STT service.
   *
   * @param options.apiKey NVIDIA API key for authentication.
   * @param options.server NVIDIA Nemotron Speech server address. Defaults to
   *   `"grpc.nvcf.nvidia.com:443"`.
   * @param options.modelFunctionMap Mapping of model name and its corresponding
   *   NVIDIA Cloud Function ID.
   * @param options.sampleRate Audio sample rate in Hz. If not provided, uses the pipeline's rate.
   * @param options.useSsl Whether to use SSL for the gRPC connection.
   * @param options.customConfiguration Custom Nemotron Speech configuration string.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final transcript in
   *   seconds. Override for your deployment. See https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to SegmentedSTTService.
   */
  constructor(options: NvidiaSegmentedSTTServiceOptions = {}) {
    const modelFunctionMap = options.modelFunctionMap ?? NVIDIA_SEGMENTED_STT_MODEL_FUNCTION_MAP;

    // 1. Initialize default settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof NvidiaSegmentedSTTService).Settings({
      model: modelFunctionMap.model_name,
      language: Language.EN_US,
      profanityFilter: false,
      automaticPunctuation: true,
      verbatimTranscripts: false,
      boostedLmWords: null,
      boostedLmScore: 4.0,
      maxAlternatives: 1,
      wordTimeOffsets: false,
      speakerDiarization: false,
      maxSpeakers: 0,
      speakerFormat: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      ttfsP99Latency:
        options.ttfsP99Latency === undefined ? NVIDIA_TTFS_P99 : options.ttfsP99Latency,
      settings: defaultSettings,
    });

    // Initialize NVIDIA Nemotron Speech settings
    this._apiKey = options.apiKey ?? null;
    this._server = options.server ?? "grpc.nvcf.nvidia.com:443";
    this._useSsl = options.useSsl ?? true;
    this._functionId = modelFunctionMap.function_id;
    this._customConfiguration = options.customConfiguration ?? "";
    this._clientFactory = options.clientFactory ?? createRivaASRClient;
  }

  /**
   * Convert pipecat Language enum to NVIDIA Nemotron Speech's language code.
   *
   * @param language Language enum value.
   * @returns NVIDIA Nemotron Speech language code or null if not supported.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToNvidiaNemotronSpeechLanguage(language);
  }

  /** Initialize the NVIDIA Nemotron Speech ASR client with authentication metadata. */
  protected _initializeClient(): void {
    if (this._asrService !== null) {
      return;
    }

    // Set up authentication metadata for NVIDIA Cloud Functions
    const metadata: RivaMetadata = [];
    if (this._functionId) {
      metadata.push(["function-id", this._functionId]);
    }
    if (this._apiKey) {
      metadata.push(["authorization", `Bearer ${this._apiKey}`]);
    }

    // Create authenticated client
    const auth = new RivaAuth(null, this._useSsl, this._server, metadata);
    this._asrService = this._clientFactory(auth);
  }

  /** Get the current NVIDIA Nemotron Speech language code string. */
  protected _getLanguageCode(): string {
    return (assertGiven(this._settings.language) as string | null) || "en-US";
  }

  /** Create the NVIDIA Nemotron Speech ASR recognition configuration. */
  protected _createRecognitionConfig(): RivaRecognitionConfig {
    // Create base configuration
    const s = this._settings;
    const config: RivaRecognitionConfig = {
      language_code: this._getLanguageCode(),
      max_alternatives: assertGiven(s.maxAlternatives),
      profanity_filter: assertGiven(s.profanityFilter),
      enable_automatic_punctuation: assertGiven(s.automaticPunctuation),
      verbatim_transcripts: assertGiven(s.verbatimTranscripts),
      enable_word_time_offsets: assertGiven(s.wordTimeOffsets),
    };

    // Add word boosting if specified
    const boostedLmWords = assertGiven(s.boostedLmWords);
    if (boostedLmWords && boostedLmWords.length > 0) {
      addWordBoostingToConfig(config, boostedLmWords, assertGiven(s.boostedLmScore));
    }

    // Add any custom configuration
    if (this._customConfiguration) {
      addCustomConfigurationToConfig(config, this._customConfiguration);
    }

    const speakerDiarization = assertGiven(s.speakerDiarization);
    if (speakerDiarization) {
      addSpeakerDiarizationToConfig(config, speakerDiarization, assertGiven(s.maxSpeakers));
    }

    return config;
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True - this service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Initialize the service when the pipeline starts.
   *
   * @param frame StartFrame indicating pipeline start.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    this._initializeClient();
    this._config = this._createRecognitionConfig();
    logger.debug(`Initialized NvidiaSegmentedSTTService with model: ${this._settings.model}`);
  }

  /**
   * Apply a settings delta and sync internal state.
   *
   * @param delta A `STTSettings` (or `NvidiaSegmentedSTTService.Settings`) delta.
   * @returns Dict mapping changed field names to their previous values.
   */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);

    if (Object.keys(changed).length > 0) {
      this._config = this._createRecognitionConfig();
    }

    return changed;
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  /**
   * Transcribe an audio segment.
   *
   * @param audio Raw audio bytes in WAV format (already converted by base class).
   * @returns Frames: TranscriptionFrame containing the transcribed text.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    try {
      if (this._asrService === null) {
        throw new Error("AssertionError: ASR service not initialized");
      }
      if (this._config === null) {
        throw new Error("AssertionError: Recognition config not created");
      }

      await this.startProcessingMetrics();

      // Process audio with NVIDIA Nemotron Speech ASR
      const response = await this._asrService.offlineRecognize(audio, this._config);

      await this.stopProcessingMetrics();

      // Process transcription results
      let transcriptionFound = false;

      const results = response.results ?? [];

      for (const result of results) {
        const alternatives = result.alternatives ?? [];
        if (alternatives.length > 0) {
          const alternative = alternatives[0] as RivaSpeechRecognitionAlternative;
          const text = alternative.transcript.trim();
          if (text) {
            logger.debug(`Transcription: [${text}]`);
            // Technically `_settings.language` could be a raw string, but
            // Language is a string enum so downstream handles either.
            const language = assertGiven(this._settings.language) as Language | null;
            await this._handleTranscription(text, true, language);
            const words = this._settings.speakerDiarization
              ? _speakerTaggedWords(alternative)
              : null;
            const timestamp = timeNowIso8601();
            for (const [speaker, runText] of this._diarizedRuns(text, words)) {
              yield new TranscriptionFrame({
                text: runText,
                userId: this._userId,
                timestamp,
                language,
                speaker,
              });
            }
            transcriptionFound = true;
          }
        }
      }

      if (!transcriptionFound) {
        logger.debug(`${this}: No transcription results found in NVIDIA Nemotron Speech response`);
      }
    } catch (e) {
      rethrowIfCancelled(e);
      // Python's AttributeError: the response did not have the expected shape.
      if (e instanceof TypeError) {
        logger.error(
          `${this}: Unexpected response structure from NVIDIA Nemotron Speech: ${e.message}`,
        );
        yield new ErrorFrame({
          error: `${this}: Unexpected NVIDIA Nemotron Speech response format: ${e.message}`,
        });
      } else {
        logger.error(`${this} exception: ${errorMessage(e)}`);
        yield new ErrorFrame({ error: `${this} error: ${errorMessage(e)}` });
      }
    }
  }
}
