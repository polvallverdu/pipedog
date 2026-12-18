// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/vonage/client.py

/**
 * Vonage Video Connector client.
 *
 * DIVERGENCE: upstream drives Vonage's native Python SDK, `vonage_video_connector`
 * (`vonage_video.VonageVideoClient`), which has no JavaScript counterpart yet.
 * Its models and client are described here as interfaces
 * (`VonageVideoClientLike`), and the implementation is a stub that throws
 * "not ported yet" until an application supplies one with `setVonageVideoSdk()`.
 *
 * DIVERGENCE: there are no threads. Upstream's SDK callbacks run on SDK threads
 * and are handed to the event loop with `call_soon_threadsafe`, and the blocking
 * `connect()` / `disconnect()` run on a one-worker thread pool. Here the SDK's
 * callbacks are queued directly, and the (possibly async) SDK calls are awaited
 * inline.
 */

import {
  abortable,
  CancelledError,
  createTask,
  currentTask,
  Future,
  gather,
  gatherSettled,
  Queue,
  QueueEmpty,
  QueueFull,
  rethrowIfCancelled,
  type Task,
  TimeoutError,
  waitFor,
} from "@pipedog/asyncio";
import type { BaseAudioResampler } from "@pipedog/core/audio/resamplers/base_audio_resampler";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import {
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  OutputAudioRawFrame,
  type OutputImageRawFrame,
  TranscriptionFrame,
  UserAudioRawFrame,
  UserImageRawFrame,
} from "@pipedog/core/frames/frames";
import type { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import {
  TransportParams,
  type TransportParamsOptions,
} from "@pipedog/core/transports/base_transport";
import type { BaseTaskManager, EventLoop } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { acquires, releases } from "@pipedog/core/utils/shared";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import {
  AudioProps,
  checkAudioData,
  ImageFormat,
  imageColorspaceConversion,
  processAudio,
} from "./utils.ts";

//
// The Vonage Video Connector SDK's models and client, as upstream's
// `vonage_video_connector` / `vonage_video_connector.models` define them.
//

/** A connection to a Vonage session. */
export class Connection {
  id: string;
  creationTime: Date;
  data: string;

  constructor(options: { id: string; creationTime: Date; data?: string }) {
    this.id = options.id;
    this.creationTime = options.creationTime;
    this.data = options.data ?? "";
  }
}

/** A stream published in a Vonage session. */
export class Stream {
  id: string;
  connection: Connection;

  constructor(options: { id: string; connection: Connection }) {
    this.id = options.id;
    this.connection = options.connection;
  }
}

/** A Vonage Video session. */
export class Session {
  id: string;

  constructor(options: { id: string }) {
    this.id = options.id;
  }
}

/** A subscription to a stream. */
export interface Subscriber {
  stream: Stream;
}

/** The publisher of this client's stream. */
export interface Publisher {
  stream: Stream;
}

/** A buffer of 16-bit PCM audio (upstream: a `memoryview` cast to `"h"`). */
export interface AudioData {
  sampleBuffer: Int16Array;
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
}

/** Caption text received from a subscriber. */
export interface CaptionsData {
  text: string;
  isFinal: boolean;
}

export interface VideoResolution {
  width: number;
  height: number;
}

/** A raw video frame. `format` is a `VonageImageFormat`. */
export interface VideoFrame {
  frameBuffer: Uint8Array;
  resolution: VideoResolution;
  format: string;
}

export interface LoggingSettings {
  level: string;
}

export interface SessionAudioSettings {
  sampleRate: number;
  numberOfChannels: number;
}

export interface SessionVideoPublisherSettings {
  resolution: VideoResolution;
  fps: number;
  format: string;
}

export interface SessionAVSettings {
  audioPublisher: SessionAudioSettings;
  audioSubscribersMix: SessionAudioSettings;
  videoPublisher: SessionVideoPublisherSettings;
}

export interface SessionSettings {
  av: SessionAVSettings;
  enableMigration: boolean;
  logging: LoggingSettings;
}

export interface PublisherAudioSettings {
  enableStereoMode: boolean;
  enableOpusDtx: boolean;
}

export interface PublisherSettings {
  name: string;
  audioSettings: PublisherAudioSettings;
  hasAudio: boolean;
  hasVideo: boolean;
  enableCaptions: boolean;
}

export interface SubscriberVideoSettings {
  preferredResolution: VideoResolution | null;
  preferredFramerate: number | null;
}

export interface SubscriberSettings {
  subscribeToAudio: boolean;
  subscribeToVideo: boolean;
  subscribeToCaptions: boolean;
  videoSettings: SubscriberVideoSettings;
}

/** Arguments of `VonageVideoClientLike.connect()` (upstream's keyword arguments). */
export interface VonageConnectOptions {
  applicationId: string;
  sessionId: string;
  token: string;
  sessionSettings: SessionSettings;
  onErrorCb: (session: Session, description: string, code: number) => void;
  onConnectedCb: (session: Session) => void;
  onDisconnectedCb: (session: Session) => void;
  onStreamReceivedCb: (session: Session, stream: Stream) => void;
  onStreamDroppedCb: (session: Session, stream: Stream) => void;
  onReadyForAudioCb: (session: Session) => void;
  /** Left out entirely when the mixed audio is not wanted (the connector rejects `None`). */
  onAudioDataCb?: (session: Session, audioData: AudioData) => void;
}

/** Arguments of `VonageVideoClientLike.publish()`. */
export interface VonagePublishOptions {
  settings: PublisherSettings;
  onErrorCb: (publisher: Publisher, description: string, code: number) => void;
  onStreamCreatedCb: (publisher: Publisher) => void;
  onStreamDestroyedCb: (publisher: Publisher) => void;
}

/** Arguments of `VonageVideoClientLike.subscribe()`. */
export interface VonageSubscribeOptions {
  settings: SubscriberSettings;
  onErrorCb: (subscriber: Subscriber, error: string, code: number) => void;
  onConnectedCb: (subscriber: Subscriber) => void;
  onDisconnectedCb: (subscriber: Subscriber) => void;
  onRenderFrameCb: (subscriber: Subscriber, frame: VideoFrame) => void;
  onCaptionTextCb: (subscriber: Subscriber, captionData: CaptionsData) => void;
  /** Left out entirely when the per-subscriber audio is not wanted. */
  onAudioDataCb?: (subscriber: Subscriber, audioData: AudioData) => void;
}

/** The Vonage Video Connector SDK's client (upstream: `vonage_video.VonageVideoClient`). */
export interface VonageVideoClientLike {
  connect(options: VonageConnectOptions): boolean | Promise<boolean>;
  disconnect(): void | Promise<void>;
  publish(options: VonagePublishOptions): unknown;
  unpublish(): void;
  subscribe(stream: Stream, options: VonageSubscribeOptions): boolean;
  unsubscribe(stream: Stream): void;
  addAudio(audioData: AudioData): boolean;
  addVideo(frame: VideoFrame): boolean;
  clearMediaBuffers(): void;
}

let vonageVideoSdkFactory: (() => VonageVideoClientLike) | null = null;

/**
 * Provide the Vonage Video Connector SDK.
 *
 * @param factory Creates a client of the SDK, or null to remove the one set.
 */
export function setVonageVideoSdk(factory: (() => VonageVideoClientLike) | null): void {
  vonageVideoSdkFactory = factory;
}

function createVonageVideoClient(): VonageVideoClientLike {
  if (!vonageVideoSdkFactory) {
    // PORTING STUB: the Vonage Video Connector SDK has no JavaScript equivalent.
    throw new Error(
      "Vonage Video Connector: not ported yet. The `vonage_video_connector` SDK has no " +
        "JavaScript equivalent; provide a client with setVonageVideoSdk().",
    );
  }
  return vonageVideoSdkFactory();
}

/**
 * Select which incoming audio source frames the transport emits.
 *
 * - `INDIVIDUAL` emits a `UserAudioRawFrame` for each subscribed participant.
 * - `MIXED` emits the session-wide mixed `InputAudioRawFrame`.
 * - `BOTH` emits individual and mixed audio frames.
 */
export const AudioInFrameSource = {
  INDIVIDUAL: "individual",
  MIXED: "mixed",
  BOTH: "both",
} as const;
export type AudioInFrameSource = (typeof AudioInFrameSource)[keyof typeof AudioInFrameSource];

export interface VonageVideoConnectorTransportParamsOptions extends TransportParamsOptions {
  /** Name of the publisher stream. */
  publisherName?: string;
  /** Whether to enable OPUS DTX for publisher audio. */
  publisherEnableOpusDtx?: boolean;
  /** Whether the published stream allows live captions. */
  publisherEnableCaptions?: boolean;
  /** Whether to enable session migration. */
  sessionEnableMigration?: boolean;
  /** Whether to automatically subscribe to audio streams. */
  audioInAutoSubscribe?: boolean;
  /** Audio source frames to emit: individual, mixed, or both. Defaults to mixed. */
  audioInFrameSource?: AudioInFrameSource;
  /** Whether to automatically subscribe to video streams. */
  videoInAutoSubscribe?: boolean;
  videoConnectorLogLevel?: string;
  /** Preferred resolution for video input capture, as [width, height]. */
  videoInPreferredResolution?: [number, number] | null;
  /** Preferred framerate for video input capture. */
  videoInPreferredFramerate?: number | null;
  /** Whether to clear media buffers when an interruption frame is received. */
  clearBuffersOnInterruption?: boolean;
  /** Whether to enable captions input. */
  captionsInEnabled?: boolean;
  /** Whether to automatically subscribe to captions streams. */
  captionsInAutoSubscribe?: boolean;
}

/** Parameters for the Vonage Video Connector transport. */
export class VonageVideoConnectorTransportParams extends TransportParams {
  publisherName: string;
  publisherEnableOpusDtx: boolean;
  publisherEnableCaptions: boolean;
  sessionEnableMigration: boolean;
  audioInAutoSubscribe: boolean;
  audioInFrameSource: AudioInFrameSource;
  videoInAutoSubscribe: boolean;
  videoConnectorLogLevel: string;
  videoInPreferredResolution: [number, number] | null;
  videoInPreferredFramerate: number | null;
  clearBuffersOnInterruption: boolean;
  captionsInEnabled: boolean;
  captionsInAutoSubscribe: boolean;

  constructor(options: VonageVideoConnectorTransportParamsOptions = {}) {
    super(options);
    this.publisherName = options.publisherName ?? "Bot";
    this.publisherEnableOpusDtx = options.publisherEnableOpusDtx ?? false;
    this.publisherEnableCaptions = options.publisherEnableCaptions ?? false;
    this.sessionEnableMigration = options.sessionEnableMigration ?? false;
    this.audioInAutoSubscribe = options.audioInAutoSubscribe ?? true;
    this.audioInFrameSource = options.audioInFrameSource ?? AudioInFrameSource.MIXED;
    this.videoInAutoSubscribe = options.videoInAutoSubscribe ?? false;
    this.videoConnectorLogLevel = options.videoConnectorLogLevel ?? "INFO";
    this.videoInPreferredResolution = options.videoInPreferredResolution ?? null;
    this.videoInPreferredFramerate = options.videoInPreferredFramerate ?? null;
    this.clearBuffersOnInterruption = options.clearBuffersOnInterruption ?? true;
    this.captionsInEnabled = options.captionsInEnabled ?? false;
    this.captionsInAutoSubscribe = options.captionsInAutoSubscribe ?? false;
  }

  /** Pydantic's `model_copy(update=...)`: a shallow copy with some fields replaced. */
  modelCopy(update: Partial<VonageVideoConnectorTransportParamsOptions> = {}): this {
    return Object.assign(Object.create(Object.getPrototypeOf(this)), this, update);
  }
}

export interface SubscribeSettingsOptions {
  subscribeToAudio?: boolean;
  subscribeToVideo?: boolean;
  subscribeToCaptions?: boolean;
  preferredResolution?: [number, number] | null;
  preferredFramerate?: number | null;
}

/**
 * Parameters for stream input subscription.
 *
 * - `subscribeToAudio`: Whether to subscribe to audio.
 * - `subscribeToVideo`: Whether to subscribe to video.
 * - `subscribeToCaptions`: Whether to subscribe to captions.
 * - `preferredResolution`: Preferred resolution for video subscription.
 * - `preferredFramerate`: Preferred framerate for video subscription.
 */
export class SubscribeSettings {
  subscribeToAudio: boolean;
  subscribeToVideo: boolean;
  subscribeToCaptions: boolean;
  preferredResolution: [number, number] | null;
  preferredFramerate: number | null;

  constructor(options: SubscribeSettingsOptions = {}) {
    this.subscribeToAudio = options.subscribeToAudio ?? true;
    this.subscribeToVideo = options.subscribeToVideo ?? false;
    this.subscribeToCaptions = options.subscribeToCaptions ?? false;
    this.preferredResolution = options.preferredResolution ?? null;
    this.preferredFramerate = options.preferredFramerate ?? null;
  }

  /** Pydantic model equality. */
  equals(other: SubscribeSettings): boolean {
    const a = this.preferredResolution;
    const b = other.preferredResolution;
    const sameResolution = a === null || b === null ? a === b : a[0] === b[0] && a[1] === b[1];
    return (
      this.subscribeToAudio === other.subscribeToAudio &&
      this.subscribeToVideo === other.subscribeToVideo &&
      this.subscribeToCaptions === other.subscribeToCaptions &&
      sameResolution &&
      this.preferredFramerate === other.preferredFramerate
    );
  }

  /** Pydantic's `str(model)`. */
  toString(): string {
    const py = (v: unknown): string =>
      v === null
        ? "None"
        : v === true
          ? "True"
          : v === false
            ? "False"
            : Array.isArray(v)
              ? `(${v.join(", ")})`
              : String(v);
    return (
      `subscribe_to_audio=${py(this.subscribeToAudio)} subscribe_to_video=${py(this.subscribeToVideo)} ` +
      `subscribe_to_captions=${py(this.subscribeToCaptions)} ` +
      `preferred_resolution=${py(this.preferredResolution)} preferred_framerate=${py(this.preferredFramerate)}`
    );
  }
}

/** Exception raised when a Vonage transport operation fails or encounters an error. */
export class VonageException extends Error {
  override name = "VonageException";
}

/** No operation async function. */
export async function asyncNoop(..._args: unknown[]): Promise<void> {}

export interface VonageClientListenerOptions {
  onConnected?: (session: Session) => Promise<void>;
  onDisconnected?: (session: Session) => Promise<void>;
  onError?: (session: Session, description: string, code: number) => Promise<void>;
  onAudioIn?: (session: Session, audio: InputAudioRawFrame) => Promise<void>;
  onStreamReceived?: (session: Session, stream: Stream) => Promise<void>;
  onStreamDropped?: (session: Session, stream: Stream) => Promise<void>;
  onSubscriberConnected?: (subscriber: Subscriber) => Promise<void>;
  onSubscriberDisconnected?: (subscriber: Subscriber) => Promise<void>;
  onAudioInPerSubscriber?: (subscriber: Subscriber, audio: UserAudioRawFrame) => Promise<void>;
  onVideoIn?: (subscriber: Subscriber, video: UserImageRawFrame) => Promise<void>;
  onCaptionTextIn?: (
    subscriber: Subscriber,
    caption: TranscriptionFrame | InterimTranscriptionFrame,
  ) => Promise<void>;
}

/**
 * Listener for Vonage client events.
 *
 * - `onConnected`: Async callback when session is connected.
 * - `onDisconnected`: Async callback when session is disconnected.
 * - `onError`: Async callback for session errors.
 * - `onAudioIn`: Async callback for incoming mixed audio data (session-level).
 * - `onStreamReceived`: Async callback when a stream is received.
 * - `onStreamDropped`: Async callback when a stream is dropped.
 * - `onSubscriberConnected`: Async callback when a subscriber connects.
 * - `onSubscriberDisconnected`: Async callback when a subscriber disconnects.
 * - `onCaptionTextIn`: Async callback when a subscriber receives caption text.
 * - `onAudioInPerSubscriber`: Async callback for processed per-subscriber audio frames.
 * - `onVideoIn`: Async callback for processed per-subscriber video frames.
 */
export class VonageClientListener {
  onConnected: (session: Session) => Promise<void>;
  onDisconnected: (session: Session) => Promise<void>;
  onError: (session: Session, description: string, code: number) => Promise<void>;
  onAudioIn: (session: Session, audio: InputAudioRawFrame) => Promise<void>;
  onStreamReceived: (session: Session, stream: Stream) => Promise<void>;
  onStreamDropped: (session: Session, stream: Stream) => Promise<void>;
  onSubscriberConnected: (subscriber: Subscriber) => Promise<void>;
  onSubscriberDisconnected: (subscriber: Subscriber) => Promise<void>;
  onAudioInPerSubscriber: (subscriber: Subscriber, audio: UserAudioRawFrame) => Promise<void>;
  onVideoIn: (subscriber: Subscriber, video: UserImageRawFrame) => Promise<void>;
  onCaptionTextIn: (
    subscriber: Subscriber,
    caption: TranscriptionFrame | InterimTranscriptionFrame,
  ) => Promise<void>;

  constructor(options: VonageClientListenerOptions = {}) {
    this.onConnected = options.onConnected ?? asyncNoop;
    this.onDisconnected = options.onDisconnected ?? asyncNoop;
    this.onError = options.onError ?? asyncNoop;
    this.onAudioIn = options.onAudioIn ?? asyncNoop;
    this.onStreamReceived = options.onStreamReceived ?? asyncNoop;
    this.onStreamDropped = options.onStreamDropped ?? asyncNoop;
    this.onSubscriberConnected = options.onSubscriberConnected ?? asyncNoop;
    this.onSubscriberDisconnected = options.onSubscriberDisconnected ?? asyncNoop;
    this.onAudioInPerSubscriber = options.onAudioInPerSubscriber ?? asyncNoop;
    this.onVideoIn = options.onVideoIn ?? asyncNoop;
    this.onCaptionTextIn = options.onCaptionTextIn ?? asyncNoop;
  }
}

// the following enums don't use auto() to use the right capitalization

/** Enum for Vonage image formats. */
export const VonageImageFormat = {
  YUV420P: "YUV420P",
  RGB24: "RGB24",
  ARGB32: "ARGB32",
} as const;
export type VonageImageFormat = (typeof VonageImageFormat)[keyof typeof VonageImageFormat];

/** Enum for Pipecat image formats. */
export const PipecatImageFormat = {
  RGB: "RGB",
  RGBA: "RGBA",
  YCbCr: "YCbCr",
} as const;
export type PipecatImageFormat = (typeof PipecatImageFormat)[keyof typeof PipecatImageFormat];

export const PIPECAT_TO_STANDARD_FORMAT_MAP: Record<PipecatImageFormat, ImageFormat> = {
  [PipecatImageFormat.YCbCr]: ImageFormat.PACKED_YUV444,
  [PipecatImageFormat.RGB]: ImageFormat.RGB,
  [PipecatImageFormat.RGBA]: ImageFormat.RGBA,
};

export const VONAGE_TO_STANDARD_FORMAT_MAP: Record<VonageImageFormat, ImageFormat> = {
  [VonageImageFormat.YUV420P]: ImageFormat.PLANAR_YUV420,
  [VonageImageFormat.RGB24]: ImageFormat.BGR,
  [VonageImageFormat.ARGB32]: ImageFormat.BGRA,
};

export const VONAGE_TO_PIPECAT_ANALOG_FORMAT_MAP: Record<VonageImageFormat, PipecatImageFormat> = {
  [VonageImageFormat.YUV420P]: PipecatImageFormat.YCbCr,
  [VonageImageFormat.RGB24]: PipecatImageFormat.RGB,
  [VonageImageFormat.ARGB32]: PipecatImageFormat.RGBA,
};

export const PIPECAT_TO_VONAGE_ANALOG_FORMAT_MAP: Record<PipecatImageFormat, VonageImageFormat> =
  Object.fromEntries(
    Object.entries(VONAGE_TO_PIPECAT_ANALOG_FORMAT_MAP).map(([k, v]) => [v, k]),
  ) as Record<PipecatImageFormat, VonageImageFormat>;

/** Seconds. */
export const VIDEO_CONNECTOR_TIMEOUT = 30;
let videoConnectorTimeout = VIDEO_CONNECTOR_TIMEOUT;

/**
 * Override the SDK call timeout, in seconds (upstream's tests patch the module
 * constant, which an ES module's importers cannot do).
 *
 * @param seconds The new timeout, or null to restore `VIDEO_CONNECTOR_TIMEOUT`.
 */
export function setVideoConnectorTimeout(seconds: number | null): void {
  videoConnectorTimeout = seconds ?? VIDEO_CONNECTOR_TIMEOUT;
}
export const DEFAULT_SAMPLE_RATE = 48000;

export const AUDIO_QUEUE_MAXSIZE = 500;
export const VIDEO_QUEUE_MAXSIZE = 50;

/**
 * A callback's work, run later on the event loop. Upstream queues coroutine
 * objects; a function that starts the work when called is the JS equivalent
 * (dropping one needs no `close()`).
 */
export type SimpleCoroutine = () => Promise<void>;

export const DUMMY_CONNECTION = new Connection({ id: "", creationTime: new Date(-8.64e15) });

/** Convert a string value to the specified enum, returning null if invalid. */
function _toEnum<T extends string>(
  value: string | null | undefined,
  enumObj: Readonly<Record<string, T>>,
): T | null {
  const wanted = value || "";
  for (const member of Object.values(enumObj)) {
    if (member === wanted) {
      return member;
    }
  }
  return null;
}

/** Python's `str(exc)` in an f-string: the message, without the class name JS prepends. */
export function _excStr(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

/** The sample buffer of an audio frame, as the SDK wants it (a `memoryview` cast to `"h"`). */
function _toInt16(audio: Uint8Array): Int16Array {
  const copy = audio.slice(0, audio.length - (audio.length % 2));
  return new Int16Array(copy.buffer, copy.byteOffset, copy.length / 2);
}

/** A copy of an SDK buffer's bytes (`memoryview.tobytes()`). */
function _toBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength).slice();
}

