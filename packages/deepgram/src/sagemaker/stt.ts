// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/sagemaker/stt.py

/**
 * Deepgram speech-to-text service for AWS SageMaker.
 *
 * This module provides a Pipecat STT service that connects to Deepgram models
 * deployed on AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for
 * low-latency real-time transcription with support for interim results, multiple
 * languages, and various Deepgram features.
 *
 * Porting notes:
 * - The transport is `SageMakerBidiClient` from `@pipedog/aws/sagemaker/bidi_client`, which loads
 *   `@aws-sdk/client-sagemaker-runtime-http2` lazily (Node.js 22+ and Bun; other runtimes pass
 *   their own `client`). Upstream's `ResponseStreamEventPayloadPart(value=...)` is the JS SDK's
 *   `{ PayloadPart: { Bytes, DataType } }`.
 * - The `client`, `awsAccessKeyId`, `awsSecretAccessKey`, `awsSessionToken` and
 *   `credentialsProvider` options are pipedog additions that go to `SageMakerBidiClient`
 *   (upstream reads the AWS environment variables).
 * - Query values are written with JS number formatting.
 * - Deprecated APIs are not ported: `LiveOptions` and the `liveOptions` constructor option.
 */

import { CancelledError, rethrowIfCancelled, sleep, type Task, wait } from "@pipedog/asyncio";
import {
  classifySagemakerBidiError,
  SageMakerBidiClient,
  type SageMakerBidiClientOptions,
  SageMakerBidiSessionError,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  type CancelFrame,
  type EndFrame,
  ErrorFrame,
  type Frame,
  InterimTranscriptionFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import type { STTSettings } from "@pipedog/core/services/settings";
import { DEEPGRAM_SAGEMAKER_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { STTService, type STTServiceOptions } from "@pipedog/core/services/stt_service";
import { isLanguage, Language } from "@pipedog/core/transcriptions/language";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { isGiven } from "@pipedog/core/utils/types";
import { DeepgramSTTSettings, type DeepgramSTTSettingsOptions } from "../stt.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Convert a camelCase field name to its snake_case wire name. */
function camelToSnake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** Python's `repr()` of a string. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/\\/g, "\\\\").replace(quote === "'" ? /'/g : /"/g, `\\${quote}`);
  return `${quote}${escaped}${quote}`;
}

/** Format a setting for the query string: lowercase booleans, one entry per list item. */
function queryValue(value: unknown): string | string[] {
  if (typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  return String(value);
}

/**
 * Settings for the Deepgram SageMaker STT service.
 *
 * Inherits all fields from `DeepgramSTTService.Settings`.
 */
export class DeepgramSageMakerSTTSettings extends DeepgramSTTSettings {}

export type DeepgramSageMakerSTTSettingsOptions = DeepgramSTTSettingsOptions;

export interface DeepgramSageMakerSTTServiceOptions
  extends Omit<STTServiceOptions, "settings">,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /**
   * Name of the SageMaker endpoint with Deepgram model deployed (e.g.,
   * "my-deepgram-nova-3-endpoint").
   */
  endpointName: string;
  /** AWS region where the endpoint is deployed (e.g., "us-east-2"). */
  region: string;
  /** Audio encoding format. Defaults to "linear16". */
  encoding?: string;
  /** Number of audio channels. Defaults to 1. */
  channels?: number;
  /** Transcribe each audio channel independently. Defaults to false. */
  multichannel?: boolean;
  /** Opt out of Deepgram model improvement program. */
  mipOptOut?: boolean | null;
  /** Runtime-updatable settings. */
  settings?: DeepgramSageMakerSTTSettings | null;
}

/**
 * Deepgram speech-to-text service for AWS SageMaker.
 *
 * Provides real-time speech recognition using Deepgram models deployed on
 * AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for low-latency
 * transcription with support for interim results, speaker diarization, and
 * multiple languages.
 *
 * Requirements:
 *
 * - AWS credentials configured (via environment variables, AWS CLI, or instance metadata)
 * - A deployed SageMaker endpoint with Deepgram model:
 *   https://developers.deepgram.com/docs/deploy-amazon-sagemaker
 *
 * @example
 * const stt = new DeepgramSageMakerSTTService({
 *   endpointName: "my-deepgram-endpoint",
 *   region: "us-east-2",
 *   settings: new DeepgramSageMakerSTTService.Settings({
 *     model: "nova-3",
 *     language: "en",
 *     interimResults: true,
 *     punctuate: true,
 *   }),
 * });
 */
