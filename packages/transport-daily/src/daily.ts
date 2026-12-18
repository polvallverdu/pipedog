// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * The seam to Daily's native client SDK, `daily-python` (Python: `import daily`).
 *
 * `daily-python` is a Rust/PyO3 library (daily-core: WebRTC, signalling,
 * virtual audio/video devices). It has no JavaScript equivalent that runs on a
 * server: `@daily-co/daily-js` needs a browser. So this package ports the
 * transport against this interface and leaves the SDK itself as a stub that
 * throws "not ported yet". An application (or a test) provides an
 * implementation with `setDaily()`; until it does, creating a
 * `DailyTransportClient` fails with a clear error.
 *
 * The interface follows `daily-python`'s API one to one, with its snake_case
 * names turned into camelCase and keyword arguments into a trailing options
 * object. Dict payloads (settings, participants, events) keep the SDK's own
 * camelCase keys, since they are the SDK's wire format.
 *
 * Code reads the SDK through the mutable `daily` object, as upstream's tests
 * `patch("...transport.CallClient")`: tests replace its members with
 * `spyOn(daily, "CallClient")`.
 */

/** A dict as the SDK sends and receives them (settings, participants, events). */
export type DailyData = Record<string, any>;

/**
 * A completion callback. The SDK calls it with the result of the operation: an
 * error (or `null`) for most calls, `[data, error]`-style multiple arguments
 * for some (join, start dial-out...).
 */
export type Completion = (...args: any[]) => void;

/** Audio received from a participant (`daily.AudioData`). */
export interface AudioData {
  /** Raw 16-bit little-endian PCM. */
  audioFrames: Uint8Array;
  sampleRate: number;
  numChannels: number;
}

/** A video frame received from a participant (`daily.VideoFrame`). */
export interface VideoFrame {
  buffer: Uint8Array;
  width: number;
  height: number;
  colorFormat: string;
}

/** A custom audio source (`daily.CustomAudioSource`). */
export interface CustomAudioSource {
  /** Write PCM frames; the completion receives the number of frames written. */
  writeFrames(frames: Uint8Array, options?: { completion?: Completion }): void;
}

/** A custom audio track (`daily.CustomAudioTrack`). */
export interface CustomAudioTrack {
  readonly id: string;
}

/** A custom video source (`daily.CustomVideoSource`). */
export interface CustomVideoSource {
  writeFrame(frame: Uint8Array): void;
}

/** A custom video track (`daily.CustomVideoTrack`). */
export interface CustomVideoTrack {
  readonly id: string;
}

/** A virtual speaker device (`daily.VirtualSpeakerDevice`). */
export interface VirtualSpeakerDevice {
  /** Read PCM frames; the completion receives the audio bytes (possibly empty). */
  readFrames(numFrames: number, options?: { completion?: Completion }): void;
}

/** Daily's native voice activity detector (`Daily.create_native_vad()`). */
export interface NativeVad {
  /** Analyze 16-bit PCM and return the voice confidence between 0 and 1. */
  analyzeFrames(buffer: Uint8Array): number;
}

/** Log levels of Daily's internal logging (`daily.LogLevel`). */
export const DailyLogLevel = {
  Off: "Off",
  Error: "Error",
  Warn: "Warn",
  Info: "Info",
  Debug: "Debug",
  Trace: "Trace",
} as const;
export type DailyLogLevel = (typeof DailyLogLevel)[keyof typeof DailyLogLevel];

/**
 * Receiver of a `CallClient`'s events (`daily.EventHandler`).
 *
 * Every handler is a no-op by default; subclasses override the ones they need.
 * The SDK calls them with its own event payloads. (`daily-python` names them
 * `on_active_speaker_changed`...; the camelCase spelling follows pipedog's
 * naming rule.)
 */
