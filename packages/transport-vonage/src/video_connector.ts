// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/vonage/video_connector.py

/** Vonage Video Connector transport. */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  type CancelFrame,
  ClientConnectedFrame,
  type EndFrame,
  type Frame,
  type InputAudioRawFrame,
  type InterimTranscriptionFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputImageRawFrame,
  type StartFrame,
  type TranscriptionFrame,
  type UserAudioRawFrame,
  type UserImageRawFrame,
} from "@pipedog/core/frames/frames";
import type {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { BaseTransport } from "@pipedog/core/transports/base_transport";
import { logger } from "@pipedog/core/utils/logger";
import {
  _excStr,
  type Session,
  type Stream,
  type Subscriber,
  type SubscribeSettings,
  VonageClient,
  VonageClientListener,
  type VonageVideoConnectorTransportParams,
} from "./client.ts";

// Re-export these types from this module, as upstream does, so they can be
// imported from the main transport module.
export {
  AudioInFrameSource,
  SubscribeSettings,
  VonageException,
  VonageVideoConnectorTransportParams,
} from "./client.ts";

/**
 * Input transport for Vonage, handling audio input from the Vonage session.
 *
 * Receives audio from a Vonage Video session and pushes it as input frames.
 */
export class VonageVideoConnectorInputTransport extends BaseInputTransport {
  declare protected _params: VonageVideoConnectorTransportParams;
  protected _client: VonageClient;
  protected _listenerId = -1;
  protected _connected = false;

  /**
   * Initialize the Vonage input transport.
   *
   * @param client The VonageClient instance to use.
   * @param params Transport parameters for input configuration.
   */
  constructor(client: VonageClient, params: VonageVideoConnectorTransportParams) {
    super(params);
    this._client = client;
  }

  /**
   * Set up the processor with required components.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);

    if (
      this._params.audioInEnabled ||
      this._params.videoInEnabled ||
      this._params.captionsInEnabled
    ) {
      this._listenerId = this._client.addListener(
        new VonageClientListener({
          onAudioIn: (session, audio) => this._audioInCb(session, audio),
          onAudioInPerSubscriber: (subscriber, audio) =>
            this._audioInPerSubscriberCb(subscriber, audio),
          onVideoIn: (subscriber, video) => this._videoInCb(subscriber, video),
          onCaptionTextIn: (subscriber, caption) => this._captionInCb(subscriber, caption),
          onError: (session, description, code) => this._onErrorCb(session, description, code),
        }),
      );

      try {
        await this._client.connect();
        this._connected = true;
      } catch (exc) {
        rethrowIfCancelled(exc);
        logger.error(`Error connecting to Vonage session: ${_excStr(exc)}`);
        await this.pushError("Vonage video connector connection error", {
          forceTreatAsPermanent: true,
        });
      }
    }
  }

  /** Cleanup input transport. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Start the Vonage input transport.
   *
   * @param frame The StartFrame to initiate the transport.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    await this.setTransportReady(frame);
  }

  /**
   * Stop the Vonage input transport.
   *
   * @param frame The EndFrame to stop the transport.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._stopClient();
  }

  /**
   * Cancel the Vonage input transport.
   *
   * @param frame The CancelFrame to cancel the transport.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._stopClient();
  }

  /**
   * Push a transcription frame downstream if captions input is enabled.
   *
   * @param frame The input transcription frame to process.
   */
  async pushCaptionFrame(frame: TranscriptionFrame | InterimTranscriptionFrame): Promise<void> {
    if (this._params.captionsInEnabled && !this._paused) {
      await this.pushFrame(frame);
    }
  }

  protected async _audioInCb(_session: Session, audio: InputAudioRawFrame): Promise<void> {
    if (this._connected && this._params.audioInEnabled) {
      await this.pushAudioFrame(audio);
    }
  }

  protected async _audioInPerSubscriberCb(
    _subscriber: Subscriber,
    audio: UserAudioRawFrame,
  ): Promise<void> {
    if (this._connected && this._params.audioInEnabled) {
      await this.pushAudioFrame(audio);
    }
  }

  protected async _videoInCb(_subscriber: Subscriber, video: UserImageRawFrame): Promise<void> {
    if (this._connected && this._params.videoInEnabled) {
      await this.pushVideoFrame(video);
    }
  }

  protected async _captionInCb(
    _subscriber: Subscriber,
    caption: TranscriptionFrame | InterimTranscriptionFrame,
  ): Promise<void> {
    if (this._connected && this._params.captionsInEnabled) {
      await this.pushCaptionFrame(caption);
    }
  }

  protected async _onErrorCb(session: Session, description: string, code: number): Promise<void> {
    logger.error(
      `Vonage input transport error session=${session.id} code=${code} description=${description}`,
    );
    if (this._connected) {
      await this.pushError("Vonage video connector error", { forceTreatAsPermanent: true });
    }
  }

  protected async _stopClient(): Promise<void> {
    if (this._connected) {
      this._client.removeListener(this._listenerId);
      this._connected = false;
      try {
        await this._client.disconnect();
      } catch (e) {
        rethrowIfCancelled(e);
      }
    }
  }

  /**
   * Subscribe to a participant's stream.
   *
   * @param streamId The ID of the participant to subscribe to.
   * @param params Subscription parameters for the subscription.
   */
  async subscribeToStream(streamId: string, params: SubscribeSettings): Promise<void> {
    await this._client.subscribeToStream(streamId, params);
  }
}

/**
 * Output transport for Vonage, handling audio output to the Vonage session.
 *
 * Sends audio frames to a Vonage Video session as output.
 */
export class VonageVideoConnectorOutputTransport extends BaseOutputTransport {
  declare protected _params: VonageVideoConnectorTransportParams;
  protected _client: VonageClient;
  protected _connected = false;
  protected _listenerId = -1;

  /**
   * Initialize the Vonage output transport.
   *
   * @param client The VonageClient instance to use.
   * @param params Transport parameters for output configuration.
   */
  constructor(client: VonageClient, params: VonageVideoConnectorTransportParams) {
    super(params);
    this._client = client;
  }

  /**
   * Set up the processor with required components.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);

    if (this._params.audioOutEnabled || this._params.videoOutEnabled) {
      this._listenerId = this._client.addListener(
        new VonageClientListener({
          onError: (session, description, code) => this._onErrorCb(session, description, code),
        }),
      );

      try {
        await this._client.connect();
        this._connected = true;
      } catch (exc) {
        rethrowIfCancelled(exc);
        logger.error(`Error connecting to Vonage session: ${_excStr(exc)}`);
        await this.pushError("Vonage video connector connection error", {
          forceTreatAsPermanent: true,
        });
      }
    }
  }

  /** Cleanup output transport. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Start the Vonage output transport.
   *
   * @param frame The StartFrame to initiate the transport.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    await this.setTransportReady(frame);
  }

  /**
   * Stop the Vonage output transport.
   *
   * @param frame The EndFrame to stop the transport.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._stopClient();
  }

  /**
   * Cancel the Vonage output transport.
   *
   * @param frame The CancelFrame to cancel the transport.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._stopClient();
  }

  /**
   * Process a frame for the Vonage output transport.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    // if we get an interruption frame, we need to ensure the buffers inside Vonage Video Connector are cleared
    if (
      this._connected &&
      frame instanceof InterruptionFrame &&
      this._params.clearBuffersOnInterruption
    ) {
      logger.info("Clearing Vonage media buffers due to interruption frame");
      this._client.clearMediaBuffers();
    }
  }

  /**
   * Write audio and video frames to the Vonage session.
   *
   * @param frame The frame to write.
   * @returns Whether the transport took the frame.
   */
  override async writeFrame(frame: Frame): Promise<boolean> {
    let written = false;
    if (frame instanceof OutputAudioRawFrame) {
      written = await this._writeAudioFrame(frame);
    } else if (frame instanceof OutputImageRawFrame) {
      written = await this._writeVideoFrame(frame);
    }
    return written;
  }

  /**
   * Write an audio frame to the Vonage session.
   *
   * @param frame The OutputAudioRawFrame to send.
   */
  protected async _writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    let result = false;
    if (this._connected && this._params.audioOutEnabled) {
      result = await this._client.writeAudio(frame);
    }

    return result;
  }

  /**
   * Write a video frame to the transport.
   *
   * @param frame The output video frame to write.
   */
  protected async _writeVideoFrame(frame: OutputImageRawFrame): Promise<boolean> {
    let result = false;
    if (this._connected && this._params.videoOutEnabled) {
      result = await this._client.writeVideo(frame);
    }

    return result;
  }

  protected async _stopClient(): Promise<void> {
    if (this._connected) {
      this._client.removeListener(this._listenerId);
      this._connected = false;
      try {
        await this._client.disconnect();
      } catch (e) {
        rethrowIfCancelled(e);
      }
    }
  }

  protected async _onErrorCb(session: Session, description: string, code: number): Promise<void> {
    logger.error(
      `Vonage output transport error session=${session.id} code=${code} description=${description}`,
    );
    if (this._connected) {
      await this.pushError("Vonage video connector error", { forceTreatAsPermanent: true });
    }
  }
}

