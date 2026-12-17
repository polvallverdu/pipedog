// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/daily/transport.py

/**
 * Daily transport implementation for Pipecat.
 *
 * This module provides comprehensive Daily video conferencing integration including
 * audio/video streaming, transcription, recording, dial-in/out functionality, and
 * real-time communication features.
 *
 * Media runs on Daily's native client SDK, `daily-python` (Python: `import daily`).
 * It has no JavaScript equivalent that runs on a server, so the SDK is behind
 * the `DailySdk` interface of `./daily.ts` and is a stub that throws "not
 * ported yet" until an implementation is provided with `setDaily()`.
 */

import {
  abortable,
  callSoon,
  currentSignal,
  Event,
  Future,
  InvalidStateError,
  Queue,
  rethrowIfCancelled,
  sleep,
  type Task,
} from "@pipedog/asyncio";
import { KeypadEntry } from "@pipedog/core/audio/dtmf/types";
import { VADAnalyzer, type VADAnalyzerOptions } from "@pipedog/core/audio/vad/vad_analyzer";
import {
  BotConnectedFrame,
  type CancelFrame,
  ClientConnectedFrame,
  DataFrame,
  type EndFrame,
  type Frame,
  InputAudioRawFrame,
  InputDTMFFrame,
  InputTransportMessageFrame,
  type InputTransportMessageFrameOptions,
  type InterimTranscriptionFrame,
  InterimTranscriptionFrame as InterimTranscriptionFrameCls,
  OutputAudioRawFrame,
  OutputDTMFFrame,
  type OutputDTMFFrameOptions,
  OutputDTMFUrgentFrame,
  type OutputDTMFUrgentFrameOptions,
  OutputImageRawFrame,
  OutputTransportMessageFrame,
  type OutputTransportMessageFrameOptions,
  OutputTransportMessageUrgentFrame,
  type OutputTransportMessageUrgentFrameOptions,
  type SpriteFrame,
  STTMetadataFrame,
  type StartFrame,
  type TranscriptionFrame,
  TranscriptionFrame as TranscriptionFrameCls,
  UserAudioRawFrame,
  UserImageRawFrame,
  UserImageRequestFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { DEEPGRAM_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { Language } from "@pipedog/core/transcriptions/language";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import {
  BaseTransport,
  TransportParams,
  type TransportParamsOptions,
} from "@pipedog/core/transports/base_transport";
import { _captureFramerate, _VideoInSamplers } from "@pipedog/core/transports/video_in_sampler";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";
import { acquires, releases } from "@pipedog/core/utils/shared";
import {
  type AudioData,
  type CallClient,
  type Completion,
  type CustomAudioSource,
  type CustomAudioTrack,
  type CustomVideoSource,
  type CustomVideoTrack,
  type DailyData,
  type DailyLogLevel,
  daily,
  EventHandler,
  type NativeVad,
  type VideoFrame,
  type VirtualSpeakerDevice,
} from "./daily.ts";

export const VAD_RESET_PERIOD_MS = 2000;

/** A Python-style `repr()` of a JSON-like value, for log lines that print dicts. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  }
  return String(value);
}

/** Python's `str()` of a value (dicts and lists print their repr). */
function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Object.prototype) return String(value);
  }
  return pyRepr(value);
}

