// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/lemonslice/transport.py

/**
 * LemonSlice transport for Pipecat.
 *
 * This module adds LemonSlice avatars to Daily rooms, enabling
 * real-time voice conversations with synchronized avatars.
 *
 * Porting notes: upstream takes an `aiohttp.ClientSession`; here `session` is
 * a `fetch` function. An agent image is PNG-encoded bytes. Unknown keyword
 * arguments of `LemonSliceNewSessionRequest` (pydantic `extra="allow"`) go in
 * its `extra` option.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  BotStartedSpeakingFrame,
  BotStoppedSpeakingFrame,
  type CancelFrame,
  ClientConnectedFrame,
  type EndFrame,
  type Frame,
  InputAudioRawFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  type StartFrame,
} from "@pipedog/core/frames/frames";
import { BotCapabilities } from "@pipedog/core/pipeline/capabilities";
import {
  FrameDirection,
  type FrameProcessor,
  type FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { BaseTransport, type TransportParams } from "@pipedog/core/transports/base_transport";
import { logger } from "@pipedog/core/utils/logger";
import { acquires, releases } from "@pipedog/core/utils/shared";
import type { AudioData, VideoFrame } from "@pipedog/transport-daily/daily";
import {
  DailyCallbacks,
  DailyParams,
  type DailyParamsOptions,
  DailyTransportClient,
} from "@pipedog/transport-daily/transport";
import { type FetchSession, LemonSliceApi } from "./api.ts";

/** The options of `LemonSliceNewSessionRequest`. */
export interface LemonSliceNewSessionRequestOptions {
  /**
   * URL to an agent image. Provide exactly one of `agentImageUrl`, `agentId`,
   * or `agentImage`.
   */
  agentImageUrl?: string | null;
  /** ID of a LemonSlice agent. Provide exactly one of the three agent sources. */
  agentId?: string | null;
  /** PNG-encoded image uploaded as the agent image. Provide exactly one of the three agent sources. */
  agentImage?: Uint8Array | null;
  /**
   * A high-level system prompt that subtly influences the avatar's movements,
   * expressions, and emotional demeanor.
   */
  agentPrompt?: string | null;
  /** Idle timeout in seconds. */
  idleTimeout?: number | null;
  /**
   * Sample rate the avatar captures your audio at and plays it back at.
   * One of 16000, 22050, 24000, 44100 or 48000.
   */
  audioSampleRate?: number;
  /** The LemonSlice model to run the avatar on. Uses the default model when unset. */
  model?: string | null;
  /** Daily room URL to use for the session. */
  dailyRoomUrl?: string | null;
  /** Daily token for authenticating with the room. */
  dailyToken?: string | null;
  /** Additional connection properties to pass to the session. */
  lemonsliceProperties?: Record<string, unknown> | null;
  /** Override the LemonSlice API URL. */
  apiUrl?: string | null;
  /** Extra properties sent along with the session request (pydantic's `model_extra`). */
  extra?: Record<string, unknown>;
}

/**
 * Request model for creating a new LemonSlice session.
 *
 * See `LemonSliceNewSessionRequestOptions` for the meaning of each field.
 */
export class LemonSliceNewSessionRequest {
  agentImageUrl: string | null;
  agentId: string | null;
  agentImage: Uint8Array | null;
  agentPrompt: string | null;
  idleTimeout: number | null;
  audioSampleRate: number;
  model: string | null;
  dailyRoomUrl: string | null;
  dailyToken: string | null;
  lemonsliceProperties: Record<string, unknown> | null;
  apiUrl: string | null;
  extra: Record<string, unknown>;