type AudioFrame = InputAudioRawFrame | OutputAudioRawFrame;

/**
 * Client for managing a Vonage Video session.
 *
 * Handles connection, publishing, subscribing, and event callbacks for a Vonage Video session.
 */
export class VonageClient {
  protected _client: VonageVideoClientLike;
  protected _applicationId: string;
  protected _sessionId: string;
  protected _token: string;
  protected _params: VonageVideoConnectorTransportParams;
  protected _audioInSampleRate: number;
  protected _audioOutSampleRate: number;

  protected _connected = false;
  protected _connectionCounter = 0;
  protected _connectingFuture: Future<void> | null = null;
  protected _disconnectingFuture: Future<void> | null = null;

  protected _listenerIdGen = 0;
  protected _listeners = new Map<number, VonageClientListener>();

  protected _publisher: Publisher | null = null;
  protected _session: Session;

  // Session-level mixed audio gets its own resampler
  protected _resampler: BaseAudioResampler;
  // Per-subscriber resamplers — stream resamplers are stateful so each
  // audio source needs its own instance to avoid interleaved-state corruption.
  protected _subscriberResamplers = new Map<string, BaseAudioResampler>();

  protected _taskManager: BaseTaskManager | null = null;
  protected _eventQueue: Queue<SimpleCoroutine> | null = null;
  protected _eventTask: Task<unknown> | null = null;
  protected _audioQueue: Queue<SimpleCoroutine> | null = null;
  protected _audioTask: Task<unknown> | null = null;
  protected _videoQueue: Queue<SimpleCoroutine> | null = null;
  protected _videoTask: Task<unknown> | null = null;

