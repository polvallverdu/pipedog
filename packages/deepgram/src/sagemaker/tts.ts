// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/sagemaker/tts.py

/**
 * Deepgram text-to-speech service for AWS SageMaker.
 *
 * This module provides a Pipecat TTS service that connects to Deepgram models
 * deployed on AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for
 * low-latency real-time speech synthesis with support for interruptions and
 * streaming audio output.
 *
 * Porting notes:
 * - The transport is `SageMakerBidiClient` from `@pipedog/aws/sagemaker/bidi_client`, which loads
 *   `@aws-sdk/client-sagemaker-runtime-http2` lazily (Node.js 22+ and Bun; other runtimes pass
 *   their own `client`). Upstream's `ResponseStreamEventPayloadPart(value=...)` is the JS SDK's
 *   `{ PayloadPart: { Bytes, DataType } }`.
 * - The `client`, `awsAccessKeyId`, `awsSecretAccessKey`, `awsSessionToken` and
 *   `credentialsProvider` options are pipedog additions that go to `SageMakerBidiClient`
 *   (upstream reads the AWS environment variables).
 * - Deprecated APIs are not ported: the `voice` constructor option (use
 *   `settings: new DeepgramSageMakerTTSService.Settings({ voice })`).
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
  TTSAudioRawFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings } from "@pipedog/core/services/settings";
import { TTSService, type TTSServiceOptions } from "@pipedog/core/services/tts_service";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";
import { formatDeepgramPronunciation } from "../tts.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's `str(dict)` stand-in for log output: the JSON of the message. */
function dumps(value: unknown): string {
  return JSON.stringify(value);
}

/** Settings for DeepgramSageMakerTTSService. */
export class DeepgramSageMakerTTSSettings extends TTSSettings {}

export interface DeepgramSageMakerTTSServiceOptions
  extends Omit<TTSServiceOptions, "settings">,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /**
   * Name of the SageMaker endpoint with Deepgram TTS model deployed (e.g.,
   * "my-deepgram-tts-endpoint").
   */
  endpointName: string;
  /** AWS region where the endpoint is deployed (e.g., "us-east-2"). */
  region: string;
  /** Audio encoding format. Defaults to "linear16". */
  encoding?: string;
  /** Runtime-updatable settings. */
  settings?: DeepgramSageMakerTTSSettings | null;
}

/**
 * Deepgram text-to-speech service for AWS SageMaker.
 *
 * Provides real-time speech synthesis using Deepgram models deployed on
 * AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for low-latency
 * audio generation with support for interruptions via the Clear message.
 *
 * Requirements:
 *
 * - AWS credentials configured (via environment variables, AWS CLI, or instance metadata)
 * - A deployed SageMaker endpoint with Deepgram TTS model:
 *   https://developers.deepgram.com/docs/deploy-amazon-sagemaker
 *
 * @example
 * const tts = new DeepgramSageMakerTTSService({
 *   endpointName: "my-deepgram-tts-endpoint",
 *   region: "us-east-2",
 *   settings: new DeepgramSageMakerTTSService.Settings({
 *     voice: "aura-2-helena-en",
 *   }),
 * });
 */
export class DeepgramSageMakerTTSService extends TTSService {
  static Settings: typeof DeepgramSageMakerTTSSettings = DeepgramSageMakerTTSSettings;
  declare protected _settings: DeepgramSageMakerTTSSettings;

  static {
    installTracedTts(DeepgramSageMakerTTSService.prototype, "runTts");
  }

  protected _endpointName: string;
  protected _region: string;
  protected _encoding: string;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;

  protected _client: SageMakerBidiClient | null = null;
  protected _responseTask: Task<unknown> | null = null;

