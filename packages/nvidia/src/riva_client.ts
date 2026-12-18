// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * The slice of NVIDIA's `riva.client` Python package that `NvidiaSTTService`,
 * `NvidiaSegmentedSTTService` and `NvidiaTTSService` use.
 *
 * Riva speaks gRPC only, and there is no edge-compatible JS client for it. This
 * module ports the pure parts (the config helpers `add_word_boosting_to_config`
 * and friends, `Auth`, `AudioEncoding`) and defines small interfaces for the
 * two gRPC services. The messages are plain objects with the protobuf field
 * names (snake_case, as on the wire).
 *
 * STUB: `createRivaASRClient()` and `createRivaSpeechSynthesisClient()` throw
 * "not ported yet". Pass `clientFactory` to the services to supply a real
 * client (for example one built on `@grpc/grpc-js` and the Riva `.proto`
 * files), or a fake one in tests.
 */

import { abortable } from "@pipedog/asyncio";

/** `riva.client.AudioEncoding` (`riva_audio.proto`). */
export const AudioEncoding = {
  ENCODING_UNSPECIFIED: 0,
  LINEAR_PCM: 1,
  FLAC: 2,
  MULAW: 3,
  OGGOPUS: 4,
  ALAW: 20,
} as const;
export type AudioEncoding = (typeof AudioEncoding)[keyof typeof AudioEncoding];

/** gRPC call metadata, as `[key, value]` pairs. */
export type RivaMetadata = [string, string][];

/** `grpc.RpcError`: a failed gRPC call. */
export class RpcError extends Error {
  override name = "RpcError";
  /** The status code's name, e.g. `UNAVAILABLE`. */
  readonly codeName: string;
  /** The status details. */
  readonly details: string;

  constructor(codeName: string, details: string) {
    super(details);
    this.codeName = codeName;
    this.details = details;
  }

  /** The status code's name (`e.code().name`). */
  code(): { name: string } {
    return { name: this.codeName };
  }
}

/** `riva.client.Auth`: where to connect and with which metadata. */
export class RivaAuth {
  sslRootCert: string | null;
  useSsl: boolean;
  uri: string;
  metadata: RivaMetadata;
  /** The open channel, once a client has created one. */
  channel: { close(): void } | null = null;

  constructor(
    sslRootCert: string | null,
    useSsl: boolean,
    uri: string,
    metadata: RivaMetadata = [],
  ) {
    this.sslRootCert = sslRootCert;
    this.useSsl = useSsl;
    this.uri = uri;
    this.metadata = metadata;
  }

  /** The metadata to send with every call. */
  getAuthMetadata(): RivaMetadata {
    return [...this.metadata];
  }
}

/** Per-word result (`WordInfo`). */
export interface RivaWordInfo {
  word?: string;
  speaker_tag?: number;
  [key: string]: unknown;
}

/** One recognition hypothesis (`SpeechRecognitionAlternative`). */
export interface RivaSpeechRecognitionAlternative {
  transcript: string;
  words?: RivaWordInfo[];
  [key: string]: unknown;
}

/** A recognition result (`StreamingRecognitionResult` / `SpeechRecognitionResult`). */
export interface RivaRecognitionResult {
  alternatives: RivaSpeechRecognitionAlternative[];
  /** Streaming results only. */
  is_final?: boolean;
  [key: string]: unknown;
}

/** A recognition response (`StreamingRecognizeResponse` / `RecognizeResponse`). */
export interface RivaRecognizeResponse {
  results: RivaRecognitionResult[];
  [key: string]: unknown;
}

/** `RecognitionConfig`. */
export interface RivaRecognitionConfig {
  encoding?: AudioEncoding;
  language_code?: string;
  model?: string;
  max_alternatives?: number;
  profanity_filter?: boolean;
  enable_automatic_punctuation?: boolean;
  verbatim_transcripts?: boolean;
  sample_rate_hertz?: number;
  audio_channel_count?: number;
  enable_word_time_offsets?: boolean;
  speech_contexts?: { phrases: string[]; boost: number }[];
  endpointing_config?: {
    start_history?: number;
    start_threshold?: number;
    stop_history?: number;
    stop_history_eou?: number;
    stop_threshold?: number;
    stop_threshold_eou?: number;
  };
  custom_configuration?: Record<string, string>;
  diarization_config?: { enable_speaker_diarization?: boolean; max_speaker_count?: number };
}

/** `StreamingRecognitionConfig`. */
export interface RivaStreamingRecognitionConfig {
  config: RivaRecognitionConfig;
  interim_results: boolean;
}

/** `riva.client.ASRService`. */
export interface RivaASRService {
  /**
   * Stream audio to the server and yield its responses (`streaming_response_generator`).
   * The iteration ends when `audioChunks` ends or the server closes the stream; a
   * failed call throws `RpcError`.
   */
  streamingResponseGenerator(
    audioChunks: AsyncIterable<Uint8Array>,
    streamingConfig: RivaStreamingRecognitionConfig,
  ): AsyncIterable<RivaRecognizeResponse>;
  /** Transcribe one audio segment (`offline_recognize`). */
  offlineRecognize(
    audio: Uint8Array,
    config: RivaRecognitionConfig,
  ): Promise<RivaRecognizeResponse>;
}