  constructor(options: LemonSliceNewSessionRequestOptions = {}) {
    this.agentImageUrl = options.agentImageUrl ?? null;
    this.agentId = options.agentId ?? null;
    this.agentImage = options.agentImage ?? null;
    this.agentPrompt = options.agentPrompt ?? null;
    this.idleTimeout = options.idleTimeout ?? null;
    this.audioSampleRate = options.audioSampleRate ?? 24000;
    this.model = options.model ?? null;
    this.dailyRoomUrl = options.dailyRoomUrl ?? null;
    this.dailyToken = options.dailyToken ?? null;
    this.lemonsliceProperties = options.lemonsliceProperties ?? null;
    this.apiUrl = options.apiUrl ?? null;
    this.extra = options.extra ?? {};
    this.validateAgentSource();
  }

  /** Ensure exactly one agent source is provided. */
  validateAgentSource(): this {
    const given = [this.agentId, this.agentImageUrl, this.agentImage].filter((s) => s !== null);
    if (given.length === 0) {
      throw new Error("Provide exactly one of agent_id, agent_image_url, or agent_image");
    }
    if (given.length > 1) {
      throw new Error(
        "Provide exactly one of agent_id, agent_image_url, or agent_image, not multiple",
      );
    }
    return this;
  }
}

/** The options of `LemonSliceCallbacks`. */
export interface LemonSliceCallbacksOptions {
  /** Called when a participant joins the conversation. */
  onParticipantJoined: (participant: Record<string, any>) => Promise<void>;
  /** Called when a participant leaves the conversation. */
  onParticipantLeft: (participant: Record<string, any>, reason: string) => Promise<void>;
}

/** Callback handlers for LemonSlice events. */
export class LemonSliceCallbacks {
  onParticipantJoined: (participant: Record<string, any>) => Promise<void>;
  onParticipantLeft: (participant: Record<string, any>, reason: string) => Promise<void>;

  constructor(options: LemonSliceCallbacksOptions) {
    this.onParticipantJoined = options.onParticipantJoined;
    this.onParticipantLeft = options.onParticipantLeft;
  }
}

/**
 * Configuration parameters for the LemonSlice transport.
 *
 * - `audioInEnabled`: Whether to enable audio input from participants (default true).
 * - `audioOutEnabled`: Whether to enable audio output to participants (default true).
 * - `microphoneOutEnabled`: Whether to enable microphone output track (default false).
 */
export class LemonSliceParams extends DailyParams {
  constructor(options: DailyParamsOptions = {}) {
    super({
      ...options,
      audioInEnabled: options.audioInEnabled ?? true,
      audioOutEnabled: options.audioOutEnabled ?? true,
      microphoneOutEnabled: options.microphoneOutEnabled ?? false,
    });
  }
}

/** The options of `LemonSliceTransportClient`. */
export interface LemonSliceTransportClientOptions {
  /** The name of the Pipecat bot instance. */
  botName: string;
  /** Optional parameters for LemonSlice operation. */
  params?: LemonSliceParams | null;
  /** Callback handlers for LemonSlice-related events. */
  callbacks: LemonSliceCallbacks;
  /** API key for authenticating with LemonSlice API. */
  apiKey: string;
  /** Session creation parameters. */
  sessionRequest?: LemonSliceNewSessionRequest | null;
  /** The function used to make async HTTP requests (global `fetch` by default). */
  session?: FetchSession;
}

/**
 * Transport client that integrates Pipecat with the LemonSlice platform.
 *
 * A transport client that integrates a Pipecat Bot with the LemonSlice platform by managing
 * conversation sessions using the LemonSlice API.
 *
 * This client uses `LemonSliceApi` to interact with the LemonSlice backend. LemonSlice either provides
 * a room URL where the avatar is already present, or adds the LemonSlice avatar to a Daily room
 * the user supplies.
 */
export class LemonSliceTransportClient {
  #botName: string;
  #api: LemonSliceApi;
  #sessionRequest: LemonSliceNewSessionRequest;
  #sessionId: string | null = null;
  #controlUrl: string | null = null;
  #dailyTransportClient: DailyTransportClient | null = null;
  #callbacks: LemonSliceCallbacks;
  #params: LemonSliceParams;