/**
 * Vonage Video Connector transport implementation for Pipecat.
 *
 * Provides input and output audio transport for Vonage Video sessions, supporting event handling
 * for session and participant lifecycle.
 *
 * Supported features:
 *
 * - Audio input and output transport for Vonage Video sessions
 * - Event handler registration for session and participant events
 * - Publisher and subscriber management
 * - Configurable audio and migration parameters
 */
export class VonageVideoConnectorTransport extends BaseTransport {
  protected _params: VonageVideoConnectorTransportParams;
  protected _client: VonageClient;
  protected _input: VonageVideoConnectorInputTransport | null = null;
  protected _output: VonageVideoConnectorOutputTransport | null = null;
  protected _oneStreamReceived = false;

  /**
   * Initialize the Vonage Video Connector transport.
   *
   * @param applicationId The Vonage Video application ID.
   * @param sessionId The session ID to connect to.
   * @param token The authentication token for the session.
   * @param params Transport parameters for input/output configuration.
   */
  constructor(
    applicationId: string,
    sessionId: string,
    token: string,
    params: VonageVideoConnectorTransportParams,
  ) {
    super();
    this._params = params;

    this._client = new VonageClient(applicationId, sessionId, token, params);

    // Register supported handlers.
    this._registerEventHandler("on_joined");
    this._registerEventHandler("on_left");
    this._registerEventHandler("on_error");
    this._registerEventHandler("on_client_connected", true);
    this._registerEventHandler("on_client_disconnected");
    this._registerEventHandler("on_first_participant_joined", true);
    this._registerEventHandler("on_participant_joined", true);
    this._registerEventHandler("on_participant_left");

    this._client.addListener(
      new VonageClientListener({
        onConnected: (session) => this._onConnected(session),
        onDisconnected: (session) => this._onDisconnected(session),
        onError: (session, description, code) => this._onError(session, description, code),
        onStreamReceived: (session, stream) => this._onStreamReceived(session, stream),
        onStreamDropped: (session, stream) => this._onStreamDropped(session, stream),
        onSubscriberConnected: (subscriber) => this._onSubscriberConnected(subscriber),
        onSubscriberDisconnected: (subscriber) => this._onSubscriberDisconnected(subscriber),
      }),
    );
  }

