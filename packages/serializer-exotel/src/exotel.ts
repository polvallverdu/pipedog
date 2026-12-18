// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/serializers/exotel.py

/** Exotel Media Streams serializer for Pipecat. */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import {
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
import { base64ToBytes, bytesToBase64 } from "@pipedog/core/utils/base64";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps as jsonDumps, pyJsonLoads, pyNumberRepr } from "@pipedog/core/utils/py_json";

export interface ExotelFrameSerializerInputParamsOptions
  extends FrameSerializerInputParamsOptions {}

/**
 * Configuration parameters for ExotelFrameSerializer.
 *
 * - `audioInSampleRate`: Sample rate of the audio Exotel sends, defaults to 8000 Hz.
 * - `audioOutSampleRate`: Sample rate of the audio sent to Exotel, defaults to 8000 Hz.
 * - `ignoreRtviMessages`: Inherited from base FrameSerializer, defaults to true.
 */
// Upstream's deprecated `exotel_sample_rate` and `sample_rate` are not ported.
export class ExotelFrameSerializerInputParams extends FrameSerializerInputParams {
  constructor(options: ExotelFrameSerializerInputParamsOptions = {}) {
    super({
      ...options,
      audioInSampleRate: options.audioInSampleRate ?? 8000,
      audioOutSampleRate: options.audioOutSampleRate ?? 8000,
    });
  }
}

export interface ExotelFrameSerializerOptions extends FrameSerializerOptions {
  /** The Exotel Media Stream SID. */
  streamSid: string;
  /** The associated Exotel Call SID (optional, not used in this implementation). */
  callSid?: string | null;
  /** Configuration parameters. */
  params?: ExotelFrameSerializerInputParams | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

/** Python `obj.get(key, default)`: raises when `obj` is not a dict. */
function dictGet(obj: unknown, key: string, defaultValue: unknown = null): unknown {
  if (!isRecord(obj)) {
    throw new TypeError(`'${pyTypeName(obj)}' object has no attribute 'get'`);
  }
  return key in obj ? obj[key] : defaultValue;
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

/** Python `repr()` of a JSON value (dicts, lists, str, numbers, bools, None). */
function pyRepr(value: unknown): string {
  if (typeof value === "string") return pyStrRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyStrRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  }
  return pyStr(value);
}

/** Python `str()` of a JSON value, for log lines. */
function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === true) return "True";
  if (value === false) return "False";
  if (value === null || value === undefined) return "None";
  if (typeof value === "number") return pyNumberRepr(value);
  return pyRepr(value);
}

const KEYPAD_VALUES: readonly string[] = Object.values(KeypadEntry);

/**
 * Serializer for Exotel Media Streams WebSocket protocol.
 *
 * This serializer handles converting between Pipecat frames and Exotel's
 * WebSocket media streams protocol. It supports audio conversion and DTMF events.
 *
 * Note: Ref docs for events:
 * https://support.exotel.com/support/solutions/articles/3000108630-working-with-the-stream-and-voicebot-applet
 */
export class ExotelFrameSerializer extends FrameSerializer {
  /** Upstream's nested `ExotelFrameSerializer.InputParams`. */
  static override InputParams = ExotelFrameSerializerInputParams;

  declare protected _params: ExotelFrameSerializerInputParams;

  protected _streamSid: string;
  protected _callSid: string | null;

  /**
   * Initialize the ExotelFrameSerializer.
   *
   * @param options.streamSid The Exotel Media Stream SID.
   * @param options.callSid The associated Exotel Call SID (optional, not used in this implementation).
   * @param options.params Configuration parameters.
   */
  constructor(options: ExotelFrameSerializerOptions) {
    const params = options.params ?? new ExotelFrameSerializerInputParams();
    super({ ...options, params });
    this._params = params;

    this._streamSid = options.streamSid;
    this._callSid = options.callSid ?? null;
  }

  /**
   * Serializes a Pipecat frame to Exotel WebSocket format.
   *
   * Handles conversion of various frame types to Exotel WebSocket messages.
   *
   * @param frame The Pipecat frame to serialize.
   * @returns The payloads to send, or an empty list if the frame isn't handled.
   */
  async serialize(frame: Frame): Promise<SerializedData[]> {
    if (frame instanceof InterruptionFrame) {
      await this._resetAudioOut();
      const answer = { event: "clear", stream_sid: this._streamSid };
      return [jsonDumps(answer)];
    } else if (frame instanceof OutputAudioRawFrame) {
      const data = await this._resampleAudioOut(frame);
      if (data.length === 0) {
        return [];
      }

      const payload = bytesToBase64(data);

      const answer = {
        event: "media",
        stream_sid: this._streamSid,
        media: { payload },
      };

      return [jsonDumps(answer)];
    } else if (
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
   * Deserializes Exotel WebSocket data to Pipecat frames.
   *
   * Handles conversion of Exotel media events to appropriate Pipecat frames.
   *
   * @param data The raw WebSocket data from Exotel.
   * @returns The Pipecat frame for the Exotel event, or an empty list if unhandled.
   */
  async deserialize(data: SerializedData): Promise<Frame[]> {
    let message: unknown;
    try {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      message = pyJsonLoads(text);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Failed to parse JSON message: ${String(data)}`);
      return [];
    }

    // `dictGet` raises on a non-dict, as upstream's `.get()` does.
    const event = dictGet(message, "event");

    if (event === "media") {
      const payloadBase64 = dictGet(dictGet(message, "media", {}), "payload") as string | null;
      if (!payloadBase64) {
        return [];
      }
      const audio = await this._resampleAudioIn(base64ToBytes(payloadBase64));
      if (audio.length === 0) {
        return [];
      }

      return [
        new InputAudioRawFrame({
          audio,
          numChannels: 1, // Assuming mono audio from Exotel
          sampleRate: this._sampleRate,
        }),
      ];
    } else if (event === "dtmf") {
      const digit = dictGet(dictGet(message, "dtmf", {}), "digit");

      if (typeof digit !== "string" || !KEYPAD_VALUES.includes(digit)) {
        // Handle case where string doesn't match any enum value
        logger.info(`Invalid DTMF digit: ${pyStr(digit)}`);
        return [];
      }
      return [new InputDTMFFrame({ button: digit as KeypadEntry })];
    }

    return [];
  }
}
