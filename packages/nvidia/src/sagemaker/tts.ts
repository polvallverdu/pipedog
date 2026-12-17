// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/nvidia/sagemaker/tts.py

/**
 * NVIDIA Magpie TTS service backed by an AWS SageMaker endpoint.
 *
 * Porting notes:
 * - `NvidiaSageMakerTTSService` uses `SageMakerBidiClient` from
 *   `@pipedog/aws/sagemaker/bidi_client`. Upstream's `ResponseStreamEventPayloadPart(value=...)`
 *   is the JS SDK's `{ PayloadPart: { Bytes, DataType } }`.
 * - `NvidiaSageMakerHTTPTTSService` calls the SageMaker Runtime `InvokeEndpoint` REST API
 *   directly (SigV4-signed through `AWSSession` from `@pipedog/aws/aws_session`) instead of
 *   going through aiobotocore, so it runs wherever `fetch` does. The streamed response body is
 *   re-chunked to `chunkSize` bytes, as aiobotocore's `iter_chunks()` does.
 * - The AWS options (`awsAccessKeyId`, `awsSecretAccessKey`, `awsSessionToken`,
 *   `credentialsProvider`, `fetch`, `endpointUrl`, and `client` for the bidi service) are
 *   pipedog additions; upstream reads the AWS environment variables.
 */

