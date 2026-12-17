// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/deepgram/flux/sagemaker/stt.py

/**
 * Deepgram Flux speech-to-text service for AWS SageMaker (HTTP/2 BiDi transport).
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

import {
  CancelledError,
  monotonic,
  rethrowIfCancelled,
  type Task,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import {
  classifySagemakerBidiError,
  SageMakerBidiClient,
  type SageMakerBidiClientOptions,
  SageMakerBidiSessionError,
} from "@pipedog/aws/sagemaker/bidi_client";
import { ErrorFrame, type Frame } from "@pipedog/core/frames/frames";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonLoads } from "@pipedog/core/utils/py_json";
import {
  DeepgramFluxSTTBase,
  type DeepgramFluxSTTBaseOptions,
  DeepgramFluxSTTSettings,
  FluxConnectionNotConfirmedError,
} from "../stt_base.ts";

type Dict = Record<string, any>;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Settings for the Deepgram Flux SageMaker STT service.
 *
 * Inherits all fields from `DeepgramFluxSTTSettings`.
 */
export class DeepgramFluxSageMakerSTTSettings extends DeepgramFluxSTTSettings {}

export interface DeepgramFluxSageMakerSTTServiceOptions
  extends Omit<DeepgramFluxSTTBaseOptions, "settings">,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /**
   * Name of the SageMaker endpoint with Deepgram Flux model deployed (e.g.,
   * "my-deepgram-flux-endpoint").
   */
  endpointName: string;
  /** AWS region where the endpoint is deployed (e.g., "us-east-2"). */
  region: string;
  /** Runtime-updatable settings. */
  settings?: DeepgramFluxSageMakerSTTSettings | null;
}

/**
 * Deepgram Flux speech-to-text service for AWS SageMaker.
 *
 * Provides real-time speech recognition using Deepgram Flux models deployed on
 * AWS SageMaker endpoints. Uses HTTP/2 bidirectional streaming for low-latency
 * transcription with advanced turn detection (StartOfTurn, EndOfTurn,
 * EagerEndOfTurn, TurnResumed).
 *
 * Unlike the Nova-based SageMaker STT service, Flux handles turn detection
 * natively, so no external VAD is needed for turn boundaries. The service
 * requests `ExternalUserTurnStrategies` automatically (at start, via the
 * `STTMetadataFrame` it broadcasts); pass your own `userTurnStrategies` only
 * to override that.
 *
 * With `vadForceTurnEndpoint: true` the service requests none, leaving turns
 * to the pipeline's user turn strategies.
 *
 * Requirements:
 *
 * - AWS credentials configured (via environment variables, AWS CLI, or
 *   instance metadata)
 * - A deployed SageMaker endpoint with Deepgram Flux model
 *
 * Event handlers available:
 *
 * - on_connected: Called when the SageMaker session is established
 * - on_disconnected: Called when the session is closed
 * - on_connection_error: Called on connection failure
 * - on_start_of_turn: Deepgram Flux detected start of speech
 * - on_end_of_turn: Deepgram Flux detected end of turn
 * - on_eager_end_of_turn: Deepgram Flux predicted end of turn
 * - on_turn_resumed: User resumed speaking after EagerEndOfTurn
 * - on_update: Interim transcript update during a turn
 *
 * The turn events follow Flux's turns. With `vadForceTurnEndpoint: true`
 * those aren't the pipeline's turns: `on_end_of_turn` fires on every Flux
 * finalization, so possibly several times per user turn.
 *
 * @example
 * const stt = new DeepgramFluxSageMakerSTTService({
 *   endpointName: "my-deepgram-flux-endpoint",
 *   region: "us-east-2",
 *   settings: new DeepgramFluxSageMakerSTTService.Settings({
 *     model: "flux-general-en",
 *     eotThreshold: 0.7,
 *     eagerEotThreshold: 0.5,
 *   }),
 * });
 */
export class DeepgramFluxSageMakerSTTService extends DeepgramFluxSTTBase {
  static override Settings: typeof DeepgramFluxSageMakerSTTSettings =
    DeepgramFluxSageMakerSTTSettings;
  declare protected _settings: DeepgramFluxSageMakerSTTSettings;

  protected _endpointName: string;
  protected _region: string;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;

  protected _client: SageMakerBidiClient | null = null;
  protected _responseTask: Task<unknown> | null = null;
  /**
   * Set while the service is stopping, so the session it closes doesn't end
   * the turn in progress.
   */
  protected _disconnecting = false;