export class DeepgramSageMakerSTTService extends STTService {
  static Settings: typeof DeepgramSageMakerSTTSettings = DeepgramSageMakerSTTSettings;
  declare protected _settings: DeepgramSageMakerSTTSettings;

  static {
    installTracedStt(DeepgramSageMakerSTTService.prototype, "_handleTranscription");
  }

  protected _endpointName: string;
  protected _region: string;
  protected _encoding: string;
  protected _channels: number;
  protected _multichannel: boolean;
  protected _mipOptOut: boolean | null;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;

  protected _client: SageMakerBidiClient | null = null;
  protected _connectionTask: Task<unknown> | null = null;
  protected _responseTask: Task<unknown> | null = null;
  protected override _keepaliveTask: Task<unknown> | null = null;
  protected _warnedNoSession = false;

  /**
   * Initialize the Deepgram SageMaker STT service.
   *
   * @param options.endpointName Name of the SageMaker endpoint with Deepgram
   *   model deployed (e.g., "my-deepgram-nova-3-endpoint").
   * @param options.region AWS region where the endpoint is deployed (e.g.,
   *   "us-east-2").
   * @param options.encoding Audio encoding format. Defaults to "linear16".
   * @param options.channels Number of audio channels. Defaults to 1.
   * @param options.multichannel Transcribe each audio channel independently.
   *   Defaults to false.
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline sample rate.
   * @param options.mipOptOut Opt out of Deepgram model improvement program.
   * @param options.settings Runtime-updatable settings.
   * @param options.ttfsP99Latency P99 latency from speech end to final
   *   transcript in seconds. Override for your deployment. See
   *   https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to the parent STTService.
   */
  constructor(options: DeepgramSageMakerSTTServiceOptions) {
    // 1. Initialize default_settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof DeepgramSageMakerSTTService).Settings({
      model: "nova-3",
      language: Language.EN,
      detectEntities: false,
      diarize: false,
      dictation: false,
      endpointing: null,
      interimResults: true,
      keyterm: null,
      keywords: null,
      languageHint: null,
      numerals: false,
      profanityFilter: null,
      punctuate: true,
      redact: null,
      redactUsage: null,
      replace: null,
      search: null,
      smartFormat: false,
      utteranceEndMs: null,
      version: null,
      speakerFormat: null,
    });

    // 2. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      // Sync the delta first: on a delta, an unset field is NOT_GIVEN, so a
      // matching extra key can still be promoted. On the merged store every
      // field already holds a default and the value would be dropped.
      const settings = options.settings.copy();
      settings._syncExtraToFields();
      defaultSettings.applyUpdate(settings);
    }

    // Sync extra to top-level fields so self._settings is unambiguous
    defaultSettings._syncExtraToFields();

    const {
      endpointName,
      region,
      encoding,
      channels,
      multichannel,
      mipOptOut,
      client,
      awsAccessKeyId,
      awsSecretAccessKey,
      awsSessionToken,
      credentialsProvider,
      ...rest
    } = options;
    super({
      ...rest,
      sampleRate: rest.sampleRate ?? null,
      ttfsP99Latency:
        rest.ttfsP99Latency === undefined ? DEEPGRAM_SAGEMAKER_TTFS_P99 : rest.ttfsP99Latency,
      settings: defaultSettings,
    });

    this._endpointName = endpointName;
    this._region = region;

    // Init-only connection config (not runtime-updatable).
    this._encoding = encoding ?? "linear16";
    this._channels = channels ?? 1;
    this._multichannel = multichannel ?? false;
    this._mipOptOut = mipOptOut ?? null;
    this._bidiClientOptions = {
      client,
      awsAccessKeyId,
      awsSecretAccessKey,
      awsSessionToken,
      credentialsProvider,
    };
  }

  /** Classify SageMaker session failures, which carry no HTTP status attribute. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return classifySagemakerBidiError(exception);
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Deepgram SageMaker service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /** Apply a settings delta and reconnect if a connection setting changed. */
  protected override async _updateSettings(delta: STTSettings): Promise<Record<string, unknown>> {
    let settingsDelta = delta;
    if (delta instanceof DeepgramSageMakerSTTSettings) {
      const copy = delta.copy();
      copy._syncExtraToFields();
      settingsDelta = copy;
    }

    const changed = await super._updateSettings(settingsDelta);

    if (Object.keys(changed).length === 0) {
      return changed;
    }

    // Sync extra to fields after the update so self._settings stays unambiguous
    if (this._settings instanceof DeepgramSageMakerSTTSettings) {
      this._settings._syncExtraToFields();
    }

    const local = DeepgramSageMakerSTTSettings.LOCAL_FIELDS;
    if (Object.keys(changed).some((key) => !local.has(key))) {
      await this._requestReconnect();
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

  /**
   * Stop the Deepgram SageMaker STT service.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._disconnect();
  }

  /**
   * Cancel the Deepgram SageMaker STT service.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._disconnect();
  }

  /** Clean up the Deepgram SageMaker STT service. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._disconnect();
  }

  /**
   * Send audio data to Deepgram for transcription.
   *
   * @param audio Raw audio bytes to transcribe.
   * @returns null (transcription results come via BiDi stream callbacks), or
   *   an ErrorFrame on send failure.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (this._client && this._client.isActive) {
      try {
        await this._client.sendAudioChunk(audio);
      } catch (e) {
        rethrowIfCancelled(e);
        yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
      }
    } else if (!this._warnedNoSession) {
      this._warnedNoSession = true;
      logger.warning(`${this}: no active SageMaker session, audio is being dropped`);
    }
    yield null;
  }

  /** Build query string from current settings and init-only connection config. */
  protected _buildQueryString(): string {
    // A Map keeps insertion order, as the dict it stands in for does.
    const params = new Map<string, string | string[]>();
    const s = this._settings;
    const self = s as unknown as Record<string, unknown>;

    // Declared Deepgram-specific fields from settings
    for (const name of s._deepgramFieldNames()) {
      if (DeepgramSageMakerSTTSettings.LOCAL_FIELDS.has(name)) {
        continue;
      }
      const value = self[name];
      if (!isGiven(value) || value === null || value === undefined) {
        continue;
      }
      params.set(camelToSnake(name), queryValue(value));
    }

    // model and language
    if (isGiven(s.model) && s.model !== null) {
      params.set("model", String(s.model));
    }
    if (isGiven(s.language) && s.language !== null) {
      params.set("language", String(s.language));
    }

    // Init-only connection config
    params.set("encoding", this._encoding);
    params.set("channels", String(this._channels));
    params.set("multichannel", String(this._multichannel));
    params.set("sample_rate", String(this.sampleRate));

    if (this._mipOptOut !== null) {
      params.set("mip_opt_out", String(this._mipOptOut));
    }

    // Any remaining values in extra
    for (const [key, value] of Object.entries(s.extra)) {
      if (value !== null && value !== undefined) {
        params.set(key, queryValue(value));
      }
    }

    // A list becomes one parameter per item (keyterm=a&keyterm=b).
    const pairs: [string, string][] = [];
    for (const [key, value] of params) {
      for (const item of Array.isArray(value) ? value : [value]) {
        pairs.push([key, item]);
      }
    }
    return new URLSearchParams(pairs).toString();
  }

  /**
   * Launch the SageMaker connection in the background.
   *
   * In the event that the BiDi handshake (`startSession`) is slow or fails,
   * it runs in a task rather than being awaited inline.
   */
  protected async _connect(): Promise<void> {
    if (this._connectionTask) {
      return;
    }
    this._connectionTask = this.createTask(() => this._connectHandler());
  }

  /**
   * Connect to the SageMaker endpoint and start the BiDi session.
   *
   * Builds the Deepgram query string from settings, creates the BiDi client,
   * starts the streaming session, and launches background tasks for processing
   * responses and sending KeepAlive messages.
   */
  protected async _connectHandler(): Promise<void> {
    logger.debug("Connecting to Deepgram on SageMaker...");

    const queryString = this._buildQueryString();

    // Create BiDi client
    this._client = new SageMakerBidiClient({
      ...this._bidiClientOptions,
      endpointName: this._endpointName,
      region: this._region,
      modelInvocationPath: "v1/listen",
      modelQueryString: queryString,
    });

    try {
      // Start the session
      await this._client.startSession();

      // Start processing responses in the background
      this._responseTask = this.createTask(() => this._processResponses());

      // Start keepalive task to maintain connection
      this._keepaliveTask = this.createTask(() => this._sendKeepalive());

      logger.debug("Connected to Deepgram on SageMaker");
      this._warnedNoSession = false;
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      // Nothing reconnects after a failed session start, so the service
      // can't transcribe any more of this call.
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, {
        exception: e,
        forceTreatAsPermanent: e instanceof SageMakerBidiSessionError,
      });
      await this._callEventHandler("on_connection_error", errorMessage(e));
    }
  }

  /**
   * Disconnect from the SageMaker endpoint.
   *
   * Sends a CloseStream message to Deepgram, cancels background tasks
   * (KeepAlive and response processing), and closes the BiDi session.
   * Safe to call multiple times.
   */
  protected async _disconnect(): Promise<void> {
    if (this._connectionTask) {
      await this.cancelTask(this._connectionTask);
      this._connectionTask = null;
    }

    if (this._client && this._client.isActive) {
      logger.debug(`${this}: Disconnecting from Deepgram on SageMaker...`);

      // Send CloseStream message to Deepgram
      try {
        await this._client.sendJson({ type: "CloseStream" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Failed to send CloseStream message: ${errorMessage(e)}`);
      }

      // Cancel keepalive task
      if (this._keepaliveTask && !this._keepaliveTask.done()) {
        await this.cancelTask(this._keepaliveTask);
      }

      // Cancel response processing task
      if (this._responseTask && !this._responseTask.done()) {
        await this.cancelTask(this._responseTask);
      }

      // Close the BiDi session
      await this._client.closeSession();

      logger.debug("Disconnected from Deepgram on SageMaker");
      await this._callEventHandler("on_disconnected");
    }
  }

  /**
   * Disconnect and reconnect with the current settings.
   *
   * Waits for the new session to start, so the audio buffered during the
   * reconnect is replayed into it. A session that fails to start is reported
   * by `_connectHandler()`.
   */
  protected override async _doReconnect(): Promise<void> {
    await this._disconnect();
    await this._connect();
    if (this._connectionTask) {
      await wait([this._connectionTask]);
    }
  }

  /**
   * Send periodic KeepAlive messages to maintain the connection.
   *
   * Sends a KeepAlive JSON message to Deepgram every 5 seconds while the
   * connection is active. This prevents the connection from timing out during
   * periods of silence.
   */
  protected override async _sendKeepalive(): Promise<void> {
    while (this._client && this._client.isActive) {
      await sleep(5);
      if (this._client && this._client.isActive) {
        try {
          await this._client.sendJson({ type: "KeepAlive" });
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`Failed to send KeepAlive: ${errorMessage(e)}`);
        }
      }
    }
  }

  /**
   * Process streaming responses from Deepgram on SageMaker.
   *
   * Continuously receives responses from the BiDi stream, decodes the payload,
   * parses JSON responses from Deepgram, and processes transcription results.
   * Runs as a background task until the connection is closed or cancelled.
   */
  protected async _processResponses(): Promise<void> {
    try {
      while (this._client && this._client.isActive) {
        const result = await this._client.receiveResponse();

        if (result === null) {
          break;
        }

        // Check if this is a PayloadPart with bytes
        const part = result.PayloadPart;
        if (part?.Bytes && part.Bytes.length > 0) {
          // A payload that isn't valid UTF-8 throws, as `bytes.decode("utf-8")` does.
          const responseData = new TextDecoder("utf-8", { fatal: true }).decode(part.Bytes);

          let parsed: Dict;
          try {
            // Parse JSON response from Deepgram
            parsed = pyJsonLoads(responseData) as Dict;
          } catch (e) {
            rethrowIfCancelled(e);
            if (e instanceof SyntaxError) {
              logger.warning(`Non-JSON response: ${responseData}`);
              continue;
            }
            throw e;
          }

          // Extract and process transcript if available
          if (parsed !== null && typeof parsed === "object" && "channel" in parsed) {
            await this._handleTranscriptResponse(parsed);
          }
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        logger.debug("Response processor cancelled");
      } else {
        await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
      }
    } finally {
      logger.debug("Response processor stopped");
    }
  }

  /**
   * Handle a transcript response from Deepgram.
   *
   * Extracts the transcript text, determines if it's final or interim, extracts
   * language information, and pushes the appropriate frame (TranscriptionFrame
   * or InterimTranscriptionFrame) downstream.
   *
   * @param parsed The parsed JSON response from Deepgram containing channel,
   *   alternatives, transcript, and metadata.
   */
  protected async _handleTranscriptResponse(parsed: Dict): Promise<void> {
    const alternatives: Dict[] = parsed.channel?.alternatives ?? [];
    if (alternatives.length === 0) {
      return;
    }

    const transcript: string = alternatives[0]?.transcript || "";
    const isFinal = Boolean(parsed.is_final ?? false);

    if (transcript.trim().length === 0) {
      if (isFinal && (parsed.from_finalize ?? false)) {
        // Deepgram's own endpointing already sent the transcript in a
        // regular is_final, before it was asked to finalize, so the
        // confirmation has no text to mark as finalized. Push it on its
        // own: that finalizes those transcripts for the pipeline and
        // reports the STT TTFB.
        this.confirmFinalize();
        await this._pushTranscriptionFinalized();
      }
      return;
    }

    // Extract language if available
    let language: Language | null = null;
    const languages = alternatives[0]?.languages;
    if (Array.isArray(languages) && languages.length > 0) {
      const code = String(languages[0]);
      if (!isLanguage(code)) {
        throw new Error(`'${code}' is not a valid Language`);
      }
      language = code;
    }

    if (isFinal) {
      // Check if this response is from a finalize() call.
      // Only mark as finalized when both we requested it AND Deepgram confirms it.
      const fromFinalize = Boolean(parsed.from_finalize ?? false);
      if (fromFinalize) {
        this.confirmFinalize();
      }
      let words: [string, unknown][] | null = null;
      if (this._settings.diarize) {
        words = ((alternatives[0]?.words as Dict[] | null) || []).map((word) => [
          (word.punctuated_word || word.word || "") as string,
          word.speaker,
        ]);
      }
      const runs = this._diarizedRuns(transcript, words);
      // Report usage before the transcription frame so tracing can
      // attach it to the STT span the frame closes.
      await this.emitSttUsageMetrics();
      await this._pushTranscriptionRuns(runs, { language, result: parsed });
      await this._handleTranscription(transcript, isFinal, language);
    } else {
      // Interim transcription
      await this.pushFrame(
        new InterimTranscriptionFrame({
          text: transcript,
          userId: this._userId,
          timestamp: timeNowIso8601(),
          language,
          result: parsed,
        }),
      );
    }
  }

  /**
   * Handle a transcription result with tracing.
   *
   * This method is decorated with traced STT for observability and tracing
   * integration. The actual transcription processing is handled by the parent
   * class and observers.
   *
   * @param _transcript The transcribed text.
   * @param _isFinal Whether this is a final transcription result.
   * @param _language The detected language of the transcription, if available.
   */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}

  /**
   * Process frames with Deepgram SageMaker-specific handling.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof VADUserStoppedSpeakingFrame) {
      // https://developers.deepgram.com/docs/finalize
      // Mark that we're awaiting a from_finalize response
      this.requestFinalize();
      if (this._client && this._client.isActive) {
        try {
          await this._client.sendJson({ type: "Finalize" });
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`Error sending Finalize message: ${errorMessage(e)}`);
        }
      }
      const directionName = direction === FrameDirection.DOWNSTREAM ? "DOWNSTREAM" : "UPSTREAM";
      logger.trace(
        `Triggered finalize event on: frame.name=${pyRepr(frame.name)}, ` +
          `direction=<FrameDirection.${directionName}: ${direction}>`,
      );
    }
  }
}