import {
  abortable,
  currentSignal,
  Event,
  rethrowIfCancelled,
  type Task,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import { type AWSClientOptions, AWSSession, awsEndpoint } from "@pipedog/aws/aws_session";
import {
  classifySagemakerBidiError,
  SageMakerBidiClient,
  type SageMakerBidiClientOptions,
} from "@pipedog/aws/sagemaker/bidi_client";
import {
  type CancelFrame,
  type EndFrame,
  ErrorFrame,
  type Frame,
  type InterruptionFrame,
  TTSAudioRawFrame,
} from "@pipedog/core/frames/frames";
import type { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { TTSSettings, type TTSSettingsOptions } from "@pipedog/core/services/settings";
import {
  InterruptibleTTSService,
  TTSService,
  type TTSServiceOptions,
  type WebsocketTTSServiceOptions,
} from "@pipedog/core/services/tts_service";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import type { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { isAlnum } from "@pipedog/core/utils/text/alnum_utils";
import { installTracedTts } from "@pipedog/core/utils/tracing/service_decorators";

type Dict = Record<string, any>;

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
 * Settings for NVIDIA SageMaker TTS services.
 *
 * - `voice`: NIM voice name (e.g. `Magpie-Multilingual.EN-US.Aria`).
 * - `language`: BCP-47 language code passed to NIM (e.g. `en-US`).
 */
export class NvidiaSageMakerTTSSettings extends TTSSettings {
  constructor(options: TTSSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface NvidiaSageMakerHTTPTTSServiceOptions
  extends TTSServiceOptions,
    Pick<AWSClientOptions, "credentialsProvider" | "fetch" | "endpointUrl"> {
  /** Name of the deployed SageMaker endpoint. */
  endpointName: string;
  /** AWS region where the endpoint lives. Defaults to "us-west-2". */
  region?: string;
  /** Runtime-updatable settings (voice, language). */
  settings?: NvidiaSageMakerTTSSettings | null;
  /** AWS access key ID (defaults to `AWS_ACCESS_KEY_ID`). */
  awsAccessKeyId?: string | null;
  /** AWS secret access key (defaults to `AWS_SECRET_ACCESS_KEY`). */
  awsSecretAccessKey?: string | null;
  /** AWS session token (defaults to `AWS_SESSION_TOKEN`). */
  awsSessionToken?: string | null;
}

/**
 * NVIDIA Magpie TTS service that calls a SageMaker HTTP endpoint.
 *
 * Sends each text segment to the wrapper's `POST /invocations` endpoint
 * as a JSON body and streams the raw PCM audio response back to bot
 * as TTSAudioRawFrame frames.
 *
 * @example
 * const tts = new NvidiaSageMakerHTTPTTSService({
 *   endpointName: process.env.SAGEMAKER_MAGPIE_ENDPOINT_NAME ?? "",
 *   region: process.env.AWS_REGION ?? "us-west-2",
 *   settings: new NvidiaSageMakerHTTPTTSService.Settings({
 *     voice: "Magpie-Multilingual.EN-US.Aria",
 *     language: "en-US",
 *   }),
 * });
 */
export class NvidiaSageMakerHTTPTTSService extends TTSService {
  static Settings: typeof NvidiaSageMakerTTSSettings = NvidiaSageMakerTTSSettings;
  declare protected _settings: NvidiaSageMakerTTSSettings;

  static {
    installTracedTts(NvidiaSageMakerHTTPTTSService.prototype, "runTts");
  }

  protected _endpointName: string;
  protected _region: string;
  protected _awsOptions: Pick<
    NvidiaSageMakerHTTPTTSServiceOptions,
    | "awsAccessKeyId"
    | "awsSecretAccessKey"
    | "awsSessionToken"
    | "credentialsProvider"
    | "fetch"
    | "endpointUrl"
  >;
  protected _client: AWSSession | null = null;

  /**
   * Initialize the SageMaker HTTP TTS service.
   *
   * @param options.endpointName Name of the deployed SageMaker endpoint.
   * @param options.region AWS region where the endpoint lives.
   * @param options.sampleRate Output sample rate in Hz. Defaults to bot's pipeline rate.
   * @param options.settings Runtime-updatable settings (voice, language).
   *   Other options are passed to TTSService.
   */
  constructor(options: NvidiaSageMakerHTTPTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof NvidiaSageMakerHTTPTTSService).Settings({
      model: "magpie",
      voice: "Magpie-Multilingual.EN-US.Aria",
      language: "en-US",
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

    this._endpointName = options.endpointName;
    this._region = options.region ?? "us-west-2";
    this._awsOptions = {
      awsAccessKeyId: options.awsAccessKeyId,
      awsSecretAccessKey: options.awsSecretAccessKey,
      awsSessionToken: options.awsSessionToken,
      credentialsProvider: options.credentialsProvider,
      fetch: options.fetch,
      endpointUrl: options.endpointUrl,
    };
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
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    this._client = AWSSession.fromOptions({ ...this._awsOptions, region: this._region });
    logger.debug(`${this}: connected to SageMaker endpoint '${this._endpointName}'`);
  }

  /** Release the SageMaker client at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._closeClient();
  }

  protected async _closeClient(): Promise<void> {
    // There is no connection to close: the session only signs requests.
    this._client = null;
  }

  /**
   * Stop the TTS service and close the SageMaker client.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._closeClient();
  }

  /**
   * Cancel the TTS service and close the SageMaker client.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._closeClient();
  }

  // ── Synthesis ─────────────────────────────────────────────────────────────

  /**
   * Synthesize text via SageMaker and yield a single PCM audio frame.
   *
   * @param text The text to synthesize.
   * @param contextId Pipecat audio context identifier.
   * @returns TTSAudioRawFrame chunks of signed 16-bit mono PCM.
   */
  override async *runTts(text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    text = text.trim();
    if (!text || !hasAlnumChar(text)) {
      return;
    }

    try {
      if (this._client === null) {
        throw new Error("AssertionError: _client must be set");
      }
      const body = pyJsonDumps({
        text,
        voice_name: this._settings.voice,
        language_code: this._settings.language,
        sample_rate_hz: this.sampleRate,
      });

      const response = await this._client.requestOk({
        service: "sagemaker",
        url: `${awsEndpoint("runtime.sagemaker", this._region, this._awsOptions.endpointUrl)}/endpoints/${encodeURIComponent(this._endpointName)}/invocations`,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/octet-stream" },
        body,
        signal: currentSignal(),
      });

      if (response.body === null) {
        yield new ErrorFrame({ error: "SageMaker TTS returned no audio stream" });
        return;
      }

      let firstChunk = true;
      for await (const chunk of this._iterChunks(response.body, this.chunkSize)) {
        if (chunk.length > 0) {
          if (firstChunk) {
            await this.stopTtfbMetrics();
            firstChunk = false;
          }
          yield new TTSAudioRawFrame({
            audio: chunk,
            sampleRate: this.sampleRate,
            numChannels: 1,
            contextId,
          });
        }
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this}: SageMaker TTS error: ${errorMessage(e)}`);
      yield new ErrorFrame({ error: `SageMaker TTS error: ${errorMessage(e)}` });
    }

    await this.startTtsUsageMetrics(text);
  }

  /** Re-chunk a response body to `chunkSize` bytes (the last chunk may be shorter). */
  protected async *_iterChunks(
    body: ReadableStream<Uint8Array>,
    chunkSize: number,
  ): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    let pending = new Uint8Array(0);
    try {
      while (true) {
        const { done, value } = await abortable(reader.read());
        if (done) {
          break;
        }
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending);
        merged.set(value, pending.length);
        pending = merged;
        while (pending.length >= chunkSize) {
          yield pending.slice(0, chunkSize);
          pending = pending.slice(chunkSize);
        }
      }
      if (pending.length > 0) {
        yield pending;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}

export interface NvidiaSageMakerTTSServiceOptions
  extends WebsocketTTSServiceOptions,
    Pick<
      SageMakerBidiClientOptions,
      "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
    > {
  /** Name of the deployed SageMaker endpoint. */
  endpointName: string;
  /** AWS region where the endpoint lives. Defaults to "us-west-2". */
  region?: string;
  /** Runtime-updatable settings (voice, language). */
  settings?: NvidiaSageMakerTTSSettings | null;
}

/**
 * NVIDIA Magpie TTS service using SageMaker bidirectional streaming.
 *
 * Maintains a persistent HTTP/2 bidi-stream session to the SageMaker endpoint
 * for the lifetime of the pipeline. Each text segment is sent as NIM realtime
 * events; audio chunks arrive asynchronously and are pushed as
 * TTSAudioRawFrame frames.
 *
 * @example
 * const tts = new NvidiaSageMakerTTSService({
 *   endpointName: process.env.SAGEMAKER_MAGPIE_ENDPOINT_NAME ?? "",
 *   region: process.env.AWS_REGION ?? "us-west-2",
 *   settings: new NvidiaSageMakerTTSService.Settings({
 *     voice: "Magpie-Multilingual.EN-US.Aria",
 *     language: "en-US",
 *   }),
 * });
 */
export class NvidiaSageMakerTTSService extends InterruptibleTTSService {
  static Settings: typeof NvidiaSageMakerTTSSettings = NvidiaSageMakerTTSSettings;
  declare protected _settings: NvidiaSageMakerTTSSettings;

  static {
    installTracedTts(NvidiaSageMakerTTSService.prototype, "runTts");
  }

  /** Classify SageMaker session failures, which carry no HTTP status attribute. */
  protected override _classifyError(exception: unknown): ErrorCategory | null {
    return classifySagemakerBidiError(exception);
  }

  protected _endpointName: string;
  protected _region: string;
  protected _bidiClientOptions: Pick<
    SageMakerBidiClientOptions,
    "client" | "awsAccessKeyId" | "awsSecretAccessKey" | "awsSessionToken" | "credentialsProvider"
  >;
  protected _client: SageMakerBidiClient | null = null;
  protected _receiveTask: Task<unknown> | null = null;
  protected _speechCompletedEvent = new Event();
  protected _audioBuffer: Uint8Array = new Uint8Array(0);
  protected _playbackStarted = false;

  /**
   * Initialize the SageMaker WebSocket TTS service.
   *
   * @param options.endpointName Name of the deployed SageMaker endpoint.
   * @param options.region AWS region where the endpoint lives.
   * @param options.sampleRate Output sample rate in Hz. Defaults to pipeline rate.
   * @param options.settings Runtime-updatable settings (voice, language).
   *   Other options are passed to InterruptibleTTSService.
   */
  constructor(options: NvidiaSageMakerTTSServiceOptions) {
    const defaultSettings = new (new.target as typeof NvidiaSageMakerTTSService).Settings({
      model: "magpie",
      voice: "Magpie-Multilingual.EN-US.Aria",
      language: "en-US",
    });

    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      sampleRate: options.sampleRate ?? null,
      pushStartFrame: true,
      pushStopFrames: true,
      pauseFrameProcessing: true,
      appendTrailingSpace: true,
      settings: defaultSettings,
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

  // Teardown is handled by the base WebsocketTTSService, whose stop/cancel/
  // cleanup all route through this._disconnect() (which cancels the receive
  // task and closes the bidi-stream session).

  // ── Connection management (WebsocketService abstract interface) ────────────

  override async _connect(): Promise<void> {
    await super._connect();
    await this._connectWebsocket();
    if (this._client?.isActive && !this._receiveTask) {
      this._receiveTask = this.createTask(() =>
        this._receiveTaskHandler((error, options) => this._reportError(error, options)),
      );
    }
  }

  override async _disconnect(): Promise<void> {
    await super._disconnect();
    if (this._receiveTask) {
      await this.cancelTask(this._receiveTask);
      this._receiveTask = null;
    }
    await this._disconnectWebsocket();
  }

  override async _connectWebsocket(): Promise<void> {
    if (this._client?.isActive) {
      return;
    }

    logger.debug(`${this}: connecting to SageMaker bidi-stream endpoint '${this._endpointName}'`);
    try {
      this._client = new SageMakerBidiClient({
        ...this._bidiClientOptions,
        endpointName: this._endpointName,
        region: this._region,
        modelQueryString: null,
        modelInvocationPath: null,
      });
      await this._client.startSession();
      await this._sendSessionConfig();
      logger.debug(`${this}: connected`);
      await this._callEventHandler("on_connected");
    } catch (e) {
      rethrowIfCancelled(e);
      this._client = null;
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
      await this._callEventHandler("on_connection_error", `${errorMessage(e)}`);
    }
  }

  override async _disconnectWebsocket(): Promise<void> {
    try {
      if (this._client?.isActive) {
        logger.debug(`${this}: disconnecting`);
        try {
          await this._client.sendJson({ type: "session.end" });
        } catch (e) {
          rethrowIfCancelled(e);
          logger.warning(`${this}: error sending session.end: ${errorMessage(e)}`);
        }
        await this._client.closeSession();
        logger.debug(`${this}: disconnected`);
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`${this}: error during disconnect: ${errorMessage(e)}`);
    } finally {
      this._client = null;
      await this._callEventHandler("on_disconnected");
    }
  }

  override async _verifyConnection(): Promise<boolean> {
    const active = Boolean(this._client?.isActive);
    logger.info(`${this}: verifying if websocket connection is active ${active}`);
    return active;
  }

  protected _resetAudioBuffer(): void {
    this._audioBuffer = new Uint8Array(0);
    this._playbackStarted = false;
  }

  protected override async _handleInterruption(
    frame: InterruptionFrame,
    direction: FrameDirection,
  ): Promise<void> {
    this._resetAudioBuffer();
    if ((this._botSpeaking || this._ttsStarted) && this._client) {
      logger.debug(
        `${this}: interruption detected, sending input_text.done and waiting for speech.completed`,
      );
      this._disconnecting = true;
      this._speechCompletedEvent.clear();
      try {
        await this._client.sendJson({ type: "input_text.done" });
        await waitFor(() => this._speechCompletedEvent.wait(), 5.0);
      } catch (e) {
        if (e instanceof TimeoutError) {
          logger.warning(`${this}: timed out waiting for conversation.item.speech.completed`);
        } else {
          throw e;
        }
      }
    }
    await super._handleInterruption(frame, direction);
  }

  /**
   * Buffer audio and emit frames using a jitter-buffer approach.
   *
   * Holds back audio until chunkSize bytes have been accumulated (to avoid
   * glitches at the start of playback), then emits each subsequent chunk
   * immediately as it arrives.
   */
  protected async _handleAudioChunk(
    audio: Uint8Array,
    contextId: string | null = null,
  ): Promise<void> {
    const merged = new Uint8Array(this._audioBuffer.length + audio.length);
    merged.set(this._audioBuffer);
    merged.set(audio, this._audioBuffer.length);
    this._audioBuffer = merged;

    if (!this._playbackStarted) {
      if (this._audioBuffer.length < this.chunkSize) {
        return;
      }
      this._playbackStarted = true;
    }

    const frame = new TTSAudioRawFrame({
      audio: this._audioBuffer,
      sampleRate: this.sampleRate,
      numChannels: 1,
      contextId,
    });
    await this.appendToAudioContext(contextId, frame);
    this._audioBuffer = new Uint8Array(0);
  }

  /** Receive NIM JSON events and push audio frames. */
  override async _receiveMessages(): Promise<void> {
    while (this._client?.isActive && !this._disconnecting) {
      const result = await this._client.receiveResponse();

      if (this._disconnecting) {
        this._speechCompletedEvent.set();
      }

      if (result === null) {
        break;
      }

      const payload = result.PayloadPart?.Bytes;
      if (!payload || payload.length === 0) {
        continue;
      }

      const contextId = this.getActiveAudioContextId();

      let msg: Dict;
      try {
        msg = pyJsonLoads(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Dict;
      } catch (e) {
        rethrowIfCancelled(e);
        // Unexpected binary frame: treat as raw PCM
        await this._handleAudioChunk(payload, contextId);
        continue;
      }

      const eventType = msg.type ?? "";

      if (eventType !== "conversation.item.speech.data") {
        logger.debug(`${this}: received event: ${eventType}`);
      }

      if (eventType === "conversation.item.speech.data") {
        const chunkB64: string = msg.audio ?? "";
        if (chunkB64) {
          await this.stopTtfbMetrics();
          await this._handleAudioChunk(base64ToBytes(chunkB64), contextId);
        }
      } else if (eventType === "error") {
        await this.pushError(
          `NIM error: ${Object.hasOwn(msg, "message") ? msg.message : pyJsonDumps(msg)}`,
        );
        // In case of error we need to reconnect, otherwise we are not going to receive audio from the TTS service anymore
        break;
      } else if (eventType === "conversation.item.speech.completed") {
        // Need to reconnect to reset the synthesis state and be able to synthesize new text
        break;
      }

      // synthesize_session.updated, input_text.committed, etc. are ignored.
    }
  }

  /** Send synthesize_session.update to configure voice and audio params. */
  protected async _sendSessionConfig(): Promise<void> {
    logger.debug(`${this}: sending session config, sample_rate=${this.sampleRate}`);
    if (this._client === null) {
      throw new Error("AssertionError: _client must be set");
    }
    await this._client.sendJson({
      type: "synthesize_session.update",
      session: {
        input_text_synthesis: {
          voice_name: this._settings.voice,
          language_code: this._settings.language,
        },
        output_audio_params: {
          sample_rate_hz: this.sampleRate,
        },
      },
    });
  }

  // ── Synthesis ─────────────────────────────────────────────────────────────

  /** Send text to NIM; audio arrives asynchronously via _receiveMessages. */
  override async *runTts(text: string, _contextId: string): AsyncGenerator<Frame | null, void> {
    text = text.trim();
    if (!text || !hasAlnumChar(text)) {
      return;
    }

    try {
      if (!this._client?.isActive) {
        await this._connect();

        if (!this._client?.isActive) {
          yield new ErrorFrame({ error: `${this} is not connected` });
          return;
        }
      }

      await this._client.sendJson({ type: "input_text.append", text });
      await this._client.sendJson({ type: "input_text.commit" });
      await this.startTtsUsageMetrics(text);
      yield null;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this}: TTS error: ${errorMessage(e)}`);
      yield new ErrorFrame({ error: `NvidiaSageMakerTTSService error: ${errorMessage(e)}` });
    }
  }
}
