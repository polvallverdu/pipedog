// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/serializers/base_serializer.py

/** Frame serialization interfaces for Pipecat. */

import type { BaseAudioResampler } from "../audio/resamplers/base_audio_resampler.ts";
import { createStreamResampler } from "../audio/utils.ts";
import {
  type AudioRawFrame,
  type Frame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
} from "../frames/frames.ts";
import type { FrameProcessorSetup } from "../processors/frame_processor.ts";
import * as RTVI from "../processors/frameworks/rtvi/models.ts";
import { BaseObject, type BaseObjectOptions } from "../utils/base_object.ts";

export interface FrameSerializerInputParamsOptions {
  /**
   * Whether to ignore RTVI protocol messages during serialization. Defaults
   * to true to prevent RTVI messages from being sent to external transports.
   */
  ignoreRtviMessages?: boolean;
  /**
   * Sample rate of the audio received on the wire, which is converted to the
   * pipeline's input rate. null when the wire format carries the rate with
   * the audio.
   */
  audioInSampleRate?: number | null;
  /**
   * Sample rate of the audio sent on the wire, which audio is converted to
   * before it is encoded. null when the wire format carries the rate with the
   * audio.
   */
  audioOutSampleRate?: number | null;
}

/**
 * Base configuration parameters for FrameSerializer.
 *
 * - `ignoreRtviMessages`: whether to ignore RTVI protocol messages during
 *   serialization. Defaults to true to prevent RTVI messages from being sent
 *   to external transports.
 * - `audioInSampleRate`: sample rate of the audio received on the wire, which
 *   is converted to the pipeline's input rate. null when the wire format
 *   carries the rate with the audio.
 * - `audioOutSampleRate`: sample rate of the audio sent on the wire, which
 *   audio is converted to before it is encoded. null when the wire format
 *   carries the rate with the audio.
 */
// Upstream's deprecated `resampler_clear_after_secs` (no effect since 1.16.0)
// is not ported.
export class FrameSerializerInputParams {
  ignoreRtviMessages: boolean;
  audioInSampleRate: number | null;
  audioOutSampleRate: number | null;

  constructor(options: FrameSerializerInputParamsOptions = {}) {
    this.ignoreRtviMessages = options.ignoreRtviMessages ?? true;
    this.audioInSampleRate = options.audioInSampleRate ?? null;
    this.audioOutSampleRate = options.audioOutSampleRate ?? null;
  }
}

export interface FrameSerializerOptions extends BaseObjectOptions {
  /** Configuration parameters. */
  params?: FrameSerializerInputParams | null;
}

/** Serialized frame data: a string or bytes. */
export type SerializedData = string | Uint8Array;

/**
 * Abstract base class for frame serialization implementations.
 *
 * Defines the interface for converting frames to/from serialized formats
 * for transmission or storage. Subclasses must implement the core
 * serialize/deserialize methods.
 *
 * A serializer whose wire format has a fixed sample rate states it in
 * `audioInSampleRate` and `audioOutSampleRate`, and converts audio with
 * `_resampleAudioIn` and `_resampleAudioOut`: incoming audio to the
 * pipeline's input rate, outgoing audio to the wire's rate. Outgoing audio has
 * already been paced by the output transport, and the stream resampler keeps
 * that pace.
 */
export abstract class FrameSerializer extends BaseObject {
  /** Upstream's nested `FrameSerializer.InputParams`. */
  static InputParams = FrameSerializerInputParams;

  protected _params: FrameSerializerInputParams;
  /** The pipeline's input rate, which incoming audio is converted to. Set in setup(). */
  protected _sampleRate = 0;
  protected _inputResampler: BaseAudioResampler = createStreamResampler();
  protected _outputResampler: BaseAudioResampler = createStreamResampler();
  protected _outputResamplerRate = 0;

  /**
   * Initialize the FrameSerializer.
   *
   * @param options.params Configuration parameters. Other options (e.g.
   *   `name`) are passed to BaseObject.
   */
  constructor(options: FrameSerializerOptions = {}) {
    super(options);
    this._params = options.params ?? new FrameSerializerInputParams();
  }