  /**
   * The id of a client, as passed to `on_client_connected`.
   *
   * @param client The client, as passed to the transport's client events.
   * @returns The client's stream id.
   */
  override getClientId(client: unknown): string {
    return (client as { streamId: string }).streamId;
  }

  /**
   * Get the input transport for Vonage.
   *
   * @returns The VonageVideoConnectorInputTransport instance.
   */
  input(): FrameProcessor {
    if (!this._input) {
      this._input = new VonageVideoConnectorInputTransport(this._client, this._params);
    }
    return this._input;
  }

  /**
   * Get the output transport for Vonage.
   *
   * @returns The VonageVideoConnectorOutputTransport instance.
   */
  output(): FrameProcessor {
    if (!this._output) {
      this._output = new VonageVideoConnectorOutputTransport(this._client, this._params);
    }
    return this._output;
  }

  /**
   * Subscribe to a participant's stream.
   *
   * @param streamId The ID of the participant to subscribe to.
   * @param params Subscription parameters for the subscription.
   */
  async subscribeToStream(streamId: string, params: SubscribeSettings): Promise<void> {
    if (this._input) {
      await this._input.subscribeToStream(streamId, params);
    }
  }

  /**
   * Handle session connected event.
   *
   * @param session The connected Session object.
   */
  protected async _onConnected(session: Session): Promise<void> {
    await this._callEventHandler("on_joined", { sessionId: session.id });
  }

  /**
   * Handle session disconnected event.
   *
   * @param session The disconnected Session object.
   */
  protected async _onDisconnected(session: Session): Promise<void> {
    await this._callEventHandler("on_left", { sessionId: session.id });
  }

  /**
   * Handle session error event.
   *
   * @param _session The Session object.
   * @param description Error description.
   * @param _code Error code.
   */
  protected async _onError(_session: Session, description: string, _code: number): Promise<void> {
    await this._callEventHandler("on_error", description);
  }

  /**
   * Handle stream received event.
   *
   * @param session The Session object.
   * @param stream The received Stream object.
   */
  protected async _onStreamReceived(session: Session, stream: Stream): Promise<void> {
    const client = {
      sessionId: session.id,
      streamId: stream.id,
      connectionData: stream.connection.data,
    };
    if (!this._oneStreamReceived) {
      this._oneStreamReceived = true;
      await this._callEventHandler("on_first_participant_joined", client);
    }

    await this._callEventHandler("on_participant_joined", client);
  }

  /**
   * Handle stream dropped event.
   *
   * @param session The Session object.
   * @param stream The dropped Stream object.
   */
  protected async _onStreamDropped(session: Session, stream: Stream): Promise<void> {
    const client = {
      sessionId: session.id,
      streamId: stream.id,
      connectionData: stream.connection.data,
    };
    await this._callEventHandler("on_participant_left", client);
  }

  /**
   * Handle subscriber connected event.
   *
   * @param subscriber The connected Subscriber object.
   */
  protected async _onSubscriberConnected(subscriber: Subscriber): Promise<void> {
    await this._callEventHandler("on_client_connected", {
      subscriberId: subscriber.stream.id,
      streamId: subscriber.stream.id,
      connectionData: subscriber.stream.connection.data,
    });
    if (this._input) {
      await this._input.pushFrame(new ClientConnectedFrame());
    }
  }

  /**
   * Handle subscriber disconnected event.
   *
   * @param subscriber The disconnected Subscriber object.
   */
  protected async _onSubscriberDisconnected(subscriber: Subscriber): Promise<void> {
    await this._callEventHandler("on_client_disconnected", {
      subscriberId: subscriber.stream.id,
      streamId: subscriber.stream.id,
      connectionData: subscriber.stream.connection.data,
    });
  }
}
