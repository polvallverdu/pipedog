// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/sip/transport.py

/**
 * SIP transport implementation for Pipecat.
 *
 * `SIPTransport` makes a pipeline a SIP endpoint: the bot registers to a SIP server (or operates
 * registration-less against a trunk), answers and places calls, and exchanges audio and DTMF with
 * the pipeline. The event and method vocabulary is Daily's, verbatim, so a bot written against
 * `DailyTransport`'s dial-in/dial-out surface swaps transports by changing only the constructor
 * and params.
 *
 * Compatibility with DailyTransport, in three tiers:
 *
 * **Identical or equivalent (registered and fired):** `on_dialin_ready` (payload: the registered
 * address-of-record), `on_dialin_connected/stopped/error/warning`,
 * `on_dialout_connected/answered/stopped/error/warning` — payload keys match daily-js's event
 * typings: every dial dict carries `sessionId` and `sipCallId` (the SIP Call-ID, the cross-log
 * correlation key); dial-in adds `sipFrom` and `sipHeaders` (plus SIP-only `sipTo`); dial-out adds
 * `origin` and `destination`; errors and warnings carry `errorMsg`. Daily's `provider` and
 * `actionTraceId` are cloud concepts, omitted rather than faked. Also: `on_dtmf_event`
 * (`data.tone`), the establishment compound — `on_first_participant_joined` →
 * `on_participant_joined` → `on_client_connected` → `ClientConnectedFrame` — and the close pair
 * `on_participant_left(participant, "leftCall")` → `on_client_disconnected`,
 * `on_participant_updated` (hold/resume), `on_connected`, `on_left`, `on_before_leave`,
 * `on_error`, `on_call_state_updated`. Methods: `startDialout`, `stopDialout`, `sendDtmf`,
 * `sipCallTransfer`, `sipRefer`, and the SIP-only `sipAttendedTransfer` and `setHangupHeaders` —
 * all return `string | null` errors and never throw. `on_sip_info` is a SIP-only event: a SIP INFO
 * request the far end sent on the call.
 *
 * **Equivalent with deltas:** `sipRefer` sends a true SIP REFER, and takes Daily's `sipHeaders` to
 * carry call context to the destination; `sipCallTransfer` is **rejected with an error for now** —
 * Daily's version re-anchors the call in its cloud, and substituting a REFER would silently change
 * the semantics (mediated transfer, with the bot bridging both legs, is the planned faithful
 * implementation). Both `sipRefer` (blind) and the SIP-only `sipAttendedTransfer`
 * (consult-then-splice, REFER with Replaces) are REFER-based, so they need a peer that processes
 * REFER — a SIP PBX or registrar (FreeSWITCH, Asterisk, Kamailio), not a carrier PSTN trunk.
 * `on_connected` fires with no payload (as on LiveKit), while Daily passes its join data — a
 * cross-transport handler should accept an optional second argument. `sendDtmf` supports both
 * `"telephone-event"` and `"sip-info"`, but the method is a property of the connection
 * (`new SIPConnection({ dtmfMode })`) rather than switchable per request, and pacing is by
 * inter-digit gap rather than per-digit duration; `on_dtmf_event` data omits Daily's `method`
 * field (the stack does not report how a digit arrived). Dial-out `codecs` are account-level (the
 * connection's `audioCodecs`), not per call; and Daily's per-dialout `videoSettings`
 * (width/height/fps/bitrate) has no equivalent — video geometry here is runtime-wide on the
 * connection. Daily's per-dialout `callerId` also has no equivalent: the caller ID presented on
 * outbound calls is the connection's account identity (the `user` becomes the From header user
 * part), so a different caller ID means a different `SIPConnection`.
 *
 * **Non-mappable (never registered, never faked):** rooms (`on_joined`),
 * `on_active_speaker_changed`, `on_app_message` (no data channel), `on_transcription_*` and
 * `on_recording_*` (cloud services; the pipeline does its own STT, and baresip's `sndfile` driver
 * covers recording at the stack level), participant permissions, instance ids.
 *
 * Video: calls made or answered with a video direction enabled exchange VP8, crossing the pipeline
 * boundary as RGB `InputImageRawFrame`/`OutputImageRawFrame` and converted to/from the call's
 * packed I420 at the transport. The transport aligns the call's geometry with
 * `videoOutWidth/Height/Framerate` at construction; a peer that declines video leaves a working
 * audio call. Video can also start and stop mid-call (SIP-only additions): `setVideoDirection()` /
 * `addVideo()` / `removeVideo()` renegotiate a call whose video stream was negotiated at setup
 * (`startDialout` `video: "inactive"` dials audio-only with the stream ready to activate), and a
 * peer's mid-call change fires `on_participant_updated`.
 *
 * Trunk mode (registration-less): `new SIPConnection({ regInterval: 0 })` never sends REGISTER —
 * dial-out INVITEs go straight to the target (or the trunk host), with `authUser` for trunks that
 * digest-challenge INVITEs from a credential list. Consequences: without a registration binding a
 * SIP server cannot route inbound calls to the bot's AOR, so dial-in only works when the peer or
 * provider reaches the bot's listening socket directly (direct IP dialing, or a trunk origination
 * URI with IP-ACL auth) — which requires a stable, reachable address, fixed with
 * `new SIPConnection({ sipPort: 5060 })` since the stack otherwise binds an ephemeral port — and
 * `on_dialin_ready` never fires (it maps from REGISTER OK); treat `on_connected` as the ready
 * signal instead. Trunk *mode* is independent of `SIPParams.trunk`, which is only the host used to
 * build `sip:+E164@host` dial-out URIs from `phoneNumber` settings; PSTN trunking typically
 * combines both. Provider-specific setup (Twilio Elastic SIP Trunking, etc.) is documented in
 * baresip-python's `TRUNKS.md`.
 *
 * Deployment model: one call per transport instance; the process-wide runtime, and the user agent
 * and registration for each account, are shared between instances (see `connection.ts`).
 *
 * PORTING NOTES:
 * - DIVERGENCE: upstream converts video with OpenCV (`cv2`) and numpy. Here `_i420ToRgb` and
 *   `_rgbToI420` are pure TypeScript (BT.601 limited range, the same matrices as OpenCV's
 *   `COLOR_YUV2RGB_I420` / `COLOR_RGB2YUV_I420`), so there is no optional extra for video.
 * - The stream resampler's `quality` preset is not configurable in `@pipedog/core`'s resampler
 *   (its option bag is ignored), so the "QQ" request below is documentation of intent only.
 * - Everything below `SIPConnection` depends on the baresip binding, which is stubbed; see
 *   `baresip.ts`.
 */