/** `SynthesizeSpeechRequest`. */
export interface RivaSynthesizeSpeechRequest {
  text: string;
  language_code: string;
  sample_rate_hz: number;
  encoding: AudioEncoding | null;
  voice_name?: string;
  custom_dictionary?: string;
  custom_configuration?: Record<string, string>;
  zero_shot_data?: { audio_prompt?: Uint8Array; encoding?: AudioEncoding; quality?: number };
}

/** `SynthesizeSpeechResponse`. */
export interface RivaSynthesizeSpeechResponse {
  audio: Uint8Array;
  [key: string]: unknown;
}

/** An in-flight `SynthesizeOnline` call: iterate it for responses, `cancel()` it to abort. */
export interface RivaSynthesisCall extends AsyncIterable<RivaSynthesizeSpeechResponse> {
  cancel?(): void;
}

/** `riva.client.SpeechSynthesisService` (the parts used here). */
export interface RivaSpeechSynthesisService {
  auth: RivaAuth;
  /** `stub.GetRivaSynthesisConfig`. */
  getRivaSynthesisConfig(): Promise<unknown>;
  /** `stub.SynthesizeOnline`. */
  synthesizeOnline(
    requests: AsyncIterable<RivaSynthesizeSpeechRequest>,
    metadata: RivaMetadata,
  ): RivaSynthesisCall;
}

/** Builds the ASR gRPC client for an `RivaAuth`. */
export type RivaASRClientFactory = (auth: RivaAuth) => RivaASRService;
/** Builds the speech synthesis gRPC client for an `RivaAuth`. */
export type RivaSpeechSynthesisClientFactory = (auth: RivaAuth) => RivaSpeechSynthesisService;

/** STUB: the Riva ASR gRPC client is not ported yet. */
export const createRivaASRClient: RivaASRClientFactory = (_auth) => {
  throw new Error("not ported yet: the Riva ASR gRPC client; pass `clientFactory` to supply one");
};

/** STUB: the Riva speech synthesis gRPC client is not ported yet. */
export const createRivaSpeechSynthesisClient: RivaSpeechSynthesisClientFactory = (_auth) => {
  throw new Error(
    "not ported yet: the Riva speech synthesis gRPC client; pass `clientFactory` to supply one",
  );
};

function inner(
  config: RivaRecognitionConfig | RivaStreamingRecognitionConfig,
): RivaRecognitionConfig {
  return "config" in config ? config.config : config;
}

/** `riva.client.add_word_boosting_to_config`. */
export function addWordBoostingToConfig(
  config: RivaRecognitionConfig | RivaStreamingRecognitionConfig,
  boostedLmWords: string[],
  boostedLmScore: number,
): void {
  const c = inner(config);
  c.speech_contexts ??= [];
  c.speech_contexts.push({ phrases: [...boostedLmWords], boost: boostedLmScore });
}

/**
 * `riva.client.add_endpoint_parameters_to_config`. A value of `-1` (or any
 * value that is not positive) leaves the server default.
 */
export function addEndpointParametersToConfig(
  config: RivaRecognitionConfig | RivaStreamingRecognitionConfig,
  startHistory: number,
  startThreshold: number,
  stopHistory: number,
  stopHistoryEou: number,
  stopThreshold: number,
  stopThresholdEou: number,
): void {
  const c = inner(config);
  c.endpointing_config ??= {};
  const endpointing = c.endpointing_config;
  if (startHistory > 0) endpointing.start_history = startHistory;
  if (startThreshold > 0) endpointing.start_threshold = startThreshold;
  if (stopHistory > 0) endpointing.stop_history = stopHistory;
  if (stopHistoryEou > 0) endpointing.stop_history_eou = stopHistoryEou;
  if (stopThreshold > 0) endpointing.stop_threshold = stopThreshold;
  if (stopThresholdEou > 0) endpointing.stop_threshold_eou = stopThresholdEou;
}

/**
 * `riva.client.add_custom_configuration_to_config`: parse
 * `"key1:value1,key2:value2"` into the config's `custom_configuration`.
 */
export function addCustomConfigurationToConfig(
  config: RivaRecognitionConfig | RivaStreamingRecognitionConfig,
  customConfiguration: string,
): void {
  const c = inner(config);
  c.custom_configuration ??= {};
  const custom = c.custom_configuration;
  for (const pair of customConfiguration.split(",")) {
    const index = pair.indexOf(":");
    if (index < 0) {
      throw new Error(`Invalid custom configuration entry: ${JSON.stringify(pair)}`);
    }
    custom[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
}

/** `riva.client.add_speaker_diarization_to_config`. */
export function addSpeakerDiarizationToConfig(
  config: RivaRecognitionConfig | RivaStreamingRecognitionConfig,
  diarizationEnable: boolean,
  diarizationMaxSpeakers: number,
): void {
  const c = inner(config);
  c.diarization_config ??= {};
  const diarization = c.diarization_config;
  diarization.enable_speaker_diarization = diarizationEnable;
  if (diarizationMaxSpeakers > 0) diarization.max_speaker_count = diarizationMaxSpeakers;
}

/**
 * Iterate a foreign async iterable with every step a cancellation point, so
 * cancelling the task awaiting it stops the iteration (a gRPC stream is not
 * otherwise cancellable). The source is not closed when cancelled; cancel its
 * call separately.
 */
export async function* abortableIterate<T>(
  iterable: AsyncIterable<T>,
): AsyncGenerator<T, void, unknown> {
  const iterator = iterable[Symbol.asyncIterator]();
  while (true) {
    const result = await abortable(iterator.next());
    if (result.done) {
      return;
    }
    yield result.value;
  }
}