  protected _sessionStreams = new Map<string, Stream>();
  protected _sessionSubscriptions = new Map<string, SubscribeSettings>();
  protected _outPipecatFormat: PipecatImageFormat;
  protected _videoOutColorFormatVonage: VonageImageFormat;
  protected _videoOutColorFormat: ImageFormat;

  /**
   * Initialize the Vonage client.
   *
   * @param applicationId The Vonage Video application ID.
   * @param sessionId The session ID to connect to.
   * @param token The authentication token for the session.
   * @param params Parameters to configure the Vonage client.
   */
  constructor(
    applicationId: string,
    sessionId: string,
    token: string,
    params: VonageVideoConnectorTransportParams,
  ) {
    this._client = createVonageVideoClient();
    this._applicationId = applicationId;
    this._sessionId = sessionId;
    this._token = token;
    this._params = params.modelCopy({
      // make sure we have auto-subscribe only if the respective media is enabled
      audioInAutoSubscribe: params.audioInAutoSubscribe && params.audioInEnabled,
      videoInAutoSubscribe: params.videoInAutoSubscribe && params.videoInEnabled,
      captionsInAutoSubscribe: params.captionsInAutoSubscribe && params.captionsInEnabled,
    });
    // having these two settings separately to make them non-optional
    this._audioInSampleRate = params.audioInSampleRate || DEFAULT_SAMPLE_RATE;
    this._audioOutSampleRate = params.audioOutSampleRate || DEFAULT_SAMPLE_RATE;

    this._session = new Session({ id: sessionId });

    this._resampler = createStreamResampler();

    const outPipecatFormat = _toEnum(params.videoOutColorFormat || "RGB", PipecatImageFormat);
    if (outPipecatFormat === null) {
      throw new VonageException(
        `Unsupported Pipecat output color format: ${params.videoOutColorFormat}`,
      );
    }
    this._outPipecatFormat = outPipecatFormat;
    this._videoOutColorFormatVonage = PIPECAT_TO_VONAGE_ANALOG_FORMAT_MAP[this._outPipecatFormat];
    this._videoOutColorFormat = VONAGE_TO_STANDARD_FORMAT_MAP[this._videoOutColorFormatVonage];

    // Bound once, so the SDK is always handed the same function (upstream's bound
    // methods compare equal; arrow wrappers would not).
    this._onSessionConnectedCb = this._onSessionConnectedCb.bind(this);
    this._onPublisherErrorCb = this._onPublisherErrorCb.bind(this);
    this._onPublisherStreamCreatedCb = this._onPublisherStreamCreatedCb.bind(this);
    this._onPublisherStreamDestroyedCb = this._onPublisherStreamDestroyedCb.bind(this);
    this._onSessionAudioDataCb = this._onSessionAudioDataCb.bind(this);
    this._onStreamReceivedCb = this._onStreamReceivedCb.bind(this);
    this._onStreamDroppedCb = this._onStreamDroppedCb.bind(this);
    this._onSubscriberAudioDataCb = this._onSubscriberAudioDataCb.bind(this);
    this._onSubscriberVideoDataCb = this._onSubscriberVideoDataCb.bind(this);
    this._onSubscriberCaptionTextCb = this._onSubscriberCaptionTextCb.bind(this);
  }

