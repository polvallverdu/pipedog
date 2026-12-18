// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/nvidia/sagemaker/stt.py

/**
 * NVIDIA Nemotron ASR STT service backed by an AWS SageMaker bidirectional-stream endpoint.
 *
 * Uses SageMaker's HTTP/2 bidi-stream API to maintain a persistent connection to
 * the wrapper's /invocations-bidirectional-stream endpoint, which proxies to NIM's
 * realtime WebSocket.
 *
 * Audio is streamed as base64-encoded PCM16 chunks via input_audio_buffer.append
 * events. Transcription deltas arrive as InterimTranscriptionFrames and final
 * results as TranscriptionFrames.
 *
 * When the VAD detects the user has stopped speaking, input_audio_buffer.commit
 * is sent to trigger NIM to finalise the current utterance.
 *
 * Porting notes:
 * - The transport is `SageMakerBidiClient` from `@pipedog/aws/sagemaker/bidi_client`.
 *   Upstream's `ResponseStreamEventPayloadPart(value=...)` is the JS SDK's
 *   `{ PayloadPart: { Bytes, DataType } }`.
 * - The `client`, `awsAccessKeyId`, `awsSecretAccessKey`, `awsSessionToken` and
 *   `credentialsProvider` options are pipedog additions that go to `SageMakerBidiClient`.
 * - DIVERGENCE: `receiveResponse()` returning `null` (the stream is closed) ends the
 *   response loop; upstream `continue`s, which would spin on a closed stream.
 */