import { rethrowIfCancelled, sleep, type Task } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import type { BaseAudioResampler } from "@pipedog/core/audio/resamplers/base_audio_resampler";
import { createStreamResampler, mixChannels, repeatChannels } from "@pipedog/core/audio/utils";
import {
  type CancelFrame,
  ClientConnectedFrame,
  type EndFrame,
  type Frame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InputImageRawFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputDTMFFrame,
  OutputDTMFUrgentFrame,
  OutputImageRawFrame,
  type StartFrame,
} from "@pipedog/core/frames/frames";
import type {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import {
  BaseTransport,
  TransportParams,
  type TransportParamsOptions,
} from "@pipedog/core/transports/base_transport";
import { logger } from "@pipedog/core/utils/logger";
import { _validateHeaders, type SIPConnection } from "./connection.ts";

// How often the input reader polls the call for received audio, and how much it will pull per poll
// (catch-up headroom, in multiples of the poll interval).
export const AUDIO_IN_POLL_SECS = 0.01;
export const AUDIO_IN_CATCHUP = 4;

// The call's transmit buffer never blocks: writes return the bytes accepted and reject the rest,
// while the native transmit clock drains the buffer at exactly real time (padding silence when it
// runs dry). The output transport must therefore pace itself. It keeps the buffer filled at most
// AUDIO_OUT_BUFFER_SECS ahead of the transmit clock — enough cushion to ride out event-loop jitter
// — and retries a rejected remainder every AUDIO_OUT_RETRY_SECS. An interruption flushes the
// buffer (flushTx), so with the default sender at most one in-flight frame (~20 ms) of stale bot
// speech survives it. (A mixer keeps the sender task alive across interruptions, so a write parked
// in its retry loop can land its remainder after the flush.)
export const AUDIO_OUT_BUFFER_SECS = 0.08;
export const AUDIO_OUT_RETRY_SECS = 0.01;

// WARNING: the stream resampler's quality preset directly buys or costs conversational latency.
// Soxr primes its filter before producing any output, and the priming is continuous pipeline
// delay, per direction (measured with 20 ms chunks, 16 kHz -> 8 kHz): VHQ ~105 ms, HQ ~96 ms, MQ
// ~92 ms, LQ ~24 ms, QQ ~0 ms. Telephony audio is 300-3400 Hz speech, where QQ is audibly
// indistinguishable — so this transport trades inaudible filter quality for ~100 ms less latency
// in each direction. Setting the pipeline rates to the call's rates bypasses resampling entirely
// (equal rates pass audio through untouched).
const _RESAMPLER_QUALITY = "QQ";

/**
 * Stream resampler that follows the call's rate.
 *
 * A renegotiation can change the call's rate in place, and a stream resampler serves one pair of
 * rates, so a new pair gets a new one.
 */
export class _CallResampler {
  #resampler!: BaseAudioResampler;
  #rates: [number, number] | null = null;

  constructor() {
    this.reset();
  }

  /** Discard the audio held in the filter and accept any pair of rates. */
  reset(): void {
    this.#resampler = createStreamResampler({ quality: _RESAMPLER_QUALITY });
    this.#rates = null;
  }

  /** Resample one chunk, starting over when the pair of rates changes. */
  async resample(audio: Uint8Array, inRate: number, outRate: number): Promise<Uint8Array> {
    if (this.#rates === null || this.#rates[0] !== inRate || this.#rates[1] !== outRate) {
      this.reset();
      this.#rates = [inRate, outRate];
    }
    return await this.#resampler.resample(audio, inRate, outRate);
  }
}

/**
 * Convert interleaved 16-bit PCM to another rate and channel count.
 *
 * The stream resampler is mono-only, so a rate change goes through mono whatever the two channel
 * counts. The result is empty while the resampler is still priming; that audio arrives with a
 * later call.
 */
export async function _convertAudio(
  resampler: _CallResampler,
  pcm: Uint8Array,
  inRate: number,
  inChannels: number,
  outRate: number,
  outChannels: number,
): Promise<Uint8Array> {
  if (inRate === outRate && inChannels === outChannels) return pcm;
  pcm = mixChannels(pcm, inChannels);
  if (inRate !== outRate) {
    pcm = await resampler.resample(pcm, inRate, outRate);
  }
  return repeatChannels(pcm, outChannels);
}

function _clamp8(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

/** Convert one packed I420 frame to RGB bytes. */
export function _i420ToRgb(data: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const chSize = cw * (height >> 1);
  const out = new Uint8Array(ySize * 3);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const y = 1.164 * ((data[row * width + col] as number) - 16);
      const ci = (row >> 1) * cw + (col >> 1);
      const u = (data[ySize + ci] as number) - 128;
      const v = (data[ySize + chSize + ci] as number) - 128;
      const o = (row * width + col) * 3;
      out[o] = _clamp8(y + 1.596 * v);
      out[o + 1] = _clamp8(y - 0.813 * v - 0.391 * u);
      out[o + 2] = _clamp8(y + 2.018 * u);
    }
  }
  return out;
}

/** Convert RGB bytes to one packed I420 frame. */
export function _rgbToI420(data: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const chSize = cw * (height >> 1);
  const out = new Uint8Array(ySize + 2 * chSize);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const o = (row * width + col) * 3;
      const r = data[o] as number;
      const g = data[o + 1] as number;
      const b = data[o + 2] as number;
      out[row * width + col] = _clamp8(0.257 * r + 0.504 * g + 0.098 * b + 16);
      if ((row & 1) === 0 && (col & 1) === 0) {
        const ci = (row >> 1) * cw + (col >> 1);
        out[ySize + ci] = _clamp8(-0.148 * r - 0.291 * g + 0.439 * b + 128);
        out[ySize + chSize + ci] = _clamp8(0.439 * r - 0.368 * g - 0.071 * b + 128);
      }
    }
  }
  return out;
}

export interface SIPParamsOptions extends TransportParamsOptions {
  /** Answer inbound calls as soon as they arrive. */
  autoAnswer?: boolean;
  /** Domain (or host:port) that turns a `phoneNumber` dial-out into `sip:+E164@trunk`. */
  trunk?: string | null;
}