  /**
   * Initialize the LemonSlice transport client.
   *
   * @param options The client options.
   */
  constructor(options: LemonSliceTransportClientOptions) {
    const params = options.params ?? new LemonSliceParams();
    this.#botName = options.botName;
    this.#api = new LemonSliceApi(options.apiKey, options.session);
    if (!options.sessionRequest) {
      throw new Error(
        "session_request is required; provide exactly one of agent_id, " +
          "agent_image_url, or agent_image",
      );
    }
    this.#sessionRequest = options.sessionRequest;
    this.#callbacks = options.callbacks;
    this.#params = params;
  }

  /** Initialize the conversation and return the room URL. */
  async #initialize(): Promise<string> {
    const req = this.#sessionRequest;
    const connectionProperties = { ...(req.lemonsliceProperties ?? {}) };
    const extraProperties = req.extra;
    const response = await this.#api.createSession({
      agentImageUrl: req.agentImageUrl,
      agentId: req.agentId,
      agentImage: req.agentImage,
      agentPrompt: req.agentPrompt,
      idleTimeout: req.idleTimeout,
      audioSampleRate: req.audioSampleRate,
      model: req.model,
      dailyRoomUrl: req.dailyRoomUrl,
      dailyToken: req.dailyToken,
      connectionProperties:
        Object.keys(connectionProperties).length > 0 ? connectionProperties : null,
      extraProperties: Object.keys(extraProperties).length > 0 ? extraProperties : null,
      apiUrl: req.apiUrl,
    });
    this.#sessionId = response.session_id;
    this.#controlUrl = response.control_url;
    return response.room_url;
  }

  /**
   * Setup the client and initialize the conversation.
   *
   * @param setup The frame processor setup configuration.
   */
  async setup(setup: FrameProcessorSetup): Promise<void> {
    try {
      const roomUrl = await this.#initialize();
      const h =
        (name: string) =>
        (...args: any[]) =>
          this._onHandleCallback(name, ...args);
      const dailyCallbacks = new DailyCallbacks({
        onActiveSpeakerChanged: h("on_active_speaker_changed"),
        onJoined: (data: any) => this._onJoined(data),
        onLeft: () => this._onLeft(),
        onBeforeLeave: h("on_before_leave"),
        onError: h("on_error"),
        onAppMessage: h("on_app_message"),
        onCallStateUpdated: h("on_call_state_updated"),
        onClientConnected: h("on_client_connected"),
        onClientDisconnected: h("on_client_disconnected"),
        onDialinConnected: h("on_dialin_connected"),
        onDialinReady: h("on_dialin_ready"),
        onDialinStopped: h("on_dialin_stopped"),
        onDialinError: h("on_dialin_error"),
        onDialinWarning: h("on_dialin_warning"),
        onDialoutAnswered: h("on_dialout_answered"),
        onDialoutConnected: h("on_dialout_connected"),
        onDialoutStopped: h("on_dialout_stopped"),
        onDialoutError: h("on_dialout_error"),
        onDialoutWarning: h("on_dialout_warning"),
        onDtmfEvent: h("on_dtmf_event"),
        onNetworkConnectionStatusUpdated: h("on_network_connection_status_updated"),
        onParticipantJoined: this.#callbacks.onParticipantJoined,
        onParticipantLeft: this.#callbacks.onParticipantLeft,
        onParticipantUpdated: h("on_participant_updated"),
        onTranscriptionMessage: h("on_transcription_message"),
        onRecordingStarted: h("on_recording_started"),
        onRecordingStopped: h("on_recording_stopped"),
        onRecordingError: h("on_recording_error"),
        onTranscriptionStopped: h("on_transcription_stopped"),
        onTranscriptionError: h("on_transcription_error"),
      });
      this.#dailyTransportClient = new DailyTransportClient({
        roomUrl,
        token: null,
        botName: this.#botName,
        params: this.#params,
        callbacks: dailyCallbacks,
        transportName: "LemonSlicePipecat",
      });
      await this.#dailyTransportClient.setup(setup);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Failed to setup LemonSliceTransportClient: ${e}`);
      await this.#endSession();
      throw e;
    }
  }

  /** Cleanup client resources. */
  async cleanup(): Promise<void> {
    try {
      if (this.#dailyTransportClient) {
        await this.#dailyTransportClient.cleanup();
      }
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Exception during cleanup: ${e}`);
    }
    await this.#endSession();
  }

  /**
   * End the LemonSlice session.
   *
   * Idempotent: safe to call from stop(), cleanup(), and the setup error path.
   */
  async #endSession(): Promise<void> {
    if (this.#sessionId && this.#controlUrl) {
      await this.#api.endSession(this.#sessionId, this.#controlUrl);
    }
    this.#sessionId = null;
    this.#controlUrl = null;
  }

  /** Handle joined event. */
  protected async _onJoined(_data: unknown): Promise<void> {
    logger.debug("LemonSliceTransportClient joined!");
  }

  /** Handle left event. */
  protected async _onLeft(): Promise<void> {
    logger.debug("LemonSliceTransportClient left!");
  }

  /** Handle generic callback events. */
  protected async _onHandleCallback(eventName: string, ...args: unknown[]): Promise<void> {
    logger.trace(`[Callback] ${eventName} called with args=${args}`);
  }

  /**
   * Get the name of the LemonSlice participant.
   *
   * @returns The name of the LemonSlice participant.
   */
  async getBotName(): Promise<string> {
    return "LemonSlice";
  }

  /**
   * Start the client and join the room.
   *
   * @param frame The start frame containing initialization parameters.
   */
  async start(_frame: StartFrame): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.join();
  }

  /**
   * Stop the client and end the conversation.
   *
   * Runs once the last of the transports sharing this client has stopped,
   * so the session outlives the audio the output transport is flushing.
   */
  async stop(): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.leave();
    try {
      await this.#endSession();
    } catch (e) {
      rethrowIfCancelled(e);
      // Raising would keep the output transport from passing the EndFrame
      // on. cleanup() tries again.
      logger.error(`Failed to end LemonSlice session: ${e}`);
    }
  }

  static {
    LemonSliceTransportClient.prototype.setup = acquires("client")(
      LemonSliceTransportClient.prototype.setup,
    ) as (setup: FrameProcessorSetup) => Promise<void>;
    LemonSliceTransportClient.prototype.cleanup = releases("client")(
      LemonSliceTransportClient.prototype.cleanup,
    ) as () => Promise<void>;
    LemonSliceTransportClient.prototype.start = acquires("session")(
      LemonSliceTransportClient.prototype.start,
    ) as (frame: StartFrame) => Promise<void>;
    LemonSliceTransportClient.prototype.stop = releases("session")(
      LemonSliceTransportClient.prototype.stop,
    ) as () => Promise<void>;
  }

  /**
   * Capture video from a participant.
   *
   * @param participantId ID of the participant to capture video from.
   * @param callback Callback function to handle video frames.
   * @param framerate Desired framerate for video capture.
   * @param videoSource Video source to capture from.
   * @param colorFormat Color format for video frames.
   */
  async captureParticipantVideo(
    participantId: string,
    callback: (participantId: string, frame: VideoFrame, videoSource: string) => Promise<void>,
    framerate = 30,
    videoSource = "camera",
    colorFormat = "RGB",
  ): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.captureParticipantVideo(
      participantId,
      callback,
      framerate,
      videoSource,
      colorFormat,
    );
  }

  /**
   * Capture audio from a participant.
   *
   * @param participantId ID of the participant to capture audio from.
   * @param callback Callback function to handle audio data.
   * @param audioSource Audio source to capture from.
   * @param sampleRate Desired sample rate for audio capture.
   * @param callbackIntervalMs Interval between audio callbacks in milliseconds.
   */
  async captureParticipantAudio(
    participantId: string,
    callback: (participantId: string, audio: AudioData, audioSource: string) => Promise<void>,
    audioSource = "microphone",
    sampleRate = 16000,
    callbackIntervalMs = 20,
  ): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.captureParticipantAudio(
      participantId,
      callback,
      audioSource,
      sampleRate,
      callbackIntervalMs,
    );
  }

  /**
   * Send a message to participants.
   *
   * @param frame The message frame to send.
   */
  async sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    if (this.#dailyTransportClient === null) return;

    await this.#dailyTransportClient.sendMessage(frame);
  }

  /**
   * Get the output sample rate.
   *
   * @returns The output sample rate in Hz.
   */
  get outSampleRate(): number {
    if (!this.#dailyTransportClient) {
      // No client until setup() runs; 0 is what Daily reports before starting.
      return 0;
    }

    return this.#dailyTransportClient.outSampleRate;
  }

  /**
   * Get the input sample rate.
   *
   * @returns The input sample rate in Hz.
   */
  get inSampleRate(): number {
    if (!this.#dailyTransportClient) {
      // No client until setup() runs; 0 is what Daily reports before starting.
      return 0;
    }

    return this.#dailyTransportClient.inSampleRate;
  }

  /** Send an interrupt message to the LemonSlice session. */
  async sendInterruptMessage(): Promise<void> {
    logger.debug("Sending interrupt message");
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        event: "interrupt",
        session_id: this.#sessionId,
      },
    });
    await this.sendMessage(transportFrame);
  }

  /** Send a response_started message to the LemonSlice session. */
  async sendResponseStartedMessage(): Promise<void> {
    logger.trace("Sending response_started message");
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        event: "response_started",
        session_id: this.#sessionId,
      },
    });
    await this.sendMessage(transportFrame);
  }

  /** Send a response_finished message to the LemonSlice session. */
  async sendResponseFinishedMessage(): Promise<void> {
    logger.trace("Sending response_finished message");
    const transportFrame = new OutputTransportMessageUrgentFrame({
      message: {
        event: "response_finished",
        session_id: this.#sessionId,
      },
    });
    await this.sendMessage(transportFrame);
  }

  /**
   * Update subscription settings for participants.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   */
  async updateSubscriptions(
    options: {
      participantSettings?: Record<string, any> | null;
      profileSettings?: Record<string, any> | null;
    } = {},
  ): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.updateSubscriptions({
      participantSettings: options.participantSettings ?? null,
      profileSettings: options.profileSettings ?? null,
    });
  }

  /**
   * Write an audio frame to the transport.
   *
   * @param frame The audio frame to write.
   * @returns True if the audio frame was written successfully, False otherwise.
   */
  async writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    if (!this.#dailyTransportClient) return false;

    return await this.#dailyTransportClient.writeAudioFrame(frame);
  }

  /**
   * Register an audio destination for output.
   *
   * @param destination The destination identifier to register.
   */
  async registerAudioDestination(destination: string): Promise<void> {
    if (!this.#dailyTransportClient) return;

    await this.#dailyTransportClient.registerAudioDestination(destination);
  }
}

/**
 * Input transport for receiving audio and events from LemonSlice.
 *
 * Handles incoming audio streams from participants and manages audio capture
 * from the Daily room connected to LemonSlice.
 */
export class LemonSliceInputTransport extends BaseInputTransport {
  protected _client: LemonSliceTransportClient;

  /**
   * Initialize the LemonSlice input transport.
   *
   * @param client The LemonSlice transport client instance.
   * @param params Transport configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    client: LemonSliceTransportClient,
    params: TransportParams,
    options: ConstructorParameters<typeof BaseInputTransport>[1] = {},
  ) {
    super(params, options);
    this._client = client;
    this._params = params;
  }

  /**
   * Setup the input transport.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._client.setup(setup);
  }

  /** Cleanup input transport resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Start the input transport.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    await this._client.start(frame);
    await this.setTransportReady(frame);
  }

  /**
   * Stop the input transport.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the input transport.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._client.stop();
  }

  /**
   * Start capturing audio from a participant.
   *
   * @param participant The participant to capture audio from.
   */
  async startCapturingAudio(participant: Record<string, any>): Promise<void> {
    if (this._params.audioInEnabled) {
      logger.debug(
        `LemonSliceTransportClient start capturing audio for participant ${participant.id}`,
      );
      await this._client.captureParticipantAudio(
        participant.id,
        (participantId: string, audio: AudioData, audioSource: string) =>
          this._onParticipantAudioData(participantId, audio, audioSource),
        undefined,
        this._client.inSampleRate,
      );
    }
  }

  /**
   * Handle received participant audio data.
   *
   * @param participantId ID of the participant who sent the audio.
   * @param audio The audio data from the participant.
   * @param audioSource The source of the audio (e.g., microphone).
   */
  protected async _onParticipantAudioData(
    _participantId: string,
    audio: AudioData,
    audioSource: string,
  ): Promise<void> {
    const frame = new InputAudioRawFrame({
      audio: audio.audioFrames,
      sampleRate: audio.sampleRate,
      numChannels: audio.numChannels,
    });
    frame.transportSource = audioSource;
    await this.pushAudioFrame(frame);
  }
}

/**
 * Output transport for sending audio and events to LemonSlice.
 *
 * Handles outgoing audio streams to participants and manages the custom
 * audio track expected by the LemonSlice platform.
 */
export class LemonSliceOutputTransport extends BaseOutputTransport {
  protected _client: LemonSliceTransportClient;

  // This is the custom track destination expected by LemonSlice
  protected _transportDestination: string | null = "stream";

  /**
   * Initialize the LemonSlice output transport.
   *
   * @param client The LemonSlice transport client instance.
   * @param params Transport configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    client: LemonSliceTransportClient,
    params: TransportParams,
    options: ConstructorParameters<typeof BaseOutputTransport>[1] = {},
  ) {
    super(params, options);
    this._client = client;
    this._params = params;
  }

  /**
   * The media this transport sends to the user.
   *
   * The LemonSlice avatar publishes its video to the room itself, so the user
   * receives bot video even though this transport sends none.
   *
   * @returns The `audioOut` capability, with `videoOut` set.
   */
  override get capabilities(): BotCapabilities {
    return super.capabilities.override(new BotCapabilities({ videoOut: true }));
  }

  /**
   * Setup the output transport.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._client.setup(setup);
  }

  /** Cleanup output transport resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Start the output transport.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    await this._client.start(frame);

    if (this._transportDestination) {
      await this._client.registerAudioDestination(this._transportDestination);
    }

    await this.setTransportReady(frame);
  }

  /**
   * Stop the output transport.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the output transport.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._client.stop();
  }

  /**
   * Send a message to participants.
   *
   * @param frame The message frame to send.
   */
  protected async _sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    logger.trace(`LemonSliceTransport sending message ${frame}`);
    await this._client.sendMessage(frame);
  }

  /**
   * Push a frame to the next processor in the pipeline.
   *
   * @param frame The frame to push.
   * @param direction The direction to push the frame.
   */
  override async pushFrame(
    frame: Frame,
    direction: FrameDirection = FrameDirection.DOWNSTREAM,
  ): Promise<void> {
    // The BotStartedSpeakingFrame and BotStoppedSpeakingFrame are created inside BaseOutputTransport
    // This is a workaround, so we can more reliably be aware when the bot has started or stopped speaking
    if (direction === FrameDirection.DOWNSTREAM) {
      if (frame instanceof BotStartedSpeakingFrame) {
        await this._handleResponseStarted();
      }
      if (frame instanceof BotStoppedSpeakingFrame) {
        await this._handleResponseFinished();
      }
    }
    await super.pushFrame(frame, direction);
  }

  /**
   * Process frames and handle interruptions.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof InterruptionFrame) {
      await this._handleInterruptions();
    }
  }

  /** Handle interruption events by sending interrupt message. */
  protected async _handleInterruptions(): Promise<void> {
    await this._client.sendInterruptMessage();
  }

  /** Handle bot started speaking events by sending response_started message. */
  protected async _handleResponseStarted(): Promise<void> {
    await this._client.sendResponseStartedMessage();
  }

  /** Handle tts response stopped events by sending response_finished message. */
  protected async _handleResponseFinished(): Promise<void> {
    await this._client.sendResponseFinishedMessage();
  }

  /**
   * Write audio frames and transport messages to LemonSlice.
   *
   * @param frame The frame to write.
   * @returns Whether the transport took the frame.
   */
  override async writeFrame(frame: Frame): Promise<boolean> {
    let written = false;
    if (frame instanceof OutputAudioRawFrame) {
      written = await this._writeAudioFrame(frame);
    } else if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      await this._sendMessage(frame);
      written = true;
    }
    return written;
  }

  /**
   * Write an audio frame to the LemonSlice transport.
   *
   * @param frame The audio frame to write.
   * @returns True if the audio frame was written successfully, False otherwise.
   */
  protected async _writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    // This is the custom track destination expected by LemonSlice
    frame.transportDestination = this._transportDestination;
    return await this._client.writeAudioFrame(frame);
  }

  /**
   * Register an audio destination.
   *
   * @param destination The destination identifier to register.
   */
  override async registerAudioDestination(destination: string): Promise<void> {
    await this._client.registerAudioDestination(destination);
  }
}

/** The options of `LemonSliceTransport`. */
export interface LemonSliceTransportOptions {
  /** The name of the Pipecat bot. */
  botName: string;
  /** The function used to make async HTTP requests (global `fetch` by default). */
  session?: FetchSession;
  /** LemonSlice API key for authentication. */
  apiKey: string;
  /**
   * Session creation parameters. Exactly one of agentId, agentImageUrl, or
   * agentImage must be provided.
   */
  sessionRequest?: LemonSliceNewSessionRequest | null;
  /** Optional LemonSlice-specific configuration parameters. */
  params?: LemonSliceParams | null;
  /** Optional name for the input transport. */
  inputName?: string | null;
  /** Optional name for the output transport. */
  outputName?: string | null;
}

/**
 * Transport implementation to add a LemonSlice avatar to Daily calls.
 *
 * When used, the Pipecat bot joins the same virtual room as the LemonSlice Avatar and the user.
 * This is achieved by using `LemonSliceTransportClient`, which initiates the conversation via
 * `LemonSliceApi` and obtains a room URL that all participants connect to.
 *
 * Event handlers available:
 *
 * - on_client_connected(transport, participant): Participant connected to the session
 * - on_client_disconnected(transport, participant): Participant disconnected from the session
 * - on_avatar_connected(transport, participant): LemonSlice avatar connected to the session
 * - on_avatar_disconnected(transport, participant, reason): LemonSlice avatar disconnected from the session
 *
 * @example
 * transport.eventHandler("on_client_connected")(async (transport, participant) => {
 *   // ...
 * });
 */
export class LemonSliceTransport extends BaseTransport {
  protected _params: LemonSliceParams;
  protected _client: LemonSliceTransportClient;
  protected _input: LemonSliceInputTransport | null = null;
  protected _output: LemonSliceOutputTransport | null = null;
  protected _lemonsliceParticipantId: string | null = null;

  /**
   * Initialize the LemonSlice transport.
   *
   * @param options The transport options.
   */
  constructor(options: LemonSliceTransportOptions) {
    const params = options.params ?? new LemonSliceParams();
    super({ inputName: options.inputName, outputName: options.outputName });
    this._params = params;

    const callbacks = new LemonSliceCallbacks({
      onParticipantJoined: (participant) => this._onParticipantJoined(participant),
      onParticipantLeft: (participant, reason) => this._onParticipantLeft(participant, reason),
    });
    this._client = new LemonSliceTransportClient({
      botName: options.botName,
      callbacks,
      apiKey: options.apiKey,
      sessionRequest: options.sessionRequest,
      session: options.session,
      params,
    });

    // Register supported handlers. The user will only be able to register
    // these handlers.
    this._registerEventHandler("on_client_connected");
    this._registerEventHandler("on_client_disconnected");
    this._registerEventHandler("on_avatar_connected");
    this._registerEventHandler("on_avatar_disconnected");
  }

  /** Handle participant left events. */
  protected async _onParticipantLeft(participant: Record<string, any>, reason: string) {
    const lsBotName = await this._client.getBotName();
    if ((participant.info?.userName ?? "") === lsBotName) {
      await this._onAvatarDisconnected(participant, reason);
    } else {
      await this._onClientDisconnected(participant);
    }
  }

  /** Handle participant joined events. */
  protected async _onParticipantJoined(participant: Record<string, any>) {
    const lsBotName = await this._client.getBotName();

    // Ignore the LemonSlice bot's microphone
    if ((participant.info?.userName ?? "") === lsBotName) {
      this._lemonsliceParticipantId = participant.id;
      await this._onAvatarConnected(participant);
    } else {
      await this._onClientConnected(participant);
      if (this._lemonsliceParticipantId) {
        logger.debug(`Ignoring ${this._lemonsliceParticipantId}'s microphone`);
        await this.updateSubscriptions({
          participantSettings: {
            [this._lemonsliceParticipantId]: {
              media: { microphone: "unsubscribed" },
            },
          },
        });
      }
      if (this._input) {
        await this._input.startCapturingAudio(participant);
      }
    }
  }

  /**
   * Update subscription settings for participants.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   */
  async updateSubscriptions(
    options: {
      participantSettings?: Record<string, any> | null;
      profileSettings?: Record<string, any> | null;
    } = {},
  ): Promise<void> {
    await this._client.updateSubscriptions({
      participantSettings: options.participantSettings,
      profileSettings: options.profileSettings,
    });
  }

  /**
   * Get the input transport for receiving media and events.
   *
   * @returns The LemonSlice input transport instance.
   */
  input(): FrameProcessor {
    if (!this._input) {
      this._input = new LemonSliceInputTransport(this._client, this._params);
    }
    return this._input;
  }

  /**
   * Get the output transport for sending media and events.
   *
   * @returns The LemonSlice output transport instance.
   */
  output(): FrameProcessor {
    if (!this._output) {
      this._output = new LemonSliceOutputTransport(this._client, this._params);
    }
    return this._output;
  }

  /** Handle avatar connected events. */
  protected async _onAvatarConnected(participant: unknown): Promise<void> {
    await this._callEventHandler("on_avatar_connected", participant);
  }

  /** Handle avatar disconnected events. */
  protected async _onAvatarDisconnected(participant: unknown, reason: string): Promise<void> {
    await this._callEventHandler("on_avatar_disconnected", participant, reason);
  }

  /** Handle client connected events. */
  protected async _onClientConnected(participant: unknown): Promise<void> {
    await this._callEventHandler("on_client_connected", participant);
    if (this._input) {
      await this._input.pushFrame(new ClientConnectedFrame());
    }
  }

  /** Handle client disconnected events. */
  protected async _onClientDisconnected(participant: unknown): Promise<void> {
    await this._callEventHandler("on_client_disconnected", participant);
  }
}
