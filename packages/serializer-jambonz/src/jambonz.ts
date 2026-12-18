// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/serializers/jambonz.py

/** jambonz WebSocket frame serializer for audio streaming. */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import {
  CancelFrame,
  EndFrame,
  type Frame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameSerializer,
  FrameSerializerInputParams,
  type FrameSerializerInputParamsOptions,
  type FrameSerializerOptions,
  type SerializedData,
} from "@pipedog/core/serializers/base_serializer";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps as jsonDumps, pyJsonLoads, pyNumberRepr } from "@pipedog/core/utils/py_json";

export interface JambonzFrameSerializerInputParamsOptions
  extends FrameSerializerInputParamsOptions {
  /** See {@link JambonzFrameSerializerInputParams.disconnectOnEnd}. */
  disconnectOnEnd?: boolean;
}

/**
 * Configuration parameters for JambonzFrameSerializer.
 *
 * - `audioInSampleRate`: Override for the rate jambonz is forking at.
 *   Leave as null so the rate is taken from the connection's
 *   preamble, which is what the `listen` verb actually negotiated.
 * - `audioOutSampleRate`: Rate jambonz reads the audio sent back at, the
 *   verb's `bidirectionalAudio.sampleRate`. Leave as null to send at
 *   the preamble's rate, which is right when the verb sets both rates
 *   to the same value.
 * - `disconnectOnEnd`: Whether to send `disconnect` when the pipeline
 *   ends, which ends the `listen` verb so jambonz runs the verb's
 *   `actionHook` or hangs up. The jambonz equivalent of Twilio's
 *   `auto_hang_up`, and unlike it needs no API credentials.
 *   Defaults to true.
 */
export class JambonzFrameSerializerInputParams extends FrameSerializerInputParams {
  disconnectOnEnd: boolean;

  constructor(options: JambonzFrameSerializerInputParamsOptions = {}) {
    super(options);
    this.disconnectOnEnd = options.disconnectOnEnd ?? true;
  }
}

export interface JambonzFrameSerializerOptions extends FrameSerializerOptions {
  /** Configuration parameters. */
  params?: JambonzFrameSerializerInputParams | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python `repr()` of a str. */
function pyStrRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + quote;
}