export class EventHandler {
  onActiveSpeakerChanged(_participant: DailyData): void {}
  onAppMessage(_message: any, _sender: string): void {}
  onCallStateUpdated(_state: string): void {}
  onDialinConnected(_data: DailyData): void {}
  onDialinReady(_data: DailyData | string): void {}
  onDialinStopped(_data: DailyData): void {}
  onDialinError(_data: DailyData): void {}
  onDialinWarning(_data: DailyData): void {}
  onDialoutAnswered(_data: DailyData): void {}
  onDialoutConnected(_data: DailyData): void {}
  onDialoutStopped(_data: DailyData): void {}
  onDialoutError(_data: DailyData): void {}
  onDialoutWarning(_data: DailyData): void {}
  onDtmfEvent(_data: DailyData): void {}
  onNetworkConnectionStatusUpdated(_status: DailyData): void {}
  onParticipantJoined(_participant: DailyData): void {}
  onParticipantLeft(_participant: DailyData, _reason: string): void {}
  onParticipantUpdated(_participant: DailyData): void {}
  onTranscriptionStarted(_status: DailyData): void {}
  onTranscriptionStopped(_stoppedBy: string, _stoppedByError: boolean): void {}
  onTranscriptionError(_message: string): void {}
  onTranscriptionMessage(_message: DailyData): void {}
  onRecordingStarted(_status: DailyData): void {}
  onRecordingStopped(_streamId: string): void {}
  onRecordingError(_streamId: string, _message: string): void {}
}

/**
 * A Daily call client (`daily.CallClient`).
 *
 * Methods that take `completion=` upstream take it in a trailing options
 * object. Where a method has several keyword arguments they are in that same
 * object, camelCased.
 */
export interface CallClient {
  join(
    url: string,
    token: string | null,
    options: { completion?: Completion; clientSettings?: DailyData },
  ): void;
  leave(options?: { completion?: Completion }): void;
  release(): void;
  setUserName(name: string): void;
  participants(): DailyData;
  participantCounts(): DailyData;
  updateSubscriptionProfiles(profiles: DailyData): void;
  updateSubscriptions(options: {
    participantSettings?: DailyData | null;
    profileSettings?: DailyData | null;
    completion?: Completion;
  }): void;
  updatePublishing(publishingSettings: DailyData, options?: { completion?: Completion }): void;
  updateInputs(inputs: DailyData, options?: { completion?: Completion }): void;
  updateRemoteParticipants(
    remoteParticipants: DailyData,
    options?: { completion?: Completion },
  ): void;
  updateTranscription(
    participants: string[] | null,
    instanceId: string | null,
    options?: { completion?: Completion },
  ): void;
  sendAppMessage(
    message: any,
    participant: string | null,
    options?: { completion?: Completion },
  ): void;
  sendPrebuiltChatMessage(
    message: string,
    options?: { userName?: string | null; completion?: Completion },
  ): void;
  sendDtmf(settings: DailyData, options?: { completion?: Completion }): void;
  sipCallTransfer(settings: DailyData, options?: { completion?: Completion }): void;
  sipRefer(settings: DailyData, options?: { completion?: Completion }): void;
  startDialout(settings: DailyData | null, options?: { completion?: Completion }): void;
  stopDialout(participantId: string, options?: { completion?: Completion }): void;
  startRecording(
    streamingSettings: DailyData | null,
    streamId: string | null,
    forceNew: boolean | null,
    options?: { completion?: Completion },
  ): void;
  stopRecording(streamId: string | null, options?: { completion?: Completion }): void;
  startTranscription(options: { settings?: DailyData | null; completion?: Completion }): void;
  stopTranscription(options?: { completion?: Completion }): void;
  setAudioRenderer(
    participantId: string,
    callback: (participantId: string, audioData: AudioData, audioSource: string) => void,
    options: { audioSource: string; sampleRate: number; callbackIntervalMs: number },
  ): void;
  setVideoRenderer(
    participantId: string,
    callback: (participantId: string, videoFrame: VideoFrame, videoSource: string) => void,
    options: { videoSource: string; colorFormat: string },
  ): void;
  addCustomAudioTrack(options: {
    trackName: string;
    audioTrack: CustomAudioTrack;
    ignoreAudioLevel?: boolean;
    completion?: Completion;
  }): void;
  removeCustomAudioTrack(options: { trackName: string; completion?: Completion }): void;
  addCustomVideoTrack(options: {
    trackName: string;
    videoTrack: CustomVideoTrack;
    completion?: Completion;
  }): void;
  removeCustomVideoTrack(options: { trackName: string; completion?: Completion }): void;
}