  /** Sample rate of the audio received on the wire, or null if the wire format carries it. */
  get audioInSampleRate(): number | null {
    return this._params.audioInSampleRate;
  }

  /** Sample rate of the audio sent on the wire, or null if the wire format carries it. */
  get audioOutSampleRate(): number | null {
    return this._params.audioOutSampleRate;
  }

  /**
   * Check if a frame should be ignored during serialization.
   *
   * This method filters out RTVI protocol messages when `ignoreRtviMessages`
   * is enabled. Subclasses can override this to add additional filtering
   * logic.
   *
   * @param frame The frame to check.
   * @returns True if the frame should be ignored, false otherwise.
   */
  shouldIgnoreFrame(frame: Frame): boolean {
    if (
      this._params.ignoreRtviMessages &&
      (frame instanceof OutputTransportMessageFrame ||
        frame instanceof OutputTransportMessageUrgentFrame)
    ) {
      const message: unknown = frame.message;
      return (
        typeof message === "object" &&
        message !== null &&
        !Array.isArray(message) &&
        (message as Record<string, unknown>).label === RTVI.MESSAGE_LABEL
      );
    }
    return false;
  }

  /**
   * Initialize the serializer with pipeline configuration.
   *
   * @param setup Configuration object containing setup parameters.
   */
  // Typed `unknown` to keep BaseObject.setup's signature; callers pass a
  // FrameProcessorSetup, as upstream does.
  override async setup(setup: FrameProcessorSetup | unknown): Promise<void> {
    this._sampleRate = (setup as FrameProcessorSetup).audioInSampleRate;
  }

  /**
   * Convert a frame to the payloads to send for it.
   *
   * The output transport hands over every frame it writes, and the
   * `EndFrame`, `CancelFrame` and `InterruptionFrame` it acts on, so most
   * frames have nothing to send.
   *
   * @param frame The frame to serialize.
   * @returns The payloads to send, in order: empty when there is nothing to
   *   send for this frame (it isn't handled, or the serializer is buffering it
   *   and will emit it on a later call), several when the frame becomes
   *   several messages.
   */
  // Upstream still accepts a single result or None from a subclass, with a
  // deprecation warning; that deprecated form is not ported.
  abstract serialize(frame: Frame): Promise<SerializedData[]>;

  /**
   * Convert a received message to the frames it carries.
   *
   * @param data The message, as string or bytes.
   * @returns The frames to push, in order: empty when the message carries none
   *   (it isn't handled, can't be parsed, or the serializer is waiting for
   *   more of it), several when it carries several.
   */
  abstract deserialize(data: SerializedData): Promise<Frame[]>;

  /** Convert audio received at `audioInSampleRate` to the pipeline's input rate. */
  protected async _resampleAudioIn(audio: Uint8Array): Promise<Uint8Array> {
    const rate = this.audioInSampleRate;
    if (rate === null) {
      return audio;
    }
    return await this._inputResampler.resample(audio, rate, this._sampleRate);
  }

  /** Convert a frame's audio to `audioOutSampleRate`. */
  protected async _resampleAudioOut(frame: AudioRawFrame): Promise<Uint8Array> {
    const rate = this.audioOutSampleRate;
    if (rate === null) {
      return frame.audio;
    }
    // A stream resampler converts from one rate, so audio arriving at
    // another one starts a new resampler.
    if (this._outputResamplerRate && frame.sampleRate !== this._outputResamplerRate) {
      this._outputResampler = createStreamResampler();
    }
    this._outputResamplerRate = frame.sampleRate;
    return await this._outputResampler.resample(frame.audio, frame.sampleRate, rate);
  }

  /** Discard the outgoing audio still in the resampler, such as after an interruption. */
  protected async _resetAudioOut(): Promise<void> {
    await this._outputResampler.reset();
  }
}