  /** Whether the session mixed audio callback should be registered. */
  protected get _wantsMixedAudio(): boolean {
    return (
      this._params.audioInEnabled &&
      (this._params.audioInFrameSource === AudioInFrameSource.MIXED ||
        this._params.audioInFrameSource === AudioInFrameSource.BOTH)
    );
  }

  /** Whether the per-subscriber audio callback should be registered. */
  protected get _wantsIndividualAudio(): boolean {
    return (
      this._params.audioInEnabled &&
      (this._params.audioInFrameSource === AudioInFrameSource.INDIVIDUAL ||
        this._params.audioInFrameSource === AudioInFrameSource.BOTH)
    );
  }

  /**
   * Setup the client with task manager and event queues.
   *
   * @param setup The frame processor setup configuration.
   */
  async setup(setup: FrameProcessorSetup): Promise<void> {
    this._taskManager = setup.taskManager;

    if (this._params.audioInSampleRate === null) {
      this._audioInSampleRate = setup.audioInSampleRate;
    }
    if (this._params.audioOutSampleRate === null) {
      this._audioOutSampleRate = setup.audioOutSampleRate;
    }

    // tasks from the generic event queue should allow concurrent processing as they
    // may await on new events posted to the same queue
    const eventQueue = new Queue<SimpleCoroutine>();
    this._eventQueue = eventQueue;
    this._eventTask = this._taskManager.createTask(
      () => this._sdkCbToLoopTaskHandler(eventQueue, true),
      "event_callback_task",
    );
    // audio and video tasks should be processed one at a time
    const audioQueue = new Queue<SimpleCoroutine>(AUDIO_QUEUE_MAXSIZE);
    this._audioQueue = audioQueue;
    this._audioTask = this._taskManager.createTask(
      () => this._sdkCbToLoopTaskHandler(audioQueue, false),
      "audio_callback_task",
    );
    const videoQueue = new Queue<SimpleCoroutine>(VIDEO_QUEUE_MAXSIZE);
    this._videoQueue = videoQueue;
    this._videoTask = this._taskManager.createTask(
      () => this._sdkCbToLoopTaskHandler(videoQueue, false),
      "video_callback_task",
    );
  }

  /** Cleanup the client, disconnecting if necessary. */
  async cleanup(): Promise<void> {
    try {
      if (this._connected) {
        await this.disconnect();
      }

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
    } finally {
      // Released even when disconnecting raised, which is the case where
      // the thread is most likely still blocked in the SDK.
      await this._releaseExecutor();
    }
  }

  /**
   * Release the thread the SDK's blocking calls run on.
   *
   * An input and an output transport share this client and both clean it up,
   * and the last of them is the one that actually disconnects, so the thread
   * it disconnects on has to outlive the others.
   *
   * There is no thread here (the SDK calls run inline), so there is nothing to
   * shut down; the shared-owner accounting of `releases("client")` is kept.
   */
  protected async _releaseExecutor(): Promise<void> {}

  static {
    VonageClient.prototype.setup = acquires("client")(
      VonageClient.prototype.setup,
    ) as VonageClient["setup"];
    (
      VonageClient.prototype as unknown as { _releaseExecutor: () => Promise<void> }
    )._releaseExecutor = releases("client")(
      (VonageClient.prototype as unknown as { _releaseExecutor: () => Promise<void> })
        ._releaseExecutor,
    ) as () => Promise<void>;
  }