/** Python `repr()` of a JSON value, for log lines. */
function pyRepr(value: unknown): string {
  if (typeof value === "string") return pyStrRepr(value);
  if (value === true) return "True";
  if (value === false) return "False";
  if (value === null || value === undefined) return "None";
  if (typeof value === "number") return pyNumberRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyStrRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

/** Python truthiness of a JSON value. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0) return false;
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

const KEYPAD_VALUES: readonly string[] = Object.values(KeypadEntry);

/**
 * Serializer for the jambonz `listen` verb's WebSocket protocol.
 *
 * jambonz forks call audio to a WebSocket through the `listen` verb, with
 * `bidirectionalAudio` providing the return path. The wire format differs
 * from the other telephony serializers in five ways:
 *
 * - **Audio has no envelope.** Audio arrives and leaves as raw 16-bit signed
 *   little-endian mono PCM, not base64 inside a JSON event.
 * - **Text and audio share the socket.** The first text frame is the
 *   preamble; later ones are events. With `passDtmf` set, a digit arrives
 *   as `{"event": "dtmf", "dtmf": "5", ...}`, and `mark` and `playDone`
 *   replies arrive the same way. Only the first is read as the preamble, so
 *   an event cannot overwrite the call's identifiers.
 * - **The audio geometry is per call.** The verb's `sampleRate` and
 *   `mixType` are stated by the server in a JSON preamble sent before any
 *   audio, so both are read from the connection rather than configured here.
 *   The return path's rate is not in the preamble.
 *   Only `mono` is handled, and the other two are refused for different
 *   reasons. `stereo` sends both legs as two interleaved channels, which
 *   read as mono would play at double speed with the channels alternating.
 *   `mixed` is a single channel, so it would be interpreted correctly --
 *   but it is both legs summed together, which means it carries the bot's
 *   own audio back to it.
 * - **The bot can end the call.** Sending `disconnect` ends the `listen`
 *   verb, after which jambonz runs the verb's `actionHook` if it has one
 *   and otherwise hangs up. No API credentials are involved, unlike Twilio.
 * - **Interruptions need no gap.** `killAudio` flushes playing and
 *   buffered audio, and jambonz reads the socket on a single loop, so binary
 *   frames sent after it are queued normally rather than racing it. Pipecat's
 *   transport sends sequentially and drops its own queued output on an
 *   interruption, so sending `killAudio` is sufficient on its own.
 *
 * The verb needs three things set explicitly:
 *
 * ```json
 * {
 *     "verb": "listen",
 *     "url": "wss://your-bot.example.com/ws",
 *     "sampleRate": 16000,
 *     "mixType": "mono",
 *     "bidirectionalAudio": {
 *         "enabled": true,
 *         "streaming": true,
 *         "sampleRate": 16000
 *     }
 * }
 * ```
 *
 * - `streaming` defaults to **false**, and binary audio sent back is
 *   ignored entirely while it is. Nothing reports this; the caller simply
 *   hears nothing.
 * - `sampleRate` defaults to **8000**. The other allowed values are 16000,
 *   24000, 48000 and 64000.
 * - `bidirectionalAudio.sampleRate` has no default. Omitted, the audio you
 *   send is read at the call's negotiated codec rate -- 8 kHz for PCMU and
 *   PCMA, higher for a wideband codec -- so it depends on the carrier and
 *   should always be stated.
 *
 *   jambonz reads the audio sent back at `bidirectionalAudio.sampleRate`,
 *   whatever `sampleRate` is, and nothing on the connection reports it.
 *   The serializer sends at the `sampleRate` it read from the preamble,
 *   unless `audioOutSampleRate` is set. **So set
 *   `bidirectionalAudio.sampleRate` to the same value as `sampleRate`,
 *   or set `audioOutSampleRate` to it.** Mismatched, playback runs fast
 *   or slow.
 *
 * @example
 * ```ts
 * const serializer = new JambonzFrameSerializer();
 * ```
 *
 * Docs: https://docs.jambonz.org/verbs/verbs/listen
 */
export class JambonzFrameSerializer extends FrameSerializer {
  /** Upstream's nested `JambonzFrameSerializer.InputParams`. */
  static override InputParams = JambonzFrameSerializerInputParams;

  declare protected _params: JambonzFrameSerializerInputParams;

  // Left unset until the preamble arrives rather than defaulting, so a
  // connection without one fails loudly instead of resampling from a rate
  // that was never negotiated.
  #preambleSampleRate: number | null = null;

  #callSid: string | null = null;
  #traceId: string | null = null;
  #callMeta: Record<string, unknown> = {};
  // jambonz sends exactly one preamble, immediately, and every text frame
  // after it is an event. Without this, a DTMF digit went through the
  // preamble handler and replaced the call's identifiers with None.
  #preambleSeen = false;
  // EndFrame and CancelFrame can both arrive on one shutdown, and a
  // second disconnect would be sent on a socket jambonz has closed.
  #disconnectSent = false;
  #mixType: string | null = null;
  // The preamble arrives once but audio arrives fifty times a second, so
  // an unusable mixType has to be reported once rather than per frame.
  #warnedMixType = false;

  /**
   * Initialize the JambonzFrameSerializer.
   *
   * @param options.params Configuration parameters. Other options are passed to FrameSerializer.
   */
  constructor(options: JambonzFrameSerializerOptions = {}) {
    const params = options.params ?? new JambonzFrameSerializerInputParams();
    super({ ...options, params });
    this._params = params;
  }

  /** The rate jambonz is forking this call at, configured or from the preamble. */
  override get audioInSampleRate(): number | null {
    return this._params.audioInSampleRate || this.#preambleSampleRate;
  }

  /** The rate jambonz reads the bot's audio at, configured or from the preamble. */
  override get audioOutSampleRate(): number | null {
    return this._params.audioOutSampleRate || this.#preambleSampleRate;
  }

  /** The channel layout jambonz stated in the preamble, if it stated one. */
  get mixType(): string | null {
    return this.#mixType;
  }

  /** The jambonz call identifier, for correlating with jambonz logs. */
  get callSid(): string | null {
    return this.#callSid;
  }

  /** The jambonz trace identifier, for correlating with jambonz logs. */
  get traceId(): string | null {
    return this.#traceId;
  }

  /** The full preamble, for fields this class does not expose. */
  get callMeta(): Record<string, unknown> {
    return { ...this.#callMeta };
  }

  /**
   * Serialize a Pipecat frame to the jambonz WebSocket format.
   *
   * Audio is returned as `Uint8Array`; a `string` would be delivered as a text
   * frame, which jambonz interprets as a command rather than as audio.
   *
   * @param frame The Pipecat frame to serialize.
   * @returns Raw PCM bytes for audio, a JSON string for commands, or an empty
   *   list when there is nothing to send.
   */
  async serialize(frame: Frame): Promise<SerializedData[]> {
    if (
      this._params.disconnectOnEnd &&
      !this.#disconnectSent &&
      (frame instanceof EndFrame || frame instanceof CancelFrame)
    ) {
      this.#disconnectSent = true;
      return [jsonDumps({ type: "disconnect" })];
    }

    if (frame instanceof InterruptionFrame) {
      await this._resetAudioOut();
      return [jsonDumps({ type: "killAudio" })];
    }

    if (frame instanceof OutputAudioRawFrame) {
      if (this.audioOutSampleRate === null) {
        logger.warning("Dropping audio: no jambonz audio preamble has arrived yet.");
        return [];
      }

      const data = await this._resampleAudioOut(frame);
      if (data.length === 0) {
        // Ignoring in case we don't have audio
        return [];
      }
      return [data];
    }

    if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      if (this.shouldIgnoreFrame(frame)) {
        return [];
      }
      return [jsonDumps(frame.message)];
    }

    return [];
  }

  /**
   * Deserialize jambonz WebSocket data to Pipecat frames.
   *
   * The first text frame is the preamble, which carries the negotiated
   * audio geometry and the call's identifiers. Later text frames are
   * events: a DTMF digit becomes an InputDTMFFrame, and anything else is
   * ignored. Binary data is raw PCM.
   *
   * @param data The raw WebSocket data from jambonz.
   * @returns An InputAudioRawFrame for audio, an InputDTMFFrame for a digit, or
   *   an empty list for the preamble, for events this does not handle,
   *   and for audio that cannot yet be interpreted.
   */
  async deserialize(data: SerializedData): Promise<Frame[]> {
    if (typeof data === "string") {
      if (!this.#preambleSeen) {
        // Set whether or not it parses: jambonz sends one preamble and
        // it is this frame, so a later event must never be read as one.
        this.#preambleSeen = true;
        this.#handlePreamble(data);
        return [];
      }
      const frame = this.#handleEvent(data);
      return frame ? [frame] : [];
    }

    if (this.audioInSampleRate === null) {
      logger.warning("Dropping audio: no jambonz audio preamble has arrived yet.");
      return [];
    }

    if (this.#mixType !== null && this.#mixType !== "mono") {
      if (!this.#warnedMixType) {
        this.#warnedMixType = true;
        // The two layouts are unusable for different reasons, and the
        // reason is what tells someone which knob to turn.
        const why =
          this.#mixType === "mixed"
            ? "it is both legs summed into one channel, so it carries the bot's own audio back to it"
            : "it interleaves two channels, which read as mono plays at double speed with the channels alternating";
        logger.warning(
          `Dropping audio: jambonz is sending mixType=${pyRepr(this.#mixType)} and ${why}. ` +
            "Set mixType to 'mono' on the listen verb.",
        );
      }
      return [];
    }

    const audio = await this._resampleAudioIn(data);
    if (audio.length === 0) {
      // Ignoring in case we don't have audio
      return [];
    }

    return [new InputAudioRawFrame({ audio, numChannels: 1, sampleRate: this._sampleRate })];
  }

  /** Read a text frame that arrived after the preamble. */
  #handleEvent(raw: string): Frame | null {
    let event: unknown;
    try {
      event = pyJsonLoads(raw);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.debug("Ignoring an undecodable text frame from jambonz.");
      return null;
    }
    if (!isRecord(event)) {
      return null;
    }

    // The digit is keyed on "event" and carries the digit directly, unlike
    // Twilio's nested {"event": "dtmf", "dtmf": {"digit": ...}}.
    if (event.event === "dtmf") {
      const digit = event.dtmf;
      if (typeof digit !== "string" || !KEYPAD_VALUES.includes(digit)) {
        logger.debug(
          `Ignoring a DTMF digit jambonz sent that is not on a keypad: ${pyRepr(digit)}`,
        );
        return null;
      }
      return new InputDTMFFrame({ button: digit as KeypadEntry });
    }

    // mark and playDone replies, and anything jambonz adds later. Debug
    // rather than warning: these are normal traffic, not faults.
    const kind = pyTruthy(event.type) ? event.type : event.event;
    logger.debug(`Ignoring an unhandled jambonz event: ${pyRepr(kind)}`);
    return null;
  }

  /** Read the JSON frame jambonz sends before the audio starts. */
  #handlePreamble(raw: string): void {
    let meta: unknown;
    try {
      meta = pyJsonLoads(raw);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning("Ignoring an undecodable text frame from jambonz.");
      return;
    }
    if (!isRecord(meta)) {
      return;
    }

    this.#callMeta = meta;
    this.#callSid = (meta.callSid ?? null) as string | null;
    this.#traceId = (meta.traceId ?? null) as string | null;

    const mixType = meta.mixType;
    if (typeof mixType === "string" && mixType) {
      this.#mixType = mixType;
    }

    const rate = meta.sampleRate;
    if (typeof rate === "number" && Number.isInteger(rate) && rate > 0) {
      this.#preambleSampleRate = rate;
      logger.debug(`jambonz is forking this call at ${rate} Hz.`);
    }
  }
}
