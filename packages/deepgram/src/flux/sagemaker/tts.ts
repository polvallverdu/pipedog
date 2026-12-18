// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/flux/sagemaker/tts.py

/**
 * Deepgram Flux text-to-speech service for AWS SageMaker (HTTP/2 BiDi transport).
 *
 * Porting notes:
 * - The transport is `SageMakerBidiClient` from `@pipedog/aws/sagemaker/bidi_client`, which loads
 *   `@aws-sdk/client-sagemaker-runtime-http2` lazily (Node.js 22+ and Bun; other runtimes pass
 *   their own `client`). Upstream's `ResponseStreamEventPayloadPart(value=...)` is the JS SDK's
 *   `{ PayloadPart: { Bytes, DataType } }`.
 * - The `client`, `awsAccessKeyId`, `awsSecretAccessKey`, `awsSessionToken` and
 *   `credentialsProvider` options are pipedog additions that go to `SageMakerBidiClient`
 *   (upstream reads the AWS environment variables).
 */

import { CancelledError, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  classifySagemakerBidiError,
  SageMakerBidiClient,
  type SageMakerBidiClientOptions,
} from "@pipedog/aws/sagemaker/bidi_client";
import { TextAggregationMode } from "@pipedog/core/services/tts_service";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import {
  DeepgramFluxTTSBase,
  type DeepgramFluxTTSBaseOptions,
  DeepgramFluxTTSSettings,
} from "../tts_base.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Settings for the Deepgram Flux SageMaker TTS service.
 *
 * Inherits all fields from `DeepgramFluxTTSSettings`.
 */
export class DeepgramFluxSageMakerTTSSettings extends DeepgramFluxTTSSettings {}

export interface DeepgramFluxSageMakerTTSServiceOptions
  extends Omit<DeepgramFluxTTSBaseOptions, "settings">,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /**
   * Name of the SageMaker endpoint with a Deepgram Flux TTS model deployed
   * (e.g., "my-deepgram-flux-tts-endpoint").
   */
  endpointName: string;
  /** AWS region where the endpoint is deployed (e.g., "us-east-2"). */
  region: string;
  /** Runtime-updatable settings. */
  settings?: DeepgramFluxSageMakerTTSSettings | null;
}

/**
 * Deepgram Flux text-to-speech service for AWS SageMaker.
 *
 * Provides real-time speech synthesis using Deepgram Flux voices deployed on
 * AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for
 * low-latency audio generation, with the same Flux turn protocol as the
 * hosted API: a single session keeps acoustic state across turns, and a
 * barge-in cancels the active turn with `Interrupt` rather than
 * reconnecting.
 *
 * Requirements:
 *
 * - AWS credentials configured (via environment variables, AWS CLI, or
 *   instance metadata)
 * - A deployed SageMaker endpoint with a Deepgram Flux TTS model:
 *   https://developers.deepgram.com/docs/deploy-amazon-sagemaker
 * - `@aws-sdk/client-sagemaker-runtime-http2` installed
 *
 * Event handlers:
 *
 * - on_connected: Called when the SageMaker session is established.
 * - on_disconnected: Called when the session is closed.
 * - on_connection_error: Called on connection failure.
 *
 * @example
 * const tts = new DeepgramFluxSageMakerTTSService({
 *   endpointName: "my-deepgram-flux-tts-endpoint",
 *   region: "us-east-2",
 *   settings: new DeepgramFluxSageMakerTTSService.Settings({
 *     voice: "flux-alexis-en",
 *     speed: 1.05,
 *   }),
 * });
 */
export class DeepgramFluxSageMakerTTSService extends DeepgramFluxTTSBase {
  static override Settings: typeof DeepgramFluxSageMakerTTSSettings =
    DeepgramFluxSageMakerTTSSettings;
  declare protected _settings: DeepgramFluxSageMakerTTSSettings;

  protected _endpointName: string;
  protected _region: string;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;

  protected _client: SageMakerBidiClient | null = null;
  protected _responseTask: Task<unknown> | null = null;