function isMapping(value: unknown): value is DailyData {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `mapping.get(key)` that does not see the prototype's members. */
function getKey(obj: unknown, key: string): any {
  if (obj !== null && typeof obj === "object" && Object.hasOwn(obj, key)) {
    return (obj as Record<string, unknown>)[key];
  }
  return undefined;
}

export interface DailyOutputTransportMessageFrameOptions
  extends OutputTransportMessageFrameOptions {
  /** Optional ID of the participant this message is for/from. */
  participantId?: string | null;
}

/**
 * Frame for transport messages in Daily calls.
 *
 * - `participantId`: Optional ID of the participant this message is for/from.
 */
export class DailyOutputTransportMessageFrame extends OutputTransportMessageFrame {
  participantId: string | null;

  constructor(options: DailyOutputTransportMessageFrameOptions) {
    super(options);
    this.participantId = options.participantId ?? null;
  }
}

export interface DailyOutputTransportMessageUrgentFrameOptions
  extends OutputTransportMessageUrgentFrameOptions {
  /** Optional ID of the participant this message is for/from. */
  participantId?: string | null;
}

/**
 * Frame for urgent transport messages in Daily calls.
 *
 * - `participantId`: Optional ID of the participant this message is for/from.
 */
export class DailyOutputTransportMessageUrgentFrame extends OutputTransportMessageUrgentFrame {
  participantId: string | null;

  constructor(options: DailyOutputTransportMessageUrgentFrameOptions) {
    super(options);
    this.participantId = options.participantId ?? null;
  }
}

export interface DailyInputTransportMessageFrameOptions extends InputTransportMessageFrameOptions {
  /** Optional ID of the participant this message is for/from. */
  participantId?: string | null;
}

/**
 * Frame for input urgent transport messages in Daily calls.
 *
 * - `participantId`: Optional ID of the participant this message is for/from.
 */
export class DailyInputTransportMessageFrame extends InputTransportMessageFrame {
  participantId: string | null;

  constructor(options: DailyInputTransportMessageFrameOptions) {
    super(options);
    this.participantId = options.participantId ?? null;
  }
}

export interface DailySIPTransferFrameOptions {
  /** SIP call transfer settings. */
  settings?: DailyData;
}

/**
 * SIP call transfer frame for transport queuing.
 *
 * A SIP call transfer that will be queued. The transfer will happen after any
 * preceding audio finishes playing, allowing the bot to complete its current
 * utterance before the transfer occurs.
 *
 * - `settings`: SIP call transfer settings. When it has no `sessionId`, the
 *   transport uses the active dial-out session, then the active dial-in session.
 */
export class DailySIPTransferFrame extends DataFrame {
  settings: DailyData;

  constructor(options: DailySIPTransferFrameOptions = {}) {
    super(options);
    this.settings = options.settings ?? {};
  }
}

export interface DailySIPReferFrameOptions {
  /** SIP REFER settings. */
  settings?: DailyData;
}

/**
 * SIP REFER frame for transport queuing.
 *
 * A SIP REFER that will be queued. The REFER will happen after any preceding
 * audio finishes playing, allowing the bot to complete its current utterance
 * before the REFER occurs.
 *
 * - `settings`: SIP REFER settings. When it has no `sessionId`, the transport
 *   uses the active dial-out session, then the active dial-in session.
 */
export class DailySIPReferFrame extends DataFrame {
  settings: DailyData;

  constructor(options: DailySIPReferFrameOptions = {}) {
    super(options);
    this.settings = options.settings ?? {};
  }
}

export interface DailyUpdateRemoteParticipantsFrameOptions {
  /** See https://reference-python.daily.co/api_reference.html#daily.CallClient.update_remote_participants. */
  remoteParticipants?: DailyData;
}

/**
 * Frame to update remote participants in Daily calls.
 *
 * - `remoteParticipants`: See
 *   https://reference-python.daily.co/api_reference.html#daily.CallClient.update_remote_participants.
 */
export class DailyUpdateRemoteParticipantsFrame extends DataFrame {
  remoteParticipants: DailyData;

  constructor(options: DailyUpdateRemoteParticipantsFrameOptions = {}) {
    super(options);
    this.remoteParticipants = options.remoteParticipants ?? {};
  }
}

export interface DailyOutputDTMFFrameOptions extends OutputDTMFFrameOptions {
  /** Target participant session id. */
  sessionId?: string | null;
  /** Duration of each DTMF digit in milliseconds. */
  digitDurationMs?: number | null;
  /** DTMF delivery method. */
  method?: string | null;
}

/**
 * DTMF output frame with Daily-specific options for transport queuing.
 *
 * A DTMF keypress output that will be queued after any preceding audio has
 * finished playing. Inherits `buttons` from `OutputDTMFFrame`; the extra
 * fields are forwarded to Daily's `send_dtmf` as `sessionId`,
 * `digitDurationMs` and `method`.
 *
 * - `sessionId`: Target participant session id. When `null`, the transport
 *   uses the active dial-out session, then the active dial-in session. If
 *   neither exists, nothing is sent and an error is pushed.
 * - `digitDurationMs`: Duration of each DTMF digit in milliseconds. When
 *   `null`, Daily's default duration is used.
 * - `method`: DTMF delivery method (e.g. `"telephone-event"`, `"sip-info"` or
 *   `auto`). When `null`, Daily's default method is used.
 */
export class DailyOutputDTMFFrame extends OutputDTMFFrame {
  sessionId: string | null;
  digitDurationMs: number | null;
  method: string | null;

  constructor(options: DailyOutputDTMFFrameOptions = {}) {
    super(options);
    this.sessionId = options.sessionId ?? null;
    this.digitDurationMs = options.digitDurationMs ?? null;
    this.method = options.method ?? null;
  }
}

export interface DailyOutputDTMFUrgentFrameOptions extends OutputDTMFUrgentFrameOptions {
  /** Target participant session id. */
  sessionId?: string | null;
  /** Duration of each DTMF digit in milliseconds. */
  digitDurationMs?: number | null;
  /** DTMF delivery method. */
  method?: string | null;
}

/**
 * DTMF output frame with Daily-specific options for immediate sending.
 *
 * A DTMF keypress output that will be sent right away. Inherits `buttons` from
 * `OutputDTMFUrgentFrame`; the extra fields are forwarded to Daily's
 * `send_dtmf` as `sessionId`, `digitDurationMs` and `method`.
 *
 * - `sessionId`: Target participant session id. When `null`, the transport
 *   uses the active dial-out session, then the active dial-in session. If
 *   neither exists, nothing is sent and an error is pushed.
 * - `digitDurationMs`: Duration of each DTMF digit in milliseconds. When
 *   `null`, Daily's default duration is used.
 * - `method`: DTMF delivery method (e.g. `"telephone-event"`, `"sip-info"` or
 *   `auto`). When `null`, Daily's default method is used.
 */
export class DailyOutputDTMFUrgentFrame extends OutputDTMFUrgentFrame {
  sessionId: string | null;
  digitDurationMs: number | null;
  method: string | null;

  constructor(options: DailyOutputDTMFUrgentFrameOptions = {}) {
    super(options);
    this.sessionId = options.sessionId ?? null;
    this.digitDurationMs = options.digitDurationMs ?? null;
    this.method = options.method ?? null;
  }
}

/**
 * Voice Activity Detection analyzer using WebRTC.
 *
 * Implements voice activity detection using Daily's native WebRTC VAD.
 */
export class WebRTCVADAnalyzer extends VADAnalyzer {
  _webrtcVad: NativeVad;

  /**
   * Initialize the WebRTC VAD analyzer.
   *
   * @param options.sampleRate Audio sample rate in Hz.
   * @param options.params VAD configuration parameters.
   */
  constructor(options: VADAnalyzerOptions = {}) {
    super(options);

    this._webrtcVad = daily.Daily.createNativeVad({
      resetPeriodMs: VAD_RESET_PERIOD_MS,
      sampleRate: this.sampleRate,
      channels: 1,
    });
    logger.debug("Loaded native WebRTC VAD");
  }

  /**
   * Get the number of audio frames required for VAD analysis.
   *
   * @returns The number of frames needed (equivalent to 10ms of audio).
   */
  numFramesRequired(): number {
    return Math.trunc(this.sampleRate / 100.0);
  }

  /**
   * Analyze audio buffer and return voice confidence score.
   *
   * @param buffer Audio buffer to analyze.
   * @returns Voice confidence score between 0.0 and 1.0.
   */
  voiceConfidence(buffer: Uint8Array): number {
    let confidence = 0;
    if (buffer.length > 0) {
      confidence = this._webrtcVad.analyzeFrames(buffer);
    }
    return confidence;
  }
}

export interface DailyDialinSettingsOptions {
  /** CallId is represented by UUID and represents the sessionId in the SIP Network. */
  callId?: string;
  /** Call Domain is represented by UUID and represents your Daily Domain on the SIP Network. */
  callDomain?: string;
}

/**
 * Settings for Daily's dial-in functionality.
 *
 * - `callId`: CallId is represented by UUID and represents the sessionId in the SIP Network.
 * - `callDomain`: Call Domain is represented by UUID and represents your Daily Domain on the
 *   SIP Network.
 */
export class DailyDialinSettings {
  callId: string;
  callDomain: string;

  constructor(options: DailyDialinSettingsOptions = {}) {
    this.callId = options.callId ?? "";
    this.callDomain = options.callDomain ?? "";
  }
}

export interface DailyTranscriptionSettingsOptions {
  /** ISO language code for transcription (e.g. "en"). */
  language?: string;
  /** Transcription model to use (e.g. "nova-2-general"). */
  model?: string;
  /** Whether to filter profanity from transcripts. */
  profanityFilter?: boolean;
  /** Whether to redact sensitive information. */
  redact?: boolean;
  /** Whether to use endpointing to determine speech segments. */
  endpointing?: boolean;
  /** Whether to add punctuation to transcripts. */
  punctuate?: boolean;
  /** Whether to include raw response data. */
  includeRawResponse?: boolean;
  /** Additional parameters passed to the Deepgram transcription service. */
  extra?: DailyData;
}

/**
 * Configuration settings for Daily's transcription service.
 *
 * - `language`: ISO language code for transcription (e.g. "en").
 * - `model`: Transcription model to use (e.g. "nova-2-general").
 * - `profanityFilter`: Whether to filter profanity from transcripts.
 * - `redact`: Whether to redact sensitive information.
 * - `endpointing`: Whether to use endpointing to determine speech segments.
 * - `punctuate`: Whether to add punctuation to transcripts.
 * - `includeRawResponse`: Whether to include raw response data.
 * - `extra`: Additional parameters passed to the Deepgram transcription service.
 */
export class DailyTranscriptionSettings {
  language: string;
  model: string;
  profanityFilter: boolean;
  redact: boolean;
  endpointing: boolean;
  punctuate: boolean;
  includeRawResponse: boolean;
  extra: DailyData;

  constructor(options: DailyTranscriptionSettingsOptions = {}) {
    this.language = options.language ?? "en";
    this.model = options.model ?? "nova-2-general";
    this.profanityFilter = options.profanityFilter ?? true;
    this.redact = options.redact ?? false;
    this.endpointing = options.endpointing ?? true;
    this.punctuate = options.punctuate ?? true;
    this.includeRawResponse = options.includeRawResponse ?? true;
    this.extra = options.extra ?? { interim_results: true };
  }

  /**
   * The settings as the dict Daily takes (pydantic's `model_dump(exclude_none=True)`).
   *
   * The keys are Daily's own: `profanity_filter` is snake_case, `includeRawResponse`
   * is camelCase.
   */
  modelDump(): DailyData {
    return {
      language: this.language,
      model: this.model,
      profanity_filter: this.profanityFilter,
      redact: this.redact,
      endpointing: this.endpointing,
      punctuate: this.punctuate,
      includeRawResponse: this.includeRawResponse,
      extra: { ...this.extra },
    };
  }
}

export interface DailyCustomVideoTrackParamsOptions {
  /** Video width in pixels. */
  width?: number;
  /** Video height in pixels. */
  height?: number;
  /** Video color format (e.g., "RGB", "RGBA", "BGRA"). */
  colorFormat?: string;
  /** Optional Daily sendSettings dict for this track. */
  sendSettings?: DailyData | null;
}

/**
 * Configuration for a custom video track.
 *
 * If `sendSettings` is not provided, the track will use the default video
 * publishing settings (framerate, bitrate, codec, etc.).
 *
 * - `width`: Video width in pixels.
 * - `height`: Video height in pixels.
 * - `colorFormat`: Video color format (e.g., "RGB", "RGBA", "BGRA").
 * - `sendSettings`: Optional Daily sendSettings dict for this track.
 *   See https://reference-python.daily.co/types.html#videopublishingsettings
 */
export class DailyCustomVideoTrackParams {
  width: number;
  height: number;
  colorFormat: string;
  sendSettings: DailyData | null;

  constructor(options: DailyCustomVideoTrackParamsOptions = {}) {
    this.width = options.width ?? 1024;
    this.height = options.height ?? 768;
    this.colorFormat = options.colorFormat ?? "RGB";
    this.sendSettings = options.sendSettings ?? null;
  }
}

export interface DailyCustomAudioTrackParamsOptions {
  /** Audio sample rate in Hz. Defaults to transport's output sample rate. */
  sampleRate?: number | null;
  /** Number of audio channels. */
  channels?: number;
  /** Optional Daily sendSettings dict for this track. */
  sendSettings?: DailyData | null;
}

/**
 * Configuration for a custom audio track.
 *
 * If `sendSettings` is not provided, the track will use the default audio
 * publishing settings (bitrate, channel config, etc.).
 *
 * - `sampleRate`: Audio sample rate in Hz. Defaults to transport's output sample rate.
 * - `channels`: Number of audio channels.
 * - `sendSettings`: Optional Daily sendSettings dict for this track.
 *   See https://reference-python.daily.co/types.html#audiopublishingsettings
 */
export class DailyCustomAudioTrackParams {
  sampleRate: number | null;
  channels: number;
  sendSettings: DailyData | null;

  constructor(options: DailyCustomAudioTrackParamsOptions = {}) {
    this.sampleRate = options.sampleRate ?? null;
    this.channels = options.channels ?? 1;
    this.sendSettings = options.sendSettings ?? null;
  }
}

export interface DailyParamsOptions extends TransportParamsOptions {
  /** Daily API base URL. */
  apiUrl?: string;
  /** Daily API authentication key. */
  apiKey?: string;
  /** Receive users' audio in separate tracks. */
  audioInUserTracks?: boolean;
  /** Whether to enable the main camera output track. */
  cameraOutEnabled?: boolean;
  /** Camera output track publishing settings. */
  cameraOutSendSettings?: DailyData | null;
  /** Per-destination configuration for custom audio tracks. */
  customAudioTrackParams?: Record<
    string,
    DailyCustomAudioTrackParams | DailyCustomAudioTrackParamsOptions
  > | null;
  /** Per-destination configuration for custom video tracks. */
  customVideoTrackParams?: Record<
    string,
    DailyCustomVideoTrackParams | DailyCustomVideoTrackParamsOptions
  > | null;
  /** Optional settings for dial-in functionality. */
  dialinSettings?: DailyDialinSettings | DailyDialinSettingsOptions | null;
  /**
   * Expected download bandwidth in bits per second. The SFU starts its
   * estimate of what it can send the bot from this value, so incoming video
   * reaches full quality sooner. `null` keeps Daily's default of 1 Mbps.
   */
  initialReceiveBitrate?: number | null;
  /** Whether to enable the main microphone track. */
  microphoneOutEnabled?: boolean;
  /** Whether to enable speech transcription. */
  transcriptionEnabled?: boolean;
  /** Configuration for transcription service. */
  transcriptionSettings?: DailyTranscriptionSettings | DailyTranscriptionSettingsOptions;
}

/**
 * Configuration parameters for Daily transport.
 *
 * - `apiUrl`: Daily API base URL.
 * - `apiKey`: Daily API authentication key.
 * - `audioInUserTracks`: Receive users' audio in separate tracks.
 * - `cameraOutEnabled`: Whether to enable the main camera output track.
 * - `cameraOutSendSettings`: Camera output track publishing settings.
 * - `customAudioTrackParams`: Per-destination configuration for custom audio tracks.
 * - `customVideoTrackParams`: Per-destination configuration for custom video tracks.
 * - `dialinSettings`: Optional settings for dial-in functionality.
 * - `initialReceiveBitrate`: Expected download bandwidth in bits per second. The
 *   SFU starts its estimate of what it can send the bot from this value, so
 *   incoming video reaches full quality sooner. `null` keeps Daily's default
 *   of 1 Mbps.
 * - `microphoneOutEnabled`: Whether to enable the main microphone track.
 * - `transcriptionEnabled`: Whether to enable speech transcription.
 * - `transcriptionSettings`: Configuration for transcription service.
 */
export class DailyParams extends TransportParams {
  apiUrl: string;
  apiKey: string;
  audioInUserTracks: boolean;
  cameraOutEnabled: boolean;
  cameraOutSendSettings: DailyData | null;
  customAudioTrackParams: Record<string, DailyCustomAudioTrackParams> | null;
  customVideoTrackParams: Record<string, DailyCustomVideoTrackParams> | null;
  dialinSettings: DailyDialinSettings | null;
  initialReceiveBitrate: number | null;
  microphoneOutEnabled: boolean;
  transcriptionEnabled: boolean;
  transcriptionSettings: DailyTranscriptionSettings;

  constructor(options: DailyParamsOptions = {}) {
    super(options);
    this.apiUrl = options.apiUrl ?? "https://api.daily.co/v1";
    this.apiKey = options.apiKey ?? "";
    this.audioInUserTracks = options.audioInUserTracks ?? true;
    this.cameraOutEnabled = options.cameraOutEnabled ?? true;
    this.cameraOutSendSettings = options.cameraOutSendSettings ?? null;
    this.customAudioTrackParams = options.customAudioTrackParams
      ? Object.fromEntries(
          Object.entries(options.customAudioTrackParams).map(([k, v]) => [
            k,
            v instanceof DailyCustomAudioTrackParams ? v : new DailyCustomAudioTrackParams(v),
          ]),
        )
      : null;
    this.customVideoTrackParams = options.customVideoTrackParams
      ? Object.fromEntries(
          Object.entries(options.customVideoTrackParams).map(([k, v]) => [
            k,
            v instanceof DailyCustomVideoTrackParams ? v : new DailyCustomVideoTrackParams(v),
          ]),
        )
      : null;
    const dialin = options.dialinSettings;
    this.dialinSettings = dialin
      ? dialin instanceof DailyDialinSettings
        ? dialin
        : new DailyDialinSettings(dialin)
      : null;
    this.initialReceiveBitrate = options.initialReceiveBitrate ?? null;
    this.microphoneOutEnabled = options.microphoneOutEnabled ?? true;
    this.transcriptionEnabled = options.transcriptionEnabled ?? false;
    const settings = options.transcriptionSettings;
    this.transcriptionSettings =
      settings instanceof DailyTranscriptionSettings
        ? settings
        : new DailyTranscriptionSettings(settings);
  }
}

// A video track in one of these states sends no frames until it changes again.
const _STOPPED_VIDEO_STATES: (string | null)[] = ["off", "blocked"];

/** The state of a participant's video track, e.g. `"playable"` or `"off"`. */
export function _videoState(participant: DailyData, videoSource: string): string | null {
  const media = getKey(participant, "media") ?? {};
  let track: any;
  if (videoSource === "camera" || videoSource === "screenVideo") {
    track = getKey(media, videoSource);
  } else {
    track = getKey(getKey(media, "customVideo") ?? {}, videoSource);
  }
  if (!track || Object.keys(track).length === 0) return null;
  return getKey(track, "state") ?? null;
}

export interface DailyCallbacksOptions {
  /** Called when the active speaker of the call has changed. */
  onActiveSpeakerChanged: (participant: DailyData) => Promise<void>;
  /** Called when bot successfully joined a room. */
  onJoined: (data: DailyData) => Promise<void>;
  /** Called when bot left a room. */
  onLeft: () => Promise<void>;
  /** Called when bot is about to leave the room. */
  onBeforeLeave: () => Promise<void>;
  /** Called when an error occurs. */
  onError: (error: string) => Promise<void>;
  /** Called when receiving an app message. */
  onAppMessage: (message: any, sender: string) => Promise<void>;
  /** Called when call state changes. */
  onCallStateUpdated: (state: string) => Promise<void>;
  /** Called when a client (participant) connects. */
  onClientConnected: (participant: DailyData) => Promise<void>;
  /** Called when a client (participant) disconnects. */
  onClientDisconnected: (participant: DailyData) => Promise<void>;
  /** Called when dial-in is connected. */
  onDialinConnected: (data: any) => Promise<void>;
  /** Called when dial-in is ready. */
  onDialinReady: (data: DailyData | string) => Promise<void>;
  /** Called when dial-in is stopped. */
  onDialinStopped: (data: any) => Promise<void>;
  /** Called when dial-in encounters an error. */
  onDialinError: (data: any) => Promise<void>;
  /** Called when dial-in has a warning. */
  onDialinWarning: (data: any) => Promise<void>;
  /** Called when dial-out is answered. */
  onDialoutAnswered: (data: any) => Promise<void>;
  /** Called when dial-out is connected. */
  onDialoutConnected: (data: any) => Promise<void>;
  /** Called when dial-out is stopped. */
  onDialoutStopped: (data: any) => Promise<void>;
  /** Called when dial-out encounters an error. */
  onDialoutError: (data: any) => Promise<void>;
  /** Called when dial-out has a warning. */
  onDialoutWarning: (data: any) => Promise<void>;
  /** Called when a DTMF tone happens. */
  onDtmfEvent: (data: any) => Promise<void>;
  /** Called when a network connection needed for the call is interrupted or connects. */
  onNetworkConnectionStatusUpdated: (status: DailyData) => Promise<void>;
  /** Called when a participant joins. */
  onParticipantJoined: (participant: DailyData) => Promise<void>;
  /** Called when a participant leaves. */
  onParticipantLeft: (participant: DailyData, reason: string) => Promise<void>;
  /** Called when participant info is updated. */
  onParticipantUpdated: (participant: DailyData) => Promise<void>;
  /** Called when receiving transcription. */
  onTranscriptionMessage: (message: DailyData) => Promise<void>;
  /** Called when transcription is stopped. */
  onTranscriptionStopped: (stoppedBy: string, stoppedByError: boolean) => Promise<void>;
  /** Called when transcription encounters an error. */
  onTranscriptionError: (message: string) => Promise<void>;
  /** Called when recording starts. */
  onRecordingStarted: (status: DailyData) => Promise<void>;
  /** Called when recording stops. */
  onRecordingStopped: (streamId: string) => Promise<void>;
  /** Called when recording encounters an error. */
  onRecordingError: (streamId: string, message: string) => Promise<void>;
}

/**
 * Callback handlers for Daily events.
 *
 * See `DailyCallbacksOptions` for the meaning of each callback.
 */
export class DailyCallbacks {
  onActiveSpeakerChanged: DailyCallbacksOptions["onActiveSpeakerChanged"];
  onJoined: DailyCallbacksOptions["onJoined"];
  onLeft: DailyCallbacksOptions["onLeft"];
  onBeforeLeave: DailyCallbacksOptions["onBeforeLeave"];
  onError: DailyCallbacksOptions["onError"];
  onAppMessage: DailyCallbacksOptions["onAppMessage"];
  onCallStateUpdated: DailyCallbacksOptions["onCallStateUpdated"];
  onClientConnected: DailyCallbacksOptions["onClientConnected"];
  onClientDisconnected: DailyCallbacksOptions["onClientDisconnected"];
  onDialinConnected: DailyCallbacksOptions["onDialinConnected"];
  onDialinReady: DailyCallbacksOptions["onDialinReady"];
  onDialinStopped: DailyCallbacksOptions["onDialinStopped"];
  onDialinError: DailyCallbacksOptions["onDialinError"];
  onDialinWarning: DailyCallbacksOptions["onDialinWarning"];
  onDialoutAnswered: DailyCallbacksOptions["onDialoutAnswered"];
  onDialoutConnected: DailyCallbacksOptions["onDialoutConnected"];
  onDialoutStopped: DailyCallbacksOptions["onDialoutStopped"];
  onDialoutError: DailyCallbacksOptions["onDialoutError"];
  onDialoutWarning: DailyCallbacksOptions["onDialoutWarning"];
  onDtmfEvent: DailyCallbacksOptions["onDtmfEvent"];
  onNetworkConnectionStatusUpdated: DailyCallbacksOptions["onNetworkConnectionStatusUpdated"];
  onParticipantJoined: DailyCallbacksOptions["onParticipantJoined"];
  onParticipantLeft: DailyCallbacksOptions["onParticipantLeft"];
  onParticipantUpdated: DailyCallbacksOptions["onParticipantUpdated"];
  onTranscriptionMessage: DailyCallbacksOptions["onTranscriptionMessage"];
  onTranscriptionStopped: DailyCallbacksOptions["onTranscriptionStopped"];
  onTranscriptionError: DailyCallbacksOptions["onTranscriptionError"];
  onRecordingStarted: DailyCallbacksOptions["onRecordingStarted"];
  onRecordingStopped: DailyCallbacksOptions["onRecordingStopped"];
  onRecordingError: DailyCallbacksOptions["onRecordingError"];

  constructor(options: DailyCallbacksOptions) {
    this.onActiveSpeakerChanged = options.onActiveSpeakerChanged;
    this.onJoined = options.onJoined;
    this.onLeft = options.onLeft;
    this.onBeforeLeave = options.onBeforeLeave;
    this.onError = options.onError;
    this.onAppMessage = options.onAppMessage;
    this.onCallStateUpdated = options.onCallStateUpdated;
    this.onClientConnected = options.onClientConnected;
    this.onClientDisconnected = options.onClientDisconnected;
    this.onDialinConnected = options.onDialinConnected;
    this.onDialinReady = options.onDialinReady;
    this.onDialinStopped = options.onDialinStopped;
    this.onDialinError = options.onDialinError;
    this.onDialinWarning = options.onDialinWarning;
    this.onDialoutAnswered = options.onDialoutAnswered;
    this.onDialoutConnected = options.onDialoutConnected;
    this.onDialoutStopped = options.onDialoutStopped;
    this.onDialoutError = options.onDialoutError;
    this.onDialoutWarning = options.onDialoutWarning;
    this.onDtmfEvent = options.onDtmfEvent;
    this.onNetworkConnectionStatusUpdated = options.onNetworkConnectionStatusUpdated;
    this.onParticipantJoined = options.onParticipantJoined;
    this.onParticipantLeft = options.onParticipantLeft;
    this.onParticipantUpdated = options.onParticipantUpdated;
    this.onTranscriptionMessage = options.onTranscriptionMessage;
    this.onTranscriptionStopped = options.onTranscriptionStopped;
    this.onTranscriptionError = options.onTranscriptionError;
    this.onRecordingStarted = options.onRecordingStarted;
    this.onRecordingStopped = options.onRecordingStopped;
    this.onRecordingError = options.onRecordingError;
  }
}

/**
 * Create a completion callback for Daily API calls.
 *
 * With one argument the future's result is that argument, with several it is
 * the array of them.
 *
 * @param future The Future to set the result on.
 * @returns A callback function that sets the future result.
 */
export function completionCallback(future: Future<any>): Completion {
  return (...args: any[]) => {
    const setResult = () => {
      try {
        if (args.length > 1) {
          future.setResult(args);
        } else {
          // Python's `None` is `null`.
          future.setResult(args.length === 1 ? (args[0] ?? null) : null);
        }
      } catch (e) {
        if (!(e instanceof InvalidStateError)) throw e;
      }
    };
    // `call_soon_threadsafe` upstream: daily-python calls from its own threads.
    callSoon(setResult);
  };
}

/**
 * Container for Daily audio track components.
 *
 * - `source`: The custom audio source for the track.
 * - `track`: The custom audio track instance.
 */
export class DailyAudioTrack {
  source: CustomAudioSource;
  track: CustomAudioTrack;

  constructor(options: { source: CustomAudioSource; track: CustomAudioTrack }) {
    this.source = options.source;
    this.track = options.track;
  }
}

/**
 * Container for Daily video track components.
 *
 * - `source`: The custom video source for the track.
 * - `track`: The custom video track instance.
 */
export class DailyVideoTrack {
  source: CustomVideoSource;
  track: CustomVideoTrack;

  constructor(options: { source: CustomVideoSource; track: CustomVideoTrack }) {
    this.source = options.source;
    this.track = options.track;
  }
}

/**
 * The errors returned by daily-python. Right now they are just a string.
 */
export type CallClientError = string;

/**
 * Where the client is in a call.
 *
 * `INTERRUPTED` is still in the call, which Daily reports as joined, while
 * daily-core reconnects the signalling connection that carries app messages.
 * `LEFT` covers `leave()`, a call that ends without it (the bot is ejected,
 * or the room or meeting ends), and a client released by `cleanup()` without
 * `leave()` when the pipeline never starts. App messages can't be delivered in
 * either state.
 */
export const _CallState = {
  NOT_JOINED: "not_joined",
  JOINED: "joined",
  INTERRUPTED: "interrupted",
  LEFT: "left",
} as const;
export type _CallState = (typeof _CallState)[keyof typeof _CallState];

type QueuedCallback = [callback: (...args: any[]) => unknown, args: any[]];

export interface DailyTransportClientOptions {
  /** URL of the Daily room to connect to. */
  roomUrl: string;
  /** Optional authentication token for the room. */
  token?: string | null;
  /** Display name for the bot in the call. */
  botName: string;
  /** Configuration parameters for the transport. */
  params: DailyParams;
  /** Event callback handlers. */
  callbacks: DailyCallbacks;
  /** Name identifier for the transport. */
  transportName: string;
}

/**
 * Core client for interacting with Daily's API.
 *
 * Manages the connection to Daily rooms and handles all low-level API interactions
 * including room management, media streaming, transcription, and event handling.
 */
export class DailyTransportClient extends EventHandler {
  static _dailyInitialized = false;

  _roomUrl: string;
  _token: string | null;
  _botName: string;
  _params: DailyParams;
  _callbacks: DailyCallbacks;
  _transportName: string;

  _participantId = "";
  _audioRenderers = new Map<string, Map<string, (...args: any[]) => Promise<void>>>();
  _videoRenderers = new Map<string, Map<string, (...args: any[]) => Promise<void>>>();
  _transcriptionIds: string[] = [];
  _transcriptionStatus: DailyData | null = null;
  _dialOutSessionId = "";
  _dialInSessionId = "";

  _callState: _CallState = _CallState.NOT_JOINED;
  _joinedEvent = new Event();

  _taskManager: BaseTaskManager | null = null;

  _client: CallClient | null;

  // We use separate tasks to execute callbacks (events, audio or
  // video). In the case of events, if we call a `CallClient` function
  // inside the callback and wait for its completion this will result in a
  // deadlock (because we haven't exited the event callback). The deadlocks
  // occur because `daily-python` is holding the GIL when calling the
  // callbacks. So, if our callback handler makes a `CallClient` call and
  // waits for it to finish using completions (and a future) we will
  // deadlock because completions use event handlers (which are holding the
  // GIL).
  _eventQueue: Queue<QueuedCallback> | null = null;
  _audioQueue: Queue<QueuedCallback> | null = null;
  _videoQueue: Queue<QueuedCallback> | null = null;
  _eventTask: Task<unknown> | null = null;
  _audioTask: Task<unknown> | null = null;
  _videoTask: Task<unknown> | null = null;
  _joinMessageQueue: (OutputTransportMessageFrame | OutputTransportMessageUrgentFrame)[] = [];

  // Input and ouput sample rates. They will be initialize on setup().
  _inSampleRate = 0;
  _outSampleRate = 0;

  _speaker: VirtualSpeakerDevice | null = null;
  _cameraTrack: DailyVideoTrack | null = null;
  _microphoneTrack: DailyAudioTrack | null = null;
  _customAudioTracks = new Map<string, DailyAudioTrack>();
  // Custom video tracks will also include `screenVideo`.
  _customVideoTracks = new Map<string, DailyVideoTrack>();

  /**
   * Initialize the Daily transport client.
   *
   * @param options.roomUrl URL of the Daily room to connect to.
   * @param options.token Optional authentication token for the room.
   * @param options.botName Display name for the bot in the call.
   * @param options.params Configuration parameters for the transport.
   * @param options.callbacks Event callback handlers.
   * @param options.transportName Name identifier for the transport.
   */
  constructor(options: DailyTransportClientOptions) {
    super();

    if (!DailyTransportClient._dailyInitialized) {
      DailyTransportClient._dailyInitialized = true;
      daily.Daily.init();
    }

    this._roomUrl = options.roomUrl;
    this._token = options.token ?? null;
    this._botName = options.botName;
    this._params = options.params;
    this._callbacks = options.callbacks;
    this._transportName = options.transportName;

    this._client = new daily.CallClient({ eventHandler: this });
  }

  /** Generate a unique virtual speaker name for this client instance. */
  _speakerName(): string {
    return `speaker-${this}`;
  }

  /** Whether the client is in a call, even if signalling is reconnecting. */
  _inCall(): boolean {
    return this._callState === _CallState.JOINED || this._callState === _CallState.INTERRUPTED;
  }

  /** The call client. Throws once it was released by `cleanup()`. */
  _callClient(): CallClient {
    if (!this._client) {
      throw new Error(`${this}: the call client was released`);
    }
    return this._client;
  }

  /** A future on the pipeline's event loop. */
  _createFuture<T = any>(): Future<T> {
    // Raises if there is no task manager (pipeline not started?).
    this._getEventLoop();
    return new Future<T>();
  }

  /**
   * Get the Daily room URL.
   *
   * @returns The room URL this client is connected to.
   */
  get roomUrl(): string {
    return this._roomUrl;
  }

  /**
   * Get the participant ID for this client.
   *
   * @returns The participant ID assigned by Daily.
   */
  get participantId(): string {
    return this._participantId;
  }

  /**
   * Get the input audio sample rate.
   *
   * @returns The input sample rate in Hz.
   */
  get inSampleRate(): number {
    return this._inSampleRate;
  }

  /**
   * Get the output audio sample rate.
   *
   * @returns The output sample rate in Hz.
   */
  get outSampleRate(): number {
    return this._outSampleRate;
  }

  /**
   * Send an application message to participants.
   *
   * @param frame The message frame to send.
   * @returns An error description, or null on success.
   */
  async sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<CallClientError | null> {
    if (this._callState === _CallState.NOT_JOINED) {
      this._joinMessageQueue.push(frame);
      return null;
    }

    // The call ended or signalling is reconnecting, either of which is
    // reported when it happens. Reporting every dropped message would let a
    // processor that relays errors as app messages (e.g. RTVIProcessor) feed
    // on its own failures.
    if (this._callState !== _CallState.JOINED) {
      return null;
    }

    let participantId: string | null = null;
    if (
      frame instanceof DailyOutputTransportMessageFrame ||
      frame instanceof DailyOutputTransportMessageUrgentFrame
    ) {
      participantId = frame.participantId;
    }

    const future = this._createFuture<CallClientError | null>();
    this._callClient().sendAppMessage(frame.message, participantId, {
      completion: completionCallback(future),
    });
    return await future;
  }

  /** Reads the next 20ms audio frame from the virtual speaker. */
  async readNextAudioFrame(): Promise<InputAudioRawFrame | null> {
    if (!this._speaker) {
      return null;
    }

    const sampleRate = this._inSampleRate;
    const numChannels = this._params.audioInChannels;
    const numFrames = Math.trunc(sampleRate / 100) * 2; // 20ms of audio

    const future = this._createFuture<Uint8Array>();
    this._speaker.readFrames(numFrames, { completion: completionCallback(future) });
    const audio = await future;

    if (audio.length > 0) {
      return new InputAudioRawFrame({ audio, sampleRate, numChannels });
    }
    // If we don't read any audio it could be there's no participant
    // connected. daily-python will return immediately if that's the
    // case, so let's sleep for a little bit (i.e. busy wait).
    await sleep(0.01);
    return null;
  }

  /**
   * Register an audio destination for multi-track output.
   *
   * Built-in destination ("microphone") is configured at join time so it's
   * skipped here.
   *
   * @param destination The destination identifier to register.
   * @param autoSilence If true, the audio source inserts silence when no audio is available.
   *   If false, the source waits for audio data. Defaults to true.
   */
  async registerAudioDestination(destination: string, autoSilence = true): Promise<void> {
    if (destination === "screenAudio") {
      await this._registerScreenAudioDestination(autoSilence);
    } else {
      await this._registerCustomAudioDestination(destination, autoSilence);
    }
  }

  /**
   * Register a video destination for multi-track output.
   *
   * Built-in destination ("camera") is configured at join time so it's
   * skipped here.
   *
   * @param destination The destination identifier to register.
   */
  async registerVideoDestination(destination: string): Promise<void> {
    if (destination === "screenVideo") {
      await this._registerScreenVideoDestination();
    } else {
      await this._registerCustomVideoDestination(destination);
    }
  }

  /**
   * Write an audio frame to the appropriate audio track.
   *
   * @param frame The audio frame to write.
   * @returns True if the audio frame was written successfully, False otherwise.
   */
  async writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    const future = this._createFuture<number>();

    const destination = frame.transportDestination;
    let audioSource: CustomAudioSource | null = null;
    if (!destination && this._microphoneTrack) {
      audioSource = this._microphoneTrack.source;
    } else if (destination && this._customAudioTracks.has(destination)) {
      const track = this._customAudioTracks.get(destination)!;
      audioSource = track.source;
    }

    if (audioSource) {
      audioSource.writeFrames(frame.audio, { completion: completionCallback(future) });
    } else {
      logger.warning(`${this} unable to write audio frames to destination [${pyStr(destination)}]`);
      future.setResult(0);
    }

    const numFrames = await future;
    return numFrames > 0;
  }

  /**
   * Write a video frame to the appropriate video track.
   *
   * @param frame The image frame to write.
   * @returns True if the video frame was written successfully, False otherwise.
   */
  async writeVideoFrame(frame: OutputImageRawFrame): Promise<boolean> {
    const destination = frame.transportDestination;
    let videoSource: CustomVideoSource | null = null;
    if ((!destination || destination === "camera") && this._cameraTrack) {
      videoSource = this._cameraTrack.source;
    } else if (destination && this._customVideoTracks.has(destination)) {
      const track = this._customVideoTracks.get(destination)!;
      videoSource = track.source;
    }

    if (videoSource) {
      videoSource.writeFrame(frame.image);
      return true;
    }
    logger.warning(`${this} unable to write video frames to destination [${pyStr(destination)}]`);
    return false;
  }

  /**
   * Setup the client with task manager and event queues.
   *
   * @param setup The frame processor setup configuration.
   */
  async setup(setup: FrameProcessorSetup): Promise<void> {
    this._taskManager = setup.taskManager;

    this._inSampleRate = this._params.audioInSampleRate || setup.audioInSampleRate;
    this._outSampleRate = this._params.audioOutSampleRate || setup.audioOutSampleRate;

    const eventQueue = new Queue<QueuedCallback>();
    this._eventQueue = eventQueue;
    this._eventTask = this._taskManager.createTask(
      () => this._callbackTaskHandler(eventQueue),
      `${this}::event_callback_task`,
    );

    if (this._params.audioInEnabled) {
      if (this._params.audioInUserTracks && !this._audioTask && this._taskManager) {
        const audioQueue = new Queue<QueuedCallback>();
        this._audioQueue = audioQueue;
        this._audioTask = this._taskManager.createTask(
          () => this._callbackTaskHandler(audioQueue),
          `${this}::audio_callback_task`,
        );
      } else if (!this._speaker) {
        this._speaker = daily.Daily.createSpeakerDevice(this._speakerName(), {
          sampleRate: this._inSampleRate,
          channels: this._params.audioInChannels,
          nonBlocking: true,
        });
        daily.Daily.selectSpeakerDevice(this._speakerName());
      }
    }

    if (this._params.videoInEnabled && !this._videoTask && this._taskManager) {
      const videoQueue = new Queue<QueuedCallback>();
      this._videoQueue = videoQueue;
      this._videoTask = this._taskManager.createTask(
        () => this._callbackTaskHandler(videoQueue),
        `${this}::video_callback_task`,
      );
    }
    if (this._params.videoOutEnabled && this._params.cameraOutEnabled && !this._cameraTrack) {
      const videoSource = new daily.CustomVideoSource(
        this._params.videoOutWidth,
        this._params.videoOutHeight,
        this._params.videoOutColorFormat,
      );
      const videoTrack = new daily.CustomVideoTrack(videoSource);
      this._cameraTrack = new DailyVideoTrack({ source: videoSource, track: videoTrack });
    }

    if (
      this._params.audioOutEnabled &&
      this._params.microphoneOutEnabled &&
      !this._microphoneTrack
    ) {
      logger.debug(
        `Creating custom audio source, auto silence ${pyStr(this._params.audioOutAutoSilence)}`,
      );
      const audioSource = new daily.CustomAudioSource(
        this._outSampleRate,
        this._params.audioOutChannels,
        this._params.audioOutAutoSilence,
      );
      const audioTrack = new daily.CustomAudioTrack(audioSource);
      this._microphoneTrack = new DailyAudioTrack({ source: audioSource, track: audioTrack });
    }
  }

  /** Cleanup client resources and cancel tasks. */
  async cleanup(): Promise<void> {
    if (this._eventTask && this._taskManager) {
      await this._taskManager.cancelTask(this._eventTask);
      this._eventTask = null;
    }
    if (this._audioTask && this._taskManager) {
      await this._taskManager.cancelTask(this._audioTask);
      this._audioTask = null;
    }
    if (this._videoTask && this._taskManager) {
      await this._taskManager.cancelTask(this._videoTask);
      this._videoTask = null;
    }
    // Stop sends before releasing the client.
    this._callState = _CallState.LEFT;
    this._joinMessageQueue.length = 0;
    // Upstream releases the client in a thread so `client.release()` can't
    // block the event loop; there are no threads here.
    this._cleanup();
  }

  /** Join the Daily room with configured settings. */
  async join(): Promise<void> {
    logger.info(`Joining ${this._roomUrl}`);

    // For performance reasons, never subscribe to video streams (unless a
    // video renderer is registered).
    this._callClient().updateSubscriptionProfiles({
      base: { camera: "unsubscribed", screenVideo: "unsubscribed" },
    });

    this._callClient().setUserName(this._botName);

    const [data, error] = await this._join();

    if (error) {
      const errorMsg = `Error joining ${this._roomUrl}: ${pyStr(error)}`;
      logger.error(errorMsg);
      await this._callbacks.onError(errorMsg);
      return;
    }

    this._callState = _CallState.JOINED;

    const participantId = getKey(getKey(getKey(data, "participants") ?? {}, "local") ?? {}, "id");
    const meetingId = getKey(getKey(data, "meetingSession") ?? {}, "id");
    logger.info(
      `Joined ${this._roomUrl}. Participant ID: ${pyStr(participantId)}, Meeting ID: ${pyStr(meetingId)}`,
    );

    await this._callbacks.onJoined(data);

    this._joinedEvent.set();

    await this._flushJoinMessages();
  }

  /**
   * Execute the actual room join operation.
   *
   * @returns The `[data, error]` pair from the join completion; `data` is the
   *   join payload on success, `error` an error message otherwise.
   */
  async _join(): Promise<[any, any]> {
    if (!this._client) {
      return [null, "Daily client not initialized"];
    }

    const future = this._createFuture<[any, any]>();

    const cameraEnabled = this._params.videoOutEnabled && this._params.cameraOutEnabled;
    const microphoneEnabled = this._params.audioOutEnabled && this._params.microphoneOutEnabled;

    const clientSettings: DailyData = {
      inputs: {
        camera: {
          isEnabled: cameraEnabled,
          settings: {
            customTrack: {
              id: this._cameraTrack ? this._cameraTrack.track.id : "no-camera-track",
            },
          },
        },
        microphone: {
          isEnabled: microphoneEnabled,
          settings: {
            customTrack: {
              id: this._microphoneTrack ? this._microphoneTrack.track.id : "no-microphone-track",
            },
          },
        },
      },
      publishing: {
        camera: {
          isPublishing: cameraEnabled,
          sendSettings: this._params.cameraOutSendSettings
            ? this._params.cameraOutSendSettings
            : {},
        },
        microphone: {
          isPublishing: microphoneEnabled,
          sendSettings: {
            channelConfig: this._params.audioOutChannels === 2 ? "stereo" : "mono",
            bitrate: this._params.audioOutBitrate,
          },
        },
      },
    };
    if (this._params.initialReceiveBitrate !== null) {
      clientSettings.connection = {
        initialReceiveBitrate: this._params.initialReceiveBitrate,
      };
    }

    this._client.join(this._roomUrl, this._token, {
      completion: completionCallback(future),
      clientSettings,
    });

    return await future;
  }

  /** Leave the Daily room and cleanup resources. */
  async leave(): Promise<void> {
    // Transport not joined, ignore.
    if (this._callState === _CallState.NOT_JOINED) {
      return;
    }

    // A call that ended without leave() has nothing left to leave.
    const callEnded = this._callState === _CallState.LEFT;

    this._callState = _CallState.LEFT;
    this._joinedEvent.clear();

    logger.info(`Leaving ${this._roomUrl}`);

    // Call callback before leaving.
    await this._callbacks.onBeforeLeave();

    // Remove any custom tracks, if any.
    for (const trackName of [...this._customAudioTracks.keys()]) {
      await this.removeCustomAudioTrack(trackName);
    }
    for (const trackName of [...this._customVideoTracks.keys()]) {
      await this.removeCustomVideoTrack(trackName);
    }

    const error = callEnded ? null : await this._leave();
    if (!error) {
      logger.info(`Left ${this._roomUrl}`);
      await this._callbacks.onLeft();
    } else {
      const errorMsg = `Error leaving ${this._roomUrl}: ${pyStr(error)}`;
      logger.error(errorMsg);
      await this._callbacks.onError(errorMsg);
    }
  }

  /** Execute the actual room leave operation. */
  async _leave(): Promise<any> {
    if (!this._client) {
      return null;
    }

    const future = this._createFuture();
    this._client.leave({ completion: completionCallback(future) });
    return await future;
  }

  /** Cleanup the Daily client instance. */
  _cleanup(): void {
    if (this._client) {
      this._client.release();
      // The client is not usable after release(); the null makes a double
      // cleanup a no-op.
      this._client = null;
    }
  }

  static {
    DailyTransportClient.prototype.setup = acquires("client")(
      DailyTransportClient.prototype.setup,
    ) as DailyTransportClient["setup"];
    DailyTransportClient.prototype.cleanup = releases("client")(
      DailyTransportClient.prototype.cleanup,
    ) as DailyTransportClient["cleanup"];
    DailyTransportClient.prototype.join = acquires("room")(
      DailyTransportClient.prototype.join,
    ) as DailyTransportClient["join"];
    DailyTransportClient.prototype.leave = releases("room")(
      DailyTransportClient.prototype.leave,
    ) as DailyTransportClient["leave"];
  }

  /**
   * Get current participants in the room.
   *
   * @returns Dictionary of participants keyed by participant ID.
   */
  participants(): DailyData {
    return this._callClient().participants();
  }

  /**
   * Get participant count information.
   *
   * @returns Dictionary with participant count details.
   */
  participantCounts(): DailyData {
    return this._callClient().participantCounts();
  }

  /**
   * Start a dial-out call to a phone number.
   *
   * @param settings Dial-out configuration settings.
   * @returns A `[sessionId, error]` pair; `error` is null on success.
   */
  async startDialout(settings: DailyData | null): Promise<[string, CallClientError | null]> {
    const future = this._createFuture<[string, CallClientError | null]>();
    this._callClient().startDialout(settings, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Stop a dial-out call for a specific participant.
   *
   * @param participantId ID of the participant to stop dial-out for.
   * @returns An error description, or null on success.
   */
  async stopDialout(participantId: string): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().stopDialout(participantId, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Send DTMF tones during a call.
   *
   * @param settings DTMF settings including tones and target session.
   * @returns An error description, or null on success.
   */
  async sendDtmf(settings: DailyData): Promise<CallClientError | null> {
    const sessionId = settings.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't send DTMF if 'sessionId' is not set";
    }

    settings = { ...settings, sessionId };

    const future = this._createFuture<CallClientError | null>();
    this._callClient().sendDtmf(settings, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Transfer a SIP call to another destination.
   *
   * @param settings SIP call transfer settings.
   * @returns An error description, or null on success.
   */
  async sipCallTransfer(settings: DailyData): Promise<CallClientError | null> {
    const sessionId = settings.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't transfer SIP call if 'sessionId' is not set";
    }

    settings = { ...settings, sessionId };

    const future = this._createFuture<CallClientError | null>();
    this._callClient().sipCallTransfer(settings, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Send a SIP REFER request.
   *
   * @param settings SIP REFER settings.
   * @returns An error description, or null on success.
   */
  async sipRefer(settings: DailyData): Promise<CallClientError | null> {
    const sessionId = settings.sessionId || this._dialOutSessionId || this._dialInSessionId;
    if (!sessionId) {
      return "Can't perform SIP REFER if 'sessionId' is not set";
    }

    settings = { ...settings, sessionId };

    const future = this._createFuture<CallClientError | null>();
    this._callClient().sipRefer(settings, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Start recording the call.
   *
   * @param streamingSettings Recording configuration settings.
   * @param streamId Unique identifier for the recording stream.
   * @param forceNew Whether to force a new recording session.
   * @returns A `[streamId, error]` pair; `error` is null on success.
   */
  async startRecording(
    streamingSettings: DailyData | null,
    streamId: string | null,
    forceNew: boolean | null,
  ): Promise<[string, CallClientError | null]> {
    const future = this._createFuture<[string, CallClientError | null]>();
    this._callClient().startRecording(streamingSettings, streamId, forceNew, {
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Stop recording the call.
   *
   * @param streamId Unique identifier for the recording stream to stop.
   * @returns An error description, or null on success.
   */
  async stopRecording(streamId: string | null): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().stopRecording(streamId, { completion: completionCallback(future) });
    return await future;
  }

  /**
   * Start transcription for the call.
   *
   * @param settings Transcription configuration settings.
   * @returns An error description, or null on success.
   */
  async startTranscription(settings: DailyData | null): Promise<CallClientError | null> {
    if (!this._token) {
      return "Transcription can't be started without a room token";
    }

    const future = this._createFuture<CallClientError | null>();
    this._callClient().startTranscription({ settings, completion: completionCallback(future) });
    return await future;
  }

  /**
   * Stop transcription for the call.
   *
   * @returns An error description, or null on success.
   */
  async stopTranscription(): Promise<CallClientError | null> {
    if (!this._token) {
      return "Transcription can't be stopped without a room token";
    }

    const future = this._createFuture<CallClientError | null>();
    this._callClient().stopTranscription({ completion: completionCallback(future) });
    return await future;
  }

  /**
   * Send a chat message to Daily's Prebuilt main room.
   *
   * @param message The chat message to send.
   * @param userName Optional user name that will appear as sender of the message.
   * @returns An error description, or null on success.
   */
  async sendPrebuiltChatMessage(
    message: string,
    userName: string | null = null,
  ): Promise<CallClientError | null> {
    if (this._callState !== _CallState.JOINED) {
      return "Can't send message if not joined";
    }

    const future = this._createFuture<CallClientError | null>();
    this._callClient().sendPrebuiltChatMessage(message, {
      userName,
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Enable transcription capture for a specific participant.
   *
   * @param participantId ID of the participant to capture transcription for.
   */
  async captureParticipantTranscription(participantId: string): Promise<void> {
    if (!this._params.transcriptionEnabled) {
      return;
    }

    this._transcriptionIds.push(participantId);
    if (this._inCall() && this._transcriptionStatus) {
      await this.updateTranscription(this._transcriptionIds);
    }
  }

  /**
   * Capture audio from a specific participant.
   *
   * @param participantId ID of the participant to capture audio from.
   * @param callback Callback function to handle audio data.
   * @param audioSource Audio source to capture (microphone, screenAudio, or custom).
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
    // Only enable the desired audio source subscription on this participant.
    let media: DailyData;
    if (audioSource === "microphone" || audioSource === "screenAudio") {
      media = { media: { [audioSource]: "subscribed" } };
    } else {
      media = { media: { customAudio: { [audioSource]: "subscribed" } } };
    }

    await this.updateSubscriptions({ participantSettings: { [participantId]: media } });

    let renderers = this._audioRenderers.get(participantId);
    if (!renderers) {
      renderers = new Map();
      this._audioRenderers.set(participantId, renderers);
    }
    renderers.set(audioSource, callback);

    logger.debug(`Starting to capture [${audioSource}] audio from participant ${participantId}`);

    this._callClient().setAudioRenderer(participantId, this._audioDataReceived, {
      audioSource,
      sampleRate,
      callbackIntervalMs,
    });
  }

  /**
   * Capture video from a specific participant.
   *
   * @param participantId ID of the participant to capture video from.
   * @param callback Callback function to handle video frames.
   * @param framerate Desired framerate for video capture.
   * @param videoSource Video source to capture (camera, screenVideo, or custom).
   * @param colorFormat Color format for video frames.
   */
  async captureParticipantVideo(
    participantId: string,
    callback: (participantId: string, frame: VideoFrame, videoSource: string) => Promise<void>,
    _framerate: number | null = 30,
    videoSource = "camera",
    colorFormat = "RGB",
  ): Promise<void> {
    // Only enable the desired audio source subscription on this participant.
    let media: DailyData;
    if (videoSource === "camera" || videoSource === "screenVideo") {
      media = { media: { [videoSource]: "subscribed" } };
    } else {
      media = { media: { customVideo: { [videoSource]: "subscribed" } } };
    }

    await this.updateSubscriptions({ participantSettings: { [participantId]: media } });

    let renderers = this._videoRenderers.get(participantId);
    if (!renderers) {
      renderers = new Map();
      this._videoRenderers.set(participantId, renderers);
    }
    renderers.set(videoSource, callback);

    logger.debug(`Starting to capture [${videoSource}] video from participant ${participantId}`);

    this._callClient().setVideoRenderer(participantId, this._videoFrameReceived, {
      videoSource,
      colorFormat,
    });
  }

  /**
   * Add a custom audio track for multi-stream output.
   *
   * @param trackName Name for the custom audio track.
   * @param params Optional per-track configuration for sample rate, channels, and sendSettings.
   * @param autoSilence If true, the audio source inserts silence when no audio is available.
   *   If false, the source waits for audio data. Defaults to true.
   * @returns The created DailyAudioTrack instance.
   */
  async addCustomAudioTrack(
    trackName: string,
    params: DailyCustomAudioTrackParams | null = null,
    autoSilence = true,
  ): Promise<DailyAudioTrack> {
    const future = this._createFuture();

    const track = await this._createAudioTrack(params, autoSilence);

    this._callClient().addCustomAudioTrack({
      trackName,
      audioTrack: track.track,
      ignoreAudioLevel: true,
      completion: completionCallback(future),
    });

    await future;

    return track;
  }

  /**
   * Remove a custom audio track.
   *
   * @param trackName Name of the custom audio track to remove.
   * @returns An error description, or null on success.
   */
  async removeCustomAudioTrack(trackName: string): Promise<CallClientError | null> {
    if (trackName === "screenAudio") {
      return null;
    }
    const future = this._createFuture<CallClientError | null>();
    this._callClient().removeCustomAudioTrack({
      trackName,
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Add a custom video track for multi-stream output.
   *
   * @param trackName Name for the custom video track.
   * @param params Optional per-track configuration for dimensions, color format, and sendSettings.
   * @returns The created DailyVideoTrack instance.
   */
  async addCustomVideoTrack(
    trackName: string,
    params: DailyCustomVideoTrackParams | null = null,
  ): Promise<DailyVideoTrack> {
    const future = this._createFuture();

    const videoTrack = await this._createVideoTrack(params);

    this._callClient().addCustomVideoTrack({
      trackName,
      videoTrack: videoTrack.track,
      completion: completionCallback(future),
    });

    await future;

    return videoTrack;
  }

  /**
   * Remove a custom video track.
   *
   * @param trackName Name of the custom video track to remove.
   * @returns An error description, or null on success.
   */
  async removeCustomVideoTrack(trackName: string): Promise<CallClientError | null> {
    if (trackName === "screenVideo") {
      return null;
    }
    const future = this._createFuture<CallClientError | null>();
    this._callClient().removeCustomVideoTrack({
      trackName,
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Update transcription settings for specific participants.
   *
   * @param participants List of participant IDs to enable transcription for.
   * @param instanceId Optional transcription instance ID.
   * @returns An error description, or null on success.
   */
  async updateTranscription(
    participants: string[] | null = null,
    instanceId: string | null = null,
  ): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().updateTranscription(participants, instanceId, {
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Update media subscription settings.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   * @returns An error description, or null on success.
   */
  async updateSubscriptions(
    options: { participantSettings?: DailyData | null; profileSettings?: DailyData | null } = {},
  ): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().updateSubscriptions({
      participantSettings: options.participantSettings ?? null,
      profileSettings: options.profileSettings ?? null,
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Update media publishing settings.
   *
   * @param publishingSettings Publishing configuration settings.
   * @returns An error description, or null on success.
   */
  async updatePublishing(publishingSettings: DailyData): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().updatePublishing(publishingSettings, {
      completion: completionCallback(future),
    });
    return await future;
  }

  /**
   * Update settings for remote participants.
   *
   * @param remoteParticipants Remote participant configuration settings.
   * @returns An error description, or null on success.
   */
  async updateRemoteParticipants(remoteParticipants: DailyData): Promise<CallClientError | null> {
    const future = this._createFuture<CallClientError | null>();
    this._callClient().updateRemoteParticipants(remoteParticipants, {
      completion: completionCallback(future),
    });
    return await future;
  }

  /** Create an audio track for the given parameters. */
  async _createAudioTrack(
    params: DailyCustomAudioTrackParams | null = null,
    autoSilence = true,
  ): Promise<DailyAudioTrack> {
    const sampleRate = params?.sampleRate ? params.sampleRate : this._outSampleRate;
    const channels = params ? params.channels : 1;

    const audioSource = new daily.CustomAudioSource(sampleRate, channels, autoSilence);
    const audioTrack = new daily.CustomAudioTrack(audioSource);

    return new DailyAudioTrack({ source: audioSource, track: audioTrack });
  }

  /** Create a video track for the given parameters. */
  async _createVideoTrack(
    params: DailyCustomVideoTrackParams | null = null,
  ): Promise<DailyVideoTrack> {
    const width = params ? params.width : this._params.videoOutWidth;
    const height = params ? params.height : this._params.videoOutHeight;
    const colorFormat = params ? params.colorFormat : this._params.videoOutColorFormat;

    const videoSource = new daily.CustomVideoSource(width, height, colorFormat);

    const videoTrack = new daily.CustomVideoTrack(videoSource);

    return new DailyVideoTrack({ source: videoSource, track: videoTrack });
  }

  /** Register a custom audio destination for multi-track output. */
  async _registerCustomAudioDestination(destination: string, autoSilence = true): Promise<void> {
    const params = this._params.customAudioTrackParams?.[destination] ?? null;
    this._customAudioTracks.set(
      destination,
      await this.addCustomAudioTrack(destination, params, autoSilence),
    );
    const publishing: DailyData = { customAudio: { [destination]: true } };
    if (params?.sendSettings && Object.keys(params.sendSettings).length > 0) {
      publishing.customAudio[destination] = { sendSettings: params.sendSettings };
    }
    this._callClient().updatePublishing(publishing);
  }

  /** Register screen audio destination track. */
  async _registerScreenAudioDestination(autoSilence = true): Promise<void> {
    const params = this._params.customAudioTrackParams?.screenAudio ?? null;

    const audioTrack = await this._createAudioTrack(params, autoSilence);
    this._customAudioTracks.set("screenAudio", audioTrack);

    // screenAudio input settings.
    const inputs: DailyData = {
      screenAudio: {
        isEnabled: true,
        settings: { customTrack: { id: audioTrack.track.id } },
      },
    };
    this._callClient().updateInputs(inputs);

    // screenAudio publishing settings.
    const publishing: DailyData = { screenAudio: true };
    if (params?.sendSettings && Object.keys(params.sendSettings).length > 0) {
      publishing.screenAudio = { sendSettings: params.sendSettings };
    }
    this._callClient().updatePublishing(publishing);
  }

  /** Register screen video destination track. */
  async _registerScreenVideoDestination(): Promise<void> {
    const params = this._params.customVideoTrackParams?.screenVideo ?? null;

    const videoTrack = await this._createVideoTrack(params);
    this._customVideoTracks.set("screenVideo", videoTrack);

    // screenVideo inpupts settings.
    const inputs: DailyData = {
      screenVideo: {
        isEnabled: true,
        settings: { customTrack: { id: videoTrack.track.id } },
      },
    };
    this._callClient().updateInputs(inputs);

    // screenVideo publishing settings.
    const publishing: DailyData = { screenVideo: true };
    if (params?.sendSettings && Object.keys(params.sendSettings).length > 0) {
      publishing.screenVideo = { sendSettings: params.sendSettings };
    }
    this._callClient().updatePublishing(publishing);
  }

  /** Register a custom video destination for multi-track output. */
  async _registerCustomVideoDestination(destination: string): Promise<void> {
    const params = this._params.customVideoTrackParams?.[destination] ?? null;
    this._customVideoTracks.set(destination, await this.addCustomVideoTrack(destination, params));
    const publishing: DailyData = { customVideo: { [destination]: true } };
    if (params?.sendSettings && Object.keys(params.sendSettings).length > 0) {
      publishing.customVideo[destination] = { sendSettings: params.sendSettings };
    }
    this._callClient().updatePublishing(publishing);
  }

  //
  //
  // Daily (EventHandler)
  //

  /**
   * Handle active speaker change events.
   *
   * @param participant The new active speaker participant info.
   */
  override onActiveSpeakerChanged(participant: DailyData): void {
    this._callEventCallback(this._callbacks.onActiveSpeakerChanged, participant);
  }

  /**
   * Handle application message events.
   *
   * @param message The received message data.
   * @param sender ID of the message sender.
   */
  override onAppMessage(message: any, sender: string): void {
    this._callEventCallback(this._callbacks.onAppMessage, message, sender);
  }

  /**
   * Handle call state update events.
   *
   * @param state The new call state.
   */
  override onCallStateUpdated(state: string): void {
    this._callEventCallback((s: string) => this._handleCallStateUpdated(s), state);
  }

  /**
   * Handle dial-in connected events.
   *
   * @param data Dial-in connection data.
   */
  override onDialinConnected(data: any): void {
    this._dialInSessionId = "sessionId" in data ? data.sessionId : "";
    this._callEventCallback(this._callbacks.onDialinConnected, data);
  }

  /**
   * Handle dial-in ready events.
   *
   * @param data The dial-in ready data. Newer `daily-python` versions send a
   *   mapping with a `sipEndpoint` key, older ones send the SIP endpoint string.
   */
  override onDialinReady(data: DailyData | string): void {
    this._callEventCallback(this._callbacks.onDialinReady, data);
  }

  /**
   * Handle dial-in stopped events.
   *
   * @param data Dial-in stop data.
   */
  override onDialinStopped(data: any): void {
    // Cleanup only if our session stopped.
    if (data.sessionId === this._dialInSessionId) {
      this._dialInSessionId = "";
    }
    this._callEventCallback(this._callbacks.onDialinStopped, data);
  }

  /**
   * Handle dial-in error events.
   *
   * @param data Dial-in error data.
   */
  override onDialinError(data: any): void {
    // Cleanup only if our session errored out.
    if (data.sessionId === this._dialInSessionId) {
      this._dialInSessionId = "";
    }
    this._callEventCallback(this._callbacks.onDialinError, data);
  }

  /**
   * Handle dial-in warning events.
   *
   * @param data Dial-in warning data.
   */
  override onDialinWarning(data: any): void {
    this._callEventCallback(this._callbacks.onDialinWarning, data);
  }

  /**
   * Handle dial-out answered events.
   *
   * @param data Dial-out answered data.
   */
  override onDialoutAnswered(data: any): void {
    this._callEventCallback(this._callbacks.onDialoutAnswered, data);
  }

  /**
   * Handle dial-out connected events.
   *
   * @param data Dial-out connection data.
   */
  override onDialoutConnected(data: any): void {
    this._dialOutSessionId = "sessionId" in data ? data.sessionId : "";
    this._callEventCallback(this._callbacks.onDialoutConnected, data);
  }

  /**
   * Handle dial-out stopped events.
   *
   * @param data Dial-out stop data.
   */
  override onDialoutStopped(data: any): void {
    // Cleanup only if our session stopped.
    if (data.sessionId === this._dialOutSessionId) {
      this._dialOutSessionId = "";
    }
    this._callEventCallback(this._callbacks.onDialoutStopped, data);
  }

  /**
   * Handle dial-out error events.
   *
   * @param data Dial-out error data.
   */
  override onDialoutError(data: any): void {
    // Cleanup only if our session errored out.
    if (data.sessionId === this._dialOutSessionId) {
      this._dialOutSessionId = "";
    }
    this._callEventCallback(this._callbacks.onDialoutError, data);
  }

  /**
   * Handle dial-out warning events.
   *
   * @param data Dial-out warning data.
   */
  override onDialoutWarning(data: any): void {
    this._callEventCallback(this._callbacks.onDialoutWarning, data);
  }

  /**
   * Handle incoming DTMF events.
   *
   * @param data DTMF data.
   */
  override onDtmfEvent(data: any): void {
    this._callEventCallback(this._callbacks.onDtmfEvent, data);
  }

  /**
   * Handle network connection status events.
   *
   * @param status The connection ("signalling", "sendTransport" or
   *   "recvTransport") and its event ("connected" or "interrupted").
   */
  override onNetworkConnectionStatusUpdated(status: DailyData): void {
    this._callEventCallback(
      (s: DailyData) => this._handleNetworkConnectionStatusUpdated(s),
      status,
    );
  }

  /**
   * Handle participant joined events.
   *
   * @param participant The participant that joined.
   */
  override onParticipantJoined(participant: DailyData): void {
    this._callEventCallback(this._callbacks.onParticipantJoined, participant);
  }

  /**
   * Handle participant left events.
   *
   * @param participant The participant that left.
   * @param reason Reason for leaving.
   */
  override onParticipantLeft(participant: DailyData, reason: string): void {
    this._callEventCallback(this._callbacks.onParticipantLeft, participant, reason);
  }

  /**
   * Handle participant updated events.
   *
   * @param participant The updated participant info.
   */
  override onParticipantUpdated(participant: DailyData): void {
    this._callEventCallback(this._callbacks.onParticipantUpdated, participant);
  }

  /**
   * Handle transcription started events.
   *
   * @param status Transcription start status.
   */
  override onTranscriptionStarted(status: DailyData): void {
    logger.debug(`Transcription started: ${pyStr(status)}`);
    this._transcriptionStatus = status;

    // Daily reports this for every transcription in the room, not just ours,
    // and an empty allow-list tells it to transcribe nobody.
    if (!this._params.transcriptionEnabled) {
      return;
    }

    this._callEventCallback(
      (ids: string[]) => this.updateTranscription(ids),
      this._transcriptionIds,
    );
  }

  /**
   * Handle transcription stopped events.
   *
   * @param stoppedBy Who stopped the transcription.
   * @param stoppedByError Whether stopped due to error.
   */
  override onTranscriptionStopped(stoppedBy: string, stoppedByError: boolean): void {
    logger.debug("Transcription stopped");
    this._callEventCallback(this._callbacks.onTranscriptionStopped, stoppedBy, stoppedByError);
  }

  /**
   * Handle transcription error events.
   *
   * @param message Error message.
   */
  override onTranscriptionError(message: string): void {
    this._callEventCallback(this._callbacks.onTranscriptionError, message);
  }

  /**
   * Handle transcription message events.
   *
   * @param message The transcription message data.
   */
  override onTranscriptionMessage(message: DailyData): void {
    this._callEventCallback(this._callbacks.onTranscriptionMessage, message);
  }

  /**
   * Handle recording started events.
   *
   * @param status Recording start status.
   */
  override onRecordingStarted(status: DailyData): void {
    logger.debug(`Recording started: ${pyStr(status)}`);
    this._callEventCallback(this._callbacks.onRecordingStarted, status);
  }

  /**
   * Handle recording stopped events.
   *
   * @param streamId ID of the stopped recording stream.
   */
  override onRecordingStopped(streamId: string): void {
    logger.debug(`Recording stopped: ${pyStr(streamId)}`);
    this._callEventCallback(this._callbacks.onRecordingStopped, streamId);
  }

  /**
   * Handle recording error events.
   *
   * @param streamId ID of the recording stream with error.
   * @param message Error message.
   */
  override onRecordingError(streamId: string, message: string): void {
    logger.error(`Recording error for ${pyStr(streamId)}: ${pyStr(message)}`);
    this._callEventCallback(this._callbacks.onRecordingError, streamId, message);
  }

  //
  // Daily (CallClient callbacks)
  //

  /** Handle received audio data from participants. */
  _audioDataReceived = (participantId: string, audioData: AudioData, audioSource: string): void => {
    const callback = this._audioRenderers.get(participantId)!.get(audioSource)!;
    this._callAudioCallback(callback, participantId, audioData, audioSource);
  };

  /** Handle received video frames from participants. */
  _videoFrameReceived = (
    participantId: string,
    videoFrame: VideoFrame,
    videoSource: string,
  ): void => {
    const callback = this._videoRenderers.get(participantId)!.get(videoSource)!;
    this._callVideoCallback(callback, participantId, videoFrame, videoSource);
  };

  //
  // Queue callbacks handling
  //

  /** Queue an audio callback for async execution. */
  _callAudioCallback(callback: (...args: any[]) => unknown, ...args: any[]): void {
    this._callAsyncCallback(this._audioQueue, "audio", callback, ...args);
  }

  /** Queue a video callback for async execution. */
  _callVideoCallback(callback: (...args: any[]) => unknown, ...args: any[]): void {
    this._callAsyncCallback(this._videoQueue, "video", callback, ...args);
  }

  /** Queue an event callback for async execution. */
  _callEventCallback(callback: (...args: any[]) => unknown, ...args: any[]): void {
    this._callAsyncCallback(this._eventQueue, "event", callback, ...args);
  }

  /** Queue a callback for async execution on the event loop. */
  _callAsyncCallback(
    queue: Queue<QueuedCallback> | null,
    name: string,
    callback: (...args: any[]) => unknown,
    ...args: any[]
  ): void {
    if (!queue) {
      // Upstream's queue attributes only exist once `setup()` made them.
      throw new Error(`${this}: the ${name} queue doesn't exist (pipeline not started?)`);
    }
    // Upstream hops from daily-python's thread onto the event loop and waits
    // for the put; there is a single thread here and the queue is unbounded.
    queue.putNowait([callback, args]);
  }

  /** Handle queued callbacks from the specified queue. */
  async _callbackTaskHandler(queue: Queue<QueuedCallback>): Promise<void> {
    while (true) {
      // Wait to process any callback until we are joined.
      await this._joinedEvent.wait();
      const [callback, args] = await queue.get();
      // A failing callback must not end this task, or every later
      // callback on this queue would be dropped.
      try {
        await callback(...args);
      } catch (e) {
        rethrowIfCancelled(e);
        logger.error(`${this} uncaught exception in callback ${callback.name}`, e);
      } finally {
        queue.taskDone();
      }
    }
  }

  /** Send any messages that were queued before join completed. */
  async _flushJoinMessages(): Promise<void> {
    for (const frame of [...this._joinMessageQueue]) {
      await this.sendMessage(frame);
    }
    this._joinMessageQueue.length = 0;
  }

  /** Track whether app messages can still be sent, then report the state. */
  async _handleCallStateUpdated(state: string): Promise<void> {
    // leave() moves to LEFT before leaving, so reaching "left" while still
    // in the call means the call ended underneath us.
    if (state === "left" && this._inCall()) {
      this._callState = _CallState.LEFT;
      await this._callbacks.onError(
        `Disconnected from ${this._roomUrl}; app messages will not be sent`,
      );
    }
    await this._callbacks.onCallStateUpdated(state);
  }

  /** Track whether signalling can carry app messages, then report the status. */
  async _handleNetworkConnectionStatusUpdated(status: DailyData): Promise<void> {
    // An interruption is a warning, not an error: daily-core reconnects on
    // its own, and the event lets the application react if it wants to.
    if (getKey(status, "connection") === "signalling") {
      const event = getKey(status, "event");
      if (event === "interrupted" && this._callState === _CallState.JOINED) {
        this._callState = _CallState.INTERRUPTED;
        logger.warning(
          `Signalling to ${this._roomUrl} interrupted; ` +
            "app messages will not be sent until it reconnects",
        );
      } else if (event === "connected" && this._callState === _CallState.INTERRUPTED) {
        this._callState = _CallState.JOINED;
        logger.info(`Signalling to ${this._roomUrl} reconnected`);
      }
    }
    await this._callbacks.onNetworkConnectionStatusUpdated(status);
  }

  /** Get the event loop from the task manager. */
  _getEventLoop() {
    if (!this._taskManager) {
      throw new Error(`${this}: missing task manager (pipeline not started?)`);
    }
    return this._taskManager.getEventLoop();
  }

  /** String representation of the DailyTransportClient. */
  override toString(): string {
    return `${this._transportName}::DailyTransportClient`;
  }
}

/**
 * Handles incoming media streams and events from Daily calls.
 *
 * Processes incoming audio, video, transcriptions and other events from Daily
 * room participants, including participant media capture and event forwarding.
 */
export class DailyInputTransport extends BaseInputTransport {
  _transport: BaseTransport;
  _client: DailyTransportClient;
  declare _params: DailyParams;

  _videoSamplers = new _VideoInSamplers();

  // Whether we have started audio streaming.
  _streamingStarted = false;

  // Store the list of participants we should stream. This is necessary in
  // case we don't start streaming right away.
  _captureParticipantAudio: [string, string, number][] = [];

  // Audio task when using a virtual speaker (i.e. no user tracks).
  _audioInTask: Task<unknown> | null = null;

  /**
   * Initialize the Daily input transport.
   *
   * @param transport The parent transport instance.
   * @param client DailyTransportClient instance.
   * @param params Configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    transport: BaseTransport,
    client: DailyTransportClient,
    params: DailyParams,
    options: FrameProcessorOptions = {},
  ) {
    super(params, options);

    this._transport = transport;
    this._client = client;
    this._params = params;
  }

  /**
   * Whether this transport captures a video source listed in `videoInSources`.
   *
   * @param _videoSource The video source.
   * @returns Always `true`: Daily captures the camera, the screen share and
   *   custom tracks.
   */
  protected override _supportsVideoInSource(_videoSource: string): boolean {
    return true;
  }

  /**
   * Setup the input transport with shared client setup.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);

    // Join the room.
    await this._client.join();
  }

  /** Release input transport resources at teardown. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._stopAudioInTask();
    await this._client.cleanup();
    await this._transport.cleanup();
  }

  /**
   * Start the input transport and join the Daily room.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    // Parent start.
    await super.start(frame);

    // Indicate the transport that we are connected.
    await this.setTransportReady(frame);

    if (this._params.audioInStreamOnStart) {
      await this._startAudioInStreaming();
    }
  }

  /**
   * Stop the input transport and leave the Daily room.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    // Parent stop.
    await super.stop(frame);
    await this._teardown();
  }

  /**
   * Cancel the input transport and leave the Daily room.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    // Parent cancel.
    await super.cancel(frame);
    await this._teardown();
  }

  /** Start receiving audio from participants. */
  override async _startAudioInStreaming(): Promise<void> {
    if (!this._params.audioInEnabled) {
      return;
    }

    logger.debug("Start receiving audio");

    if (this._params.audioInEnabled) {
      if (this._params.audioInUserTracks) {
        // Capture invididual participant tracks.
        for (const [participantId, audioSource, sampleRate] of this._captureParticipantAudio) {
          await this._client.captureParticipantAudio(
            participantId,
            this._onParticipantAudioData,
            audioSource,
            sampleRate,
          );
        }
      } else if (!this._audioInTask) {
        // Create audio task. It reads audio frames from a single room
        // track and pushes them internally for VAD processing.
        this._audioInTask = this.createTask(() => this._audioInTaskHandler());
      }
    }

    this._streamingStarted = true;
  }

  /**
   * Leave the room and stop the audio-in task.
   *
   * Shared by stop() and cancel(). The room leave is balanced against join()
   * via the client's leave counter, so it stays out of cleanup(); the
   * audio-in task cancel is also reached from cleanup().
   */
  async _teardown(): Promise<void> {
    // Leave the room.
    await this._client.leave();
    // Stop audio thread.
    await this._stopAudioInTask();
  }

  /** Cancel the audio-in task if running. Idempotent. */
  async _stopAudioInTask(): Promise<void> {
    if (this._audioInTask) {
      await this.cancelTask(this._audioInTask);
      this._audioInTask = null;
    }
  }

  //
  // FrameProcessor
  //

  /**
   * Process incoming frames, including user image requests.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);

    if (frame instanceof UserImageRequestFrame) {
      await this.requestParticipantImage(frame);
    }
  }

  //
  // Frames
  //

  /**
   * Push a transcription frame downstream.
   *
   * @param frame The transcription frame to push.
   */
  async pushTranscriptionFrame(
    frame: TranscriptionFrame | InterimTranscriptionFrame,
  ): Promise<void> {
    await this.pushFrame(frame);
  }

  /** Broadcast STT metadata for Daily's built-in transcription (Deepgram). */
  async pushSttMetadataFrame(): Promise<void> {
    await this.broadcastFrame(STTMetadataFrame, {
      serviceName: this.name,
      ttfsP99Latency: DEEPGRAM_TTFS_P99,
    });
  }

  /**
   * Push an application message as an urgent transport frame.
   *
   * @param message The message data to send.
   * @param sender ID of the message sender.
   */
  async pushAppMessage(message: unknown, sender: string): Promise<void> {
    await this.broadcastFrame(DailyInputTransportMessageFrame, {
      message,
      participantId: sender,
    });
  }

  //
  // Audio in
  //

  /**
   * Capture audio from a specific participant.
   *
   * @param participantId ID of the participant to capture audio from.
   * @param audioSource Audio source to capture from.
   * @param sampleRate Desired sample rate for audio capture.
   */
  async captureParticipantAudio(
    participantId: string,
    audioSource = "microphone",
    sampleRate = 16000,
  ): Promise<void> {
    if (this._streamingStarted) {
      await this._client.captureParticipantAudio(
        participantId,
        this._onParticipantAudioData,
        audioSource,
        sampleRate,
      );
    } else {
      this._captureParticipantAudio.push([participantId, audioSource, sampleRate]);
    }
  }

  /** Handle received participant audio data. */
  _onParticipantAudioData = async (
    participantId: string,
    audio: AudioData,
    audioSource: string,
  ): Promise<void> => {
    const frame = new UserAudioRawFrame({
      userId: participantId,
      audio: audio.audioFrames,
      sampleRate: audio.sampleRate,
      numChannels: audio.numChannels,
    });
    frame.transportSource = audioSource;
    await this.pushAudioFrame(frame);
  };

  async _audioInTaskHandler(): Promise<void> {
    while (true) {
      const frame = await this._client.readNextAudioFrame();
      if (frame) {
        await this.pushAudioFrame(frame);
      }
    }
  }

  //
  // Camera in
  //

  /**
   * Capture video from a specific participant.
   *
   * @param participantId ID of the participant to capture video from.
   * @param framerate Frames per second to pass on, or `null` for every frame. It
   *   doesn't apply with `onRequestOnly`.
   * @param videoSource Video source to capture from.
   * @param options.colorFormat Color format for video frames.
   * @param options.onRequestOnly Pass on only the frames that answer image requests.
   */
  async captureParticipantVideo(
    participantId: string,
    framerate: number | null = 30,
    videoSource = "camera",
    options: { colorFormat?: string; onRequestOnly?: boolean } = {},
  ): Promise<void> {
    const colorFormat = options.colorFormat ?? "RGB";
    framerate = _captureFramerate(
      framerate,
      options.onRequestOnly ?? false,
      "DailyTransport.capture_participant_video",
    );
    this._videoSamplers.capture(participantId, videoSource, framerate);

    await this._client.captureParticipantVideo(
      participantId,
      this._onParticipantVideoFrame,
      framerate,
      videoSource,
      colorFormat,
    );
  }

  /**
   * Request a video frame from a specific participant.
   *
   * @param frame The user image request frame.
   */
  async requestParticipantImage(frame: UserImageRequestFrame): Promise<void> {
    const videoSource = frame.videoSource ? frame.videoSource : "camera";
    const participant = getKey(this._client.participants(), frame.userId);
    if (participant && _STOPPED_VIDEO_STATES.includes(_videoState(participant, videoSource))) {
      const error = `${frame.userId} isn't sending ${videoSource} video.`;
      await this._answerImageRequests([frame], error);
      return;
    }

    if (!this._videoSamplers.addRequest(frame.userId, videoSource, frame)) {
      const error = `No ${videoSource} video is being captured from ${frame.userId}.`;
      await this._answerImageRequests([frame], error);
    }
  }

  /**
   * Answer the image requests waiting on a participant's video that stopped.
   *
   * The sources stay captured, so their frames are sampled again if they restart.
   *
   * @param participant The participant, as in a participant-updated event.
   */
  async updateParticipantVideo(participant: DailyData): Promise<void> {
    const participantId = participant.id;
    const media = getKey(participant, "media") ?? {};
    const videoSources = [
      "camera",
      "screenVideo",
      ...Object.keys(getKey(media, "customVideo") ?? {}),
    ];
    for (const videoSource of videoSources) {
      if (_STOPPED_VIDEO_STATES.includes(_videoState(participant, videoSource))) {
        const requests = this._videoSamplers.takeRequests(participantId, videoSource);
        const error = `${participantId} stopped sending ${videoSource} video.`;
        await this._answerImageRequests(requests, error);
      }
    }
  }

  /**
   * Stop sampling video from a participant who left.
   *
   * @param participantId ID of the participant who left.
   */
  async removeParticipantVideo(participantId: string): Promise<void> {
    const requests = this._videoSamplers.removeParticipant(participantId);
    await this._answerImageRequests(requests, `${participantId} left.`);
  }

  /** Stop sampling video from every participant, e.g. after leaving the room. */
  async removeAllVideo(): Promise<void> {
    const requests = this._videoSamplers.clear();
    await this._answerImageRequests(requests, "The bot left the room.");
  }

  /** Handle received participant video frames. */
  _onParticipantVideoFrame = async (
    participantId: string,
    videoFrame: VideoFrame,
    videoSource: string,
  ): Promise<void> => {
    const [renderFrame, requestFrame] = this._videoSamplers.sample(participantId, videoSource);

    if (renderFrame) {
      const frame = new UserImageRawFrame({
        userId: participantId,
        image: videoFrame.buffer,
        size: [videoFrame.width, videoFrame.height],
        format: videoFrame.colorFormat,
        text: requestFrame ? requestFrame.text : null,
        appendToContext: requestFrame ? requestFrame.appendToContext : null,
        request: requestFrame,
      });
      frame.transportSource = videoSource;
      await this.pushVideoFrame(frame);
    }
  };
}

/**
 * Handles outgoing media streams and events to Daily calls.
 *
 * Manages sending audio, video and other data to Daily calls,
 * including audio destination registration and message transmission.
 */
export class DailyOutputTransport extends BaseOutputTransport {
  _transport: BaseTransport;
  _client: DailyTransportClient;
  // Set once a failed send is reported, until a send succeeds.
  _sendMessageFailureReported = false;

  /**
   * Initialize the Daily output transport.
   *
   * @param transport The parent transport instance.
   * @param client DailyTransportClient instance.
   * @param params Configuration parameters.
   * @param options Additional options passed to the parent class.
   */
  constructor(
    transport: BaseTransport,
    client: DailyTransportClient,
    params: DailyParams,
    options: FrameProcessorOptions = {},
  ) {
    super(params, options);

    this._transport = transport;
    this._client = client;
  }

  /**
   * Setup the output transport with shared client setup.
   *
   * @param setup The frame processor setup configuration.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);

    // Join the room.
    await this._client.join();
  }

  /** Cleanup output transport and shared resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
    await this._transport.cleanup();
  }

  /**
   * Start the output transport and join the Daily room.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    // Parent start.
    await super.start(frame);

    // Indicate the transport that we are connected.
    await this.setTransportReady(frame);
  }

  /**
   * Stop the output transport and leave the Daily room.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    // Parent stop.
    await super.stop(frame);
    await this._teardown();
  }

  /**
   * Cancel the output transport and leave the Daily room.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    // Parent cancel.
    await super.cancel(frame);
    await this._teardown();
  }

  /**
   * Leave the room.
   *
   * Shared by stop() and cancel(). The room leave is balanced against join()
   * via the client's leave counter, so it stays out of cleanup(), which
   * releases the shared client through its own teardown.
   */
  async _teardown(): Promise<void> {
    await this._client.leave();
  }

  /**
   * Send a transport message to participants.
   *
   * @param frame The transport message frame to send.
   */
  async _sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    const error = await this._client.sendMessage(frame);
    if (!error) {
      this._sendMessageFailureReported = false;
    } else if (!this._sendMessageFailureReported) {
      // Sends can fail before the client learns signalling is down. Reporting
      // each failure would let a processor that relays errors as app messages
      // (e.g. RTVIProcessor) feed on its own failures.
      this._sendMessageFailureReported = true;
      await this.pushError(`Unable to send message: ${error}`);
    }
  }

  /**
   * Register a video output destination.
   *
   * @param destination The destination identifier to register.
   */
  override async registerVideoDestination(destination: string): Promise<void> {
    await this._client.registerVideoDestination(destination);
  }

  /**
   * Register an audio output destination.
   *
   * @param destination The destination identifier to register.
   */
  override async registerAudioDestination(destination: string): Promise<void> {
    await this._client.registerAudioDestination(destination);
  }

  /**
   * Write audio and video frames, transport messages and DTMF to the Daily call.
   *
   * SIP transfer, SIP refer and remote participant update frames are carried
   * out once the audio before them has been sent.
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
    } else if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      await this._sendMessage(frame);
      written = true;
    } else if (frame instanceof OutputDTMFFrame || frame instanceof OutputDTMFUrgentFrame) {
      await this._writeDtmf(frame);
      written = true;
    } else {
      await this._writeTransportFrame(frame);
    }
    return written;
  }

  /**
   * Write an audio frame to the Daily call.
   *
   * @param frame The audio frame to write.
   * @returns True if the audio frame was written successfully, False otherwise.
   */
  async _writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    return await this._client.writeAudioFrame(frame);
  }

  /**
   * Write a video frame to the Daily call.
   *
   * @param frame The video frame to write.
   * @returns True if the video frame was written successfully, False otherwise.
   */
  async _writeVideoFrame(frame: OutputImageRawFrame): Promise<boolean> {
    return await this._client.writeVideoFrame(frame);
  }

  /**
   * Handle queued SIP frames after preceding audio has been sent.
   *
   * @param frame The frame to handle.
   */
  async _writeTransportFrame(frame: Frame): Promise<void> {
    if (frame instanceof DailySIPTransferFrame) {
      const error = await this._client.sipCallTransfer(frame.settings);
      if (error) {
        await this.pushError(`Unable to transfer SIP call: ${error}`);
      }
    } else if (frame instanceof DailySIPReferFrame) {
      const error = await this._client.sipRefer(frame.settings);
      if (error) {
        await this.pushError(`Unable to perform SIP REFER: ${error}`);
      }
    } else if (frame instanceof DailyUpdateRemoteParticipantsFrame) {
      const error = await this._client.updateRemoteParticipants(frame.remoteParticipants);
      if (error) {
        await this.pushError(`Unable to update remote participants: ${error}`);
      }
    }
  }

  /**
   * Daily supports native DTMF via telephone events.
   *
   * @returns True, as Daily supports native DTMF transmission.
   */
  protected override _supportsNativeDtmf(): boolean {
    return true;
  }

  /**
   * Use Daily's native send_dtmf method for telephone events.
   *
   * @param frame The DTMF frame to write. When it is a `DailyOutputDTMFFrame` or
   *   `DailyOutputDTMFUrgentFrame`, the `sessionId`, `digitDurationMs` and
   *   `method` fields are also forwarded to the Daily call client.
   */
  async _writeDtmf(frame: OutputDTMFFrame | OutputDTMFUrgentFrame): Promise<void> {
    if (!frame.buttons || frame.buttons.length === 0) {
      return;
    }

    const settings: DailyData = { tones: frame.toDialString() };
    if (frame instanceof DailyOutputDTMFFrame || frame instanceof DailyOutputDTMFUrgentFrame) {
      if (frame.sessionId !== null) {
        settings.sessionId = frame.sessionId;
      }
      if (frame.digitDurationMs !== null) {
        settings.digitDurationMs = frame.digitDurationMs;
      }
      if (frame.method !== null) {
        settings.method = frame.method;
      }
    }

    const error = await this._client.sendDtmf(settings);
    if (error) {
      await this.pushError(`Unable to send DTMF: ${error}`);
    }
  }
}

export interface DailyTransportOptions {
  /** URL of the Daily room to connect to. */
  roomUrl: string;
  /** Optional authentication token for the room. */
  token?: string | null;
  /** Display name for the bot in the call. */
  botName: string;
  /** Configuration parameters for the transport. */
  params?: DailyParams | null;
  /** Optional name for the input transport. */
  inputName?: string | null;
  /** Optional name for the output transport. */
  outputName?: string | null;
}

/**
 * Transport implementation for Daily audio and video calls.
 *
 * Provides comprehensive Daily integration including audio/video streaming,
 * transcription, recording, dial-in/out functionality, and real-time communication
 * features for conversational AI applications.
 *
 * Event handlers available:
 *
 * - on_joined: Called when the bot joins the room. Args: (data: dict)
 * - on_connected: Called when the bot connects to the room (alias for
 *   on_joined). Args: (data: dict)
 * - on_left: Called when the bot leaves the room.
 * - on_before_leave: [sync] Called just before the bot leaves the room.
 * - on_error: Called when a transport error occurs. Args: (error: str)
 * - on_call_state_updated: Called when the call state changes. Args: (state: str)
 * - on_network_connection_status_updated: Called when a network connection
 *   needed for the call is interrupted or connects. Args: (status: dict, with
 *   "connection": "signalling" | "sendTransport" | "recvTransport" and
 *   "event": "connected" | "interrupted")
 * - on_first_participant_joined: Called when the first participant joins.
 *   Args: (participant: dict)
 * - on_participant_joined: Called when any participant joins.
 *   Args: (participant: dict)
 * - on_participant_left: Called when a participant leaves.
 *   Args: (participant: dict, reason: str)
 * - on_participant_updated: Called when a participant's state changes.
 *   Args: (participant: dict)
 * - on_client_connected: Called when a participant connects (alias for
 *   on_participant_joined). Args: (participant: dict)
 * - on_client_disconnected: Called when a participant disconnects (alias for
 *   on_participant_left). Args: (participant: dict)
 * - on_active_speaker_changed: Called when the active speaker changes.
 *   Args: (participant: dict)
 * - on_app_message: Called when an app message is received.
 *   Args: (message: Any, sender: str)
 * - on_transcription_message: Called when a transcription message is received.
 *   Args: (message: dict)
 * - on_transcription_stopped: Called when transcription stops.
 *   Args: (stopped_by: str, stopped_by_error: bool)
 * - on_transcription_error: Called when a transcription error occurs.
 *   Args: (message: str)
 * - on_recording_started: Called when recording starts. Args: (status: str)
 * - on_recording_stopped: Called when recording stops. Args: (stream_id: str)
 * - on_recording_error: Called when a recording error occurs.
 *   Args: (stream_id: str, message: str)
 * - on_dialin_connected: Called when a dial-in call connects. Args: (data: dict)
 * - on_dialin_ready: Called when the SIP endpoint is ready.
 *   Args: (sip_endpoint: str)
 * - on_dialin_stopped: Called when a dial-in call stops. Args: (data: dict)
 * - on_dialin_error: Called when a dial-in error occurs. Args: (data: dict)
 * - on_dialin_warning: Called when a dial-in warning occurs. Args: (data: dict)
 * - on_dialout_answered: Called when a dial-out call is answered. Args: (data: dict)
 * - on_dialout_connected: Called when a dial-out call connects. Args: (data: dict)
 * - on_dialout_stopped: Called when a dial-out call stops. Args: (data: dict)
 * - on_dialout_error: Called when a dial-out error occurs. Args: (data: dict)
 * - on_dialout_warning: Called when a dial-out warning occurs. Args: (data: dict)
 *
 * @example
 * transport.eventHandler("on_first_participant_joined", async (transport, participant) => {
 *   await task.queueFrame(new TTSSpeakFrame({ text: "Hello!" }));
 * });
 *
 * transport.eventHandler("on_participant_left", async (transport, participant, reason) => {
 *   await task.queueFrame(new EndFrame());
 * });
 *
 * transport.eventHandler("on_app_message", async (transport, message, sender) => {
 *   logger.info(`Message from ${sender}: ${message}`);
 * });
 */
export class DailyTransport extends BaseTransport {
  _params: DailyParams;
  _client: DailyTransportClient;
  _input: DailyInputTransport | null = null;
  _output: DailyOutputTransport | null = null;

  _otherParticipantHasJoined = false;

  /**
   * Initialize the Daily transport.
   *
   * @param options.roomUrl URL of the Daily room to connect to.
   * @param options.token Optional authentication token for the room.
   * @param options.botName Display name for the bot in the call.
   * @param options.params Configuration parameters for the transport.
   * @param options.inputName Optional name for the input transport.
   * @param options.outputName Optional name for the output transport.
   */
  constructor(options: DailyTransportOptions) {
    super({ inputName: options.inputName ?? null, outputName: options.outputName ?? null });

    const callbacks = new DailyCallbacks({
      onActiveSpeakerChanged: (participant) => this._onActiveSpeakerChanged(participant),
      onJoined: (data) => this._onJoined(data),
      onLeft: () => this._onLeft(),
      onBeforeLeave: () => this._onBeforeLeave(),
      onError: (error) => this._onError(error),
      onAppMessage: (message, sender) => this._onAppMessage(message, sender),
      onCallStateUpdated: (state) => this._onCallStateUpdated(state),
      onClientConnected: (participant) => this._onClientConnected(participant),
      onClientDisconnected: (participant) => this._onClientDisconnected(participant),
      onDialinConnected: (data) => this._onDialinConnected(data),
      onDialinReady: (data) => this._onDialinReady(data),
      onDialinStopped: (data) => this._onDialinStopped(data),
      onDialinError: (data) => this._onDialinError(data),
      onDialinWarning: (data) => this._onDialinWarning(data),
      onDialoutAnswered: (data) => this._onDialoutAnswered(data),
      onDialoutConnected: (data) => this._onDialoutConnected(data),
      onDialoutStopped: (data) => this._onDialoutStopped(data),
      onDialoutError: (data) => this._onDialoutError(data),
      onDialoutWarning: (data) => this._onDialoutWarning(data),
      onDtmfEvent: (data) => this._onDtmfEvent(data),
      onNetworkConnectionStatusUpdated: (status) => this._onNetworkConnectionStatusUpdated(status),
      onParticipantJoined: (participant) => this._onParticipantJoined(participant),
      onParticipantLeft: (participant, reason) => this._onParticipantLeft(participant, reason),
      onParticipantUpdated: (participant) => this._onParticipantUpdated(participant),
      onTranscriptionMessage: (message) => this._onTranscriptionMessage(message),
      onTranscriptionStopped: (stoppedBy, stoppedByError) =>
        this._onTranscriptionStopped(stoppedBy, stoppedByError),
      onTranscriptionError: (message) => this._onTranscriptionError(message),
      onRecordingStarted: (status) => this._onRecordingStarted(status),
      onRecordingStopped: (streamId) => this._onRecordingStopped(streamId),
      onRecordingError: (streamId, message) => this._onRecordingError(streamId, message),
    });
    this._params = options.params ?? new DailyParams();

    this._client = new DailyTransportClient({
      roomUrl: options.roomUrl,
      token: options.token ?? null,
      botName: options.botName,
      params: this._params,
      callbacks,
      transportName: this.name,
    });

    // Register supported handlers. The user will only be able to register
    // these handlers.
    this._registerEventHandler("on_active_speaker_changed");
    this._registerEventHandler("on_connected");
    this._registerEventHandler("on_joined");
    this._registerEventHandler("on_left");
    this._registerEventHandler("on_error");
    this._registerEventHandler("on_app_message");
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
    this._registerEventHandler("on_network_connection_status_updated");
    this._registerEventHandler("on_first_participant_joined");
    this._registerEventHandler("on_participant_joined");
    this._registerEventHandler("on_participant_left");
    this._registerEventHandler("on_participant_updated");
    this._registerEventHandler("on_transcription_message");
    this._registerEventHandler("on_transcription_stopped");
    this._registerEventHandler("on_transcription_error");
    this._registerEventHandler("on_recording_started");
    this._registerEventHandler("on_recording_stopped");
    this._registerEventHandler("on_recording_error");
    this._registerEventHandler("on_before_leave", true);
  }

  //
  // BaseTransport
  //

  /**
   * The id of a client, as passed to `on_client_connected`.
   *
   * @param client The client, as passed to the transport's client events.
   * @returns The participant's id.
   */
  override getClientId(client: unknown): string {
    return (client as DailyData).id;
  }

  /**
   * Get the input transport for receiving media and events.
   *
   * @returns The Daily input transport instance.
   */
  input(): DailyInputTransport {
    if (!this._input) {
      this._input = new DailyInputTransport(this, this._client, this._params, {
        name: this._inputName,
      });
    }
    return this._input;
  }

  /**
   * Get the output transport for sending media and events.
   *
   * @returns The Daily output transport instance.
   */
  output(): DailyOutputTransport {
    if (!this._output) {
      this._output = new DailyOutputTransport(this, this._client, this._params, {
        name: this._outputName,
      });
    }
    return this._output;
  }

  //
  // DailyTransport
  //

  /**
   * Get the Daily room URL.
   *
   * @returns The room URL this transport is connected to.
   */
  get roomUrl(): string {
    return this._client.roomUrl;
  }

  /**
   * Get the participant ID for this transport.
   *
   * @returns The participant ID assigned by Daily.
   */
  get participantId(): string {
    return this._client.participantId;
  }

  /**
   * Set the logging level for Daily's internal logging system.
   *
   * @param level The log level to set. Should be a member of the DailyLogLevel enum,
   *   such as DailyLogLevel.Info, DailyLogLevel.Debug, etc.
   *
   * @example
   * transport.setLogLevel(DailyLogLevel.Info);
   */
  setLogLevel(level: DailyLogLevel): void {
    daily.Daily.setLogLevel(level);
  }

  /**
   * Send an image frame to the Daily call.
   *
   * @param frame The image frame to send.
   */
  async sendImage(frame: OutputImageRawFrame | SpriteFrame): Promise<void> {
    if (this._output) {
      await this._output.queueFrame(frame, FrameDirection.DOWNSTREAM);
    }
  }

  /**
   * Send an audio frame to the Daily call.
   *
   * @param frame The audio frame to send.
   */
  async sendAudio(frame: OutputAudioRawFrame): Promise<void> {
    if (this._output) {
      await this._output.queueFrame(frame, FrameDirection.DOWNSTREAM);
    }
  }

  /**
   * Get current participants in the room.
   *
   * @returns Dictionary of participants keyed by participant ID.
   */
  participants(): DailyData {
    return this._client.participants();
  }

  /**
   * Get participant count information.
   *
   * @returns Dictionary with participant count details.
   */
  participantCounts(): DailyData {
    return this._client.participantCounts();
  }

  /**
   * Send DTMF tones during a call.
   *
   * Sends at once, ahead of audio still queued in the pipeline. To send the
   * tones after queued audio has played, push a `DailyOutputDTMFFrame`
   * instead.
   *
   * @param settings DTMF settings including tones and target session.
   * @returns An error description, or null on success.
   */
  async sendDtmf(settings: DailyData): Promise<CallClientError | null> {
    logger.debug(`Sending DTMF: settings=${pyStr(settings)}`);

    const error = await this._client.sendDtmf(settings);
    if (error) {
      logger.error(`Unable to send DTMF: ${error}`);
    }
    return error;
  }

  /**
   * Start a dial-out call to a phone number.
   *
   * @param settings Dial-out configuration settings.
   * @returns A `[sessionId, error]` pair; `error` is null on success.
   */
  async startDialout(settings: DailyData | null = null): Promise<[string, CallClientError | null]> {
    logger.debug(`Starting dialout: settings=${pyStr(settings)}`);

    const [sessionId, error] = await this._client.startDialout(settings);
    if (error) {
      logger.error(`Unable to start dialout: ${error}`);
    }
    return [sessionId, error];
  }

  /**
   * Stop a dial-out call for a specific participant.
   *
   * @param participantId ID of the participant to stop dial-out for.
   * @returns An error description, or null on success.
   */
  async stopDialout(participantId: string): Promise<CallClientError | null> {
    logger.debug(`Stopping dialout: participant_id=${pyStr(participantId)}`);

    const error = await this._client.stopDialout(participantId);
    if (error) {
      logger.error(`Unable to stop dialout: ${error}`);
    }
    return error;
  }

  /**
   * Transfer a SIP call to another destination.
   *
   * Transfers at once, ahead of audio still queued in the pipeline, so the
   * caller can miss the end of what the bot is saying. To transfer after
   * queued audio has played, push a `DailySIPTransferFrame` instead.
   *
   * @param settings SIP call transfer settings.
   * @returns An error description, or null on success.
   */
  async sipCallTransfer(settings: DailyData): Promise<CallClientError | null> {
    logger.debug(`Staring SIP call transfer: settings=${pyStr(settings)}`);

    const error = await this._client.sipCallTransfer(settings);
    if (error) {
      logger.error(`Unable to transfer SIP call: ${error}`);
    }
    return error;
  }

  /**
   * Send a SIP REFER request.
   *
   * Sends at once, ahead of audio still queued in the pipeline, so the
   * caller can miss the end of what the bot is saying. To send it after
   * queued audio has played, push a `DailySIPReferFrame` instead.
   *
   * @param settings SIP REFER settings.
   * @returns An error description, or null on success.
   */
  async sipRefer(settings: DailyData): Promise<CallClientError | null> {
    logger.debug(`Staring SIP REFER: settings=${pyStr(settings)}`);

    const error = await this._client.sipRefer(settings);
    if (error) {
      logger.error(`Unable to perform SIP REFER: ${error}`);
    }
    return error;
  }

  /**
   * Start recording the call.
   *
   * @param options.streamingSettings Recording configuration settings.
   * @param options.streamId Unique identifier for the recording stream.
   * @param options.forceNew Whether to force a new recording session.
   * @returns A `[streamId, error]` pair; `error` is null on success.
   */
  async startRecording(
    options: {
      streamingSettings?: DailyData | null;
      streamId?: string | null;
      forceNew?: boolean | null;
    } = {},
  ): Promise<[string, CallClientError | null]> {
    const streamingSettings = options.streamingSettings ?? null;
    const streamId = options.streamId ?? null;
    const forceNew = options.forceNew ?? null;
    logger.debug(
      `Starting recording: stream_id=${pyStr(streamId)} force_new=${pyStr(forceNew)} settings=${pyStr(streamingSettings)}`,
    );

    const [rId, error] = await this._client.startRecording(streamingSettings, streamId, forceNew);
    if (error) {
      logger.error(`Unable to start recording: ${error}`);
    }
    return [rId, error];
  }

  /**
   * Stop recording the call.
   *
   * @param streamId Unique identifier for the recording stream to stop.
   * @returns An error description, or null on success.
   */
  async stopRecording(streamId: string | null = null): Promise<CallClientError | null> {
    logger.debug(`Stopping recording: stream_id=${pyStr(streamId)}`);

    const error = await this._client.stopRecording(streamId);
    if (error) {
      logger.error(`Unable to stop recording: ${error}`);
    }
    return error;
  }

  /**
   * Start transcription for the call.
   *
   * @param settings Transcription configuration settings.
   * @returns An error description, or null on success.
   */
  async startTranscription(settings: DailyData | null = null): Promise<CallClientError | null> {
    logger.debug(`Starting transcription: settings=${pyStr(settings)}`);

    const error = await this._client.startTranscription(settings);
    if (error) {
      logger.error(`Unable to start transcription: ${error}`);
    }
    return error;
  }

  /**
   * Stop transcription for the call.
   *
   * @returns An error description, or null on success.
   */
  async stopTranscription(): Promise<CallClientError | null> {
    logger.debug("Stopping transcription");

    const error = await this._client.stopTranscription();
    if (error) {
      logger.error(`Unable to stop transcription: ${error}`);
    }
    return error;
  }

  /**
   * Send a chat message to Daily's Prebuilt main room.
   *
   * @param message The chat message to send.
   * @param userName Optional user name that will appear as sender of the message.
   * @returns An error description, or null on success.
   */
  async sendPrebuiltChatMessage(
    message: string,
    userName: string | null = null,
  ): Promise<CallClientError | null> {
    const error = await this._client.sendPrebuiltChatMessage(message, userName);
    if (error) {
      logger.error(`Unable to send prebuilt chat message: ${error}`);
    }
    return error;
  }

  /**
   * Enable transcription capture for a specific participant.
   *
   * @param participantId ID of the participant to capture transcription for.
   */
  async captureParticipantTranscription(participantId: string): Promise<void> {
    await this._client.captureParticipantTranscription(participantId);
  }

  /**
   * Capture audio from a specific participant.
   *
   * @param participantId ID of the participant to capture audio from.
   * @param audioSource Audio source to capture from.
   * @param sampleRate Desired sample rate for audio capture.
   */
  async captureParticipantAudio(
    participantId: string,
    audioSource = "microphone",
    sampleRate = 16000,
  ): Promise<void> {
    if (this._input) {
      await this._input.captureParticipantAudio(participantId, audioSource, sampleRate);
    }
  }

  /**
   * Capture video from a specific participant.
   *
   * @param participantId ID of the participant to capture video from.
   * @param framerate Frames per second to pass on, or `null` for every frame. It
   *   doesn't apply with `onRequestOnly`.
   * @param videoSource Video source to capture from.
   * @param options.colorFormat Color format for video frames.
   * @param options.onRequestOnly Pass on only the frames that answer image requests.
   */
  override async captureParticipantVideo(
    participantId: string,
    framerate: number | null = 30,
    videoSource = "camera",
    options: { colorFormat?: string; onRequestOnly?: boolean } = {},
  ): Promise<void> {
    framerate = _captureFramerate(
      framerate,
      options.onRequestOnly ?? false,
      "DailyTransport.capture_participant_video",
    );
    if (this._input) {
      await this._input.captureParticipantVideo(participantId, framerate, videoSource, {
        colorFormat: options.colorFormat ?? "RGB",
        onRequestOnly: framerate === 0,
      });
    }
  }

  /**
   * Update media publishing settings.
   *
   * @param publishingSettings Publishing configuration settings.
   * @returns An error description, or null on success.
   */
  async updatePublishing(publishingSettings: DailyData): Promise<CallClientError | null> {
    logger.debug(`Updating publishing settings: settings=${pyStr(publishingSettings)}`);

    const error = await this._client.updatePublishing(publishingSettings);
    if (error) {
      logger.error(`Unable to update publishing settings: ${error}`);
    }
    return error;
  }

  /**
   * Update media subscription settings.
   *
   * @param options.participantSettings Per-participant subscription settings.
   * @param options.profileSettings Global subscription profile settings.
   * @returns An error description, or null on success.
   */
  async updateSubscriptions(
    options: { participantSettings?: DailyData | null; profileSettings?: DailyData | null } = {},
  ): Promise<CallClientError | null> {
    const participantSettings = options.participantSettings ?? null;
    const profileSettings = options.profileSettings ?? null;
    logger.debug(
      `Updating subscriptions: participant_settings=${pyStr(participantSettings)} profile_settings=${pyStr(profileSettings)}`,
    );

    const error = await this._client.updateSubscriptions({ participantSettings, profileSettings });
    if (error) {
      logger.error(`Unable to update subscription settings: ${error}`);
    }
    return error;
  }

  /**
   * Update settings for remote participants.
   *
   * Applies at once, ahead of audio still queued in the pipeline. To apply
   * the update after queued audio has played, push a
   * `DailyUpdateRemoteParticipantsFrame` instead.
   *
   * @param remoteParticipants Remote participant configuration settings.
   * @returns An error description, or null on success.
   */
  async updateRemoteParticipants(remoteParticipants: DailyData): Promise<CallClientError | null> {
    logger.debug(`Updating remote participants: remote_participants=${pyStr(remoteParticipants)}`);

    const error = await this._client.updateRemoteParticipants(remoteParticipants);
    if (error) {
      logger.error(`Unable to update remote participants: ${error}`);
    }
    return error;
  }

  /** Handle active speaker change events. */
  async _onActiveSpeakerChanged(participant: any): Promise<void> {
    await this._callEventHandler("on_active_speaker_changed", participant);
  }

  /** Handle room joined events. */
  async _onJoined(data: any): Promise<void> {
    let transcriptionStarted = false;
    if (this._params.transcriptionEnabled) {
      // We report an error because we are starting transcription
      // internally and if it fails we need to know.
      const settings = this._params.transcriptionSettings.modelDump();
      const error = await this.startTranscription(settings);
      if (error) {
        await this._onError(`Unable to start transcription: ${error}`);
      } else {
        transcriptionStarted = true;
      }
    }

    // Push frames.
    const processor = this._input ?? this._output;
    if (processor) {
      await processor.pushFrame(new BotConnectedFrame());
    }

    if (this._input && transcriptionStarted) {
      await this._input.pushSttMetadataFrame();
    }

    await this._callEventHandler("on_joined", data);
    // Also call on_connected for compatibility with other transports
    await this._callEventHandler("on_connected", data);
  }

  /** Handle room left events. */
  async _onLeft(): Promise<void> {
    await this._callEventHandler("on_left");
  }

  /** Handle before leave room events. */
  async _onBeforeLeave(): Promise<void> {
    if (this._params.transcriptionEnabled) {
      // We report an error because we are stopping transcription
      // internally and if it fails we need to know.
      const error = await this.stopTranscription();
      if (error) {
        await this._onError(`Unable to stop transcription: ${error}`);
      }
    }
    await this._callEventHandler("on_before_leave");
  }

  /** Handle error events and push error frames. */
  async _onError(error: string): Promise<void> {
    await this._callEventHandler("on_error", error);
    if (this._input) {
      await this._input.pushError(error);
    } else if (this._output) {
      await this._output.pushError(error);
    } else {
      logger.error("Both input and output are None while trying to push error");
      throw new Error("No valid input or output channel to push error");
    }
  }

  /** Handle application message events. */
  async _onAppMessage(message: any, sender: string): Promise<void> {
    if (this._input) {
      await this._input.pushAppMessage(message, sender);
    }
    await this._callEventHandler("on_app_message", message, sender);
  }

  /** Handle call state update events. */
  async _onCallStateUpdated(state: string): Promise<void> {
    if (state === "left" && this._input) {
      await this._input.removeAllVideo();
    }
    await this._callEventHandler("on_call_state_updated", state);
  }

  /** Handle network connection status events. */
  async _onNetworkConnectionStatusUpdated(status: DailyData): Promise<void> {
    await this._callEventHandler("on_network_connection_status_updated", status);
  }

  /** Handle client connected events. */
  async _onClientConnected(participant: any): Promise<void> {
    await this._callEventHandler("on_client_connected", participant);
  }

  /** Handle client disconnected events. */
  async _onClientDisconnected(participant: any): Promise<void> {
    await this._callEventHandler("on_client_disconnected", participant);
  }

  /** Handle dial-in ready events by updating SIP configuration. */
  async _handleDialinReady(sipEndpoint: string): Promise<void> {
    if (!this._params.dialinSettings) {
      return;
    }

    const headers = {
      Authorization: `Bearer ${this._params.apiKey}`,
      "Content-Type": "application/json",
    };
    const data = {
      callId: this._params.dialinSettings.callId,
      callDomain: this._params.dialinSettings.callDomain,
      sipUri: sipEndpoint,
    };

    const url = `${this._params.apiUrl}/dialin/pinlessCallUpdate`;

    try {
      const signal = AbortSignal.any([currentSignal(), AbortSignal.timeout(10_000)]);
      const r = await abortable(
        fetch(url, { method: "POST", headers, body: pyJsonDumps(data), signal }),
      );
      if (r.status !== 200) {
        const text = await abortable(r.text());
        await this._onError(
          `Unable to handle dialin-ready event (status: ${r.status}, error: ${text})`,
        );
        return;
      }

      logger.debug("Event dialin-ready was handled successfully");
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof Error && e.name === "TimeoutError") {
        await this._onError(`Timeout handling dialin-ready event (${url})`);
      } else {
        await this._onError(
          `Error handling dialin-ready event (${url}): ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  /** Handle dial-in connected events. */
  async _onDialinConnected(data: any): Promise<void> {
    logger.debug(`${this} dial-in connected: ${pyStr(data)}`);
    await this._callEventHandler("on_dialin_connected", data);
  }

  /** Handle dial-in ready events. */
  async _onDialinReady(data: DailyData | string): Promise<void> {
    logger.debug(`${this} dial-in ready: ${pyStr(data)}`);
    // Newer `daily-python` versions send a mapping with the SIP endpoint,
    // older ones send the SIP endpoint string.
    const sipEndpoint = isMapping(data) ? (getKey(data, "sipEndpoint") ?? "") : data;
    if (!sipEndpoint) {
      await this._onError(`Dial-in ready event has no SIP endpoint: ${pyStr(data)}`);
      return;
    }
    if (this._params.dialinSettings) {
      await this._handleDialinReady(sipEndpoint);
    }
    await this._callEventHandler("on_dialin_ready", sipEndpoint);
  }

  /** Handle dial-in stopped events. */
  async _onDialinStopped(data: any): Promise<void> {
    logger.debug(`${this} dial-in stopped: ${pyStr(data)}`);
    await this._callEventHandler("on_dialin_stopped", data);
  }

  /** Handle dial-in error events. */
  async _onDialinError(data: any): Promise<void> {
    logger.error(`${this} dial-in error: ${pyStr(data)}`);
    await this._callEventHandler("on_dialin_error", data);
  }

  /** Handle dial-in warning events. */
  async _onDialinWarning(data: any): Promise<void> {
    logger.warning(`${this} dial-in warning: ${pyStr(data)}`);
    await this._callEventHandler("on_dialin_warning", data);
  }

  /** Handle dial-out answered events. */
  async _onDialoutAnswered(data: any): Promise<void> {
    logger.debug(`${this} dial-out answered: ${pyStr(data)}`);
    await this._callEventHandler("on_dialout_answered", data);
  }

  /** Handle dial-out connected events. */
  async _onDialoutConnected(data: any): Promise<void> {
    logger.debug(`${this} dial-out connected: ${pyStr(data)}`);
    await this._callEventHandler("on_dialout_connected", data);
  }

  /** Handle dial-out stopped events. */
  async _onDialoutStopped(data: any): Promise<void> {
    logger.debug(`${this} dial-out stopped: ${pyStr(data)}`);
    await this._callEventHandler("on_dialout_stopped", data);
  }

  /** Handle dial-out error events. */
  async _onDialoutError(data: any): Promise<void> {
    logger.error(`${this} dial-out error: ${pyStr(data)}`);
    await this._callEventHandler("on_dialout_error", data);
  }

  /** Handle dial-out warning events. */
  async _onDialoutWarning(data: any): Promise<void> {
    logger.warning(`${this} dial-out warning: ${pyStr(data)}`);
    await this._callEventHandler("on_dialout_warning", data);
  }

  /** Handle incoming DTMF events. */
  async _onDtmfEvent(data: any): Promise<void> {
    logger.debug(`${this} DTMF event: ${pyStr(data)}`);
    await this._callEventHandler("on_dtmf_event", data);

    if (!this._input) {
      return;
    }

    // Upstream's `data["tone"]` raises a KeyError when it's missing.
    if (!isMapping(data) || !Object.hasOwn(data, "tone")) {
      throw new Error(`DTMF event has no tone: ${pyStr(data)}`);
    }
    const tone = data.tone;
    if (!(Object.values(KeypadEntry) as unknown[]).includes(tone)) {
      logger.warning(`${this} Ignoring unsupported DTMF tone: ${pyRepr(tone)}`);
      return;
    }

    await this._input.pushFrame(new InputDTMFFrame({ button: tone as KeypadEntry }));
  }

  /** Handle participant joined events. */
  async _onParticipantJoined(participant: any): Promise<void> {
    const id = participant.id;
    logger.info(`Participant joined ${id}`);

    if (this._input && this._params.audioInEnabled && this._params.audioInUserTracks) {
      await this._input.captureParticipantAudio(id, "microphone", this._client.inSampleRate);
    }

    // Capture the configured video sources before the event handlers run, so
    // a handler that captures a source itself takes precedence.
    if (this._input) {
      for (const [videoSource, sourceParams] of Object.entries(this._params.videoInSources)) {
        await this._input.captureParticipantVideo(id, sourceParams.framerate, videoSource, {
          onRequestOnly: sourceParams.onRequestOnly,
        });
      }
    }

    if (!this._otherParticipantHasJoined) {
      this._otherParticipantHasJoined = true;
      await this._callEventHandler("on_first_participant_joined", participant);
    }

    await this._callEventHandler("on_participant_joined", participant);
    // Also call on_client_connected for compatibility with other transports
    await this._callEventHandler("on_client_connected", participant);
    if (this._input) {
      await this._input.pushFrame(new ClientConnectedFrame());
    }
  }

  /** Handle participant left events. */
  async _onParticipantLeft(participant: any, reason: string): Promise<void> {
    const id = participant.id;
    logger.info(`Participant left ${id}`);
    if (this._input) {
      await this._input.removeParticipantVideo(id);
    }
    await this._callEventHandler("on_participant_left", participant, reason);
    // Also call on_client_disconnected for compatibility with other transports
    await this._callEventHandler("on_client_disconnected", participant);
  }

  /** Handle participant updated events. */
  async _onParticipantUpdated(participant: any): Promise<void> {
    logger.trace(`${this} participant updated: ${pyStr(participant)}`);
    if (this._input) {
      await this._input.updateParticipantVideo(participant);
    }
    await this._callEventHandler("on_participant_updated", participant);
  }

  /** Handle transcription message events. */
  async _onTranscriptionMessage(message: DailyData): Promise<void> {
    await this._callEventHandler("on_transcription_message", message);

    let participantId = "";
    if ("participantId" in message) {
      participantId = message.participantId;
    }
    if (!participantId) {
      return;
    }

    const text = message.text;
    const timestamp = message.timestamp;
    const trackType = getKey(message, "trackType") ?? null;
    const rawResponse = getKey(message, "rawResponse") ?? {};
    const isFinal = getKey(rawResponse, "is_final") ?? false;
    const language = _transcriptionLanguage(rawResponse);
    let frame: TranscriptionFrame | InterimTranscriptionFrame;
    if (isFinal) {
      frame = new TranscriptionFrameCls({
        text,
        userId: participantId,
        timestamp,
        language,
        result: message,
      });
      logger.debug(`Transcription (from: ${participantId}): [${text}]`);
    } else {
      frame = new InterimTranscriptionFrameCls({
        text,
        userId: participantId,
        timestamp,
        language,
        result: message,
      });
    }
    frame.transportSource = trackType;

    if (this._input) {
      await this._input.pushTranscriptionFrame(frame);
    }
  }

  /** Handle transcription stopped events. */
  async _onTranscriptionStopped(stoppedBy: string, stoppedByError: boolean): Promise<void> {
    logger.debug(
      `${this} transcription stopped by: ${pyStr(stoppedBy)} (error: ${pyStr(stoppedByError)})`,
    );
    await this._callEventHandler("on_transcription_stopped", stoppedBy, stoppedByError);
  }

  /** Handle transcription error events. */
  async _onTranscriptionError(message: string): Promise<void> {
    logger.error(`${this} transcription error: ${pyStr(message)}`);
    await this._callEventHandler("on_transcription_error", message);
  }

  /** Handle recording started events. */
  async _onRecordingStarted(status: DailyData): Promise<void> {
    logger.debug(`${this} recording started: ${pyStr(status)}`);
    await this._callEventHandler("on_recording_started", status);
  }

  /** Handle recording stopped events. */
  async _onRecordingStopped(streamId: string): Promise<void> {
    logger.debug(`${this} recording stopped (id: ${pyStr(streamId)})`);
    await this._callEventHandler("on_recording_stopped", streamId);
  }

  /** Handle recording error events. */
  async _onRecordingError(streamId: string, message: string): Promise<void> {
    logger.error(`${this} recording error (id: ${pyStr(streamId)}): ${pyStr(message)}`);
    await this._callEventHandler("on_recording_error", streamId, message);
  }
}

/**
 * The language of a transcription message's raw Deepgram response.
 *
 * Upstream reads `raw_response["channel"]["alternatives"][0]["languages"][0]`
 * and turns a missing key (`KeyError`) into `None`. An empty list is an
 * `IndexError` and a language that isn't a `Language` a `ValueError`; both
 * are raised.
 */
function _transcriptionLanguage(rawResponse: unknown): Language | null {
  const channel = _requireKey(rawResponse, "channel");
  if (channel === _MISSING) return null;
  const alternatives = _requireKey(channel, "alternatives");
  if (alternatives === _MISSING) return null;
  const alternative = _requireIndex(alternatives, 0);
  const languages = _requireKey(alternative, "languages");
  if (languages === _MISSING) return null;
  const language = _requireIndex(languages, 0);
  if (!(Object.values(Language) as unknown[]).includes(language)) {
    throw new Error(`${pyRepr(language)} is not a valid Language`);
  }
  return language as Language;
}

const _MISSING = Symbol("missing");

function _requireKey(obj: unknown, key: string): unknown {
  if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
    return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : _MISSING;
  }
  return _MISSING;
}

function _requireIndex(list: unknown, index: number): unknown {
  if (!Array.isArray(list) || index >= list.length) {
    throw new Error("list index out of range");
  }
  return list[index];
}