  /**
   * Initialize the Deepgram Flux SageMaker STT service.
   *
   * @param options.endpointName Name of the SageMaker endpoint with Deepgram
   *   Flux model deployed (e.g., "my-deepgram-flux-endpoint").
   * @param options.region AWS region where the endpoint is deployed (e.g.,
   *   "us-east-2").
   * @param options.encoding Audio encoding format. Defaults to "linear16".
   * @param options.sampleRate Audio sample rate in Hz. If null, uses the
   *   pipeline sample rate.
   * @param options.mipOptOut Opt out of Deepgram model improvement program.
   * @param options.tag Tags to label requests for identification during usage
   *   reporting.
   * @param options.shouldInterrupt Whether to interrupt the bot when Flux
   *   detects that the user is speaking. Passed along to the user turn
   *   strategies this service recommends, which own the interruption; a
   *   user-supplied `userTurnStrategies` overrides the recommendation and
   *   this setting with it. Defaults to true. Ignored with
   *   `vadForceTurnEndpoint: true`.
   * @param options.vadForceTurnEndpoint Whether the pipeline's user turn
   *   strategies decide when user turns end, instead of Flux. Each
   *   `VADUserStoppedSpeakingFrame` then asks Flux to finalize the audio sent
   *   so far. Defaults to false.
   * @param options.watchdogMinTimeout Minimum silence duration in seconds
   *   before the watchdog sends silence to prevent dangling turns. Defaults
   *   to 0.5.
   * @param options.enableEagerEndOfTurn Whether to answer Flux's predicted
   *   end of turn ahead of the committed one, so the gap between the two is
   *   spent generating a response rather than waiting. The response is
   *   discarded if the user resumes speaking or the committed transcript
   *   differs from the predicted one. Off by default: it spends an inference
   *   on every prediction, including the ones Flux withdraws. Turning it on
   *   sets `eagerEotThreshold` to 0.5 when the settings leave it unset, since
   *   Flux reports no prediction without it.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent STTService.
   * @throws Error if `enableEagerEndOfTurn` and `vadForceTurnEndpoint` are
   *   both set.
   */
  constructor(options: DeepgramFluxSageMakerSTTServiceOptions) {
    // Initialize default settings
    const defaultSettings = new (new.target as typeof DeepgramFluxSageMakerSTTService).Settings({
      model: "flux-general-en",
      language: null,
      eagerEotThreshold: null,
      eotThreshold: null,
      eotTimeoutMs: null,
      keyterm: [],
      minConfidence: null,
      languageHints: null,
      numerals: null,
      profanityFilter: null,
      redact: null,
      redactUsage: null,
    });

    // Apply settings delta
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      encoding: options.encoding ?? "linear16",
      shouldInterrupt: options.shouldInterrupt ?? true,
      settings: defaultSettings,
      sampleRate: options.sampleRate ?? null,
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

  override async _transportSendAudio(audio: Uint8Array): Promise<void> {
    if (this._client === null) {
      // should never happen — caller should gate on _transportIsActive()
      return;
    }
    await this._client.sendAudioChunk(audio);
  }

  override async _transportSendJson(message: Dict): Promise<void> {
    if (this._client === null) {
      // should never happen — caller should gate on _transportIsActive()
      return;
    }
    await this._client.sendJson(message);
  }

  /** Classify Flux protocol failures, then SageMaker session failures. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return super._classifyError(exception) ?? classifySagemakerBidiError(exception);
  }

  override _transportIsActive(): boolean {
    return this._client !== null && this._client.isActive;
  }

  // ------------------------------------------------------------------
  // Connection management
  // ------------------------------------------------------------------

  /**
   * Connect to the SageMaker endpoint and start the BiDi session.
   *
   * Starts the HTTP/2 session and waits for the Flux `Connected` message
   * before returning, ensuring audio is not sent before the model is ready.
   */
  override async _connect(): Promise<void> {
    logger.debug("Connecting to Deepgram Flux on SageMaker...");

    this._disconnecting = false;
    this._connectionEstablishedEvent.clear();

    this._client = new SageMakerBidiClient({
      ...this._bidiClientOptions,
      endpointName: this._endpointName,
      region: this._region,
      modelInvocationPath: "v2/listen",
      modelQueryString: this._buildQueryString(),
    });

    try {
      // A rejected connection setting raises a generic 424 from
      // startSession; the timeout guards against a session that never opens.
      await this._startSessionWithinTimeout();

      // Start response processor first so we can receive the Connected message
      this._responseTask = this.createTask(() => this._processResponses());

      // Wait for Flux to confirm the connection is ready
      logger.debug("SageMaker session started, waiting for Flux connection confirmation...");
      await this._awaitConnectionEstablished();

      // Note: Flux does not support KeepAlive messages (only CloseStream,
      // ForceEndTurn and Configure are valid). The watchdog task handles
      // keeping the connection alive by sending silence when needed.
      this._watchdogTask = this.createTask(() => this._watchdogTaskHandler());

      logger.debug("Connected to Deepgram Flux on SageMaker");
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
   * Open the SageMaker session, failing if it does not open in time.
   *
   * @throws FluxConnectionNotConfirmedError if the session does not open
   *   within `_CONNECTION_TIMEOUT`.
   */
  protected async _startSessionWithinTimeout(): Promise<void> {
    if (this._client === null) {
      throw new Error("AssertionError: _client must be set");
    }
    const client = this._client;
    const connectionTimeout = this._cls._CONNECTION_TIMEOUT;
    try {
      await waitFor(() => client.startSession(), connectionTimeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        throw new FluxConnectionNotConfirmedError(
          `SageMaker session did not open within ${connectionTimeout}s; ` +
            "the endpoint may not accept the current connection settings (see " +
            `CloudWatch log group /aws/sagemaker/Endpoints/${this._endpointName})`,
        );
      }
      throw e;
    }
  }

  /** Disconnect from the SageMaker endpoint. */
  override async _disconnect(): Promise<void> {
    this._disconnecting = true;
    this._connectionEstablishedEvent.clear();
    // Discard any in-flight/pending Configure — the connection is going
    // away, so it can no longer be acked or sent.
    this._resetConfigureState();

    if (this._client && this._client.isActive) {
      logger.debug(`${this}: Disconnecting from Deepgram Flux on SageMaker...`);

      await this._sendCloseStream();

      if (this._watchdogTask && !this._watchdogTask.done()) {
        await this.cancelTask(this._watchdogTask);
        this._watchdogTask = null;
        this._lastSttTime = null;
      }

      if (this._responseTask && !this._responseTask.done()) {
        await this.cancelTask(this._responseTask);
      }

      await this._client.closeSession();

      logger.debug("Disconnected from Deepgram Flux on SageMaker");
      await this._callEventHandler("on_disconnected");
    }
  }

  // ------------------------------------------------------------------
  // Audio sending and response receiving
  // ------------------------------------------------------------------

  /**
   * Send audio data to Deepgram Flux for transcription.
   *
   * @param audio Raw audio bytes to transcribe.
   * @returns null (transcription results come via BiDi stream callbacks).
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    if (!this._connectionEstablishedEvent.isSet()) {
      return;
    }

    if (this._client && this._client.isActive) {
      try {
        this._lastSttTime = monotonic();
        this._lastAudioChunkDuration = audio.length / (this.sampleRate * 2);
        await this._client.sendAudioChunk(audio);
      } catch (e) {
        rethrowIfCancelled(e);
        yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
      }
    }
    yield null;
  }

  /** Process streaming responses from Deepgram Flux on SageMaker. */
  protected async _processResponses(): Promise<void> {
    try {
      while (this._client && this._client.isActive) {
        const result = await this._client.receiveResponse();

        if (result === null) {
          break;
        }

        const part = result.PayloadPart;
        if (part) {
          if (part.Bytes && part.Bytes.length > 0) {
            // Strict, like Python's `bytes.decode("utf-8")`: invalid UTF-8
            // raises and ends the processor below rather than parsing as JSON.
            const responseData = new TextDecoder("utf-8", { fatal: true }).decode(part.Bytes);

            let parsed: unknown;
            try {
              parsed = pyJsonLoads(responseData);
            } catch (e) {
              rethrowIfCancelled(e);
              logger.warning(`Non-JSON response: ${responseData}`);
              continue;
            }
            await this._handleMessage(parsed);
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
      // A turn lives in one session, so it ends when the session does,
      // unless the service is stopping.
      if (!this._disconnecting) {
        await this._endTurnCutShort();
      }
    }
  }
}