/**
 * Configuration parameters for `SIPTransport`.
 *
 * - `autoAnswer`: Answer inbound calls as soon as they arrive. Video is accepted when the params
 *   enable a video direction. With `autoAnswer: false` the transport leaves the call ringing:
 *   answer or decline it on `SIPTransport.connection` from an `incoming` event handler:
 *
 *       transport.connection.eventHandler("incoming", async (connection, call) => {
 *         if (blocked.includes(call.sipFrom)) await connection.reject({ status: 603 });
 *         else await connection.answer();
 *       });
 * - `trunk`: Domain (or host:port) that turns a `phoneNumber` dial-out into `sip:+E164@trunk`.
 *   Without it, dial-out requires a full `sipUri`.
 * - `audioOut10msChunks`: Overrides the base default of 4 with 2, so outbound audio reaches the
 *   call in 20 ms buffers matching typical RTP packet time.
 *
 * `audioInChannels` and `audioOutChannels` (1 or 2) are the pipeline's side of the call. The
 * call's own channel count comes from the negotiated codec, and the transport converts between the
 * two: received audio is delivered with `audioInChannels` channels, and each frame to send is
 * converted from its own channel count. A rate change goes through mono, so two channels survive
 * as two only when the pipeline and the call share a sample rate.
 */
export class SIPParams extends TransportParams {
  autoAnswer: boolean;
  trunk: string | null;

  constructor(options: SIPParamsOptions = {}) {
    super({ ...options, audioOut10msChunks: options.audioOut10msChunks ?? 2 });
    this.autoAnswer = options.autoAnswer ?? true;
    this.trunk = options.trunk ?? null;
  }
}

/** Receives call audio and feeds it into the pipeline. */
export class SIPInputTransport extends BaseInputTransport {
  declare protected _params: SIPParams;
  #transport: SIPTransport;
  #connection: SIPConnection;
  #receiveAudioTask: Task<unknown> | null = null;
  #receiveVideoTask: Task<unknown> | null = null;
  #resampler = new _CallResampler();
  protected _streaming = false;

  /**
   * Initialize the input transport.
   *
   * @param transport The parent transport, for event emission.
   * @param connection The shared SIP connection.
   * @param params Transport configuration.
   */
  constructor(transport: SIPTransport, connection: SIPConnection, params: SIPParams) {
    super(params);
    this._params = params;
    this.#transport = transport;
    this.#connection = connection;
    connection.addEventHandler("media_restarted", (c, kind) => this.#onMediaRestarted(c, kind));
  }

  /** Set up the transport and attach the shared connection. */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    try {
      await this.#connection.connect();
    } catch (e) {
      rethrowIfCancelled(e);
      await this.#transport._reportError(String(e instanceof Error ? e.message : e));
      throw e;
    }
  }

  /** Mark the transport ready, then start the audio reader. */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    this._streaming = this._params.audioInStreamOnStart;
    // Readiness must precede the reader: the input audio queue only exists after
    // setTransportReady().
    await this.setTransportReady(frame);
    if (this._params.audioInEnabled && this.#receiveAudioTask === null) {
      this.#receiveAudioTask = this.createTask(() => this._receiveAudio());
    }
    if (this._params.videoInEnabled && this.#receiveVideoTask === null) {
      this.#receiveVideoTask = this.createTask(() => this._receiveVideo());
    }
  }

  /** Begin pushing received audio, when not streaming from start. */
  protected override async _startAudioInStreaming(): Promise<void> {
    this._streaming = true;
  }

  /** Stop the reader and release the shared connection. */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this.#teardown();
  }

  /** Cancel the reader and release the shared connection. */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this.#teardown();
  }

  /** Clean up, releasing the shared connection if still held. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this.#teardown();
  }

  async #teardown(): Promise<void> {
    if (this.#receiveAudioTask !== null) {
      await this.cancelTask(this.#receiveAudioTask);
      this.#receiveAudioTask = null;
    }
    if (this.#receiveVideoTask !== null) {
      await this.cancelTask(this.#receiveVideoTask);
      this.#receiveVideoTask = null;
    }
    await this.#transport._beforeLeave();
    await this.#connection.disconnect();
  }

  async #onMediaRestarted(_connection: SIPConnection, kind: string): Promise<void> {
    if (kind === "audio") {
      this.#resampler.reset();
    }
  }

  async _receiveVideo(): Promise<void> {
    // Poll at the configured frame pacing; the call delivers newest-frame semantics, so polling
    // faster than the sender's fps just returns null between frames.
    const pollSecs = 1 / (Number(this._params.videoOutFramerate) || 30);
    try {
      while (true) {
        await sleep(pollSecs);
        const frame = this.#connection.readVideoFrame();
        if (frame === null) continue;
        const rgb = _i420ToRgb(frame.data, frame.width, frame.height);
        await this.pushVideoFrame(
          new InputImageRawFrame({ image: rgb, size: [frame.width, frame.height], format: "RGB" }),
        );
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`SIP video reader failed: ${errorText(e)}`, { exception: e });
    }
  }

  protected async _receiveAudio(): Promise<void> {
    // Expected conditions (no call, audio not active, renegotiation) are absorbed by the
    // connection's media taps; anything escaping here is unexpected, and dying silently would
    // leave the pipeline deaf — surface it as a pipeline error instead.
    try {
      while (true) {
        await sleep(AUDIO_IN_POLL_SECS);
        if (!this._streaming) continue;
        const info = this.#connection.audioInfo();
        if (info === null || !info.rxSampleRate) continue;
        const rxRate = info.rxSampleRate;
        const rxChannels = info.rxChannels || 1;
        const maxBytes =
          Math.trunc(rxRate * AUDIO_IN_POLL_SECS) * 2 * rxChannels * AUDIO_IN_CATCHUP;
        let pcm = this.#connection.readAudio(maxBytes);
        if (pcm.length === 0) continue;
        const inChannels = this._params.audioInChannels;
        pcm = await _convertAudio(
          this.#resampler,
          pcm,
          rxRate,
          rxChannels,
          this.sampleRate,
          inChannels,
        );
        if (pcm.length === 0) continue;
        await this.pushAudioFrame(
          new InputAudioRawFrame({
            audio: pcm,
            sampleRate: this.sampleRate,
            numChannels: inChannels,
          }),
        );
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`SIP audio reader failed: ${errorText(e)}`, { exception: e });
    }
  }
}

/** Writes pipeline audio and DTMF to the call. */
export class SIPOutputTransport extends BaseOutputTransport {
  declare protected _params: SIPParams;
  #transport: SIPTransport;
  #connection: SIPConnection;
  #resampler = new _CallResampler();