import { CancelledError, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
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
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import type { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { STTService, type STTServiceOptions } from "@pipedog/core/services/stt_service";
import { isLanguage, type Language } from "@pipedog/core/transcriptions/language";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven } from "@pipedog/core/utils/types";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Settings for NvidiaSageMakerSTTService.
 *
 * - `language`: ISO-639-1 language code passed to NIM (e.g. `en-US`).
 */
export class NvidiaSageMakerSTTSettings extends STTSettings {
  constructor(options: STTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface NvidiaSageMakerSTTServiceOptions
  extends STTServiceOptions,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /** Name of the deployed SageMaker endpoint. */
  endpointName: string;
  /** AWS region where the endpoint lives. Defaults to "us-west-2". */
  region?: string;
  /** Runtime-updatable settings (language, model). */
  settings?: NvidiaSageMakerSTTSettings | null;
}

/**
 * NVIDIA Nemotron ASR STT service using SageMaker bidirectional streaming.
 *
 * Maintains a persistent HTTP/2 bidi-stream session to the SageMaker endpoint
 * for the lifetime of the pipeline. Audio chunks are forwarded as base64-encoded
 * PCM16 via NIM realtime events; transcription results arrive asynchronously and
 * are pushed as InterimTranscriptionFrame and TranscriptionFrame frames.
 *
 * @example
 * const stt = new NvidiaSageMakerSTTService({
 *   endpointName: process.env.SAGEMAKER_ASR_ENDPOINT_NAME ?? "",
 *   region: process.env.AWS_REGION ?? "us-west-2",
 *   settings: new NvidiaSageMakerSTTService.Settings({
 *     language: "en-US",
 *   }),
 * });
 */
export class NvidiaSageMakerSTTService extends STTService {
  static Settings: typeof NvidiaSageMakerSTTSettings = NvidiaSageMakerSTTSettings;
  declare protected _settings: NvidiaSageMakerSTTSettings;

  static {
    installTracedStt(NvidiaSageMakerSTTService.prototype, "_handleTranscription");
  }

  protected _endpointName: string;
  protected _region: string;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;
  protected _client: SageMakerBidiClient | null = null;
  protected _responseTask: Task<unknown> | null = null;
  protected _warnedNoSession = false;

  /**
   * Initialize the SageMaker WebSocket STT service.
   *
   * @param options.endpointName Name of the deployed SageMaker endpoint.
   * @param options.region AWS region where the endpoint lives.
   * @param options.sampleRate Input sample rate in Hz. Defaults to pipeline rate.
   * @param options.settings Runtime-updatable settings (language, model).
   * @param options.ttfsP99Latency Expected p99 time-to-first-segment latency in seconds.
   *   Other options are passed to STTService.
   */
  constructor(options: NvidiaSageMakerSTTServiceOptions) {
    const defaultSettings = new (new.target as typeof NvidiaSageMakerSTTService).Settings({
      model: "cache-aware-parakeet-rnnt-en-US-asr-streaming-sortformer",
      language: "en-US",
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      settings: defaultSettings,
      ttfsP99Latency: options.ttfsP99Latency === undefined ? 1.5 : options.ttfsP99Latency,
    });

    this._endpointName = options.endpointName;
    this._region = options.region ?? "us-west-2";
    this._bidiClientOptions = {
      client: options.client,
      awsAccessKeyId: options.awsAccessKeyId,
      awsSecretAccessKey: options.awsSecretAccessKey,
      awsSessionToken: options.awsSessionToken,
      credentialsProvider: options.credentialsProvider,
    };
  }

  /** Classify SageMaker session failures, which carry no HTTP status attribute. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return classifySagemakerBidiError(exception);
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as this service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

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
   * Stop the STT service and disconnect from the SageMaker endpoint.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._disconnect();
  }

  /**
   * Cancel the STT service and disconnect from the SageMaker endpoint.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._disconnect();
  }

  /** Release resources at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._disconnect();
  }

  // ── Audio input ───────────────────────────────────────────────────────────

  /**
   * Send an audio chunk to NIM; transcription results arrive asynchronously.
   *
   * Each chunk is appended and immediately committed, matching the NVIDIA
   * reference client pattern for continuous streaming transcription.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (this._client?.isActive) {
      try {
        await this._client.sendJson({
          type: "input_audio_buffer.append",
          audio: bytesToBase64(audio),
        });
        await this._client.sendJson({ type: "input_audio_buffer.commit" });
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

  // ── VAD integration ───────────────────────────────────────────────────────

  /**
   * Log the VAD speech boundaries this service sees.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof VADUserStartedSpeakingFrame) {
      logger.debug(`${this}: VAD user started speaking`);
    }
    if (frame instanceof VADUserStoppedSpeakingFrame) {
      logger.debug(`${this}: VAD user stopped speaking`);
    }
  }

  // ── Connection management ─────────────────────────────────────────────────

  protected async _openClientSession(): Promise<void> {
    this._client = new SageMakerBidiClient({
      ...this._bidiClientOptions,
      endpointName: this._endpointName,
      region: this._region,
      modelQueryString: null,
      modelInvocationPath: null,
    });
    await this._client.startSession();
    await this._sendSessionConfig();
  }

  protected async _closeClientSession(): Promise<void> {
    if (this._client?.isActive) {
      try {
        await this._client.sendJson({ type: "session.end" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: error sending session.end: ${errorMessage(e)}`);
      }
      await this._client.closeSession();
    }
    this._client = null;
  }

  protected async _connect(): Promise<void> {
    logger.debug(`${this}: connecting to SageMaker bidi-stream endpoint '${this._endpointName}'`);
    try {
      await this._openClientSession();
      this._responseTask = this.createTask(() => this._processResponses());
      logger.debug(`${this}: connected`);
      this._warnedNoSession = false;
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._client = null;
      // Only an error from NIM triggers a reconnect, and none can arrive
      // without a session, so the service can't transcribe any more of
      // this call.
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, {
        exception: e,
        forceTreatAsPermanent: e instanceof SageMakerBidiSessionError,
      });
      await this._callEventHandler("on_connection_error", `${errorMessage(e)}`);
    }
  }

  protected async _disconnect(): Promise<void> {
    if (this._responseTask && !this._responseTask.done()) {
      await this.cancelTask(this._responseTask);
      this._responseTask = null;
    }
    await this._closeClientSession();
    await this._callEventHandler("on_disconnected");
  }

  protected override async _doReconnect(): Promise<void> {
    await this._closeClientSession();
    await this._openClientSession();
  }

  /**
   * Send transcription_session.update to configure audio format and params.
   *
   * `input_audio_transcription.model` carries `Settings.model`, which NIM matches
   * against its served model names (what `--list-models` returns, not the container
   * name). The default, `cache-aware-parakeet-rnnt-en-US-asr-streaming-sortformer`, is
   * the served name of the `nemotron-asr-streaming` container.
   */
  protected async _sendSessionConfig(): Promise<void> {
    logger.debug(
      `${this}: sending session config,` +
        ` sample_rate=${this.sampleRate} language=${this._settings.language}`,
    );
    if (this._client === null) {
      throw new Error("AssertionError: _client must be set");
    }
    await this._client.sendJson({
      type: "transcription_session.update",
      session: {
        input_audio_format: "pcm16",
        input_audio_params: {
          sample_rate_hz: this.sampleRate,
          num_channels: 1,
        },
        input_audio_transcription: {
          language: this._settings.language,
          model: this._settings.model,
        },
        recognition_config: {
          enable_automatic_punctuation: true,
        },
      },
    });
  }

  // ── Response processing ───────────────────────────────────────────────────

  /** Receive NIM JSON events and push transcription frames. */
  protected async _processResponses(): Promise<void> {
    try {
      while (this._client?.isActive) {
        const result = await this._client.receiveResponse();

        if (result === null) {
          break;
        }

        const payload = result.PayloadPart?.Bytes;
        if (!payload || payload.length === 0) {
          continue;
        }

        let msg: Dict;
        try {
          msg = pyJsonLoads(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Dict;
        } catch (e) {
          rethrowIfCancelled(e);
          continue;
        }

        const eventType = msg.type ?? "";

        if (
          eventType !== "conversation.item.input_audio_transcription.delta" &&
          eventType !== "input_audio_buffer.committed"
        ) {
          logger.debug(`${this}: received event: ${eventType}`);
        }

        const _lang = assertGiven(this._settings.language) as string | null;
        if (_lang !== null && !isLanguage(_lang)) {
          throw new Error(`${JSON.stringify(_lang)} is not a valid Language`);
        }
        const language: Language | null = _lang;

        if (eventType === "conversation.item.input_audio_transcription.delta") {
          const delta = msg.delta ?? "";
          if (delta) {
            logger.debug(`${this}: received transcription delta: ${delta}`);
            await this.pushFrame(
              new InterimTranscriptionFrame({
                text: delta,
                userId: this._userId,
                timestamp: timeNowIso8601(),
                language,
                result: msg,
              }),
            );
          }
        } else if (eventType === "conversation.item.input_audio_transcription.completed") {
          const transcript: string = msg.transcript ?? "";
          if (transcript.trim()) {
            logger.debug(`${this}: received final transcription: ${transcript}`);
            // Report usage before the transcription frame so
            // tracing can attach it to the STT span the frame
            // closes.
            await this.emitSttUsageMetrics();
            await this.pushFrame(
              new TranscriptionFrame({
                text: transcript,
                userId: this._userId,
                timestamp: timeNowIso8601(),
                language,
                result: msg,
                finalized: true,
              }),
            );
            await this._handleTranscription(transcript, true);
          }
        } else if (
          eventType === "conversation.item.input_audio_transcription.failed" ||
          eventType === "error"
        ) {
          await this.pushError(`NIM ASR error: ${pyJsonDumps(msg)}`);
          // In case of error we need to reconnect, otherwise we are not going to receive from the STT service anymore
          await this._requestReconnect();
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        logger.debug(`${this}: response processor cancelled`);
      } else {
        await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
      }
    } finally {
      logger.debug(`${this}: response processor stopped`);
    }
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | null = null,
  ): Promise<void> {}
}