  /**
   * Add a listener to the Vonage client.
   *
   * @param listener The VonageClientListener to add.
   * @returns The unique ID assigned to the listener.
   */
  addListener(listener: VonageClientListener): number {
    const listenerId = this._listenerIdGen++;
    this._listeners.set(listenerId, listener);
    return listenerId;
  }

  /**
   * Remove a listener from the Vonage client.
   *
   * @param listenerId The ID of the listener to remove.
   */
  removeListener(listenerId: number): void {
    this._listeners.delete(listenerId);
  }

  /** Connect to the Vonage session. */
  async connect(): Promise<void> {
    logger.info(`Connecting with session string ${this._sessionId}`);

    if (this._disconnectingFuture !== null) {
      logger.info(`Waiting for disconnection to complete before connecting to ${this._sessionId}`);
      await this._disconnectingFuture;
    }

    if (this._connected) {
      logger.info(`Already connected to ${this._sessionId}`);
      this._connectionCounter += 1;
      return;
    }

    if (this._connectingFuture !== null) {
      logger.info(`Already connecting to ${this._sessionId}`);

      // if we already connecting, await for the publish ready event
      await this._connectingFuture;
      this._connectionCounter += 1;
      return;
    }

    // this future will allow concurrent calls to connect to wait until the first connect call is done
    this._connectingFuture = this._newFuture();

    try {
      await this._sdkConnect();
    } catch (exc) {
      rethrowIfCancelled(exc);
      logger.error(`Error connecting to Vonage session: ${_excStr(exc)}`);
      const future = this._connectingFuture;
      this._connectingFuture = null;
      // a cancelled waiter cancels the future; exception() stops a "never retrieved" log
      if (!future.done()) {
        future.setException(exc);
        future.exception();
      }
      throw exc;
    }

    logger.info(`Connected to ${this._sessionId}`);
    this._connected = true;
    this._connectionCounter += 1;

    // all concurrent calls to connect can now proceed
    const future = this._connectingFuture;
    this._connectingFuture = null;
    future.setResult(undefined);

    await this._notifyListeners((listener) => listener.onConnected(this._session));
  }

  /** Disconnect from the Vonage session. */
  async disconnect(): Promise<void> {
    if (this._connectingFuture !== null) {
      logger.info(
        `Waiting for connection to complete before disconnecting from ${this._sessionId}`,
      );
      await this._connectingFuture;
    }

    if (!this._connected) {
      logger.info(`Already disconnected from ${this._sessionId}`);
      return;
    }

    this._connectionCounter -= 1;
    if (this._connectionCounter !== 0) {
      logger.info(`${this._connectionCounter} connections still active for ${this._sessionId}`);
      return;
    }

    this._disconnectingFuture = this._newFuture();

    logger.info(`Disconnecting from ${this._sessionId}`);

    // ensure we clear up any pending SDK callback events and media buffers
    if (this._eventQueue) {
      VonageClient._clearQueue(this._eventQueue);
    }
    this.clearMediaBuffers();
    this._sessionStreams.clear();
    this._sessionSubscriptions.clear();

    try {
      await this._sdkDisconnect();
    } catch (exc) {
      rethrowIfCancelled(exc);
      logger.error(`Error disconnecting from ${this._sessionId}: ${_excStr(exc)}`);
      const future = this._disconnectingFuture;
      this._disconnectingFuture = null;
      this._connectionCounter += 1;
      future.cancel();
      throw exc;
    }

    logger.info(`Disconnected from ${this._sessionId}`);

    this._connected = false;

    const future = this._disconnectingFuture;
    this._disconnectingFuture = null;
    future.setResult(undefined);

    await this._notifyListeners((listener) => listener.onDisconnected(this._session));
  }

  /** Clear output media buffers in the Vonage session. */
  clearMediaBuffers(): void {
    logger.debug(`Clearing media buffers ${this._sessionId}`);
    if (this._audioQueue) {
      VonageClient._clearQueue(this._audioQueue);
    }
    if (this._videoQueue) {
      VonageClient._clearQueue(this._videoQueue);
    }
    this._client.clearMediaBuffers();
  }

  /**
   * Write audio data to the Vonage session.
   *
   * @param audioFrame Audio frame to write
   */
  async writeAudio(audioFrame: OutputAudioRawFrame): Promise<boolean> {
    const targetAudioProps = new AudioProps({
      sampleRate: this._audioOutSampleRate,
      isStereo: this._params.audioOutChannels === 2,
    });
    const procAudioFrame = await this._processAudioIfNeeded(audioFrame, targetAudioProps);

    return this._client.addAudio({
      sampleBuffer: _toInt16(procAudioFrame.audio),
      numberOfFrames: procAudioFrame.numFrames,
      numberOfChannels: this._params.audioOutChannels,
      sampleRate: this._audioOutSampleRate,
    });
  }

  /**
   * Subscribe to a participant's stream.
   *
   * @param streamId The ID of the participant to subscribe to.
   * @param params Subscription parameters for the subscription.
   */
  async subscribeToStream(streamId: string, params: SubscribeSettings): Promise<void> {
    const previousSubscription = this._sessionSubscriptions.get(streamId) ?? null;
    if (previousSubscription && previousSubscription.equals(params)) {
      logger.info(`Already subscribed to stream ${streamId} with the same parameters`);
      return;
    }

    const stream =
      this._sessionStreams.get(streamId) ??
      new Stream({ id: streamId, connection: DUMMY_CONNECTION });
    if (previousSubscription && !previousSubscription.equals(params)) {
      logger.warning(
        `Already subscribed to stream ${streamId} with different parameters, ` +
          `re-subscribing with new parameters ${params} ` +
          `(previous parameters were ${previousSubscription})`,
      );
      this._client.unsubscribe(stream);
      this._sessionSubscriptions.delete(streamId);
    }

    await this._sdkSubscribe(stream, params);
  }

  /**
   * Write a video frame to the transport.
   *
   * @param frame The output video frame to write.
   */
  async writeVideo(frame: OutputImageRawFrame): Promise<boolean> {
    if (!this._checkImageData(frame)) {
      return false;
    }

    const parsedFromPipecatFormat = _toEnum(frame.format, PipecatImageFormat);
    if (frame.format && !parsedFromPipecatFormat) {
      logger.error(`Unsupported Pipecat image format: ${frame.format}`);
      return false;
    }
    const fromPipecatFormat: PipecatImageFormat = parsedFromPipecatFormat ?? this._outPipecatFormat;
    const fromStdFormat = PIPECAT_TO_STANDARD_FORMAT_MAP[fromPipecatFormat];

    const processedImage = imageColorspaceConversion(
      frame.image,
      frame.size,
      fromStdFormat,
      this._videoOutColorFormat,
    );
    if (!processedImage || processedImage.length === 0) {
      logger.error(`Could not convert image from ${fromStdFormat} to ${this._videoOutColorFormat}`);
      return false;
    }

    return this._client.addVideo({
      frameBuffer: processedImage,
      resolution: { width: frame.size[0], height: frame.size[1] },
      format: String(this._videoOutColorFormatVonage),
    });
  }

  /**
   * Notify all listeners with the given coroutine function.
   *
   * @param coroutineFunc The coroutine function to call for each listener.
   */
  protected async _notifyListeners(
    coroutineFunc: (listener: VonageClientListener) => Promise<void>,
  ): Promise<void> {
    await gather(...[...this._listeners.values()].map((listener) => () => coroutineFunc(listener)));
  }

