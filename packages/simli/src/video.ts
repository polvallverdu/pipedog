// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/simli/video.py

/** Simli video service for real-time avatar generation. */

import type { Task } from "@pipedog/asyncio";
import { rethrowIfCancelled } from "@pipedog/asyncio";
import { createStreamResampler, mixChannels } from "@pipedog/core/audio/utils";
import {
  type CancelFrame,
  type EndFrame,
  type Frame,
  InterruptionFrame,
  OutputImageRawFrame,
  SpeechOutputAudioRawFrame,
  TTSAudioRawFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import type { FrameDirection, FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import { AIService, type AIServiceOptions } from "@pipedog/core/services/ai_service";
import { ServiceSettings } from "@pipedog/core/services/settings";

/** Settings for the Simli video service. */
export class SimliVideoSettings extends ServiceSettings {}

/** Python's `str(e)`: an exception's message, not `Error: message`. */
function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function checkRange(name: string, value: number | null, min: number, max: number | null): void {
  if (value === null) return;
  if (value < min || (max !== null && value > max)) {
    const bound = max === null ? `>= ${min}` : `between ${min} and ${max}`;
    throw new RangeError(`${name} must be ${bound}, got ${value}`);
  }
}

export interface SimliCameraOptions {
  posXOff?: number | null;
  posYOff?: number | null;
  posZOff?: number | null;
  rotXOff?: number | null;
  rotYOff?: number | null;
  rotZOff?: number | null;
  zoom?: number | null;
  orbitXOff?: number | null;
  orbitYOff?: number | null;
}

/**
 * The camera a Simli Trinity-2 session starts with.
 *
 * Offsets on top of the avatar's own framing. A field left unset stays
 * neutral: 0, or 1 for `zoom`. Simli still applies a value outside its
 * supported range. See https://docs.simli.com/api-reference/trinity-2/camera.
 *
 * - `posXOff`: Moves the avatar right, in half canvas widths. Supported range
 *   -10 to 10.
 * - `posYOff`: Moves the avatar down, in half canvas heights. Supported range
 *   -10 to 10.
 * - `posZOff`: Metres the camera backs away from the avatar (negative moves
 *   in). Supported range -5 to 5.
 * - `rotXOff`: Degrees the camera tilts up (pitch). Supported range -180 to 180.
 * - `rotYOff`: Degrees the camera pans right (yaw). Supported range -180 to 180.
 * - `rotZOff`: Degrees the camera rolls clockwise. Supported range -180 to 180.
 * - `zoom`: Multiplies the avatar's zoom; 1 is no change. Supported range
 *   above 0, up to 4.
 * - `orbitXOff`: Degrees the camera orbits up over the avatar's head
 *   (elevation). Supported range -80 to 80.
 * - `orbitYOff`: Degrees the camera orbits round to its right (azimuth).
 *   Supported range -180 to 180.
 */
export class SimliCamera {
  posXOff: number | null;
  posYOff: number | null;
  posZOff: number | null;
  rotXOff: number | null;
  rotYOff: number | null;
  rotZOff: number | null;
  zoom: number | null;
  orbitXOff: number | null;
  orbitYOff: number | null;

  constructor(options: SimliCameraOptions = {}) {
    this.posXOff = options.posXOff ?? null;
    this.posYOff = options.posYOff ?? null;
    this.posZOff = options.posZOff ?? null;
    this.rotXOff = options.rotXOff ?? null;
    this.rotYOff = options.rotYOff ?? null;
    this.rotZOff = options.rotZOff ?? null;
    this.zoom = options.zoom ?? null;
    this.orbitXOff = options.orbitXOff ?? null;
    this.orbitYOff = options.orbitYOff ?? null;
  }

  /**
   * The set fields under the Simli SDK's snake_case names (pydantic's
   * `model_dump(exclude_none=True)`).
   */
  toSimli(): Record<string, number> {
    const out: Record<string, number> = {};
    const fields: [string, number | null][] = [
      ["pos_x_off", this.posXOff],
      ["pos_y_off", this.posYOff],
      ["pos_z_off", this.posZOff],
      ["rot_x_off", this.rotXOff],
      ["rot_y_off", this.rotYOff],
      ["rot_z_off", this.rotZOff],
      ["zoom", this.zoom],
      ["orbit_x_off", this.orbitXOff],
      ["orbit_y_off", this.orbitYOff],
    ];
    for (const [key, value] of fields) {
      if (value !== null) out[key] = value;
    }
    return out;
  }
}

export interface SimliFramingOptions {
  streamingWidth?: number | null;
  streamingHeight?: number | null;
  avatarPositionX?: number | null;
  avatarPositionY?: number | null;
  camera?: SimliCamera | null;
  backgroundId?: string | null;
  foregroundId?: string | null;
}

/**
 * How a Simli Trinity-2 session frames its video.
 *
 * The video's size, where the avatar sits in it, the camera, and an uploaded
 * background or foreground. Simli applies them when the session starts. Only
 * Trinity-2 faces use them; other faces keep their own frame size. A field
 * left unset keeps Simli's default. See
 * https://docs.simli.com/api-reference/trinity-2#framing-the-video.
 *
 * Set the output transport's `videoOutWidth` and `videoOutHeight` to the same
 * size as `streamingWidth` and `streamingHeight`.
 *
 * @example
 * ```ts
 * // 16:9 video with the avatar a little left of center.
 * new SimliVideoService.Framing({
 *   streamingWidth: 1366,
 *   streamingHeight: 768,
 *   avatarPositionX: 0.4,
 * });
 * ```
 *
 * - `streamingWidth`: Width of the video in pixels, at least 512. With
 *   `streamingHeight` it must make a 1:1, 16:9 or 9:16 frame, such as
 *   1366x768; Simli rejects other shapes. Simli's default is 768.
 * - `streamingHeight`: Height of the video in pixels, at least 512. See
 *   `streamingWidth`. Simli's default is 768.
 * - `avatarPositionX`: Where the avatar sits across the video, from 0 (left)
 *   to 1 (right). Simli's default is 0.5.
 * - `avatarPositionY`: Where the avatar sits down the video, from 0 (top) to
 *   1 (bottom). Simli's default is 1.
 * - `camera`: The camera the session starts with. Unset keeps the avatar's own
 *   framing.
 * - `backgroundId`: The id of a background uploaded to your Simli account
 *   (`POST /assets/backgrounds`) to show behind the avatar. Unset keeps the
 *   avatar's own.
 * - `foregroundId`: The id of a foreground uploaded to your Simli account
 *   (`POST /assets/foregrounds`) to lay over the avatar. Unset keeps the
 *   avatar's own.
 */
export class SimliFraming {
  streamingWidth: number | null;
  streamingHeight: number | null;
  avatarPositionX: number | null;
  avatarPositionY: number | null;
  camera: SimliCamera | null;
  backgroundId: string | null;
  foregroundId: string | null;

  constructor(options: SimliFramingOptions = {}) {
    this.streamingWidth = options.streamingWidth ?? null;
    this.streamingHeight = options.streamingHeight ?? null;
    this.avatarPositionX = options.avatarPositionX ?? null;
    this.avatarPositionY = options.avatarPositionY ?? null;
    this.camera = options.camera ?? null;
    this.backgroundId = options.backgroundId ?? null;
    this.foregroundId = options.foregroundId ?? null;
    // Upstream's pydantic Field constraints.
    checkRange("streamingWidth", this.streamingWidth, 512, null);
    checkRange("streamingHeight", this.streamingHeight, 512, null);
    checkRange("avatarPositionX", this.avatarPositionX, 0, 1);
    checkRange("avatarPositionY", this.avatarPositionY, 0, 1);
  }

  /**
   * The set fields under the Simli SDK's snake_case names (pydantic's
   * `model_dump(exclude_none=True)`).
   */
  toSimli(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (this.streamingWidth !== null) out.streaming_width = this.streamingWidth;
    if (this.streamingHeight !== null) out.streaming_height = this.streamingHeight;
    if (this.avatarPositionX !== null) out.avatar_position_x = this.avatarPositionX;
    if (this.avatarPositionY !== null) out.avatar_position_y = this.avatarPositionY;
    if (this.camera !== null) out.camera = this.camera.toSimli();
    if (this.backgroundId !== null) out.background_id = this.backgroundId;
    if (this.foregroundId !== null) out.foreground_id = this.foregroundId;
    return out;
  }
}

/**
 * Configuration of a Simli session (the Python SDK's `SimliConfig`). Framing
 * fields use the SDK's snake_case names; `camera` is a `CameraSetting` there
 * and a plain object of its snake_case fields here.
 */
export interface SimliConfig {
  faceId: string;
  maxSessionLength: number;
  maxIdleTime: number;
  [key: string]: unknown;
}

/** An audio frame received from Simli: interleaved signed 16-bit PCM. */
export interface SimliAudioFrame {
  data: Uint8Array;
  sampleRate: number;
  numChannels: number;
}

/** A video frame received from Simli, converted to packed RGB24. */
export interface SimliVideoFrame {
  /** Packed RGB24 pixels. */
  data: Uint8Array;
  width: number;
  height: number;
  /** Presentation timestamp. */
  pts: number | null;
}

/**
 * The slice of the Simli Python SDK's `SimliClient` this service uses.
 *
 * DIVERGENCE: the Simli SDK is Python-only (aiortc based) and has no
 * edge-compatible JS equivalent, so the client is an interface. Pass an
 * implementation as `simliClient`; the default one throws "not ported yet".
 */
export interface SimliClientLike {
  /** Open the session. */
  start(): Promise<void>;
  /** Close the session. */
  stop(): Promise<void>;
  /** Send idle silence so Simli starts streaming. */
  sendSilence(): Promise<void>;
  /** Send 16 kHz mono signed 16-bit PCM audio for the avatar to speak. */
  send(audio: Uint8Array): Promise<void>;
  /** Drop the audio Simli has buffered, so the avatar stops speaking. */
  clearBuffer(): Promise<void>;
  /** The avatar's audio. */
  getAudioStreamIterator(): AsyncIterable<SimliAudioFrame>;
  /** The avatar's video, as packed RGB24 frames. */
  getVideoStreamIterator(targetFormat: "rgb24"): AsyncIterable<SimliVideoFrame>;
}

/** Everything `createSimliClient` needs to build a client. */
export interface SimliClientOptions {
  apiKey: string;
  config: SimliConfig;
  simliURL: string;
  enableSFU: boolean;
}

/**
 * Stub for the Simli SDK client.
 *
 * Not ported yet: the Simli SDK has no edge-compatible JS equivalent. Pass a
 * `simliClient` to `SimliVideoService` instead.
 */
export function createSimliClient(_options: SimliClientOptions): SimliClientLike {
  throw new Error(
    "Simli client: not ported yet. Pass a SimliClientLike implementation as `simliClient`.",
  );
}

export interface SimliVideoServiceOptions extends AIServiceOptions {
  /** Simli API key for authentication. */
  apiKey: string;
  /**
   * Simli Face ID. For Trinity avatars, specify "faceId/emotionId" to use a
   * different emotion than the default.
   */
  faceId: string;
  /**
   * URL of the simli servers. Can be changed for custom deployments of
   * enterprise users. Defaults to "https://api.simli.ai".
   */
  simliUrl?: string;
  /**
   * Absolute maximum session duration in seconds. Avatar will disconnect
   * after this time even if it's speaking.
   */
  maxSessionLength?: number | null;
  /**
   * Maximum duration in seconds the avatar is not speaking before the avatar
   * disconnects.
   */
  maxIdleTime?: number | null;
  /** Whether to enable Simli logging. Accepted but unused, as upstream. */
  enableLogging?: boolean | null;
  /**
   * Trinity-2 framing for the session: the video's size, where the avatar
   * sits in it, the camera, and an uploaded background or foreground. Unset
   * keeps Simli's defaults (768x768, avatar at the bottom center).
   */
  framing?: SimliFraming | null;
  /** Service settings. */
  settings?: SimliVideoSettings | null;
  /**
   * The Simli client to use. pipedog addition: see `SimliClientLike`.
   * Defaults to `createSimliClient`, which is not ported yet.
   */
  simliClient?: SimliClientLike | null;
  /** Builds the Simli client from the session config; defaults to `createSimliClient`. */
  createClient?: ((options: SimliClientOptions) => SimliClientLike) | null;
}

/**
 * Simli video service for real-time avatar generation.
 *
 * Provides real-time avatar video generation by processing audio frames
 * and producing synchronized video output using the Simli API. Handles
 * audio resampling, video frame processing, and connection management.
 *
 * The avatar speaks the bot's voice: `TTSAudioRawFrame` from a TTS service,
 * or `SpeechOutputAudioRawFrame` from a speech-to-speech service that
 * streams its voice in real time, such as `OpenAILiveLLMService`. The
 * service sends that audio to Simli and pushes the avatar's video and its
 * voice, in sync, in place of it.
 */
export class SimliVideoService extends AIService {
  static Settings = SimliVideoSettings;
  static Framing = SimliFraming;
  static Camera = SimliCamera;

  protected _simliClient: SimliClientLike;
  protected _initialized = false;
  // Resamples the avatar's voice to the bot's voice's format. Set from the
  // bot's first audio; until then Simli only sends idle silence.
  protected _pipecatRate: number | null = null;
  protected _pipecatResampler = createStreamResampler();
  protected _simliResampler = createStreamResampler();
  protected _audioTask: Task<unknown> | null = null;
  protected _videoTask: Task<unknown> | null = null;
  // Whether the bot's voice last came as a speech stream
  // (SpeechOutputAudioRawFrame) rather than as TTS audio.
  protected _speechStream = false;

  /**
   * Initialize the Simli video service.
   *
   * Deprecated upstream `params` and `isTrinityAvatar` are not ported.
   *
   * @param options.apiKey Simli API key for authentication.
   * @param options.faceId Simli Face ID.
   * @param options.simliUrl URL of the simli servers.
   * @param options.maxSessionLength Absolute maximum session duration in seconds.
   * @param options.maxIdleTime Maximum idle duration in seconds before disconnect.
   * @param options.enableLogging Whether to enable Simli logging.
   * @param options.framing Trinity-2 framing for the session.
   * @param options.settings Service settings.
   * @param options.simliClient The Simli client to use.
   */
  constructor(options: SimliVideoServiceOptions) {
    // 1. Default settings
    const defaultSettings = new ServiceSettings({ model: null });

    // 3. Apply settings delta
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    // 4. Call super
    super({ ...options, settings: defaultSettings });

    // Build SimliConfig from parameters. The SDK's (simli-ai 2.1) defaults for
    // the session limits are 600 s and 30 s.
    const config: SimliConfig = {
      faceId: options.faceId,
      maxSessionLength: 600,
      maxIdleTime: 30,
    };
    if (options.maxSessionLength !== undefined && options.maxSessionLength !== null) {
      config.maxSessionLength = options.maxSessionLength;
    }
    if (options.maxIdleTime !== undefined && options.maxIdleTime !== null) {
      config.maxIdleTime = options.maxIdleTime;
    }
    if (options.framing !== undefined && options.framing !== null) {
      Object.assign(config, options.framing.toSimli());
    }

    // Add buffer time to session limits
    config.maxIdleTime += 5;
    config.maxSessionLength += 5;
    this._simliClient =
      options.simliClient ??
      (options.createClient ?? createSimliClient)({
        apiKey: options.apiKey,
        config,
        simliURL: options.simliUrl ?? "https://api.simli.ai",
        enableSFU: true,
      });
  }

  /**
   * Set up the service.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._startConnection();
  }

  /**
   * Stop the Simli video service.
   *
   * @param frame The end frame.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._stopConnection();
  }

  /**
   * Cancel the Simli video service.
   *
   * @param frame The cancel frame.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._stopConnection();
  }

  /** Clean up the Simli video service. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._stopConnection();
  }

  /** Start the connection to Simli service and begin processing tasks. */
  protected async _startConnection(): Promise<void> {
    try {
      if (!this._initialized) {
        await this._simliClient.start();
        this._initialized = true;
      }

      // Create task to consume and process audio and video
      await this._simliClient.sendSilence();
      this._audioTask = this.createTask(() => this._consumeAndProcessAudio());
      this._videoTask = this.createTask(() => this._consumeAndProcessVideo());
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Unable to start connection: ${errorMessage(e)}`, { exception: e });
    }
  }

  /**
   * Consume audio frames from Simli and push them downstream.
   *
   * Runs from the moment the connection is up, like the video consumer, so
   * Simli's idle audio doesn't pile up unread before the bot first speaks.
   */
  protected async _consumeAndProcessAudio(): Promise<void> {
    for await (const audioFrame of this._simliClient.getAudioStreamIterator()) {
      const rate = this._pipecatRate;
      if (rate === null) {
        // The bot hasn't spoken yet, so this is idle silence.
        continue;
      }
      const mono = mixChannels(audioFrame.data, audioFrame.numChannels);
      const audio = await this._pipecatResampler.resample(mono, audioFrame.sampleRate, rate);
      // Only push frame is there is audio (e.g. not silence)
      if (audio.some((byte) => byte !== 0)) {
        // The avatar's voice goes on as the same kind of audio as the
        // bot's came in. For a speech stream the output transport tells
        // speech from silence itself, as it would without Simli.
        const FrameType = this._speechStream ? SpeechOutputAudioRawFrame : TTSAudioRawFrame;
        await this.pushFrame(new FrameType({ audio, sampleRate: rate, numChannels: 1 }));
      }
    }
  }

  /** Consume video frames from Simli and convert them to output frames. */
  protected async _consumeAndProcessVideo(): Promise<void> {
    for await (const videoFrame of this._simliClient.getVideoStreamIterator("rgb24")) {
      // Process the video frame
      const convertedFrame = new OutputImageRawFrame({
        image: videoFrame.data,
        size: [videoFrame.width, videoFrame.height],
        format: "RGB",
      });
      convertedFrame.pts = videoFrame.pts;
      await this.pushFrame(convertedFrame);
    }
  }

  /**
   * Process incoming frames and handle Simli video generation.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame processing.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof TTSAudioRawFrame || frame instanceof SpeechOutputAudioRawFrame) {
      // Send the bot's voice to Simli, which sends back the avatar's in sync
      // with its video, so the frame doesn't go on. TTS services send
      // TTSAudioRawFrame; speech-to-speech services that stream their voice
      // in real time, such as OpenAILiveLLMService, send
      // SpeechOutputAudioRawFrame.
      this._speechStream = frame instanceof SpeechOutputAudioRawFrame;
      try {
        if (this._pipecatRate === null) {
          this._pipecatRate = frame.sampleRate;
        }

        const mono = mixChannels(frame.audio, frame.numChannels);
        const audioBytes = await this._simliResampler.resample(mono, frame.sampleRate, 16000);
        if (audioBytes.length > 0) {
          await this._simliClient.send(audioBytes);
        }
        return;
      } catch (e) {
        rethrowIfCancelled(e);
        await this.pushError(`Error sending audio: ${errorMessage(e)}`, { exception: e });
      }
    } else if (frame instanceof TTSStoppedFrame) {
      // Simli sends the avatar's voice back in real time, after a TTS burst
      // has finished, so the output transport would take this as the bot
      // having stopped speaking while the avatar is still talking.
      return;
    } else if (frame instanceof InterruptionFrame) {
      await this._simliClient.clearBuffer();
      // A new resampler, so the next reply doesn't start with the end of this one.
      this._simliResampler = createStreamResampler();
    }

    await this.pushFrame(frame, direction);
  }

  /**
   * Stop the Simli client and cancel processing tasks.
   *
   * Idempotent so it can run from stop(), cancel(), and cleanup().
   */
  protected async _stopConnection(): Promise<void> {
    if (this._initialized) {
      await this._simliClient.stop();
      this._initialized = false;
    }
    if (this._audioTask) {
      await this.cancelTask(this._audioTask);
      this._audioTask = null;
    }
    if (this._videoTask) {
      await this.cancelTask(this._videoTask);
      this._videoTask = null;
    }
  }
}