/** The `daily.Daily` class' static API. */
export interface DailyStatic {
  /** Initialize the SDK. Call once per process. */
  init(): void;
  createNativeVad(options: {
    resetPeriodMs: number;
    sampleRate: number;
    channels: number;
  }): NativeVad;
  createSpeakerDevice(
    name: string,
    options: { sampleRate: number; channels: number; nonBlocking: boolean },
  ): VirtualSpeakerDevice;
  selectSpeakerDevice(name: string): void;
  setLogLevel(level: DailyLogLevel): void;
}

/** The members of the `daily` module this package uses. */
export interface DailySdk {
  Daily: DailyStatic;
  CallClient: new (options: { eventHandler: EventHandler }) => CallClient;
  CustomAudioSource: new (
    sampleRate: number,
    channels: number,
    autoSilence?: boolean,
  ) => CustomAudioSource;
  CustomAudioTrack: new (source: CustomAudioSource) => CustomAudioTrack;
  CustomVideoSource: new (width: number, height: number, colorFormat: string) => CustomVideoSource;
  CustomVideoTrack: new (source: CustomVideoSource) => CustomVideoTrack;
}

function notPorted(what: string): never {
  throw new Error(
    `${what}: not ported yet. Daily's native client SDK (daily-python) has no JavaScript ` +
      "equivalent that runs on a server. Provide an implementation of the DailySdk interface " +
      '(from "@pipedog/transport-daily/daily") with setDaily().',
  );
}

/**
 * The SDK. Every member is a stub that throws "not ported yet" until
 * `setDaily()` replaces it.
 *
 * A plain object, so its members can be replaced one by one.
 */
export const daily: DailySdk = {
  Daily: {
    init: () => notPorted("Daily.init"),
    createNativeVad: () => notPorted("Daily.createNativeVad"),
    createSpeakerDevice: () => notPorted("Daily.createSpeakerDevice"),
    selectSpeakerDevice: () => notPorted("Daily.selectSpeakerDevice"),
    setLogLevel: () => notPorted("Daily.setLogLevel"),
  },
  CallClient: class {
    constructor(_options: { eventHandler: EventHandler }) {
      notPorted("CallClient");
    }
  } as unknown as DailySdk["CallClient"],
  CustomAudioSource: class {
    constructor(_sampleRate: number, _channels: number, _autoSilence?: boolean) {
      notPorted("CustomAudioSource");
    }
  } as unknown as DailySdk["CustomAudioSource"],
  CustomAudioTrack: class {
    constructor(_source: CustomAudioSource) {
      notPorted("CustomAudioTrack");
    }
  } as unknown as DailySdk["CustomAudioTrack"],
  CustomVideoSource: class {
    constructor(_width: number, _height: number, _colorFormat: string) {
      notPorted("CustomVideoSource");
    }
  } as unknown as DailySdk["CustomVideoSource"],
  CustomVideoTrack: class {
    constructor(_source: CustomVideoSource) {
      notPorted("CustomVideoTrack");
    }
  } as unknown as DailySdk["CustomVideoTrack"],
};

/**
 * Use `sdk` as the Daily SDK.
 *
 * For tests and for applications that bring their own daily-core binding.
 * Members already set are replaced.
 */
export function setDaily(sdk: Partial<DailySdk>): void {
  Object.assign(daily, sdk);
}
