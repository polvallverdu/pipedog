// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * The baresip binding the SIP transport sits on.
 *
 * Upstream imports `baresip` (baresip-python), a native SIP/RTP stack, and the whole of
 * `SIPConnection` is written against its API. There is no edge-compatible JavaScript equivalent,
 * so this module is the port of the binding's *interface* (names are camelCased) and
 * `Runtime.start()` / `UserAgent.create()` are STUBS that throw "not ported yet". Everything above
 * this file (`connection.ts`, `transport.ts`) is a complete port; a real backend replaces the two
 * stubs (or the whole module) without touching them.
 *
 * Python keyword arguments of the binding's methods become one trailing options object.
 */

/** One record from the binding's own logging (upstream: a stdlib `logging.LogRecord`). */
export interface BaresipLogRecord {
  /** The stdlib numeric level: 10 debug, 20 info, 30 warning, 40 error. */
  levelno: number;
  message: string;
  error?: unknown;
  /** Correlation fields (`seq`, `cmd`, `event`, `call`, `sip_call_id`, `peer`). */
  fields?: Record<string, unknown>;
}

/**
 * The binding's logger (upstream: the stdlib `baresip` logger). A backend emits through `emit`;
 * handlers added with `addHandler` see the records at or above the gate set by `setLevel`.
 */
export const baresipLogger = {
  level: 30,
  handlers: [] as ((record: BaresipLogRecord) => void)[],
  setLevel(level: number): void {
    this.level = level;
  },
  addHandler(handler: (record: BaresipLogRecord) => void): void {
    this.handlers.push(handler);
  },
  emit(record: BaresipLogRecord): void {
    if (record.levelno < this.level) return;
    for (const handler of this.handlers) handler(record);
  },
};

/** Raised by every stubbed entry point. */
export class NotPortedYetError extends Error {
  constructor(what: string) {
    super(`${what}: not ported yet (the baresip binding has no JavaScript port)`);
    this.name = "NotPortedYetError";
  }
}

/** Base class of the binding's errors. */
export class BaresipError extends Error {
  constructor(message = "") {
    super(message);
    this.name = new.target.name;
  }
}
/** The call did not establish within the timeout. */
export class CallTimeout extends BaresipError {}
/** The far end was busy. */
export class CallBusy extends BaresipError {}
/** The far end declined the call. */
export class CallDeclined extends BaresipError {}
/** The call otherwise failed. */
export class CallFailed extends BaresipError {}
/** The far end refused a transfer, or it failed. */
export class TransferFailed extends BaresipError {}
/** Registration failed. */
export class RegistrationError extends BaresipError {}
/** The binding cannot do what was asked of it yet. */
export class UnsupportedFeatureError extends BaresipError {}
/** A renegotiation replaced the audio stream. */
export class AudioRestarted extends BaresipError {}
/** The call has no active audio stream. */
export class AudioNotActive extends BaresipError {}
/** A renegotiation replaced the video stream. */
export class VideoRestarted extends BaresipError {}
/** The call has no active video stream. */
export class VideoNotActive extends BaresipError {}

/** The stack's event kinds this transport reads. */
export const Event = {
  CALL_RINGING: "call_ringing",
  CALL_PROGRESS: "call_progress",
  CALL_ANSWERED: "call_answered",
  CALL_RTPESTAB: "call_rtpestab",
  CALL_ESTABLISHED: "call_established",
  CALL_HOLD: "call_hold",
  CALL_RESUME: "call_resume",
  CALL_REMOTE_SDP: "call_remote_sdp",
  CALL_CLOSED: "call_closed",
} as const;
export type Event = (typeof Event)[keyof typeof Event];

/** Why a call closed. */
export const CloseCause = {
  TIMEOUT: "timeout",
  TRANSFERRED: "transferred",
} as const;
export type CloseCause = (typeof CloseCause)[keyof typeof CloseCause] | (string & {});

/** One event from the stack. */
export interface StackEvent {
  event: Event | (string & {});
  text: string | null;
}

/** A received DTMF digit. */
export interface DigitEvent {
  digit: string;
}