  /**
   * Initialize the output transport.
   *
   * @param transport The parent transport, for event emission.
   * @param connection The shared SIP connection.
   * @param params Transport configuration.
   */
  constructor(transport: SIPTransport, connection: SIPConnection, params: SIPParams) {
    super(params);
    this._params = params;
    this.#transport = transport;
    this.#connection = connection;
    connection.addEventHandler("media_restarted", (c, kind) => this.#onMediaRestarted(c, kind));
  }

  /** Set up the transport and attach the shared connection. */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    try {
      await this.#connection.connect();
    } catch (e) {
      rethrowIfCancelled(e);
      await this.#transport._reportError(String(e instanceof Error ? e.message : e));
      throw e;
    }
  }

  /** Mark the transport ready. */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this.setTransportReady(frame);
  }

  /**
   * Process a frame, flushing queued call audio on interruption.
   *
   * The transmit buffer holds up to `AUDIO_OUT_BUFFER_SECS` of already-written audio; without the
   * flush that much stale bot speech would still play after an interruption.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    // Flush after the base has cancelled (and awaited) the audio sender, so a sender waking from
    // its high-water sleep cannot write one more chunk into the buffer after it is emptied.
    if (frame instanceof InterruptionFrame) {
      this.#connection.flushTx();
    }
  }

  /** Flush the base transport and release the shared connection. */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this.#teardown();
  }

  /** Tear down immediately and release the shared connection. */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this.#teardown();
  }

  /** Clean up, releasing the shared connection if still held. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this.#teardown();
  }

  async #teardown(): Promise<void> {
    await this.#transport._beforeLeave();
    await this.#connection.disconnect();
  }

  async #onMediaRestarted(_connection: SIPConnection, kind: string): Promise<void> {
    if (kind === "audio") {
      this.#resampler.reset();
    }
  }

  /**
   * Write audio and video frames and DTMF to the call.
   *
   * @param frame The frame to write.
   * @returns Whether the transport took the frame.
   */
  override async writeFrame(frame: Frame): Promise<boolean> {
    let written = false;
    if (frame instanceof OutputAudioRawFrame) {
      written = await this.#writeAudioFrame(frame);
    } else if (frame instanceof OutputImageRawFrame) {
      written = await this.#writeVideoFrame(frame);
    } else if (frame instanceof OutputDTMFFrame || frame instanceof OutputDTMFUrgentFrame) {
      await this.#writeDtmf(frame);
      written = true;
    }
    return written;
  }

  /**
   * Write one audio buffer to the call, at its rate and channel count.
   *
   * The call's transmit buffer never blocks and rejects what it cannot hold, so this paces the
   * pipeline against the transmit clock: excess buffer fill is slept off before writing, and a
   * rejected remainder is retried until the call takes it.
   *
   * The frame is converted from its own rate and channel count, so a mono frame plays correctly
   * whatever `audioOutChannels` is.
   */
  async #writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    let info = this.#connection.audioInfo();
    if (info === null || !info.txSampleRate) return false;
    const txRate = info.txSampleRate;
    const txChannels = info.txChannels || 1;
    let audio = await _convertAudio(
      this.#resampler,
      frame.audio,
      frame.sampleRate,
      frame.numChannels,
      txRate,
      txChannels,
    );
    if (audio.length === 0) {
      // The stream resampler is still priming; the frame was consumed.
      return true;
    }
    const bytesPerSec = txRate * 2 * txChannels;
    const highWater = Math.trunc(AUDIO_OUT_BUFFER_SECS * bytesPerSec);
    if (info.txBuffered > highWater) {
      await sleep((info.txBuffered - highWater) / bytesPerSec);
    }
    while (audio.length > 0) {
      const accepted = this.#connection.writeAudio(audio);
      audio = audio.subarray(accepted);
      if (audio.length > 0) {
        info = this.#connection.audioInfo();
        if (info === null || !info.txReady) return false;
        await sleep(AUDIO_OUT_RETRY_SECS);
      }
    }
    return true;
  }

  /**
   * Write one video frame to the call, converting RGB to I420.
   *
   * The base sender has already resized the frame to `videoOutWidth` × `videoOutHeight`, which the
   * transport aligned with the call's geometry at construction.
   */
  async #writeVideoFrame(frame: OutputImageRawFrame): Promise<boolean> {
    if (frame.format !== "RGB") {
      logger.warning(`${this} dropping video frame with format '${frame.format}' (need RGB)`);
      return false;
    }
    const [width, height] = frame.size;
    const i420 = _rgbToI420(frame.image, width, height);
    try {
      return this.#connection.writeVideoFrame(i420);
    } catch (e) {
      rethrowIfCancelled(e);
      // Geometry drifted from the call's configured size.
      logger.warning(`${this} video frame refused: ${errorText(e)}`);
      return false;
    }
  }

  protected override _supportsNativeDtmf(): boolean {
    return true;
  }

  async #writeDtmf(frame: OutputDTMFFrame | OutputDTMFUrgentFrame): Promise<void> {
    if (!frame.buttons || frame.buttons.length === 0) return;
    // Route through the transport's never-throw surface: a DTMF frame can arrive with no active
    // call (queued across a hangup, or before establishment), and an exception here would kill the
    // media sender task for the rest of the session.
    const error = await this.#transport.sendDtmf({ tones: frame.toDialString() });
    if (error) {
      logger.warning(`${this} unable to send DTMF: ${error}`);
    }
  }
}

/** Settings of `SIPTransport.startDialout`. */
export interface SIPDialoutSettings {
  sipUri?: string;
  phoneNumber?: string;
  video?: boolean | string;
  headers?: Record<string, string> | null;
}

