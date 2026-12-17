// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/tavus/video.py

/**
 * Tavus video service implementation for avatar-based video generation.
 *
 * This module implements Tavus as a sink transport layer, providing video
 * avatar functionality through Tavus's streaming API.
 */

import { Queue, sleep, type Task } from "@pipedog/asyncio";
import {
  BotStartedSpeakingFrame,
  type CancelFrame,
  type EndFrame,
  type Frame,
  InterruptionFrame,
  OutputImageRawFrame,
  OutputTransportReadyFrame,
  SpeechOutputAudioRawFrame,
  type StartFrame,
  TTSAudioRawFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import { FrameDirection, type FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { AIService, type AIServiceOptions } from "@pipedog/core/services/ai_service";
import { ServiceSettings } from "@pipedog/core/services/settings";
import { logger } from "@pipedog/core/utils/logger";
import { nanosecondsToSeconds } from "@pipedog/core/utils/time";
import {
  TavusCallbacks,
  type TavusFetch,
  TavusParams,
  TavusTransportClient,
  tavusPolicyWarning,
} from "@pipedog/transport-tavus/transport";

/**
 * A video frame captured from a Tavus participant.
 *
 * DIVERGENCE: structural stand-in for upstream's `daily.VideoFrame`.
 */
export interface TavusVideoFrameData {
  buffer: Uint8Array;
  width: number;
  height: number;
  colorFormat: string;
}

/**
 * Audio captured from a Tavus participant.
 *
 * DIVERGENCE: structural stand-in for upstream's `daily.AudioData`.
 */
export interface TavusAudioData {
  audioFrames: Uint8Array;
  sampleRate: number;
  numChannels: number;
}

/** Settings for the Tavus video service. */
export class TavusVideoSettings extends ServiceSettings {}

export interface TavusVideoServiceOptions extends AIServiceOptions {
  /** Tavus API key used for authentication. */
  apiKey: string;
  /** ID of the Tavus voice replica to use for speech synthesis. */
  replicaId: string;
  /**
   * ID of the Tavus persona. Defaults to "pipecat0", which signals Tavus to
   * use the TTS voice of the Pipecat bot instead of a Tavus persona voice, and
   * to expect audio over the `conversation.echo` app message API.
   */
  personaId?: string;
  /**
   * `fetch` used for communication with Tavus. Defaults to the global `fetch`.
   *
   * DIVERGENCE: replaces upstream's required aiohttp `session`.
   */
  fetch?: TavusFetch | null;
  /**
   * Expected download bandwidth from the Tavus room, in bits per second. The
   * SFU starts its estimate of what it can send the bot from this value, so
   * the replica's video reaches full quality sooner. `null` keeps Daily's
   * default of 1 Mbps.
   */
  initialReceiveBitrate?: number | null;
  /**
   * Runtime-updatable settings. Tavus has no model concept, so this is
   * primarily used for the `extra` dict.
   */
  settings?: TavusVideoSettings | null;
}

/**
 * Service that proxies audio to Tavus and receives audio and video in return.
 *
 * Uses the TavusTransportClient to manage sessions and handle communication.
 * When audio is sent, Tavus responds with both audio and video streams, which
 * are routed through Pipecat's media pipeline.
 *
 * The replica speaks the bot's voice: `TTSAudioRawFrame` from a TTS service,
 * or `SpeechOutputAudioRawFrame` from a speech-to-speech service that streams
 * its voice in real time, such as `OpenAILiveLLMService`.
 *
 * In use cases with DailyTransport, this creates two distinct virtual rooms:
 *
 * - Tavus room: Contains the Tavus Avatar and the Pipecat Bot
 * - User room: Contains the Pipecat Bot and the user
 */
export class TavusVideoService extends AIService {
  static Settings = TavusVideoSettings;
  declare protected _settings: TavusVideoSettings;

  #apiKey: string;
  #fetch: TavusFetch | null;
  #replicaId: string;
  #personaId: string;
  #initialReceiveBitrate: number | null;

  #otherParticipantHasJoined = false;
  #client: TavusTransportClient | null = null;
  #transportReady = false;

  // Deliveries waiting for their words to be heard (see #emotionTaskHandler).
  #emotionQueue: Queue<[number | null, string[] | null]> = new Queue();
  #emotionTask: Task<unknown> | null = null;

  /**
   * Initialize the Tavus video service.
   *
   * @param options.apiKey Tavus API key used for authentication.
   * @param options.replicaId ID of the Tavus voice replica to use for speech synthesis.
   * @param options.personaId ID of the Tavus persona. Defaults to "pipecat0".
   * @param options.fetch `fetch` for communication with Tavus (upstream: an aiohttp session).
   * @param options.initialReceiveBitrate Expected download bandwidth from the
   *   Tavus room, in bits per second.
   * @param options.settings Runtime-updatable settings. Tavus has no model
   *   concept, so this is primarily used for the `extra` dict.
   */
  constructor(options: TavusVideoServiceOptions) {
    const defaultSettings = new ServiceSettings({ model: null });
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({ ...options, settings: defaultSettings });
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? null;
    this.#replicaId = options.replicaId;
    this.#personaId = options.personaId ?? "pipecat0";
    this.#initialReceiveBitrate = options.initialReceiveBitrate ?? null;
  }

  /**
   * Set up the Tavus video service.
   *
   * @param setup Frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    const warning = tavusPolicyWarning(setup.expressionPolicy);
    if (warning) {
      logger.warning(`${this}: ${warning}`);
    }
    const callbacks = new TavusCallbacks({
      onJoined: (data) => this.#onJoined(data),
      onParticipantJoined: (participant) => this.#onParticipantJoined(participant),
      onParticipantLeft: (participant, reason) => this.#onParticipantLeft(participant, reason),
    });
    this.#client = new TavusTransportClient({
      botName: "Pipecat",
      callbacks,
      apiKey: this.#apiKey,
      replicaId: this.#replicaId,
      personaId: this.#personaId,
      fetch: this.#fetch,
      params: new TavusParams({
        audioInEnabled: true,
        videoInEnabled: true,
        audioOutSkipPacing: true,
        initialReceiveBitrate: this.#initialReceiveBitrate,
      }),
    });
    await this.#client.setup(setup);
    await this.#client.join();
  }

  /** Release resources at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    if (this.#client) {
      await this.#client.cleanup();
      this.#client = null;
    }
  }

  /** Handle bot joined the Daily room. */
  async #onJoined(_data: unknown): Promise<void> {
    logger.info("Tavus bot joined Daily room");
  }

  /** Handle participant leaving the session. */
  async #onParticipantLeft(participant: Record<string, any>, reason: unknown): Promise<void> {
    const participantId = participant.id;
    logger.info(`Participant left ${participantId}, reason: ${reason}`);
  }

  /** Handle participant joining the session. */
  async #onParticipantJoined(participant: Record<string, any>): Promise<void> {
    const participantId: string = participant.id;
    logger.info(`Participant joined ${participantId}`);
    if (!this.#client) {
      return;
    }

    if (!this.#otherParticipantHasJoined) {
      this.#otherParticipantHasJoined = true;
      await this.#client.captureParticipantVideo(
        participantId,
        (pid, videoFrame, videoSource) =>
          this.#onParticipantVideoFrame(pid, videoFrame, videoSource),
        30,
      );
      await this.#client.captureParticipantAudio(
        participantId,
        (pid, audio, audioSource) => this.#onParticipantAudioData(pid, audio, audioSource),
        undefined,
        this.#client.outSampleRate,
      );
    }
  }

  /** Handle incoming video frames from participants. */
  async #onParticipantVideoFrame(
    _participantId: string,
    videoFrame: TavusVideoFrameData,
    videoSource: string,
  ): Promise<void> {
    const frame = new OutputImageRawFrame({
      image: videoFrame.buffer,
      size: [videoFrame.width, videoFrame.height],
      format: videoFrame.colorFormat,
    });
    frame.transportSource = videoSource;
    if (this.#transportReady) {
      await this.pushFrame(frame);
    }
  }

  /** Handle incoming audio data from participants. */
  async #onParticipantAudioData(
    _participantId: string,
    audio: TavusAudioData,
    audioSource: string,
  ): Promise<void> {
    const frame = new SpeechOutputAudioRawFrame({
      audio: audio.audioFrames,
      sampleRate: audio.sampleRate,
      numChannels: audio.numChannels,
    });
    frame.transportSource = audioSource;
    if (this.#transportReady) {
      await this.pushFrame(frame);
    }
  }

  /**
   * Check if this service can generate processing metrics.
   *
   * @returns True, as Tavus service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Get the name of the current persona.
   *
   * @returns The persona name from the Tavus client.
   */
  async getPersonaName(): Promise<string> {
    // The client is built in setup(), before any caller can reach this.
    if (this.#client === null) {
      throw new Error("TavusVideoService.getPersonaName() called before setup()");
    }
    return await this.#client.getPersonaName();
  }

  /**
   * Start the Tavus video service.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    if (!this.#client) {
      return;
    }

    await this.#client.startSendTask();
    this.#createEmotionTask();
  }

  /**
   * Stop the Tavus video service.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this.#teardown();
  }

  /**
   * Cancel the Tavus video service.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this.#teardown();
  }

  /**
   * Process frames through the service.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof InterruptionFrame) {
      await this.#handleInterruptions();
      await this.pushFrame(frame, direction);
    } else if (frame instanceof TTSAudioRawFrame || frame instanceof SpeechOutputAudioRawFrame) {
      if (this.#client) {
        await this.#client.queueTtsFrame(frame);
      }
    } else if (frame instanceof TTSStoppedFrame) {
      if (this.#client) {
        await this.#client.queueTtsFrame(frame);
      }
    } else if (frame instanceof OutputTransportReadyFrame) {
      this.#transportReady = true;
      await this.pushFrame(frame, direction);
    } else if (frame instanceof TTSTextFrame) {
      if (direction === FrameDirection.DOWNSTREAM) {
        await this.#emotionQueue.put([frame.pts, frame.delivery]);
      }
      await this.pushFrame(frame, direction);
    } else if (frame instanceof TTSStartedFrame) {
      await this.startTtfbMetrics();
    } else if (frame instanceof BotStartedSpeakingFrame) {
      // We constantly receive audio through WebRTC, but most of the time it is silence.
      // As soon as we receive actual audio, the base output transport will create a
      // BotStartedSpeakingFrame, which we can use as a signal for the TTFB metrics.
      await this.stopTtfbMetrics();
      await this.pushFrame(frame, direction);
    } else {
      await this.pushFrame(frame, direction);
    }
  }

  /** Handle interruption events by resetting send tasks and notifying client. */
  async #handleInterruptions(): Promise<void> {
    if (!this.#client) {
      return;
    }

    await this.#client.cancelSendTask();
    await this.#client.sendInterruptMessage();
    await this.#client.startSendTask();

    // The words still waiting won't be spoken, so neither is their delivery.
    await this.#cancelEmotionTask();
    this.#createEmotionTask();
  }

  #createEmotionTask(): void {
    if (!this.#emotionTask) {
      this.#emotionQueue = new Queue();
      this.#emotionTask = this.createTask(() => this.#emotionTaskHandler());
    }
  }

  async #cancelEmotionTask(): Promise<void> {
    if (this.#emotionTask) {
      await this.cancelTask(this.#emotionTask);
      this.#emotionTask = null;
    }
  }

  /**
   * Set the replica's emotion as each word is heard.
   *
   * The TTS reports words ahead of their audio, and Tavus applies an emotion
   * as it arrives, so each delivery waits until its word's presentation
   * timestamp. A word without one follows the word before it.
   */
  async #emotionTaskHandler(): Promise<void> {
    while (true) {
      const [pts, delivery] = await this.#emotionQueue.get();
      if (pts !== null) {
        const wait = pts - this.getClock().getTime();
        if (wait > 0) {
          await sleep(nanosecondsToSeconds(wait));
        }
      }
      if (this.#client) {
        await this.#client.updateEmotion(delivery);
      }
    }
  }

  /** Gracefully ends the Tavus conversation and cancels the send task. */
  async #teardown(): Promise<void> {
    await this.#cancelEmotionTask();
    await this.#endConversation();
    if (this.#client) {
      await this.#client.cancelSendTask();
    }
  }

  /** End the current conversation and reset state. */
  async #endConversation(): Promise<void> {
    if (this.#client) {
      await this.#client.stop();
    }
    this.#otherParticipantHasJoined = false;
  }
}