  /**
   * Initialize the Deepgram SageMaker TTS service.
   *
   * @param options.endpointName Name of the SageMaker endpoint with Deepgram
   *   TTS model deployed (e.g., "my-deepgram-tts-endpoint").
   * @param options.region AWS region where the endpoint is deployed (e.g.,
   *   "us-east-2").
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   value from StartFrame.
   * @param options.encoding Audio encoding format. Defaults to "linear16".
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent TTSService.
   */
  constructor(options: DeepgramSageMakerTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof DeepgramSageMakerTTSService).Settings({
      model: null,
      voice: "aura-2-helena-en",
      language: null,
    });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    const {
      endpointName,
      region,
      encoding,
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
      pushStartFrame: true,
      pushStopFrames: false,
      pauseFrameProcessing: true,
      appendTrailingSpace: true,
      settings: defaultSettings,
    });

    this._endpointName = endpointName;
    this._region = region;
    this._encoding = encoding ?? "linear16";
    this._bidiClientOptions = {
      client,
      awsAccessKeyId,
      awsSecretAccessKey,
      awsSessionToken,
      credentialsProvider,
    };
  }

  /**
   * Render a pronunciation as a Deepgram inline pronunciation object.
   *
   * See `formatDeepgramPronunciation`.
   *
   * @param word The word being pronounced.
   * @param ipa The pronunciation, in IPA.
   * @returns The inline object, or null when the pronunciation cannot be used.
   */
  static override formatPronunciation(word: string, ipa: string): string | null {
    return formatDeepgramPronunciation(word, ipa);
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Deepgram SageMaker TTS service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Whether this service has a meaningful processing-time metric.
   *
   * False: the SageMaker endpoint is driven over a bidirectional HTTP/2
   * stream, so `runTts` sends the text and returns while audio arrives on the
   * receive task: the same handoff the websocket services make, over a
   * different transport.
   */
  override get supportsProcessingMetrics(): boolean {
    return false;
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

  /** Clean up the Deepgram SageMaker TTS service. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._disconnect();
  }

  /**
   * Stop the Deepgram SageMaker TTS service.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._disconnect();
  }

  /**
   * Cancel the Deepgram SageMaker TTS service.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._disconnect();
  }

  /** Classify SageMaker session failures, which carry no HTTP status attribute. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return classifySagemakerBidiError(exception);
  }

  /**
   * Connect to the SageMaker endpoint and start the BiDi session.
   *
   * Builds the Deepgram TTS query string, creates the BiDi client,
   * starts the streaming session, and launches a background task for processing
   * responses.
   */
  protected async _connect(): Promise<void> {
    logger.debug("Connecting to Deepgram TTS on SageMaker...");

    const queryString = `model=${this._settings.voice}&encoding=${this._encoding}&sample_rate=${this.sampleRate}`;

    this._client = new SageMakerBidiClient({
      ...this._bidiClientOptions,
      endpointName: this._endpointName,
      region: this._region,
      modelInvocationPath: "v1/speak",
      modelQueryString: queryString,
    });

    try {
      await this._client.startSession();

      this._responseTask = this.createTask(() => this._processResponses());

      logger.debug("Connected to Deepgram TTS on SageMaker");
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      // Nothing reconnects after a failed session start, so the service
      // can't do any more work in this session.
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
   * Sends a Close message to Deepgram, cancels the response processing task,
   * and closes the BiDi session. Safe to call multiple times.
   */
  protected async _disconnect(): Promise<void> {
    if (this._client?.isActive) {
      logger.debug(`${this}: Disconnecting from Deepgram TTS on SageMaker...`);

      try {
        await this._client.sendJson({ type: "Close" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`Failed to send Close message: ${errorMessage(e)}`);
      }

      if (this._responseTask && !this._responseTask.done()) {
        await this.cancelTask(this._responseTask);
      }

      await this._client.closeSession();

      logger.debug("Disconnected from Deepgram TTS on SageMaker");
      await this._callEventHandler("on_disconnected");
    }
  }

  /**
   * Apply a settings delta and reconnect if necessary.
   *
   * Since all settings are part of the SageMaker session query string,
   * any setting change requires reconnecting to apply the new values.
   */
  protected override async _updateSettings(delta: TTSSettings): Promise<Record<string, unknown>> {
    const changed = await super._updateSettings(delta);

    if (Object.keys(changed).length === 0) {
      return changed;
    }

    // Deepgram uses voice as the model, so keep them in sync for metrics
    if ("voice" in changed) {
      this._settings.model = this._settings.voice as string | null;
      this._syncModelNameToMetrics();
    }

    // TODO: someday we could reconnect here to apply updated settings.
    // Code might look something like the below:
    // await this._disconnect();
    // await this._connect();

    this._warnUnhandledUpdatedSettings(changed);

    return changed;
  }

  /**
   * Process streaming responses from Deepgram TTS on SageMaker.
   *
   * Continuously receives responses from the BiDi stream. Attempts to decode
   * each payload as UTF-8 JSON for control messages (Flushed, Cleared, Metadata,
   * Warning). If decoding fails, treats the payload as raw audio bytes and pushes
   * a TTSAudioRawFrame downstream.
   */
  protected async _processResponses(): Promise<void> {
    try {
      while (this._client?.isActive) {
        const result = await this._client.receiveResponse();

        if (result === null) {
          break;
        }

        const payload = result.PayloadPart?.Bytes;
        if (payload && payload.length > 0) {
          // Try to decode as JSON control message first
          let parsed: Dict | null = null;
          try {
            const responseData = new TextDecoder("utf-8", { fatal: true }).decode(payload);
            parsed = pyJsonLoads(responseData) as Dict;
          } catch (e) {
            rethrowIfCancelled(e);
            if (!(e instanceof TypeError || e instanceof SyntaxError)) {
              throw e;
            }
            parsed = null;
          }

          if (parsed !== null) {
            const msgType = parsed.type;

            if (msgType === "Metadata") {
              logger.trace(`Received metadata: ${dumps(parsed)}`);
            } else if (msgType === "Flushed") {
              logger.trace(`Received Flushed: ${dumps(parsed)}`);
              const ctxId = this.getActiveAudioContextId();
              await this.appendToAudioContext(ctxId, new TTSStoppedFrame({ contextId: ctxId }));
              await this.removeAudioContext(ctxId);
            } else if (msgType === "Cleared") {
              logger.trace(`Received Cleared: ${dumps(parsed)}`);
            } else if (msgType === "Warning") {
              logger.warning(`${this} warning: ${parsed.description ?? "Unknown warning"}`);
            } else {
              logger.debug(`Received unknown message type: ${dumps(parsed)}`);
            }
          } else {
            // Not JSON: treat as raw audio bytes
            await this.stopTtfbMetrics();
            const contextId = this.getActiveAudioContextId();
            const frame = new TTSAudioRawFrame({
              audio: payload,
              sampleRate: this.sampleRate,
              numChannels: 1,
              contextId,
            });
            await this.appendToAudioContext(contextId, frame);
          }
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        logger.debug("TTS response processor cancelled");
      } else {
        await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
      }
    } finally {
      logger.debug("TTS response processor stopped");
    }
  }

  /**
   * Called when an audio context is cancelled due to an interruption.
   *
   * @param contextId The ID of the audio context that was interrupted, or
   *   `null` if no context was active at the time.
   */
  override async onAudioContextInterrupted(contextId: string): Promise<void> {
    if (this._client?.isActive) {
      try {
        await this._client.sendJson({ type: "Clear" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`${this} error sending Clear message: ${errorMessage(e)}`);
      }
    }
    await super.onAudioContextInterrupted(contextId);
  }

  /**
   * Flush any pending audio synthesis by sending Flush command.
   *
   * This should be called when the LLM finishes a complete response to force
   * generation of audio from Deepgram's internal text buffer.
   */
  override async flushAudio(_contextId: string | null = null): Promise<void> {
    if (this._client?.isActive) {
      try {
        await this._client.sendJson({ type: "Flush" });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`${this} error sending Flush message: ${errorMessage(e)}`);
      }
    }
  }

  /**
   * Generate speech from text using Deepgram TTS on SageMaker.
   *
   * @param text The text to synthesize into speech.
   * @param _contextId The context ID for tracking audio frames.
   * @returns TTSStartedFrame, then null (audio comes asynchronously via the
   *   response processor), or an ErrorFrame on failure.
   */
  override async *runTts(
    text: string,
    _contextId: string,
  ): AsyncGenerator<Frame | null, void, unknown> {
    if (this._client === null) {
      logger.warning(`${this}: client unavailable, skipping TTS`);
      yield new ErrorFrame({ error: "client unavailable" });
      return;
    }
    try {
      await this._client.sendJson({ type: "Speak", text });
      await this.startTtsUsageMetrics(text);
      yield null;
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
    }
  }
}