  /**
   * Initialize the Deepgram Flux SageMaker TTS service.
   *
   * @param options.endpointName Name of the SageMaker endpoint with a
   *   Deepgram Flux TTS model deployed (e.g.,
   *   "my-deepgram-flux-tts-endpoint").
   * @param options.region AWS region where the endpoint is deployed (e.g.,
   *   "us-east-2").
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline default. Must be one of `SUPPORTED_SAMPLE_RATES`.
   * @param options.mipOptOut Opt out of the Deepgram Model Improvement
   *   Program. See https://dpgr.am/deepgram-mip for pricing impacts before
   *   setting to true.
   * @param options.tag Tags to label requests for identification during
   *   usage reporting.
   * @param options.textAggregationMode How to aggregate incoming text before
   *   synthesis. Defaults to `TextAggregationMode.TOKEN`, streaming LLM
   *   tokens straight to Flux for the lowest latency.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent TTSService.
   */
  constructor(options: DeepgramFluxSageMakerTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof DeepgramFluxSageMakerTTSService).Settings({
      model: null,
      voice: "flux-heather-en",
      language: null,
      speed: null,
      expressivity: null,
      normalizeVolume: null,
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      textAggregationMode: options.textAggregationMode ?? TextAggregationMode.TOKEN,
      settings: defaultSettings,
    });

    this._endpointName = options.endpointName;
    this._region = options.region;
    this._bidiClientOptions = {
      client: options.client,
      awsAccessKeyId: options.awsAccessKeyId,
      awsSecretAccessKey: options.awsSecretAccessKey,
      awsSessionToken: options.awsSessionToken,
      credentialsProvider: options.credentialsProvider,
    };
  }

  // ------------------------------------------------------------------
  // Transport interface implementation
  // ------------------------------------------------------------------

  override async _transportSendJson(message: Dict): Promise<void> {
    if (this._client === null) {
      // should never happen — caller should gate on _transportIsActive()
      return;
    }
    await this._client.sendJson(message);
  }

  /** Classify SageMaker session failures, which carry no HTTP status attribute. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return classifySagemakerBidiError(exception);
  }

  override _transportIsActive(): boolean {
    return this._client !== null && this._client.isActive;
  }

  // ------------------------------------------------------------------
  // Connection management
  // ------------------------------------------------------------------

  /** Connect to the SageMaker endpoint and start the BiDi session. */
  override async _connect(): Promise<void> {
    logger.debug("Connecting to Deepgram Flux TTS on SageMaker...");

    this._validateSampleRate();

    this._client = new SageMakerBidiClient({
      ...this._bidiClientOptions,
      endpointName: this._endpointName,
      region: this._region,
      modelInvocationPath: "v2/speak",
      modelQueryString: this._buildQueryString(),
    });

    try {
      await this._client.startSession();

      this._responseTask = this.createTask(() => this._processResponses());

      logger.debug("Connected to Deepgram Flux TTS on SageMaker");
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
      await this._callEventHandler("on_connection_error", errorMessage(e));
    }
  }

  /** Disconnect from the SageMaker endpoint. */
  override async _disconnect(): Promise<void> {
    if (!this._client) {
      return;
    }

    logger.debug(`${this}: Disconnecting from Deepgram Flux TTS on SageMaker...`);

    await this.stopAllMetrics();

    if (this._responseTask) {
      await this.cancelTask(this._responseTask);
      this._responseTask = null;
    }

    // No `Close` message here: in Flux, `Close` asks the server to drain the
    // active turn, generating all of its remaining audio, which a teardown
    // has no use for. Closing the session ends it outright.
    await this._client.closeSession();
    this._client = null;

    logger.debug("Disconnected from Deepgram Flux TTS on SageMaker");
    await this._callEventHandler("on_disconnected");
  }

  // ------------------------------------------------------------------
  // Response receiving
  // ------------------------------------------------------------------

  /** Process streaming responses from Deepgram Flux TTS on SageMaker. */
  protected async _processResponses(): Promise<void> {
    try {
      while (this._client && this._client.isActive) {
        const result = await this._client.receiveResponse();

        if (result === null) {
          break;
        }

        const part = result.PayloadPart;
        if (part) {
          const payload = part.Bytes;
          if (!payload || payload.length === 0) {
            continue;
          }

          // Endpoints that label their payload parts set a data type; where
          // it is absent, only audio fails to parse as JSON.
          const dataType = part.DataType;
          if (dataType === "BINARY") {
            await this._handleAudio(payload);
            continue;
          }

          let message: unknown;
          try {
            message = pyJsonLoads(new TextDecoder("utf-8", { fatal: true }).decode(payload));
          } catch (e) {
            rethrowIfCancelled(e);
            if (dataType === "UTF8") {
              logger.error(`Invalid JSON message: ${payload}`);
            } else {
              await this._handleAudio(payload);
            }
            continue;
          }

          await this._handleMessage(message as Dict);
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        logger.debug("TTS response processor cancelled");
        throw e;
      }
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
    } finally {
      logger.debug("TTS response processor stopped");
    }
  }
}