  /**
   * Check the image data for validity.
   *
   * @param frame The OutputImageRawFrame to check.
   */
  protected _checkImageData(frame: OutputImageRawFrame): boolean {
    let res = true;
    const frameFormat = _toEnum(frame.format, PipecatImageFormat);

    if (frameFormat && frameFormat !== this._outPipecatFormat) {
      logger.error(`Expected color format ${this._outPipecatFormat}, got ${frameFormat}`);
      res = false;
    }
    if (
      frame.size[0] !== this._params.videoOutWidth ||
      frame.size[1] !== this._params.videoOutHeight
    ) {
      logger.error(
        `Expected resolution ${this._params.videoOutWidth}x${this._params.videoOutHeight}, ` +
          `got ${frame.size[0]}x${frame.size[1]}`,
      );
      res = false;
    }
    return res;
  }

  protected async _sdkConnect(): Promise<void> {
    // this future will be set when the session is ready to publish, audio needs a special callback before
    // publishing
    const readyToPublishFuture = this._newFuture();

    const onSessionErrorCb = (session: Session, description: string, code: number): void => {
      const asyncCb = async (): Promise<void> => {
        logger.warning(`Session error ${session.id} code=${code} description=${description}`);
        if (!readyToPublishFuture.done()) {
          readyToPublishFuture.setException(
            new VonageException(`Session error: ${description} (code ${code})`),
          );
        }

        await this._notifyListeners((listener) => listener.onError(session, description, code));
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    const onSessionDisconnectedCb = (session: Session): void => {
      const asyncCb = async (): Promise<void> => {
        const unexpectedDisconnection = this._disconnectingFuture === null && this._connected;
        logger.info(`Session disconnected ${session.id} unexpected=${unexpectedDisconnection}`);

        if (!readyToPublishFuture.done()) {
          readyToPublishFuture.setException(
            new VonageException("Got disconnected while waiting for connection"),
          );
        }

        if (unexpectedDisconnection) {
          await this._notifyListeners((listener) =>
            listener.onError(session, "unexpected disconnection", -1),
          );
        }
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    // this callback will be called when the session is ready to publish audio, video-only doesn't need it
    const audioReadyCb = (session: Session): void => {
      const asyncCb = async (): Promise<void> => {
        logger.info(`Session ${session.id} ready to publish`);
        if (!readyToPublishFuture.done()) {
          readyToPublishFuture.setResult(undefined);
        }
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    const connectProc = async (): Promise<void> => {
      // the connector rejects None, so the callback is left out entirely when unused
      const sessionAudioKwargs: Pick<VonageConnectOptions, "onAudioDataCb"> = this._wantsMixedAudio
        ? { onAudioDataCb: this._onSessionAudioDataCb }
        : {};
      if (
        !(await abortable(
          Promise.resolve(
            this._client.connect({
              applicationId: this._applicationId,
              sessionId: this._sessionId,
              token: this._token,
              sessionSettings: {
                av: {
                  audioPublisher: {
                    sampleRate: this._audioOutSampleRate,
                    numberOfChannels: this._params.audioOutChannels,
                  },
                  audioSubscribersMix: {
                    sampleRate: this._audioInSampleRate,
                    numberOfChannels: this._params.audioInChannels,
                  },
                  videoPublisher: {
                    resolution: {
                      width: this._params.videoOutWidth,
                      height: this._params.videoOutHeight,
                    },
                    fps: this._params.videoOutFramerate,
                    format: this._videoOutColorFormatVonage,
                  },
                },
                enableMigration: this._params.sessionEnableMigration,
                logging: { level: this._params.videoConnectorLogLevel },
              },
              onErrorCb: onSessionErrorCb,
              onConnectedCb: this._onSessionConnectedCb,
              onDisconnectedCb: onSessionDisconnectedCb,
              onStreamReceivedCb: this._onStreamReceivedCb,
              onStreamDroppedCb: this._onStreamDroppedCb,
              onReadyForAudioCb: audioReadyCb,
              ...sessionAudioKwargs,
            }),
          ),
        ))
      ) {
        logger.error(`Could not connect to ${this._sessionId}`);
        throw new VonageException("Could not connect to session");
      }
    };

    const asyncProc = async (): Promise<void> => {
      // upstream runs the blocking call in an executor thread
      await connectProc();

      // when audio publishing is enabled we need to wait for the session to be ready for audio
      // however, if only video is being published at this point we don't need to wait anymore
      if (this._params.audioOutEnabled) {
        logger.info(`Waiting for ${this._sessionId} to be ready to publish audio`);
        await readyToPublishFuture;
      } else {
        readyToPublishFuture.cancel();
      }
    };

    try {
      await waitFor(() => asyncProc(), videoConnectorTimeout);
    } catch (exc) {
      if (exc instanceof TimeoutError) {
        logger.error(`Timeout connecting to Vonage session ${this._sessionId}`);
      }
      throw exc;
    }
  }

  protected async _sdkDisconnect(): Promise<void> {
    const disconnectProc = async (): Promise<void> => {
      if (this._publisher) {
        this._client.unpublish();
        this._publisher = null;
      }
      // cancellable, so a timeout also frees us from a blocked SDK call (upstream: executor thread)
      await abortable(Promise.resolve(this._client.disconnect()));
    };

    try {
      await waitFor(() => disconnectProc(), videoConnectorTimeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        logger.error(`Timeout disconnecting from Vonage session ${this._sessionId}`);
      }
      throw e;
    }
  }

  protected async _sdkSubscribe(stream: Stream, params: SubscribeSettings): Promise<void> {
    const subscribedFuture = this._newFuture();
    this._sessionSubscriptions.set(stream.id, params);

    logger.info(`Subscribing to stream ${stream.id} with params ${params}`);

    const onErrorCb = (subscriber: Subscriber, error: string, code: number): void => {
      const asyncCb = async (): Promise<void> => {
        logger.error(`Subscriber ${subscriber.stream.id} error: ${error} (code ${code})`);
        this._sessionSubscriptions.delete(subscriber.stream.id);
        if (!subscribedFuture.done()) {
          subscribedFuture.setException(
            new VonageException(`Subscriber error: ${error} (code ${code})`),
          );
        }
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    const onConnectedCb = (subscriber: Subscriber): void => {
      const asyncCb = async (): Promise<void> => {
        logger.info(`Subscriber ${subscriber.stream.id} connected`);

        if (!subscribedFuture.done()) {
          subscribedFuture.setResult(undefined);
        }
        await this._notifyListeners((listener) => listener.onSubscriberConnected(subscriber));
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    const onSubscriberDisconnectedCb = (subscriber: Subscriber): void => {
      const asyncCb = async (): Promise<void> => {
        logger.info(
          `Subscriber disconnected session=${this._sessionId} subscriber=${subscriber.stream.id} `,
        );
        this._sessionSubscriptions.delete(subscriber.stream.id);
        if (!subscribedFuture.done()) {
          subscribedFuture.setException(
            new VonageException(
              `Subscriber ${subscriber.stream.id} disconnected before connecting`,
            ),
          );
        }
        await this._notifyListeners((listener) => listener.onSubscriberDisconnected(subscriber));
      };

      this._sdkEventCbToLoop(asyncCb);
    };

    const process = async (): Promise<void> => {
      const subscriberAudioKwargs: Pick<VonageSubscribeOptions, "onAudioDataCb"> = this
        ._wantsIndividualAudio
        ? { onAudioDataCb: this._onSubscriberAudioDataCb }
        : {};
      logger.info(
        `Subscribing to stream ${stream.id} audio=${params.subscribeToAudio} ` +
          `video=${params.subscribeToVideo} captions=${params.subscribeToCaptions} `,
      );
      if (
        !this._client.subscribe(stream, {
          settings: {
            subscribeToAudio: params.subscribeToAudio,
            subscribeToVideo: params.subscribeToVideo,
            subscribeToCaptions: params.subscribeToCaptions,
            videoSettings: {
              preferredResolution: params.preferredResolution
                ? { width: params.preferredResolution[0], height: params.preferredResolution[1] }
                : null,
              preferredFramerate: params.preferredFramerate,
            },
          },
          onErrorCb,
          onConnectedCb,
          onDisconnectedCb: onSubscriberDisconnectedCb,
          onRenderFrameCb: this._onSubscriberVideoDataCb,
          onCaptionTextCb: this._onSubscriberCaptionTextCb,
          ...subscriberAudioKwargs,
        })
      ) {
        subscribedFuture.cancel();
        throw new VonageException(`Could not subscribe to stream ${stream.id}`);
      }

      await subscribedFuture;
    };

    try {
      await waitFor(() => process(), videoConnectorTimeout);
    } catch (e) {
      if (e instanceof TimeoutError) {
        logger.error(`Timeout subscribing to Vonage stream ${stream.id}`);
        this._sessionSubscriptions.delete(stream.id);
      }
      throw e;
    }
  }

  /** Publish the audio and video streams to the Vonage session. */
  protected _sdkPublish(): void {
    if (this._params.audioOutEnabled || this._params.videoOutEnabled) {
      logger.info(
        `Publishing audio=${this._params.audioOutEnabled} video=${this._params.videoOutEnabled} ` +
          `for session ${this._sessionId}`,
      );
      // TODO this could be run in the executor pool as it blocks
      this._client.publish({
        settings: {
          name: this._params.publisherName,
          audioSettings: {
            enableStereoMode: this._params.audioOutChannels === 2,
            enableOpusDtx: this._params.publisherEnableOpusDtx,
          },
          hasAudio: this._params.audioOutEnabled,
          hasVideo: this._params.videoOutEnabled,
          enableCaptions: this._params.publisherEnableCaptions,
        },
        onErrorCb: this._onPublisherErrorCb,
        onStreamCreatedCb: this._onPublisherStreamCreatedCb,
        onStreamDestroyedCb: this._onPublisherStreamDestroyedCb,
      });
    } else {
      logger.info(`No audio or video to publish for session ${this._sessionId}`);
    }
  }

  /** Clear all items from the given queue. */
  protected static _clearQueue(queue: Queue<SimpleCoroutine>): void {
    try {
      while (true) {
        // Upstream closes the coroutines to avoid "never awaited" warnings;
        // dropping the functions is enough here.
        queue.getNowait();
        queue.taskDone();
      }
    } catch (e) {
      if (!(e instanceof QueueEmpty)) {
        throw e;
      }
    }
  }

  /** Get the event loop from the task manager. */
  protected _getEventLoop(): EventLoop {
    if (!this._taskManager) {
      throw new Error(`${this}: missing task manager (pipeline not started?)`);
    }
    return this._taskManager.getEventLoop();
  }

  /** `loop.create_future()`. */
  protected _newFuture(): Future<void> {
    this._getEventLoop();
    return new Future<void>();
  }

  /** Read coroutines generated from SDK callbacks in the given queue executing them in the event loop. */
  protected async _sdkCbToLoopTaskHandler(
    queue: Queue<SimpleCoroutine>,
    allowConcurrent: boolean,
  ): Promise<void> {
    // if we allow concurrent tasks, process them as they come in
    if (allowConcurrent) {
      const activeTasks = new Set<Task<unknown>>();

      const wrappedTask = async (coroutine: SimpleCoroutine): Promise<void> => {
        try {
          await coroutine();
        } catch (exc) {
          rethrowIfCancelled(exc);
          logger.error(`Exception in SDK callback task: ${_excStr(exc)}`);
        } finally {
          const current = currentTask();
          if (current !== undefined) {
            activeTasks.delete(current);
          }
          queue.taskDone();
        }
      };

      try {
        while (true) {
          const asyncTask = await queue.get();
          const task = createTask(() => wrappedTask(asyncTask));
          activeTasks.add(task);
        }
      } catch (e) {
        if (!(e instanceof CancelledError)) {
          throw e;
        }
        // Cancel all active tasks
        for (const task of activeTasks) {
          task.cancel();
        }

        // Wait for them to finish cancelling
        if (activeTasks.size > 0) {
          await gatherSettled(...activeTasks);
        }
      }
    }
    // if we only allow one task at a time, process them sequentially
    else {
      while (true) {
        try {
          const asyncTask = await queue.get();
          await asyncTask();
          queue.taskDone();
        } catch (e) {
          if (e instanceof CancelledError) {
            break;
          }
          logger.error(`Exception in SDK callback task: ${_excStr(e)}`);
        }
      }
    }
  }

  /** From an SDK callback queue an event coroutine to be asynchronously executed in the task manager event loop. */
  protected _sdkEventCbToLoop(callback: SimpleCoroutine): void {
    this._sdkCbToLoop("event", this._eventQueue, callback);
  }

  /** From an SDK callback queue an audio coroutine to be asynchronously executed in the task manager event loop. */
  protected _sdkAudioCbToLoop(callback: SimpleCoroutine): void {
    this._sdkCbToLoop("audio", this._audioQueue, callback);
  }

  /** From an SDK callback queue a video coroutine to be asynchronously executed in the task manager event loop. */
  protected _sdkVideoCbToLoop(callback: SimpleCoroutine): void {
    this._sdkCbToLoop("video", this._videoQueue, callback);
  }

  /**
   * From an SDK callback queue a coroutine to be asynchronously executed in the task manager event loop.
   *
   * If the coroutine queue is full the event will be dropped and a warning logged.
   *
   * There is no thread hop here: upstream's `call_soon_threadsafe` is only needed
   * when the SDK calls back from another thread.
   */
  protected _sdkCbToLoop(
    queueTypeName: string,
    queue: Queue<SimpleCoroutine> | null,
    asyncTask: SimpleCoroutine,
  ): void {
    if (!queue) {
      throw new Error(`missing ${queueTypeName} queue (pipeline not started?)`);
    }

    try {
      queue.putNowait(asyncTask);
    } catch (e) {
      if (!(e instanceof QueueFull)) {
        throw e;
      }
      logger.warning(`${queueTypeName} queue is full, dropping SDK ${queueTypeName} callback.`);
    }
  }

  protected _onSessionConnectedCb(session: Session): void {
    const asyncCb = async (): Promise<void> => {
      logger.info(`Session connected ${session.id}`);
      this._session = session;
      this._sdkPublish();
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  protected _onPublisherErrorCb(publisher: Publisher, description: string, code: number): void {
    const asyncCb = async (): Promise<void> => {
      logger.warning(
        `Publisher error session=${this._sessionId} publisher=${publisher.stream.id} ` +
          `code=${code} description=${description}`,
      );
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  protected _onPublisherStreamCreatedCb(publisher: Publisher): void {
    const asyncCb = async (): Promise<void> => {
      logger.info(
        `Publisher stream created session=${this._sessionId} publisher=${publisher.stream.id}`,
      );
      this._publisher = publisher;
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  protected _onPublisherStreamDestroyedCb(publisher: Publisher): void {
    const asyncCb = async (): Promise<void> => {
      logger.info(
        `Publisher stream destroyed session=${this._sessionId} publisher=${publisher.stream.id}`,
      );
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  /** Callback for incoming mixed audio data for all the subscribers in the session. */
  protected _onSessionAudioDataCb(session: Session, audioData: AudioData): void {
    // we need to keep a copy of the audio data as the SDK reuses its buffer and it will be lost when processed async later
    const audioFrame = new InputAudioRawFrame({
      audio: _toBytes(audioData.sampleBuffer),
      sampleRate: audioData.sampleRate,
      numChannels: audioData.numberOfChannels,
    });

    const asyncCb = async (): Promise<void> => {
      const targetAudioProps = new AudioProps({
        sampleRate: this._audioInSampleRate,
        isStereo: this._params.audioInChannels === 2,
      });
      const procAudioFrame = await this._processAudioIfNeeded(audioFrame, targetAudioProps);
      await this._notifyListeners((listener) => listener.onAudioIn(session, procAudioFrame));
    };

    this._sdkAudioCbToLoop(asyncCb);
  }

  protected _onStreamReceivedCb(session: Session, stream: Stream): void {
    const asyncCb = async (): Promise<void> => {
      logger.info(`Stream received session=${session.id} stream=${stream.id}`);
      this._sessionStreams.set(stream.id, stream);

      // raise the event before auto subscribing so listeners can decide what to do
      await this._notifyListeners((listener) => listener.onStreamReceived(session, stream));

      // if we have auto-subscribe enabled, subscribe to the stream if it hasn't been subscribed yet
      const autoSubscribe =
        this._params.audioInAutoSubscribe ||
        this._params.videoInAutoSubscribe ||
        this._params.captionsInAutoSubscribe;
      if (autoSubscribe && !this._sessionSubscriptions.has(stream.id)) {
        await this._sdkSubscribe(
          stream,
          new SubscribeSettings({
            subscribeToAudio: this._params.audioInAutoSubscribe,
            subscribeToVideo: this._params.videoInAutoSubscribe,
            subscribeToCaptions: this._params.captionsInAutoSubscribe,
            preferredResolution: this._params.videoInPreferredResolution,
            preferredFramerate: this._params.videoInPreferredFramerate,
          }),
        );
      }
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  protected _onStreamDroppedCb(session: Session, stream: Stream): void {
    const asyncCb = async (): Promise<void> => {
      logger.info(`Stream dropped session=${session.id} stream=${stream.id}`);
      if (this._sessionSubscriptions.has(stream.id)) {
        this._client.unsubscribe(stream);
        this._sessionSubscriptions.delete(stream.id);
      }
      this._sessionStreams.delete(stream.id);
      // Clean up per-subscriber resampler and frame counter
      this._subscriberResamplers.delete(stream.id);

      await this._notifyListeners((listener) => listener.onStreamDropped(session, stream));
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  /** Callback for incoming per-subscriber audio data. */
  protected _onSubscriberAudioDataCb(subscriber: Subscriber, audioData: AudioData): void {
    // we need to keep a copy of the audio data as the SDK reuses its buffer and it will be lost when processed async later
    const streamId = subscriber.stream.id;
    const audioFrame = new UserAudioRawFrame({
      userId: streamId,
      audio: _toBytes(audioData.sampleBuffer),
      sampleRate: audioData.sampleRate,
      numChannels: audioData.numberOfChannels,
    });

    const asyncCb = async (): Promise<void> => {
      // Get or create a per-subscriber resampler — stream resamplers are
      // stateful so each audio source needs its own instance.
      // This must run on the main event loop (not in the SDK callback) to avoid race conditions
      // with _onStreamDroppedCb which also mutates _subscriberResamplers.
      let subResampler = this._subscriberResamplers.get(streamId);
      if (!subResampler) {
        subResampler = createStreamResampler();
        this._subscriberResamplers.set(streamId, subResampler);
      }

      const targetAudioProps = new AudioProps({
        sampleRate: this._audioInSampleRate,
        isStereo: this._params.audioInChannels === 2,
      });
      // _processAudioIfNeeded preserves the concrete type
      const procAudioFrame = await this._processAudioIfNeeded(
        audioFrame,
        targetAudioProps,
        subResampler,
      );
      await this._notifyListeners((listener) =>
        listener.onAudioInPerSubscriber(subscriber, procAudioFrame),
      );
    };

    this._sdkAudioCbToLoop(asyncCb);
  }

  /** Callback for incoming per stream data for all the subscribers in the session. */
  protected _onSubscriberVideoDataCb(subscriber: Subscriber, frame: VideoFrame): void {
    // we need to keep a copy of the video data as the SDK reuses its buffer and it will be lost when processed async later
    const image = frame.frameBuffer.slice();

    const asyncCb = async (): Promise<void> => {
      const fromVonageFormat = _toEnum(frame.format, VonageImageFormat);
      if (!fromVonageFormat) {
        logger.error(`Unsupported Vonage image format: ${frame.format}`);
        return;
      }

      const fromStdFormat = VONAGE_TO_STANDARD_FORMAT_MAP[fromVonageFormat];
      const toPipecatFormat = VONAGE_TO_PIPECAT_ANALOG_FORMAT_MAP[fromVonageFormat];
      const toStdFormat = PIPECAT_TO_STANDARD_FORMAT_MAP[toPipecatFormat];

      const processedImage = imageColorspaceConversion(
        image,
        [frame.resolution.width, frame.resolution.height],
        fromStdFormat,
        toStdFormat,
      );
      if (!processedImage || processedImage.length === 0) {
        logger.error(`Could not convert image from ${fromStdFormat} to ${toStdFormat}`);
        return;
      }

      const pipecatFrame = new UserImageRawFrame({
        userId: subscriber.stream.id,
        image: processedImage,
        size: [frame.resolution.width, frame.resolution.height],
        format: String(toPipecatFormat),
      });

      await this._notifyListeners((listener) => listener.onVideoIn(subscriber, pipecatFrame));
    };

    this._sdkVideoCbToLoop(asyncCb);
  }

  protected _onSubscriberCaptionTextCb(subscriber: Subscriber, captionData: CaptionsData): void {
    const asyncCb = async (): Promise<void> => {
      const pipecatFrame = captionData.isFinal
        ? new TranscriptionFrame({
            text: captionData.text,
            userId: subscriber.stream.id,
            timestamp: timeNowIso8601(),
          })
        : new InterimTranscriptionFrame({
            text: captionData.text,
            userId: subscriber.stream.id,
            timestamp: timeNowIso8601(),
          });
      await this._notifyListeners((listener) => listener.onCaptionTextIn(subscriber, pipecatFrame));
    };

    this._sdkEventCbToLoop(asyncCb);
  }

  protected async _processAudioIfNeeded<TA extends AudioFrame>(
    audioFrame: TA,
    targetProps: AudioProps,
    resampler: BaseAudioResampler | null = null,
  ): Promise<TA> {
    checkAudioData(audioFrame.audio, audioFrame.numFrames, audioFrame.numChannels);

    const currentAudioProps = new AudioProps({
      sampleRate: audioFrame.sampleRate,
      isStereo: audioFrame.numChannels === 2,
    });
    if (!currentAudioProps.equals(targetProps)) {
      const audioNp = _toInt16(audioFrame.audio);
      const processedAudioNp = await processAudio(
        resampler ?? this._resampler,
        audioNp,
        currentAudioProps,
        targetProps,
      );

      // dataclasses.replace(): a frame of the same class with these fields changed
      const options = {
        audio: new Uint8Array(
          processedAudioNp.buffer,
          processedAudioNp.byteOffset,
          processedAudioNp.byteLength,
        ),
        sampleRate: targetProps.sampleRate,
        numChannels: targetProps.isStereo ? 2 : 1,
      };
      if (audioFrame instanceof UserAudioRawFrame) {
        return new UserAudioRawFrame({ ...options, userId: audioFrame.userId }) as unknown as TA;
      }
      if (audioFrame instanceof InputAudioRawFrame) {
        return new InputAudioRawFrame(options) as unknown as TA;
      }
      return new OutputAudioRawFrame(options) as unknown as TA;
    }
    return audioFrame;
  }
}