/** A received SIP INFO request. */
export interface InfoEvent {
  contentType: string;
  body: Uint8Array;
}

/** A decoded video frame (packed I420). */
export interface VideoFrame {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Audio stream info: per-direction readiness, negotiated rates and buffer levels. */
export interface AudioInfo {
  rxSampleRate: number;
  rxChannels: number;
  txSampleRate: number;
  txChannels: number;
  /** Bytes written but not yet transmitted. */
  txBuffered: number;
  txReady: boolean;
}

/** A call's media statistics snapshot. */
export type CallStats = Record<string, unknown>;

/** The call's audio tap. */
export interface CallAudio {
  /** @throws AudioRestarted, AudioNotActive */
  read(maxBytes: number): Uint8Array;
  /** @throws AudioRestarted, AudioNotActive */
  write(pcm: Uint8Array): number;
  /** @throws AudioRestarted, AudioNotActive */
  flushTx(): void;
  /** @throws AudioRestarted, AudioNotActive */
  info(): AudioInfo;
}

/** The call's video tap. */
export interface CallVideo {
  /** @throws VideoRestarted, VideoNotActive */
  readFrame(): VideoFrame | null;
  /** @throws VideoRestarted, VideoNotActive */
  writeFrame(i420: Uint8Array): boolean;
  /** @throws VideoRestarted, VideoNotActive */
  requestKeyframe(): Promise<void>;
}

/** One call. */
export interface Call {
  /** The call's handle (its session id, as a string). */
  readonly handle: string | number;
  readonly callId: string;
  readonly peer: string;
  readonly headers: Record<string, string>;
  readonly closeCause: CloseCause | null;
  readonly finalStats: CallStats | null;
  readonly mediaEncrypted: boolean;
  readonly audio: CallAudio;
  readonly video: CallVideo;

  answer(options?: { video?: boolean; headers?: Record<string, string> | null }): Promise<void>;
  waitEstablished(timeout?: number): Promise<void>;
  reject(options?: {
    status?: number;
    reason?: string | null;
    headers?: Record<string, string> | null;
  }): Promise<void>;
  hangup(): Promise<void>;
  setHangupHeaders(headers: Record<string, string> | null): Promise<void>;
  sendDtmf(digits: string): Promise<void>;
  hold(): Promise<void>;
  resume(): Promise<void>;
  transfer(uri: string, options?: { headers?: Record<string, string> | null }): Promise<void>;
  attendedTransfer(consult: Call): Promise<void>;
  setVideoDirection(direction: string): Promise<void>;

  on(listener: (event: StackEvent) => void): void;
  off(listener: (event: StackEvent) => void): void;
  onDtmf(listener: (event: DigitEvent) => void): void;
  offDtmf(listener: (event: DigitEvent) => void): void;
  onInfo(listener: (event: InfoEvent) => void): void;
  offInfo(listener: (event: InfoEvent) => void): void;
  onAudioWarning(listener: (warning: unknown) => void): void;
  offAudioWarning(listener: (warning: unknown) => void): void;
}

export interface AccountOptions {
  user: string;
  domain: string;
  password?: string;
  registrar?: string | null;
  regInterval?: number;
  transport?: string;
  dtmfMode?: string;
  authUser?: string | null;
  mediaEncryption?: string;
  audioCodecs?: string[];
  extraParams?: string[];
}

/** A SIP account: the data the stack needs to build a user agent. */
export class Account {
  user: string;
  domain: string;
  password: string;
  registrar: string | null;
  regInterval: number;
  transport: string;
  dtmfMode: string;
  authUser: string | null;
  mediaEncryption: string;
  audioCodecs: string[] | null;
  extraParams: string[] | null;

  constructor(options: AccountOptions) {
    this.user = options.user;
    this.domain = options.domain;
    this.password = options.password ?? "";
    this.registrar = options.registrar ?? null;
    this.regInterval = options.regInterval ?? 240;
    this.transport = options.transport ?? "udp";
    this.dtmfMode = options.dtmfMode ?? "rtpevent";
    this.authUser = options.authUser ?? null;
    this.mediaEncryption = options.mediaEncryption ?? "none";
    this.audioCodecs = options.audioCodecs ?? null;
    this.extraParams = options.extraParams ?? null;
  }