/**
 * A SIP endpoint as a Pipecat transport.
 *
 * The application constructs a `SIPConnection` (the account and stack settings) and hands it to
 * the transport; the transport owns the call's relationship to the pipeline. One call per
 * transport instance — run several instances to hold several conversations on one account, **each
 * with its own connection** (the transport binds event handlers to the connection it is given, so
 * a connection is not reusable across transport instances). More than two concurrent calls needs
 * the connections' `maxConcurrentCalls` raised from its default of 2 (it is runtime-wide — set it
 * on every connection).
 *
 * See the module docstring for the DailyTransport compatibility matrix.
 *
 * @example
 * const connection = new SIPConnection({ user: "1001", domain: "example.com", password: "..." });
 * const transport = new SIPTransport(
 *   connection,
 *   new SIPParams({ audioInEnabled: true, audioOutEnabled: true }),
 * );
 *
 * transport.eventHandler("on_client_connected", async (transport, participant) => {
 *   // ...
 * });
 */
export class SIPTransport extends BaseTransport {
  #connection: SIPConnection;
  protected _params: SIPParams;
  protected _input: SIPInputTransport | null = null;
  protected _output: SIPOutputTransport | null = null;

  protected _dialInSessionId = "";
  protected _dialOutSessionId = "";
  #dialoutProgressed = false;
  #otherParticipantHasJoined = false;
  #left = false;

  /**
   * Initialize the transport.
   *
   * @param connection The SIP connection to run the call over.
   * @param params Transport configuration.
   * @param options.inputName Optional name for the input processor.
   * @param options.outputName Optional name for the output processor.
   */
  constructor(
    connection: SIPConnection,
    params: SIPParams | null = null,
    options: { inputName?: string | null; outputName?: string | null } = {},
  ) {
    super({ inputName: options.inputName ?? null, outputName: options.outputName ?? null });
    this.#connection = connection;
    this._params = params ?? new SIPParams();
    for (const name of ["audioInChannels", "audioOutChannels"] as const) {
      const value = this._params[name];
      if (value !== 1 && value !== 2) {
        throw new Error(`SIPParams.${name} must be 1 or 2`);
      }
    }

    // The call's video geometry must match what the base sender produces; align the (not yet
    // connected) connection with the params — a late mismatch throws in configureVideo.
    if (this._params.videoOutEnabled) {
      connection.configureVideo(
        [this._params.videoOutWidth, this._params.videoOutHeight],
        Number(this._params.videoOutFramerate),
      );
    }

    // Register supported handlers. The user will only be able to register these handlers.
    this._registerEventHandler("on_connected");
    this._registerEventHandler("on_left");
    this._registerEventHandler("on_before_leave", true);
    this._registerEventHandler("on_error");
    this._registerEventHandler("on_call_state_updated");
    this._registerEventHandler("on_client_connected");
    this._registerEventHandler("on_client_disconnected");
    this._registerEventHandler("on_dialin_connected");
    this._registerEventHandler("on_dialin_ready");
    this._registerEventHandler("on_dialin_stopped");
    this._registerEventHandler("on_dialin_error");
    this._registerEventHandler("on_dialin_warning");
    this._registerEventHandler("on_dialout_answered");
    this._registerEventHandler("on_dialout_connected");
    this._registerEventHandler("on_dialout_stopped");
    this._registerEventHandler("on_dialout_error");
    this._registerEventHandler("on_dialout_warning");
    this._registerEventHandler("on_dtmf_event");
    this._registerEventHandler("on_sip_info");
    this._registerEventHandler("on_first_participant_joined");
    this._registerEventHandler("on_participant_joined");
    this._registerEventHandler("on_participant_left");
    this._registerEventHandler("on_participant_updated");
    this._registerEventHandler("on_call_quality_stats");

    connection.addEventHandler("connected", (c) => this.#onConnected(c));
    connection.addEventHandler("disconnected", (c) => this.#onDisconnected(c));
    connection.addEventHandler("registered", (c, aor) => this.#onRegistered(c, aor));
    connection.addEventHandler("incoming", (c, data) => this.#onIncoming(c, data));
    connection.addEventHandler("call_progress", (c, data) => this.#onCallProgress(c, data));
    connection.addEventHandler("call_established", (c, data) => this.#onCallEstablished(c, data));
    connection.addEventHandler("call_closed", (c, data) => this.#onCallClosed(c, data));
    connection.addEventHandler("call_failed", (c, data) => this.#onCallFailed(c, data));
    connection.addEventHandler("dtmf", (c, e, id) => this.#onDtmf(c, e, id));
    connection.addEventHandler("info", (c, data) => this.#onInfo(c, data));
    connection.addEventHandler("remote_hold", (c, data) => this.#onRemoteHold(c, data));
    connection.addEventHandler("renegotiated", (c, data) => this.#onRenegotiated(c, data));
    connection.addEventHandler("audio_warning", (c, w, d, id) => this.#onAudioWarning(c, w, d, id));
  }

  /**
   * The SIP connection the call runs over.
   *
   * The same object whether the application built it or the runner's `createTransport` did. It
   * gives what the transport does not wrap: the `incoming` event with `answer()` and `reject()`
   * for a transport that does not answer by itself, and call facts such as `mediaEncrypted`.
   */
  get connection(): SIPConnection {
    return this.#connection;
  }

  /** The input frame processor, created on first use. */
  input(): FrameProcessor {
    if (this._input === null) {
      this._input = new SIPInputTransport(this, this.#connection, this._params);
    }
    return this._input;
  }

  /** The output frame processor, created on first use. */
  output(): FrameProcessor {
    if (this._output === null) {
      this._output = new SIPOutputTransport(this, this.#connection, this._params);
    }
    return this._output;
  }

  //
  // Daily-verbatim call control
  //

  /**
   * Start a dial-out call.
   *
   * @param settings `sipUri` for a direct SIP target, or `phoneNumber` (with `SIPParams.trunk`)
   *   for a PSTN-style target; optional `video` — `true` offers sendrecv, a direction string
   *   offers that direction (`"inactive"` negotiates video without activating it, so
   *   `setVideoDirection()` can bring it up later) — and `headers` (object of extra INVITE
   *   headers — a SIP-only addition).
   * @returns A `[sessionId, error]` pair; `error` is null on success.
   */
  async startDialout(settings: SIPDialoutSettings | null = null): Promise<[string, string | null]> {
    const s = settings ?? {};
    if (this.#connection.hasActiveCall) {
      return ["", "transport already has an active call"];
    }
    let uri = s.sipUri;
    const phone = s.phoneNumber;
    if (!uri && phone) {
      if (!this._params.trunk) {
        return ["", "phoneNumber dial-out requires SIPParams.trunk"];
      }
      uri = `sip:${phone}@${this._params.trunk}`;
    }
    if (!uri) {
      return ["", "settings must include 'sipUri' or 'phoneNumber'"];
    }
    let sessionId: string;
    try {
      const video = s.video ?? false;
      sessionId = await this.#connection.dial(uri, {
        headers: s.headers ?? null,
        video: typeof video === "string" ? video : Boolean(video),
      });
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} unable to start dialout: ${errorText(e)}`);
      return ["", errorText(e)];
    }
    this._dialOutSessionId = sessionId;
    this.#dialoutProgressed = false;
    return [sessionId, null];
  }

  /**
   * Stop a dial-out call.
   *
   * @param participantId The dial-out call's session id.
   * @returns An error description, or null on success.
   */
  async stopDialout(participantId: string | null | undefined): Promise<string | null> {
    if (!participantId || participantId !== this.#connection.sessionId) {
      return "no such dial-out session";
    }
    try {
      await this.#connection.hangup();
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    return null;
  }

  /**
   * Set the custom headers for the message that ends the active call.
   *
   * A contact-center platform reads from the bot's BYE where to route the caller next. The headers
   * are sent however the call ends: on an `EndFrame`, on `stopDialout()`, when the pipeline is
   * cancelled, when the call receives no audio for `rtpTimeout` seconds, and on the answer to the
   * far end's own hang-up. Call it at any time once the call is connected; each call replaces the
   * headers set before, and null clears them. A SIP-only addition; see
   * `SIPConnection.setHangupHeaders`.
   *
   * @example
   * await transport.setHangupHeaders({ "X-RouteType": "queue", "X-RouteValue": "billing" });
   * await task.queueFrames([new TTSSpeakFrame({ text: "Connecting you now." }), new EndFrame()]);
   *
   * @param headers Header names to values, or null to send none.
   * @returns An error description, or null on success.
   */
  async setHangupHeaders(headers: Record<string, string> | null): Promise<string | null> {
    try {
      await this.#connection.setHangupHeaders(headers);
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    return null;
  }

  /**
   * Send DTMF tones on the active call.
   *
   * The wire method is a property of the connection's account (`new SIPConnection({ dtmfMode })`),
   * not a per-request choice as it is on Daily: a `method` in the settings is validated against
   * the connection's mode rather than switching it.
   *
   * @param settings `tones` (the digits); optional `sessionId` (defaults to the transport's live
   *   call) and `method` (`"telephone-event"` or `"sip-info"`; must match the connection's
   *   `dtmfMode`).
   * @returns An error description, or null on success.
   */
  async sendDtmf(
    settings: { tones?: string; sessionId?: string; method?: string } | null,
  ): Promise<string | null> {
    const s = settings ?? {};
    const sessionId = s.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't send DTMF if 'sessionId' is not set";
    }
    if (sessionId !== this.#connection.sessionId) {
      return "no such session";
    }
    const method = s.method;
    if (method !== undefined && method !== null) {
      const allowedModes: Record<string, string[]> = {
        "telephone-event": ["rtpevent", "auto"],
        "sip-info": ["info", "auto"],
      };
      const modes = Object.hasOwn(allowedModes, method) ? allowedModes[method] : undefined;
      if (modes === undefined) {
        return `unknown DTMF method '${method}'`;
      }
      if (!modes.includes(this.#connection.dtmfMode)) {
        return (
          `connection is configured for '${this.#connection.dtmfMode}' DTMF; ` +
          `construct SIPConnection({ dtmfMode }) to use '${method}'`
        );
      }
    }
    const tones = s.tones;
    if (!tones) {
      return "Can't send DTMF if 'tones' is not set";
    }
    try {
      await this.#connection.sendDtmf(tones);
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    return null;
  }

  /**
   * Transfer the call the way Daily's infrastructure would; not supported yet.
   *
   * Daily's `sip_call_transfer` re-anchors the call inside its cloud, needing nothing from the far
   * end. A user agent has no such infrastructure, and quietly substituting a REFER (which requires
   * far-end support and different semantics) would mislead; until mediated transfer lands — the
   * bot bridging both legs itself — this returns an error. Use `sipRefer` for a blind SIP REFER,
   * or `sipAttendedTransfer` for a consult-then-splice REFER with Replaces.
   *
   * @param _settings Ignored until mediated transfer lands.
   * @returns The not-supported error description.
   */
  async sipCallTransfer(_settings?: unknown): Promise<string | null> {
    return (
      "sip_call_transfer is not supported yet: a SIP user agent has no cloud to " +
      "re-anchor media through. Use sip_refer (SIP REFER), or wait for mediated " +
      "transfer."
    );
  }

  /**
   * Send a SIP REFER for the call (blind transfer).
   *
   * The caller is asked to call `toEndPoint` itself; on success this call closes. Needs a peer
   * that processes REFER — a SIP PBX or registrar, not a carrier PSTN trunk. For a transfer that
   * confirms the target answered first, see `sipAttendedTransfer`.
   *
   * `sipHeaders` carries call context to the destination, so the caller does not have to repeat
   * it: a contact center's `User-to-User` data, or a case number in an `X-` header. The headers
   * travel attached to the destination URI, and the far end sets them on the call it places. Put
   * them all in `sipHeaders`: a `toEndPoint` that already carries headers (after a `?`) is refused
   * when `sipHeaders` is given too.
   *
   * @example
   * await transport.sipRefer({
   *   toEndPoint: "sip:agents@pbx.example.com",
   *   sipHeaders: { "User-to-User": "56a390f3;encoding=hex", "X-Case": "1234" },
   * });
   *
   * @param settings `toEndPoint` (the destination URI); optional `sessionId` and `sipHeaders`
   *   (header names to values).
   * @returns An error description, or null on success.
   */
  async sipRefer(settings: SIPTransferSettings | null): Promise<string | null> {
    return await this.#refer(settings);
  }

  /**
   * Attended transfer: dial a target, confirm it answers, then splice.
   *
   * Places a consultation call to `toEndPoint`, waits for it to be answered, then sends a REFER
   * with a Replaces header on the active call so the two peers connect directly. On success both
   * of the transport's legs close — the parties now talk without the bot — and the active call's
   * close is reported with reason `"transferred"`.
   *
   * Unlike `sipRefer`, the target is confirmed up before the caller is moved. Both transfers are
   * REFER-based and need a peer that processes REFER/Replaces — a SIP PBX or registrar
   * (FreeSWITCH, Asterisk, Kamailio), **not** a carrier PSTN trunk. A SIP-only addition
   * (DailyTransport has no attended-transfer verb); for the cloud-mediated transfer that needs
   * nothing from the far end, see `sipCallTransfer`.
   *
   * @param settings `toEndPoint` (the target URI); optional `sessionId` (the leg to transfer;
   *   defaults to the active call) and `sipHeaders` (header names to values), sent on the
   *   consultation call so the target has the call's context when it rings.
   * @returns An error description, or null on success.
   */
  async sipAttendedTransfer(settings: SIPTransferSettings | null): Promise<string | null> {
    const s = settings ?? {};
    const sessionId = s.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't transfer SIP call if 'sessionId' is not set";
    }
    if (sessionId !== this.#connection.sessionId) {
      return "no such session";
    }
    const toEndPoint = s.toEndPoint;
    if (!toEndPoint) {
      return "Can't transfer SIP call if 'toEndPoint' is not set";
    }
    let sipHeaders: Record<string, string> | null;
    try {
      sipHeaders = _validateHeaders(s.sipHeaders);
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    // The consult leg is a sibling connection on the same account (a shared, already-registered
    // UA); it is dialed, spliced, and torn down entirely within this call, so the bot never
    // addresses it directly.
    const consult = this.#connection.consultConnection();
    try {
      await consult.connect();
      await consult.dial(toEndPoint, { headers: sipHeaders });
      await consult.waitEstablished();
    } catch (e) {
      rethrowIfCancelled(e);
      // The splice never started, so the active call is untouched.
      await this.#teardownConsult(consult);
      return errorText(e);
    }
    try {
      await this.#connection.attendedTransfer(consult);
    } catch (e) {
      rethrowIfCancelled(e);
      await this.#teardownConsult(consult);
      // attendedTransfer holds the active call before the REFER; a failed splice leaves it on
      // hold, so resume it to keep talking to the caller.
      if (this.#connection.hasActiveCall) {
        try {
          await this.#connection.resume();
        } catch (resumeError) {
          rethrowIfCancelled(resumeError);
          logger.debug(`${this} resume after failed transfer: ${errorText(resumeError)}`);
        }
      }
      return errorText(e);
    }
    // Success: the active call has already closed with reason "transferred" (attendedTransfer
    // completes only once it does). The consult leg's own close follows from the peer's Replaces;
    // a BYE from us now only tears down that already-replaced dialog, so releasing it here is
    // safe.
    await this.#teardownConsult(consult);
    return null;
  }

  async #teardownConsult(consult: SIPConnection): Promise<void> {
    // Hang up whatever consult leg survives and release its runtime owner; never let teardown
    // throw out of a transfer method (which must return an error string, not throw). A no-op if
    // connect never succeeded.
    try {
      await consult.disconnect();
    } catch (e) {
      rethrowIfCancelled(e);
      logger.debug(`${this} consult leg teardown: ${errorText(e)}`);
    }
  }

  /**
   * Ask the far end for a video keyframe (SIP-only addition).
   *
   * Useful for a consumer joining mid-stream that wants a decodable starting point sooner than the
   * next natural keyframe.
   */
  async requestKeyframe(): Promise<void> {
    await this.#connection.requestKeyframe();
  }

  /**
   * Change the call's video direction mid-call (SIP-only addition).
   *
   * Renegotiates with a re-INVITE: `"sendrecv"` brings video up, `"inactive"` takes it down,
   * leaving the audio call untouched. The call must carry a video stream — dialed with a `video`
   * setting, or answered to a video offer. Right after establishment the error may say "retry
   * shortly" (the ACK is still in flight); the staged direction is kept, so calling again
   * converges.
   *
   * @param direction `"sendrecv"`, `"sendonly"`, `"recvonly"` or `"inactive"`.
   * @returns An error description, or null on success.
   */
  async setVideoDirection(direction: string): Promise<string | null> {
    if (!this.#connection.hasActiveCall) {
      return "transport has no active call";
    }
    try {
      await this.#connection.setVideoDirection(direction);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} unable to set video direction: ${errorText(e)}`);
      return errorText(e);
    }
    return null;
  }

  /**
   * Bring video up mid-call; `setVideoDirection("sendrecv")`.
   *
   * @returns An error description, or null on success.
   */
  async addVideo(): Promise<string | null> {
    return await this.setVideoDirection("sendrecv");
  }

  /**
   * Take video down mid-call; `setVideoDirection("inactive")`.
   *
   * @returns An error description, or null on success.
   */
  async removeVideo(): Promise<string | null> {
    return await this.setVideoDirection("inactive");
  }

  async #refer(settings: SIPTransferSettings | null): Promise<string | null> {
    const s = settings ?? {};
    const sessionId = s.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't transfer SIP call if 'sessionId' is not set";
    }
    if (sessionId !== this.#connection.sessionId) {
      return "no such session";
    }
    const toEndPoint = s.toEndPoint;
    if (!toEndPoint) {
      return "Can't transfer SIP call if 'toEndPoint' is not set";
    }
    let sipHeaders: Record<string, string> | null;
    try {
      sipHeaders = _validateHeaders(s.sipHeaders);
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    if (sipHeaders && toEndPoint.includes("?")) {
      return (
        "SIP headers were given in both toEndPoint and sipHeaders: " + "put them all in sipHeaders"
      );
    }
    try {
      await this.#connection.transfer(toEndPoint, { headers: sipHeaders });
    } catch (e) {
      rethrowIfCancelled(e);
      return errorText(e);
    }
    return null;
  }

  //
  // Connection event translation
  //

  #participant(data: Record<string, any>): Record<string, any> {
    const userName = data.displayName || data.sipFrom || (data.destination ?? null);
    return { id: data.sessionId ?? null, info: { userName } };
  }

  /** Fire `on_before_leave` once; called by the input and output halves as they tear down. */
  async _beforeLeave(): Promise<void> {
    if (this.#left) return;
    this.#left = true;
    await this._callEventHandler("on_before_leave");
  }

  /** Fire `on_error`; called by the input and output halves when connecting fails. */
  async _reportError(error: string): Promise<void> {
    await this._callEventHandler("on_error", error);
  }

  async #onConnected(_connection: SIPConnection): Promise<void> {
    await this._callEventHandler("on_connected");
  }

  async #onDisconnected(_connection: SIPConnection): Promise<void> {
    await this._callEventHandler("on_left");
  }

  async #onRegistered(_connection: SIPConnection, aor: string): Promise<void> {
    await this._callEventHandler("on_dialin_ready", aor);
  }

  async #onIncoming(connection: SIPConnection, data: Record<string, any>): Promise<void> {
    this._dialInSessionId = data.sessionId || "";
    if (!this._params.autoAnswer) return;
    const video = this._params.videoInEnabled || this._params.videoOutEnabled;
    try {
      await connection.answer({ video });
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this} unable to answer incoming call: ${errorText(e)}`);
      await this._callEventHandler("on_dialin_error", this.#errorData(data, errorText(e)));
    }
  }

  #dialoutData(data: Record<string, any>): Record<string, any> {
    return {
      sessionId: data.sessionId ?? null,
      sipCallId: data.sipCallId ?? null,
      origin: data.origin ?? null,
      destination: data.destination ?? null,
    };
  }

  async #onCallProgress(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    await this._callEventHandler("on_call_state_updated", "ringing");
    if (data.direction === "out" && !this.#dialoutProgressed) {
      this.#dialoutProgressed = true;
      await this._callEventHandler("on_dialout_connected", this.#dialoutData(data));
    }
  }

  async #onCallEstablished(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    await this._callEventHandler("on_call_state_updated", "established");
    if (data.direction === "in") {
      await this._callEventHandler("on_dialin_connected", data);
    } else {
      await this._callEventHandler("on_dialout_answered", this.#dialoutData(data));
    }
    const participant = this.#participant(data);
    if (!this.#otherParticipantHasJoined) {
      this.#otherParticipantHasJoined = true;
      await this._callEventHandler("on_first_participant_joined", participant);
    }
    await this._callEventHandler("on_participant_joined", participant);
    await this._callEventHandler("on_client_connected", participant);
    if (this._input) {
      await this._input.pushFrame(new ClientConnectedFrame());
    }
  }

  async #onCallClosed(connection: SIPConnection, data: Record<string, any>): Promise<void> {
    await this._callEventHandler("on_call_state_updated", "closed");
    // Next call on this transport gets its own on_first_participant_joined.
    this.#otherParticipantHasJoined = false;
    const stats = connection.finalStats;
    if (stats !== null) {
      await this._callEventHandler("on_call_quality_stats", stats);
    }
    // A completed transfer (blind REFER or attended Replaces) closes the active call by protocol;
    // the connection flags it from the call's close cause, so report "transferred" to distinguish
    // it from a hangup — and a caller hangup racing the REFER is correctly not flagged.
    const transferred = Boolean(data.transferred);
    if (data.direction === "in") {
      this._dialInSessionId = "";
      const stopped: Record<string, any> = {};
      for (const [k, v] of Object.entries(data)) {
        if (k !== "established" && k !== "direction" && k !== "transferred") stopped[k] = v;
      }
      if (transferred) {
        stopped.reason = "transferred";
      }
      await this._callEventHandler("on_dialin_stopped", stopped);
    } else {
      this._dialOutSessionId = "";
      // Fire unconditionally, mirroring on_dialin_stopped above: a dial-out that closes before
      // connect (never established) must still signal its end, or a bot that tears down on this
      // event would hang on the close.
      const stopped = this.#dialoutData(data);
      stopped.reason = transferred ? "transferred" : (data.reason ?? "");
      await this._callEventHandler("on_dialout_stopped", stopped);
    }
    if (data.established) {
      const participant = this.#participant(data);
      await this._callEventHandler("on_participant_left", participant, "leftCall");
      await this._callEventHandler("on_client_disconnected", participant);
    }
  }

  async #onCallFailed(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    this._dialOutSessionId = "";
    const error = {
      sessionId: data.sessionId ?? null,
      errorMsg: data.message ?? "",
      error: data.error ?? null,
    };
    await this._callEventHandler("on_dialout_error", error);
  }

  async #onInfo(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    // A received SIP INFO request, passed on as it arrived: sessionId, contentType and the raw
    // body. DTMF sent as INFO is not one of these; it arrives through #onDtmf.
    await this._callEventHandler("on_sip_info", data);
  }

  async #onDtmf(
    _connection: SIPConnection,
    digitEvent: { digit: string },
    sessionId: string,
  ): Promise<void> {
    // No "method" key: the binding's DigitEvent does not say how the digit arrived, and guessing
    // would fake Daily's field.
    const data = { sessionId, tone: digitEvent.digit };
    await this._callEventHandler("on_dtmf_event", data);
    const button = (Object.values(KeypadEntry) as string[]).includes(digitEvent.digit)
      ? (digitEvent.digit as KeypadEntry)
      : null;
    if (button === null) {
      // RFC 4733 defines A-D, but KeypadEntry (and every dialpad) does not.
      logger.debug(`${this} dropping non-keypad DTMF digit: '${digitEvent.digit}'`);
      return;
    }
    if (this._input) {
      await this._input.pushFrame(new InputDTMFFrame({ button }));
    }
  }

  async #onRemoteHold(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    const participant = this.#participant(data);
    participant.media = { onHold: data.on ?? false };
    await this._callEventHandler("on_participant_updated", participant);
  }

  async #onRenegotiated(_connection: SIPConnection, data: Record<string, any>): Promise<void> {
    // Media state changed mid-call (video added or removed, a direction change) — the same signal
    // Daily maps to a participant update.
    await this._callEventHandler("on_participant_updated", this.#participant(data));
  }

  async #onAudioWarning(
    _connection: SIPConnection,
    warning: unknown,
    direction: string,
    sessionId: string,
  ): Promise<void> {
    const data = { sessionId, errorMsg: String(warning) };
    if (direction === "in") {
      await this._callEventHandler("on_dialin_warning", data);
    } else {
      await this._callEventHandler("on_dialout_warning", data);
    }
  }

  #errorData(data: Record<string, any>, message: string): Record<string, any> {
    return { sessionId: data.sessionId ?? null, errorMsg: message };
  }
}

/** Settings of `SIPTransport.sipRefer` and `sipAttendedTransfer`. */
export interface SIPTransferSettings {
  toEndPoint?: string;
  sessionId?: string;
  sipHeaders?: Record<string, unknown> | null;
}

/** An error's message, the way Python's `str(e)` reads. */
function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