  /** Whether calls on this account must be encrypted with SRTP. */
  get requiresSrtp(): boolean {
    return this.mediaEncryption === "srtp";
  }

  /** The account as the stack's address-of-record line, parameters included. */
  aor(): string {
    const params: string[] = [`transport=${this.transport}`, `dtmfmode=${this.dtmfMode}`];
    if (this.authUser !== null) params.push(`auth_user=${this.authUser}`);
    if (this.password) params.push(`auth_pass=${this.password}`);
    if (this.regInterval !== 0) params.push(`regint=${this.regInterval}`);
    else params.push("regint=0");
    if (this.registrar !== null) params.push(`outbound="${this.registrar}"`);
    if (this.audioCodecs !== null) params.push(`audio_codecs=${this.audioCodecs.join(",")}`);
    if (this.mediaEncryption !== "none") params.push("mediaenc=srtp");
    if (this.extraParams !== null) params.push(...this.extraParams);
    return `<sip:${this.user}@${this.domain}>;${params.join(";")}`;
  }
}

export interface ConfigOptions {
  netInterface?: string | null;
  exposeHeaders?: string[];
  maxConcurrentCalls?: number | null;
  rtpTimeout?: number;
  instanceId?: string | null;
  videoSize?: [number, number];
  videoFps?: number;
  videoBitrate?: number;
  nativeLogLevel?: string;
  sipTrace?: boolean;
  extraConfigText?: string;
}

/** The runtime-wide stack configuration. */
export class Config {
  netInterface: string | null;
  exposeHeaders: string[];
  maxConcurrentCalls: number | null;
  rtpTimeout: number;
  instanceId: string | null;
  videoSize: [number, number];
  videoFps: number;
  videoBitrate: number;
  nativeLogLevel: string;
  sipTrace: boolean;
  extraConfigText: string;

  constructor(options: ConfigOptions = {}) {
    this.netInterface = options.netInterface ?? null;
    this.exposeHeaders = options.exposeHeaders ?? [];
    this.maxConcurrentCalls =
      options.maxConcurrentCalls === undefined ? 2 : options.maxConcurrentCalls;
    this.rtpTimeout = options.rtpTimeout ?? 30;
    this.instanceId = options.instanceId ?? null;
    this.videoSize = options.videoSize ?? [640, 480];
    this.videoFps = options.videoFps ?? 30.0;
    this.videoBitrate = options.videoBitrate ?? 1_000_000;
    this.nativeLogLevel = options.nativeLogLevel ?? "warning";
    this.sipTrace = options.sipTrace ?? false;
    this.extraConfigText = options.extraConfigText ?? "";
  }
}

/** The process-wide SIP stack. */
export class Runtime {
  /** STUB: starting the native stack is not ported yet. */
  async start(_config: Config): Promise<void> {
    throw new NotPortedYetError("Runtime.start");
  }

  /** Close the stack. */
  async close(): Promise<void> {}
}

/** One user agent: the registration and calls of an account. */
export class UserAgent {
  /** STUB: allocating a user agent on the native stack is not ported yet. */
  static async create(_runtime: Runtime | null, _account: Account): Promise<UserAgent> {
    throw new NotPortedYetError("UserAgent.create");
  }

  /** Install the handler for inbound calls. */
  onIncoming(_handler: (call: Call) => void): void {
    throw new NotPortedYetError("UserAgent.onIncoming");
  }

  /** @throws RegistrationError */
  async register(): Promise<void> {
    throw new NotPortedYetError("UserAgent.register");
  }

  /** Withdraw the registration, waiting up to `timeout` seconds for the registrar. */
  async unregister(_options: { timeout?: number } = {}): Promise<void> {
    throw new NotPortedYetError("UserAgent.unregister");
  }

  /** Place a call. `video` is `true`, `false` or a direction string. */
  async dial(
    _uri: string,
    _options: { headers?: Record<string, string> | null; video?: boolean | string } = {},
  ): Promise<Call> {
    throw new NotPortedYetError("UserAgent.dial");
  }
}
