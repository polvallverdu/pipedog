// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/moq/transport.py

/**
 * MOQ (Media over QUIC) transport implementation for Pipecat.
 *
 * This module provides MoQ transport on top of a `moq` binding (upstream uses
 * the Python `moq-rs` library, https://pypi.org/project/moq-rs/) for the QUIC
 * session, discovery, subscription routing, and Opus encode/decode; this
 * module wires it into the pipecat frame pipeline. Each participant publishes
 * an audio track and an RTVI JSON transcript track under its own broadcast
 * path (`<namespace>/<participant_id>`) and subscribes to the peer's, making
 * MoQ a full bidirectional RTVI transport.
 *
 * PORTING NOTE: upstream's `moq` library is a UniFFI binding of moq-rs, and
 * there is no edge-compatible JS equivalent with the same surface. The
 * surface this module uses is declared below as the `MoqBinding` interface
 * (and the `Moq*` types around it); everything else is ported. Register an
 * implementation with `setMoqBinding()` or pass `moq` in the transport
 * options. Without one, constructing a transport throws "not ported yet".
 *
 * The deprecated `MOQParams.serve_bind` and the legacy `(transport)`-only
 * `on_client_connected` / `on_client_disconnected` handler adaptation are not
 * ported.
 */

import {
  abortable,
  CancelledError,
  Event,
  FIRST_COMPLETED,
  gatherSettled,
  monotonic,
  rethrowIfCancelled,
  sleep,
  type Task,
  TimeoutError,
  timeout,
  wait,
  waitFor,
} from "@pipedog/asyncio";
import {
  type CancelFrame,
  ClientConnectedFrame,
  type EndFrame,
  type Frame,
  InputAudioRawFrame,
  InputTransportMessageFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
  type StartFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  type FrameProcessorOptions,
  type FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { BaseInputTransport } from "@pipedog/core/transports/base_input";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import {
  BaseTransport,
  TransportParams,
  type TransportParamsOptions,
} from "@pipedog/core/transports/base_transport";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { logger } from "@pipedog/core/utils/logger";

// ---------------------------------------------------------------------------
// The `moq` binding surface.
// ---------------------------------------------------------------------------

/** Raised by a binding's `available()` when its consumer is cancelled (`StopAsyncIteration`). */
export class StopAsyncIteration extends Error {
  constructor(message = "") {
    super(message);
    this.name = "StopAsyncIteration";
  }
}

/** Protocol close kinds (`moq.ProtocolKind`) the transport reads. */
export const MoqProtocolKind = {
  CANCEL: "CANCEL",
  SESSION_CLOSED: "SESSION_CLOSED",
  GOING_AWAY: "GOING_AWAY",
  NOT_FOUND: "NOT_FOUND",
  UNROUTABLE: "UNROUTABLE",
  KEY_VALUE_FORMATTING: "KEY_VALUE_FORMATTING",
} as const;
export type MoqProtocolKind = (typeof MoqProtocolKind)[keyof typeof MoqProtocolKind];

/** The details of an `Error.Protocol` (`moq.ProtocolError`): the decoded kind and the verbatim wire code. */
export interface MoqProtocolError {
  kind: MoqProtocolKind | string;
  code: number;
}

/** A consumer whose pending awaits a synchronous `cancel()` terminates. */
export interface MoqConsumer {
  cancel(): void;
}

/** One audio rendition of a catalog. */
export interface MoqAudioRendition {
  codec: string;
  sampleRate: number;
  channelCount: number;
}

/** A broadcast catalog: its audio and video renditions by track name. */
export interface MoqCatalog {
  audio: Record<string, MoqAudioRendition>;
  video: Record<string, unknown>;
}

export interface MoqAudioFrame {
  timestampUs: number;
  data: Uint8Array;
}

export interface MoqAudioEncoderInput {
  format: "S16";
  sampleRate: number;
  channels: number;
}

export interface MoqAudioEncoderOutput {
  codec: "opus";
  sampleRate: number;
  channels: number | null;
  bitrate: number | null;
  frameDurationUs: number;
}

export interface MoqAudioDecoderOutput {
  format: "S16";
  sampleRate: number;
  channels: number;
  maxAgeUs: number;
}

export interface MoqAnnouncedBroadcast extends MoqConsumer {
  /** Resolves with the broadcast once announced. */
  available(): Promise<MoqBroadcastConsumer>;
}

export interface MoqCatalogConsumer extends MoqConsumer, AsyncIterable<MoqCatalog> {}
export interface MoqAudioConsumer extends MoqConsumer, AsyncIterable<{ data: Uint8Array }> {}
export interface MoqJsonStreamConsumer extends MoqConsumer, AsyncIterable<unknown> {}

export interface MoqBroadcastConsumer {
  subscribeCatalog(): Promise<MoqCatalogConsumer>;
  decodeAudio(
    trackName: string,
    audio: MoqAudioRendition,
    output: MoqAudioDecoderOutput,
  ): Promise<MoqAudioConsumer>;
  subscribeJsonStream(
    trackName: string,
    options: { compression: boolean },
  ): Promise<MoqJsonStreamConsumer>;
}

export interface MoqOriginConsumer {
  announcedBroadcast(path: string): MoqAnnouncedBroadcast;
}

export interface MoqJsonStreamProducer {
  append(record: Record<string, unknown>): void;
  finish(): void;
}

export interface MoqAudioProducer {
  write(frame: MoqAudioFrame): void;
  resetEpoch(): void;
  finish(): void;
}

export interface MoqBroadcastProducer {
  publishJsonStream(name: string, options: { compression: boolean }): MoqJsonStreamProducer;
  encodeAudio(
    name: string,
    input: MoqAudioEncoderInput,
    output: MoqAudioEncoderOutput,
  ): MoqAudioProducer;
  announce(): void;
  finish(): void;
}

export interface MoqOriginProducer {
  createBroadcast(path: string): MoqBroadcastProducer;
  consume(): MoqOriginConsumer;
}

export interface MoqSessionStats {
  bytesReceived: number | bigint;
}

export interface MoqSession {
  /** Resolves when the session is closed by either side, rejects with the close error. */
  closed(): Promise<void>;
  /** Absent when the backend reports no counters (the WebSocket fallback). */
  stats?(): MoqSessionStats;
}

export interface MoqServer {
  certFingerprints(): string[];
  readonly localAddr: string;
  /** Accepts sessions until cancelled. */
  serve(): Promise<void>;
}

export interface MoqClient {
  /** The session, once connected. */
  readonly session: MoqSession | null;
}

/** An `async with` scope: `enter()` is `__aenter__`, `exit()` is `__aexit__`. */
export interface MoqAsyncContext<T> {
  enter(): Promise<T>;
  exit(): Promise<void>;
}

export interface MoqServerOptions {
  publish: MoqOriginProducer;
  subscribe: MoqOriginProducer;
  tlsCert?: string[];
  tlsKey?: string[];
  tlsGenerate?: string[];
}

export interface MoqClientOptions {
  tlsVerify: boolean;
  bind: string | null;
  reconnect: boolean;
  publish: MoqOriginProducer;
  subscribe: MoqOriginProducer;
  tlsCert?: string;
  tlsKey?: string;
  tlsRoots?: string[];
  tlsFingerprints?: string[];
}

/**
 * The surface of upstream's `moq` module that the transport uses.
 *
 * Errors the binding raises are recognized through `isMoqError` and its
 * siblings (upstream's `moq.Error`, `moq.is_shutdown`, `moq.is_auth`,
 * `moq.protocol_error` and `moq.Error.Forbidden`).
 */
export interface MoqBinding {
  createOriginProducer(): MoqOriginProducer;
  createServer(bind: string, options: MoqServerOptions): MoqAsyncContext<MoqServer>;
  createClient(url: string, options: MoqClientOptions): MoqAsyncContext<MoqClient>;
  /** `isinstance(exc, moq.Error)`. */
  isMoqError(exc: unknown): boolean;
  /** `moq.is_shutdown(exc)`: the typed `Cancelled` and `Closed` errors. */
  isShutdown(exc: unknown): boolean;
  /** `moq.is_auth(exc)`: HTTP 401/403 on the dial, or an `Unauthorized` session close. */
  isAuth(exc: unknown): boolean;
  /** `isinstance(exc, moq.Error.Forbidden)`. */
  isForbidden(exc: unknown): boolean;
  /** `moq.protocol_error(exc)`: the `Error.Protocol` details, or null. */
  protocolError(exc: unknown): MoqProtocolError | null;
}

let _defaultMoq: MoqBinding | null = null;

/** Register the `moq` binding transports use when none is passed in their options. */
export function setMoqBinding(binding: MoqBinding | null): void {
  _defaultMoq = binding;
}

function _resolveMoqBinding(binding: MoqBinding | null | undefined): MoqBinding {
  const resolved = binding ?? _defaultMoq;
  if (resolved === null) {
    // Upstream raises at import: "In order to use MOQ transport, you need to
    // `pip install pipecat-ai[moq]`."
    throw new Error(
      "MOQ transport: the moq-rs bindings are not ported yet. Pass a MoqBinding " +
        "implementation as the `moq` option or register one with setMoqBinding().",
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Error classification.
// ---------------------------------------------------------------------------

// 0.14 reset codes (moq-rs 0.14's shared moq-net registry) that mean "the
// peer is gone", not "something broke": the peer cancelled, its producer
// went away mid-track without finishing, or the handle was already closed.
// moq-rs 0.15 renumbered the registries, so a 0.14 peer's reset decodes to
// the wrong kind (stream 0 reads as Internal; 24 and 25 as unknown) and
// only the verbatim wire code identifies it. Stream code 0 is ambiguous
// with 0.15's own Internal; a 0.14 hangup is the common case, an 0.15
// internal error the rare one, so 0 reads as a hangup.
const _LEGACY_NORMAL_CLOSE_CODES: ReadonlySet<number> = new Set([0, 24, 25]); // Cancel, Dropped, Closed
// Peer-gone additionally covers 0.14's refused-subscription codes,
// mirroring `_PEER_GONE_KINDS`.
const _LEGACY_PEER_GONE_CODES: ReadonlySet<number> = new Set([
  ..._LEGACY_NORMAL_CLOSE_CODES,
  13,
  30,
]); // NotFound, Unroutable
// 0.14's Unauthorized session close. 0.15's session table decodes the same
// code as KEY_VALUE_FORMATTING, so `moq.is_auth` misses it.
const _LEGACY_UNAUTHORIZED_CODE = 6;

// Protocol close kinds (`Error.Protocol` details) that mean the peer or
// its session ended cleanly.
const _NORMAL_CLOSE_KINDS: ReadonlySet<string> = new Set([
  MoqProtocolKind.CANCEL,
  MoqProtocolKind.SESSION_CLOSED,
  MoqProtocolKind.GOING_AWAY,
]);

// Peer-gone additionally covers the peer's broadcast no longer being
// routable: a relay still announcing a path whose route died refuses the
// subscription with one of these.
const _PEER_GONE_KINDS: ReadonlySet<string> = new Set([
  ..._NORMAL_CLOSE_KINDS,
  MoqProtocolKind.NOT_FOUND,
  MoqProtocolKind.UNROUTABLE,
]);

// Normal-close reasons as moq-net renders them rather than a kind: moq-ffi
// renders an `Error.Audio` to a string, so what ended the audio track
// survives only as its message tail (`"moq: cancelled"`, `"moq: dropped"`,
// `"moq: no error"`). A relay cancels a subscription when the session
// publishing the broadcast ends, which includes a reconnecting peer replacing
// it with a fresh one; "no error" is a close with code 0, graceful by moq-net
// convention. Only the whole reason is matched, so an error that merely
// mentions cancellation still propagates.
const _NORMAL_CLOSE_REASONS: ReadonlySet<string> = new Set(["dropped", "cancelled", "no error"]);

// Remote reset codes inside a subsystem error message. A 0.14 peer's
// reset reaches moq-ffi 0.4 as an unregistered code, rendered "unknown
// code=N"; "remote error: code=N" is moq-ffi 0.2's rendering.
const _REMOTE_CODE_RE = /(?:remote error: code|unknown code)=(\d+)/;

function _text(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Python's `repr()` of a string, as far as log lines go. */
function _repr(s: string): string {
  return `'${s}'`;
}

/** A Python float's `str()` for the values logged here. */
function _pyFloat(x: number): string {
  return Number.isInteger(x) ? x.toFixed(1) : String(x);
}

function _pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  switch (typeof value) {
    case "string":
      return "str";
    case "boolean":
      return "bool";
    case "number":
      return Number.isInteger(value) ? "int" : "float";
    default:
      return "dict";
  }
}

/**
 * Message text of a moq subsystem error.
 *
 * UniFFI renders each error field with `repr`, so a single string
 * field arrives quoted (`Error.Audio("moq: dropped")` prints as
 * `'moq: dropped'`); strip the quotes before matching.
 */
function _errorMessage(exc: unknown): string {
  let msg = _text(exc);
  if (msg.length >= 2 && msg[0] === "'" && msg[msg.length - 1] === "'") {
    msg = msg.slice(1, -1);
  }
  return msg;
}

/**
 * Return true for the MoQ errors we see when the peer hangs up.
 *
 * A hangup surfaces at three levels, and all are the expected end of a
 * session rather than a failure. `Cancelled` and `Closed` are typed
 * bindings caught by `moq.is_shutdown`. A session or stream close the
 * peer sent arrives as an `Error.Protocol` whose details carry a
 * normal-close kind. Finally the error can be raised locally by a
 * subsystem, carrying the moq reason in its message — a browser that
 * disconnects mid-call drops its microphone producer without finishing,
 * and the bot's audio subscriber sees `Error.Audio("moq: dropped")`;
 * a relay that cancels the subscription when the peer's publishing
 * session ends reads `Error.Audio("moq: cancelled")`; a reset still
 * in flight reads as `"unknown code=n"` (0.14's numbering is
 * unregistered in 0.15's decode tables) or as `"remote error: code=n"`.
 *
 * Callers log these at debug and skip the `on_error` handler instead
 * of reporting ERROR + traceback.
 */
export function _isNormalClose(moq: MoqBinding, exc: unknown): boolean {
  if (!moq.isMoqError(exc)) {
    return false;
  }
  if (moq.isShutdown(exc)) {
    return true;
  }
  const details = moq.protocolError(exc);
  if (details !== null) {
    // A 0.14 peer's reset carries the old registry's numbering; the
    // kind is decoded with 0.15's tables, so read the verbatim wire
    // code too.
    return _NORMAL_CLOSE_KINDS.has(details.kind) || _LEGACY_NORMAL_CLOSE_CODES.has(details.code);
  }
  const msg = _errorMessage(exc);
  if (
    msg.includes("webtransport error: closed") ||
    (msg.includes("session error") && msg.includes("closed"))
  ) {
    return true;
  }
  if (_NORMAL_CLOSE_REASONS.has(msg.slice(msg.lastIndexOf(":") + 1).trim())) {
    return true;
  }
  const match = _REMOTE_CODE_RE.exec(msg);
  return match !== null && _LEGACY_NORMAL_CLOSE_CODES.has(Number.parseInt(match[1] as string, 10));
}

/**
 * Return true when a peer subscription ended because the remote side left.
 *
 * When the peer closes its session (or the relay tears down its
 * broadcast), the subscription being consumed fails with a protocol
 * close whose kind says the session ended or the broadcast is no
 * longer routed, or with a subsystem error carrying the remote reset
 * (`"remote error: code=N"`). For the per-peer
 * catalog/audio/transcript subscriptions that's the normal end of
 * every call — treat it like a disconnect, not a transport failure.
 */
export function _isPeerGone(moq: MoqBinding, exc: unknown): boolean {
  if (!moq.isMoqError(exc)) {
    return false;
  }
  const details = moq.protocolError(exc);
  if (details !== null) {
    return _PEER_GONE_KINDS.has(details.kind) || _LEGACY_PEER_GONE_CODES.has(details.code);
  }
  const msg = _errorMessage(exc);
  if (msg.includes("remote error")) {
    return true;
  }
  const match = _REMOTE_CODE_RE.exec(msg);
  if (match !== null && _LEGACY_PEER_GONE_CODES.has(Number.parseInt(match[1] as string, 10))) {
    return true;
  }
  return _isNormalClose(moq, exc);
}

/**
 * Return true when the relay refused the token, at the dial or by closing the session.
 *
 * The relay accepts the QUIC connection before it checks the token, so
 * a refused token arrives either as HTTP 401/403 on the dial or as the
 * session closing with an `Unauthorized` protocol kind;
 * `moq.is_auth` recognizes both. A 0.14 relay closes with the old
 * registry's Unauthorized code, which 0.15's session table decodes as
 * `KEY_VALUE_FORMATTING`; the verbatim wire code identifies it.
 */
export function _isUnauthorized(moq: MoqBinding, exc: unknown): boolean {
  if (moq.isAuth(exc)) {
    return true;
  }
  const details = moq.protocolError(exc);
  return (
    details !== null &&
    details.code === _LEGACY_UNAUTHORIZED_CODE &&
    details.kind === MoqProtocolKind.KEY_VALUE_FORMATTING
  );
}

// DIVERGENCE: upstream's `_install_moq_task_exception_filter` chains an
// asyncio loop exception handler that swallows the "Task exception was never
// retrieved" report of moq.Server's internal tasks. That report is a CPython
// GC artifact; there is nothing to filter here.

export const DEFAULT_NAMESPACE = "pipecat";
export const DEFAULT_PARTICIPANT_ID = "response";
export const DEFAULT_PEER_ID = "request";
export const DEFAULT_AUDIO_OUT_TRACK = "bot-audio";
// Fixed-name JSON side-channel track (cf. `catalog.json`). Carries RTVI
// events as a lossless, ordered append-log via moq's JSON stream helper —
// not the JSON *snapshot* helper, which collapses to the latest value and
// would drop events a slow consumer fell behind on. Not a catalog
// rendition, so the browser subscribes by this well-known name. The `.z`
// suffix marks that the stream is compressed on the wire.
export const DEFAULT_TRANSCRIPT_TRACK = "transcript.json.z";

// Transport-level fields on every transcript record. The transcript is a
// single group that a subscriber always reads from its first record, so a
// reconnect on either side replays the whole log; these fields are how the
// subscriber drops what it has already seen (see `_acceptPeerRecord`).
// `seq` counts records for the life of the publishing transport instance,
// across reconnects; `epoch` identifies that instance, so a fresh peer
// starts its own count instead of colliding with the previous one's
// watermark on the subscriber.
export const TRANSCRIPT_SEQ_FIELD = "seq";
export const TRANSCRIPT_EPOCH_FIELD = "epoch";

// Client-mode redial schedule: the delay before each attempt doubles from
// the first value up to the cap, and the outage as a whole is bounded by
// `MOQParams.connectionTimeout`. The cap is what the caller feels once
// the relay is back — a dial is one QUIC handshake, so it stays low.
// How many transcript records a redial replays before it yields to the
// event loop (see `_rebuildPublishSide`).
// A dropped connection ends the peer's subscriptions a beat before the
// session itself reports closed. After the subscriptions end, wait this long
// for the session before concluding the peer left a session that stayed up.
// A healthy session receives keepalive/ACK traffic every ~2.5-5s even when
// nothing is being published, so an inbound byte counter frozen this long
// means the network path is dead (see `_sessionStalled`). 3x the worst
// observed gap — a false trigger rebuilds a healthy session — yet half of
// QUIC's ~30s idle timeout.
// After subscribing to the peer's tracks, how long to wait for the first
// record or audio frame before treating the subscription as dead. A relay
// keeps announcing a path whose route died and serves nothing on it, so an
// announcement alone is not a sign of life; data is.
// Idle gap in outbound audio writes past which the encoder epoch is
// re-anchored. Re-anchoring drops the encoder's pending samples and
// lookahead and publishes a discontinuity, so the threshold sits well
// above event-loop/TTS delivery jitter — a sub-threshold stall is
// absorbed as that much measured jitter in the player's delay floor —
// and well below any real turn gap.
const _EPOCH_REANCHOR_MIN_GAP_S = 0.25;
// How long to keep the session alive after the session-ending marker is
// published so the record reaches the wire before teardown cancels the
// connection task (see `_publishSessionEnding`). Well under any
// interactive perception threshold.

// The timing constants above, in one mutable object so tests can shorten them
// (upstream patches the module attributes).
export const _tuning = {
  _RECONNECT_BACKOFF_INITIAL_S: 0.5,
  _RECONNECT_BACKOFF_MAX_S: 2.0,
  _TRANSCRIPT_REPLAY_SLICE: 500,
  _SESSION_CLOSE_GRACE_S: 0.5,
  _SESSION_STALL_POLL_S: 1.0,
  _SESSION_STALL_S: 15.0,
  _PEER_DATA_GRACE_S: 5.0,
  _SESSION_ENDING_SETTLE_S: 0.25,
};

// Silence published on interruption to carry the epoch discontinuity
// to the player (see `cutAudio`). One Opus frame's worth.
export const _AUDIO_CUT_SILENCE_S = 0.02;

// Pin the Opus wire rate to its highest supported internal rate (Opus
// supports {8, 12, 16, 24, 48} kHz). Chrome's WebCodecs Opus decoder
// always emits AudioData at 48kHz regardless of the
// AudioDecoderConfig.sampleRate hint, so encoding at anything else
// creates a wire/playback rate mismatch on the browser side:
// @moq/watch's ring buffer is sized off the catalog rate, and if that
// disagrees with the AudioData rate the bot voice plays back
// octave-low at half speed. moq-rs handles the resampling from the
// pipeline rate up to this for us.
export const OPUS_SAMPLE_RATE = 48000;

/** Python's `ConnectionError`. */
export class ConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

/**
 * A failure reading the peer's tracks on a session that is still up.
 *
 * The caller decides how far a redial gets: a subscribe stream erroring is
 * the peer's path through the relay, which only a fresh session resumes,
 * while a fault of our own (a decode failure, say) would be met again on
 * every attempt and ends the transport instead of starting an outage.
 */
class _ConsumerFailure extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "_ConsumerFailure";
  }
}

/**
 * Await `fn` and return `[result, exception]` instead of raising.
 *
 * The task manager logs and drops an exception its task raises, so a task
 * whose failure the caller acts on hands it back as a value.
 */
async function _capture<T>(fn: () => Promise<T>): Promise<[T | null, unknown]> {
  try {
    return [await fn(), null];
  } catch (e) {
    rethrowIfCancelled(e);
    return [null, e];
  }
}

/** Run `fn` inside a `MoqAsyncContext` (`async with`). */
async function _withContext<C, R>(
  ctx: MoqAsyncContext<C>,
  fn: (entered: C) => Promise<R>,
): Promise<R> {
  const entered = await abortable(ctx.enter());
  try {
    return await fn(entered);
  } finally {
    await ctx.exit();
  }
}

/** `async for` over a foreign async iterable, each step a cancellation point. */
async function* _iterate<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  while (true) {
    const result = await abortable(iterator.next());
    if (result.done) {
      return;
    }
    yield result.value;
  }
}

function _isNonEmpty(record: Record<string, unknown>): boolean {
  return Object.keys(record).length > 0;
}

/**
 * Downmix interleaved S16 PCM to mono by averaging channels.
 *
 * Used to compensate for the @moq/publish browser encoder publishing
 * stereo even when the source mic is mono (the encoder defaults to
 * the MediaStreamAudioSourceNode's channelCount=2 when the
 * MediaStreamTrack doesn't expose channelCount in its settings).
 */
export function _downmixS16ToMono(pcm: Uint8Array, channels: number): Uint8Array {
  // Copy first: the Int16Array view needs an even byte offset.
  const copy = pcm.slice(0, pcm.length - (pcm.length % 2));
  const samples = new Int16Array(copy.buffer, 0, copy.length / 2);
  if (channels <= 1 || samples.length % channels !== 0) {
    return pcm;
  }
  const frames = samples.length / channels;
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += samples[i * channels + c] as number;
    }
    // Python's `//` floors.
    out[i] = Math.max(-32768, Math.min(32767, Math.floor(sum / channels)));
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Types of media tracks the transport surfaces in event callbacks. */
export const MOQTrackType = {
  AUDIO: 0x01,
  VIDEO: 0x02,
  DATA: 0x03,
} as const;
export type MOQTrackType = (typeof MOQTrackType)[keyof typeof MOQTrackType];

export interface MOQTrackOptions {
  /** The full broadcast path (e.g. `pipecat/response`). */
  broadcastPath: string;
  /** The track name (e.g. `bot-audio`). */
  name: string;
  /** The track media type. */
  trackType?: MOQTrackType;
}

/**
 * Identifies a MOQ track for event callbacks.
 *
 * - `broadcastPath`: The full broadcast path (e.g. `pipecat/response`).
 * - `name`: The track name (e.g. `bot-audio`).
 * - `trackType`: The track media type.
 */
export class MOQTrack {
  broadcastPath: string;
  name: string;
  trackType: MOQTrackType;

  constructor(options: MOQTrackOptions) {
    this.broadcastPath = options.broadcastPath;
    this.name = options.name;
    this.trackType = options.trackType ?? MOQTrackType.DATA;
  }

  /** Get the full track identifier. */
  get fullName(): string {
    return `${this.broadcastPath}/${this.name}`;
  }
}

export interface MOQParamsOptions extends TransportParamsOptions {
  /**
   * Full relay URL, query string included,
   * (e.g. `https://relay.example.com:4080/moq?jwt=…`),
   * If unset, the transport composes one from the constructor's
   * `host`/`port`/`path`. Ignored in serve mode.
   */
  relayUrl?: string | null;
  /** Top-level namespace shared by all participants. */
  namespace?: string;
  /**
   * This bot's id; the bot publishes under `<namespace>/<participantId>`.
   * Defaults to `response`, the direction the bot's own broadcast carries.
   */
  participantId?: string;
  /**
   * The id of the peer (browser/client) the bot subscribes to:
   * `<namespace>/<peerId>`. Defaults to `request`.
   */
  peerId?: string;
  /**
   * Full broadcast path the bot publishes on (its responses), overriding
   * `<namespace>/<participantId>`. Set this when the paths come from
   * somewhere other than a shared namespace, e.g. a relay that routes on a
   * path prefix and derives the bot's path from the peer's rather than
   * rendezvousing both on a namespace.
   */
  responsePath?: string | null;
  /**
   * Full broadcast path the bot subscribes to (incoming requests),
   * overriding `<namespace>/<peerId>`. See `responsePath`.
   */
  requestPath?: string | null;
  /** Name of the bot's outgoing audio track. */
  audioOutTrack?: string;
  /**
   * Name of the bot's outgoing transcript track. A fixed-name JSON stream
   * track carrying RTVI messages as a lossless, ordered append-log (moq's
   * `publish_json_stream` / `subscribe_json_stream`, compression on),
   * discovered by convention rather than via the catalog.
   */
  transcriptTrack?: string;
  /** Verify the relay's TLS certificate. Client mode only. */
  verifySsl?: boolean;
  /**
   * Path to a PEM-encoded client certificate chain to present when dialing.
   * Client mode only, and only needed by a relay that authenticates its
   * peers with mTLS. Independent of `verifySsl`, which verifies the relay's
   * cert to us.
   */
  clientTlsCert?: string | null;
  /**
   * Path to the PEM-encoded private key matching `clientTlsCert`. Both must
   * be set for either to apply.
   */
  clientTlsKey?: string | null;
  /**
   * Paths to PEM-encoded CA certificates to trust when verifying the relay,
   * in addition to the system roots. Client mode only. Use this for a relay
   * behind a private CA instead of turning `verifySsl` off.
   */
  clientTlsRoots?: string[] | null;
  /**
   * SHA-256 certificate fingerprints to accept when verifying the relay.
   * Client mode only. Pins one specific certificate, which is what a
   * self-signed relay needs -- a bot in serve mode publishes its own as
   * `MOQTransport.certFingerprints` for exactly this. Again, an alternative
   * to disabling `verifySsl`, not a companion.
   */
  clientTlsFingerprints?: string[] | null;
  /**
   * How long, in seconds, the peer may be missing before the transport
   * gives up on it. It bounds the wait for the peer to join and, in client
   * mode, an outage, during which the transport redials the relay with
   * backoff. When it expires, the transport fires `on_client_disconnected`
   * for a peer it had seen, and pushes a permanent connectivity error if it
   * has no session with the relay.
   */
  connectionTimeout?: number;
  /**
   * When `true`, the bot binds its own UDP socket and accepts incoming MOQ
   * sessions instead of dialing a relay.
   */
  serve?: boolean;
  /**
   * Local UDP socket bind address. In serve mode it's the listen address
   * (e.g. `"[::]:4080"`), defaulting to `"[::]:<port>"` from the
   * constructor's port. In client mode it's the source address to dial
   * from; unset binds an ephemeral port.
   */
  bind?: string | null;
  /**
   * Hostname to use in the generated self-signed certificate when
   * `serveTlsCert`/`serveTlsKey` aren't provided. The browser pins this cert
   * via its SHA-256 fingerprint, so the value just needs to match what the
   * browser sees in the URL (typically `"localhost"`).
   */
  serveTlsHost?: string;
  /**
   * Path to a PEM-encoded TLS certificate chain. If unset alongside
   * `serveTlsKey`, a self-signed cert is generated on startup.
   */
  serveTlsCert?: string | null;
  /** Path to the PEM-encoded private key matching `serveTlsCert`. */
  serveTlsKey?: string | null;
  /**
   * Sample rate the bot publishes its audio at (Hz). Pipecat hands us audio
   * at whatever rate the TTS produces; the library resamples to the nearest
   * Opus-supported rate before encoding.
   */
  audioOutSampleRate?: number | null;
  /**
   * Sample rate the pipeline expects to receive user audio at (Hz). Decoded
   * Opus is resampled to this rate before being pushed downstream.
   */
  audioInSampleRate?: number | null;
  /**
   * How long `subscribe_audio` will wait for a late frame before skipping
   * ahead. Lower = more interactive (fewer fills, more drops on bad
   * networks); higher = smoother audio with more glass-to-glass delay.
   */
  audioInMaxLatencyMs?: number;
  /**
   * Opus frame duration for the bot's audio output. Must be 2, 5, 10, 20,
   * 40, or 60. 20 ms is the real-time default.
   */
  audioOutFrameMs?: number;
  /**
   * How far ahead of real-time the bot is allowed to write audio. The bot
   * writes TTS faster than real-time with future-dated timestamps so the
   * browser player (`@moq/watch`) can buffer and play at the encoded pace;
   * this paces `publishAudio` so the in-flight buffer never grows past this
   * many milliseconds. The player consumes whatever is in flight at 1x, so
   * this also bounds how long a cancelled utterance keeps playing after an
   * interruption (see `MOQTransportClient.cutAudio`); keep it small for
   * barge-in, larger for network-stall smoothing, and always under the
   * player's drop ceiling (`MoqTransportOptions.audioBufferMaxMs`, 30s).
   */
  audioOutMaxBufferMs?: number;
}

/** Configuration parameters for MOQ transport. See `MOQParamsOptions`. */
export class MOQParams extends TransportParams {
  relayUrl: string | null;
  namespace: string;
  participantId: string;
  peerId: string;
  responsePath: string | null;
  requestPath: string | null;
  audioOutTrack: string;
  transcriptTrack: string;
  verifySsl: boolean;
  clientTlsCert: string | null;
  clientTlsKey: string | null;
  clientTlsRoots: string[] | null;
  clientTlsFingerprints: string[] | null;
  connectionTimeout: number;
  serve: boolean;
  bind: string | null;
  serveTlsHost: string;
  serveTlsCert: string | null;
  serveTlsKey: string | null;
  audioInMaxLatencyMs: number;
  audioOutFrameMs: number;
  audioOutMaxBufferMs: number;

  constructor(options: MOQParamsOptions = {}) {
    super(options);
    this.relayUrl = options.relayUrl ?? null;
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.participantId = options.participantId ?? DEFAULT_PARTICIPANT_ID;
    this.peerId = options.peerId ?? DEFAULT_PEER_ID;
    this.responsePath = options.responsePath ?? null;
    this.requestPath = options.requestPath ?? null;
    this.audioOutTrack = options.audioOutTrack ?? DEFAULT_AUDIO_OUT_TRACK;
    this.transcriptTrack = options.transcriptTrack ?? DEFAULT_TRANSCRIPT_TRACK;
    this.verifySsl = options.verifySsl ?? true;
    this.clientTlsCert = options.clientTlsCert ?? null;
    this.clientTlsKey = options.clientTlsKey ?? null;
    this.clientTlsRoots = options.clientTlsRoots ?? null;
    this.clientTlsFingerprints = options.clientTlsFingerprints ?? null;
    this.connectionTimeout = options.connectionTimeout ?? 60.0;
    this.serve = options.serve ?? false;
    this.bind = options.bind ?? null;
    this.serveTlsHost = options.serveTlsHost ?? "localhost";
    this.serveTlsCert = options.serveTlsCert ?? null;
    this.serveTlsKey = options.serveTlsKey ?? null;
    this.audioOutSampleRate = options.audioOutSampleRate ?? 24000;
    this.audioInSampleRate = options.audioInSampleRate ?? 16000;
    this.audioInMaxLatencyMs = options.audioInMaxLatencyMs ?? 500;
    this.audioOutFrameMs = options.audioOutFrameMs ?? 20;
    this.audioOutMaxBufferMs = options.audioOutMaxBufferMs ?? 2000;
  }
}

export interface MOQCallbacksOptions {
  /**
   * Called when a MOQ session is established: the serve bind, or each
   * session with the relay, the first and every redialed one.
   */
  onConnected: () => Promise<void>;
  /**
   * Called when an established session ends, and when the transport stops
   * without ever having had one. Client mode redials after it, so it does
   * not mean the peer is gone.
   */
  onDisconnected: () => Promise<void>;
  /** Called when the peer's broadcast is announced. */
  onClientConnected: () => Promise<void>;
  /**
   * Called when the peer is gone: its broadcast went away, or the session
   * could not be re-established in time.
   */
  onClientDisconnected: () => Promise<void>;
  /** Called when a remote track subscription succeeds. */
  onTrackSubscribed: (track: MOQTrack) => Promise<void>;
  /**
   * Called when the underlying transport errors, with the message, the
   * exception, the error category when it is known, and whether the
   * transport can no longer do its job.
   */
  onError: (
    message: string,
    exception: unknown,
    category: ErrorCategory | null,
    permanent: boolean,
  ) => Promise<void>;
  /** Called with decoded mono PCM audio from the peer's audio track. */
  onAudioReceived: (audio: Uint8Array, sampleRate: number) => Promise<void>;
  /** Called with each RTVI message from the peer's transcript stream. */
  onMessageReceived: (message: Record<string, unknown>) => Promise<void>;
}

/**
 * Callback handlers bridging `MOQTransportClient` to `MOQTransport`.
 *
 * Decouples the moq-rs session/connection logic from pipecat's Frame
 * pipeline: `MOQTransportClient` only ever calls these, it never
 * reaches into `MOQInputTransport`/`MOQOutputTransport` or
 * pipecat frame types directly. See `MOQCallbacksOptions`.
 */
export class MOQCallbacks {
  onConnected: () => Promise<void>;
  onDisconnected: () => Promise<void>;
  onClientConnected: () => Promise<void>;
  onClientDisconnected: () => Promise<void>;
  onTrackSubscribed: (track: MOQTrack) => Promise<void>;
  onError: (
    message: string,
    exception: unknown,
    category: ErrorCategory | null,
    permanent: boolean,
  ) => Promise<void>;
  onAudioReceived: (audio: Uint8Array, sampleRate: number) => Promise<void>;
  onMessageReceived: (message: Record<string, unknown>) => Promise<void>;

  constructor(options: MOQCallbacksOptions) {
    this.onConnected = options.onConnected;
    this.onDisconnected = options.onDisconnected;
    this.onClientConnected = options.onClientConnected;
    this.onClientDisconnected = options.onClientDisconnected;
    this.onTrackSubscribed = options.onTrackSubscribed;
    this.onError = options.onError;
    this.onAudioReceived = options.onAudioReceived;
    this.onMessageReceived = options.onMessageReceived;
  }
}

export interface MOQTransportClientOptions {
  /** MOQ configuration parameters. */
  params: MOQParams;
  /** Full relay URL to dial in client mode. */
  url: string;
  /**
   * Local UDP bind address (serve: listen address; client: source address,
   * ephemeral if `null`).
   */
  bind: string | null;
  /** Event/data callbacks back to the owning transport. */
  callbacks: MOQCallbacks;
  /** The `moq` binding. Defaults to the one registered with `setMoqBinding()`. */
  moq?: MoqBinding | null;
}

/**
 * Owns the moq-rs QUIC session/connection for a single MOQ transport.
 *
 * Mirrors the `<Provider>TransportClient` pattern used by the other
 * transports (e.g. `DailyTransportClient`, `SmallWebRTCClient`): it
 * owns dialing/serving, the publish broadcast, and forwarding the
 * peer's audio/transcript, and talks back to `MOQTransport` only
 * through `callbacks` — it has no knowledge of pipecat Frames or the
 * input/output transports.
 */
export class MOQTransportClient {
  protected _moq: MoqBinding;
  protected _params: MOQParams;
  protected _url: string;
  protected _urlForLogs: string;
  protected _bind: string | null;
  protected _callbacks: MOQCallbacks;

  protected _connectionTask: Task<unknown> | null = null;
  // Shared task manager, wired in by the input/output processors'
  // setup() forwarding. Owns the serve-loop task in _run().
  protected _taskManager: BaseTaskManager | null = null;

  protected _broadcastPath: string;
  protected _peerBroadcastPath: string;

  protected _publishOrigin: MoqOriginProducer;
  protected _subscribeOrigin: MoqOriginProducer;

  protected _publishBroadcast: MoqBroadcastProducer;
  protected _transcriptOut: MoqJsonStreamProducer;
  protected _audioOut: MoqAudioProducer | null = null;
  protected _audioOutSampleRate: number | null = null;
  // Wall-clock target for the next publish_audio write. `null`
  // means "reset" — the next write anchors to `monotonic()`.
  protected _publishAudioClock: number | null = null;
  // Monotonic presentation timestamp (microseconds) for the next
  // audio chunk, advanced by each chunk's duration. The browser
  // player uses these future-dated timestamps to buffer and pace
  // playback. Not reset on interruption — the player re-anchors on
  // its own (reset() on user-started-speaking).
  protected _publishPtsUs = 0;
  // Wall clock at pts 0, for re-anchoring the timeline across idle gaps.
  protected _publishPtsEpoch: number | null = null;
  // Uninterruptible audio already handed to moq, as (pacing-clock end,
  // PCM) per chunk. An interruption cut re-publishes the unplayed
  // remainder so protected audio survives the discontinuity (see
  // `cutAudio`). Entries whose end has passed are pruned on each write.
  protected _publishProtected: [number, Uint8Array][] = [];

  // Track consumers we created so disconnect() can cancel them.
  // Each entry has a sync .cancel() method that terminates any
  // pending await on the consumer.
  protected _activeConsumers: MoqConsumer[] = [];

  protected _certFingerprints: string[] = [];

  protected _cleanedUp = false;
  // Number of input/output transports currently holding the session
  // open. Both call `connect` on start and `stop`/`cancel` on shutdown;
  // the session is only actually torn down once every holder has released
  // it (see `_release`), mirroring DailyTransportClient's join/leave counter.
  protected _holders = 0;
  // Monotonic moment the session-ending marker was published, if it
  // has been. The first holder to release the session publishes it
  // (see `_release`); everything after — including `disconnect` —
  // only waits out the settle window, never re-publishes.
  protected _sessionEndingSentAt: number | null = null;

  // Identifies this transport instance on its transcript records.
  protected _epoch: string;
  // Next record's `seq`; spans reconnects because the stream does.
  protected _nextSeq = 0;
  // Every record published, for replay into a redialed stream.
  protected _transcriptLog: Record<string, unknown>[] = [];

  // Set while a redial replays the log into a new stream. A record
  // published mid-replay is only logged; the replay writes it in turn.
  protected _transcriptReplaying = false;

  // Epoch of the peer's transcript records last seen; a new one
  // resets the watermark.
  protected _peerEpoch: unknown = null;
  // Dedupe watermark: highest peer `seq` accepted, kept across
  // redials.
  protected _peerLastSeq = -1;

  // Whether the peer's broadcast has been seen and not yet reported
  // gone. Cleared by `_reportPeerGone`.
  protected _peerConnected = false;
  // Whether a dial has succeeded; a later dial is a redial.
  protected _connectedOnce = false;

  // Whether a session (or the serve bind) is up and reported
  // through `onConnected`.
  protected _sessionUp = false;
  // Whether a session was _ever_ up.
  protected _sessionReported = false;
  // When the peer went missing (monotonic): it has not joined yet, or
  // an outage is in progress. `null` while the peer is with us.
  // `connectionTimeout` counts from here.
  protected _peerMissingSince: number | null = null;
  // Redials made while the peer has been missing; sets the backoff.
  protected _redialAttempt = 0;
  protected _sessionCloseError: unknown = null;
  // Whether current subscription to peer has delivered anything.
  protected _peerDataSeen = false;
  // Set when peer data arrives; wakes a waiter awaiting it.
  protected _peerDataEvent: Event | null = null;
  // Set by the peer's session-ending marker: its tracks are ending
  // because it is leaving, not because a relay between us failed.
  protected _peerGoodbye = false;

  /**
   * Initialize the MOQ transport client.
   *
   * The publish broadcast and its transcript track are created here,
   * synchronously, so the output processor can begin writing into
   * them before the async session bring-up in `_run` finishes
   * — otherwise the bot's first ~hundreds of ms of audio gets
   * silently dropped while we're still dialing the relay.
   *
   * @param options See `MOQTransportClientOptions`.
   */
  constructor(options: MOQTransportClientOptions) {
    this._moq = _resolveMoqBinding(options.moq);
    const params = options.params;
    this._params = params;
    this._url = options.url;
    // The query string can carry the relay token, so logs get the URL
    // without it.
    this._urlForLogs = (options.url.split("#")[0] as string).split("?")[0] as string;
    this._bind = options.bind;
    this._callbacks = options.callbacks;

    // `<namespace>/<id>` is a convenience layer over the paths: it only
    // works when both peers agree on a namespace up front. Callers whose
    // paths are assigned externally set them directly instead.
    this._broadcastPath = params.responsePath || `${params.namespace}/${params.participantId}`;
    this._peerBroadcastPath = params.requestPath || `${params.namespace}/${params.peerId}`;

    // Origins are local objects, so both are built here rather than in
    // `_run()`: a broadcast is created ON its origin, and the publish
    // side has to exist before `MOQOutputTransport.start()`. In serve
    // mode the two are the SAME origin — that shared origin is what
    // routes broadcasts between accepted sessions.
    this._publishOrigin = this._moq.createOriginProducer();
    this._subscribeOrigin = params.serve ? this._publishOrigin : this._moq.createOriginProducer();

    // Owned for the lifetime of this client. Created synchronously so
    // MOQOutputTransport.start() can publishAudio + write transcript
    // frames without racing with _run()'s async bring-up.
    this._publishBroadcast = this._publishOrigin.createBroadcast(this._broadcastPath);
    // Lossless, ordered JSON append-log for RTVI (compression on). The
    // stream helper delivers every appended record in order — the
    // snapshot helper (publish_json_snapshot) would collapse to the
    // latest value and drop events a slow consumer fell behind on.
    this._transcriptOut = this._publishBroadcast.publishJsonStream(params.transcriptTrack, {
      compression: true,
    });
    // moq-rs 0.5 routes only announced broadcasts, and the announce
    // belongs after the last track a configuration creates. Audio off:
    // transcript is that track, announce now. Audio on:
    // `openAudioTrack` announces after adding the audio track.
    if (!params.audioOutEnabled) {
      this._publishBroadcast.announce();
    }

    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    this._epoch = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  toString(): string {
    return this.constructor.name;
  }

  /**
   * Capture the task manager from the input/output processors.
   *
   * Both processors forward their setup here; we only need to store
   * the reference once since they share the same task manager.
   */
  async setup(setup: FrameProcessorSetup): Promise<void> {
    if (this._taskManager === null) {
      this._taskManager = setup.taskManager;
    }
  }

  /**
   * Register a holder and start the MOQ session on the first call.
   *
   * Called by both `MOQInputTransport.setup` and `MOQOutputTransport.setup`,
   * after `setup()` has wired in the task manager. Only the first call
   * actually dials/serves; later calls just record another holder, balanced
   * against `stop`/`cancel` releasing it.
   */
  connect(): void {
    this._holders += 1;
    if (this._connectionTask !== null) {
      return;
    }
    if (this._taskManager === null) {
      throw new Error(
        "MOQTransportClient.setup() must run before connect(); " +
          "input/output processors forward setup from their own setup().",
      );
    }
    this._connectionTask = this._taskManager.createTask(() => this._run(), "moq_run");
  }

  // ------------------------------------------------------------------
  // Publishing helpers — called from the output transport.
  // ------------------------------------------------------------------

  /**
   * Open the bot's audio track via `publishAudio`.
   *
   * Called by `MOQOutputTransport.setup` with the pipeline's output sample
   * rate. No-op if the track is already open or audio output is disabled.
   */
  openAudioTrack(sampleRate: number): void {
    if (this._audioOut !== null || !this._params.audioOutEnabled) {
      return;
    }

    this._audioOutSampleRate = sampleRate;
    this._audioOut = this._publishAudioTrack(sampleRate);
    // Announce broadcast to peers now that subscriber-needed tracks exist
    // (catalog via audio rendition above, transcript stream). moq-rs 0.5
    // requires explicit announce; until announced, broadcast is unroutable.
    this._publishBroadcast.announce();
    logger.debug(
      "MOQ: publishing audio as Opus " +
        `(pipeline rate=${sampleRate}Hz, opus rate=${OPUS_SAMPLE_RATE}Hz, ` +
        `frame=${this._params.audioOutFrameMs}ms, ` +
        `track=${_repr(this._params.audioOutTrack)})`,
    );
  }

  /** Open the bot's Opus audio track on the current publish broadcast. */
  protected _publishAudioTrack(sampleRate: number): MoqAudioProducer {
    return this._publishBroadcast.encodeAudio(
      this._params.audioOutTrack,
      { format: "S16", sampleRate, channels: 1 },
      {
        codec: "opus",
        sampleRate: OPUS_SAMPLE_RATE,
        channels: null,
        bitrate: null,
        frameDurationUs: this._params.audioOutFrameMs * 1000,
      },
    );
  }

  /**
   * Replace the publish origin, broadcast and tracks before a redial.
   *
   * The origin carries the publisher identity the relay sees. A redial
   * that re-announces under the identity of a publisher the relay still
   * holds a dead route for leaves the path stuck on that route, while a
   * new identity is parked until the dead route is reaped and then takes
   * the path over. The transcript log is replayed into the new stream
   * with its original `seq` and `epoch`, so subscribers drop what
   * they already have, and the audio track reopens at the same rate.
   *
   * The replay costs about 15 µs a record, so it yields to the event
   * loop every `_TRANSCRIPT_REPLAY_SLICE` records rather than hold it
   * for the whole log of a long call.
   */
  protected async _rebuildPublishSide(): Promise<void> {
    // The session that carried these is gone; finishing them is
    // best-effort tidiness.
    for (const producer of [this._audioOut, this._transcriptOut, this._publishBroadcast]) {
      if (producer === null) {
        continue;
      }
      try {
        producer.finish();
      } catch (e) {
        rethrowIfCancelled(e);
      }
    }
    this._publishOrigin = this._moq.createOriginProducer();
    this._publishBroadcast = this._publishOrigin.createBroadcast(this._broadcastPath);
    this._transcriptOut = this._publishBroadcast.publishJsonStream(this._params.transcriptTrack, {
      compression: true,
    });
    this._audioOut = null;
    if (this._audioOutSampleRate !== null && this._params.audioOutEnabled) {
      this._audioOut = this._publishAudioTrack(this._audioOutSampleRate);
    }
    // Re-announce rebuilt broadcast (moq-rs 0.5 requires explicit
    // announce; see openAudioTrack).
    this._publishBroadcast.announce();
    // By index against the live log: a record published while the
    // replay yields is only logged (see publishTranscript), and is
    // written from here, after the records before it.
    this._transcriptReplaying = true;
    try {
      let replayed = 0;
      while (replayed < this._transcriptLog.length) {
        this._transcriptOut.append(this._transcriptLog[replayed] as Record<string, unknown>);
        replayed += 1;
        if (replayed % _tuning._TRANSCRIPT_REPLAY_SLICE === 0) {
          await sleep(0);
        }
      }
    } finally {
      this._transcriptReplaying = false;
    }
  }

  /**
   * Re-anchor the publish_audio pacing clock to wall-clock now.
   *
   * Called on InterruptionFrame (via `cutAudio`) so the next
   * utterance plays immediately instead of waiting for the
   * (now-cancelled) previous one to finish in pacing time.
   *
   * Part of the publish_audio pacing workaround; goes away once
   * moq-rs exposes a flush primitive on `AudioProducer`. See
   * `publishAudio`.
   */
  resetAudioPacing(): void {
    this._publishAudioClock = null;
  }

  /**
   * Stop the cancelled utterance on the player within a round trip.
   *
   * Called from `MOQOutputTransport.processFrame` on
   * InterruptionFrame. The browser flushes only its shallow playback
   * ring on interruption; the cancelled utterance's write-ahead sits
   * in its network buffer and keeps playing until an epoch
   * discontinuity truncates it. `resetEpoch` reaches the wire
   * with the next write, so after re-anchoring the pacing clock this
   * publishes a short silence to carry the discontinuity immediately.
   *
   * The discontinuity drops *everything* the player has buffered, so
   * the unplayed remainder of any uninterruptible audio already
   * handed to moq is re-published right after the silence; the
   * protected audio keeps playing while cancelled speech is cut
   * (matching base_output, which preserves uninterruptible frames
   * still in its queue).
   *
   * Runs concurrently with the output transport's audio task, which
   * may be inside `publishAudio` with the next chunk. The
   * drain, silence and replay therefore commit synchronously — no
   * await from drain to last replayed write — so a concurrent chunk
   * can only land after the whole cut, never inside it. The replayed
   * remainder was already paced once, so skipping the pacing sleep
   * overshoots the write-ahead cap by at most the cut silence.
   */
  async cutAudio(): Promise<void> {
    const hadAudio = this._publishAudioClock !== null;
    const protectedRemainder = this._takeProtectedRemainder();
    this.resetAudioPacing();
    if (!hadAudio || this._audioOut === null || !this._audioOutSampleRate) {
      return;
    }
    const now = monotonic();
    const samples = Math.trunc(this._audioOutSampleRate * _AUDIO_CUT_SILENCE_S);
    this._commitAudio(new Uint8Array(samples * 2), now, { interruptible: true });
    for (const chunk of protectedRemainder) {
      this._commitAudio(chunk, now, { interruptible: false });
    }
  }

  /**
   * Drain the protected ledger, returning the unplayed audio.
   *
   * A chunk's entry carries the pacing-clock time its playback ends;
   * the part of it past `now` hasn't played yet. The first live
   * chunk may be mid-playback, so it is trimmed to its unplayed tail.
   */
  protected _takeProtectedRemainder(): Uint8Array[] {
    const rate = this._audioOutSampleRate;
    const entries = this._publishProtected;
    this._publishProtected = [];
    if (!rate) {
      return [];
    }
    const now = monotonic();
    const remainder: Uint8Array[] = [];
    for (const [end, entryAudio] of entries) {
      let audio = entryAudio;
      if (end <= now) {
        continue;
      }
      const start = end - audio.length / (rate * 2);
      if (start < now) {
        audio = audio.subarray(Math.trunc((now - start) * rate) * 2);
      }
      if (audio.length > 0) {
        remainder.push(audio);
      }
    }
    return remainder;
  }

  /**
   * Push a PCM chunk to the bot's audio track with real PTS, paced to a cap.
   *
   * The library does the Opus encode + resample inside the FFI, so we
   * just write S16 PCM bytes.
   *
   * Each chunk is stamped with a monotonic presentation timestamp so
   * the browser player (`@moq/watch`) can buffer the future-dated
   * frames and play them at the encoded pace. `AudioProducer.write()`
   * is fire-and-forget, so to bound how far ahead the bot runs we pace
   * the writes against a virtual clock: each call advances the clock by
   * the chunk's audio duration, and we sleep until wall-clock is within
   * `audioOutMaxBufferMs` of it. The in-flight buffer is what a
   * cancelled utterance keeps playing out of after an interruption
   * (see `cutAudio`), so the cap bounds barge-in overhang; it
   * must also stay under the player's drop ceiling
   * (`MoqTransportOptions.audioBufferMaxMs`, 30s).
   *
   * @param audio S16 mono PCM at the track's sample rate.
   * @param options.interruptible Whether an interruption may cut this chunk.
   *   `false` records it in the protected ledger so `cutAudio` re-publishes
   *   its unplayed remainder.
   */
  async publishAudio(audio: Uint8Array, options: { interruptible?: boolean } = {}): Promise<void> {
    const interruptible = options.interruptible ?? true;
    if (this._audioOut === null || !this._audioOutSampleRate) {
      return;
    }

    // Set `now` pre-sleep unless a reset lands mid-sleep, so late wake
    // leaves pacing clock on schedule.
    const budget = this._params.audioOutMaxBufferMs / 1000.0;
    let now = monotonic();
    if (this._publishAudioClock !== null) {
      const wait = this._publishAudioClock - now - budget;
      if (wait > 0) {
        await sleep(wait);
        if (this._audioOut === null) {
          return;
        }
        if (this._publishAudioClock === null) {
          now = monotonic();
        }
      }
    }

    this._commitAudio(audio, now, { interruptible });
  }

  /**
   * Write a chunk to the audio track, advancing clock, pts and ledger.
   *
   * Synchronous on purpose: `cutAudio` commits its silence and
   * replay through here so the cut can't interleave with a concurrent
   * `publishAudio` (which awaits only in its pacing sleep,
   * before committing).
   */
  protected _commitAudio(
    audio: Uint8Array,
    now: number,
    options: { interruptible: boolean },
  ): void {
    const audioOut = this._audioOut;
    const rate = this._audioOutSampleRate;
    if (audioOut === null || !rate) {
      return;
    }
    if (this._publishAudioClock === null || this._publishAudioClock < now) {
      // Writes resumed after idle (turn gap, interruption re-anchor).
      // Re-anchor encoder timeline: an un-anchored gap is measured as
      // jitter, published in the catalog, and sized into the browser
      // player's delay floor (5s user turn = 5s added playback delay,
      // compounding per turn).
      const gap = this._publishAudioClock === null ? null : now - this._publishAudioClock;
      if (gap === null || gap > _EPOCH_REANCHOR_MIN_GAP_S) {
        audioOut.resetEpoch();
        // Carry the idle gap into the presentation timeline. The
        // player anchors pts to wall clock on the first frame and
        // holds that anchor while it buffers, so a timeline that
        // advances only by audio duration is short by every silence
        // between turns: each utterance plays late by the sum of the
        // gaps before it, and once the backlog passes the player's
        // `maxAge` the oldest groups are dropped. Never moves back,
        // so an interruption's cancelled lookahead keeps its place.
        if (this._publishPtsEpoch === null) {
          this._publishPtsEpoch = now;
        } else {
          this._publishPtsUs = Math.max(
            this._publishPtsUs,
            Math.trunc((now - this._publishPtsEpoch) * 1_000_000),
          );
        }
        logger.debug(
          "MOQ: audio epoch re-anchored after " +
            `${gap === null ? "a fresh clock" : `a ${gap.toFixed(3)}s gap`} ` +
            `(pts=${(this._publishPtsUs / 1e6).toFixed(3)}s)`,
        );
      }
      this._publishAudioClock = now;
    }

    // Advance the virtual clock and the presentation timestamp by the
    // duration of this chunk. S16 = 2 bytes/sample, mono.
    const durationS = audio.length / (rate * 2);
    this._publishAudioClock += durationS;

    audioOut.write({ timestampUs: this._publishPtsUs, data: audio });
    this._publishPtsUs += Math.trunc(durationS * 1_000_000);

    // Keep the protected ledger current: drop chunks that have played
    // out, record this one if a cut must preserve it.
    const playedOut = monotonic();
    while (
      this._publishProtected.length > 0 &&
      (this._publishProtected[0] as [number, Uint8Array])[0] <= playedOut
    ) {
      this._publishProtected.shift();
    }
    if (!options.interruptible) {
      this._publishProtected.push([this._publishAudioClock, audio]);
    }
  }

  /**
   * Block until the pacing clock catches up to wall-clock, then a bit more.
   *
   * `publishAudio` paces each write against `_publishAudioClock`,
   * which tracks the presentation-time deadline of the last chunk
   * written to the moq audio stream. When wall-clock reaches that
   * value, the last audio chunk has (approximately) been consumed by
   * the browser's player. Add a small margin for the client-side
   * jitter buffer to drain past the final sample before the transport
   * is torn down. (The session-ending marker does NOT wait for this —
   * it is published before the drain, so the browser already knows
   * the call is ending; see `_publishSessionEnding`.)
   *
   * No-op when no audio has been published yet or the clock has
   * already caught up. Capped at `audioOutMaxBufferMs` as a
   * safety net so a bogus clock value can't stall shutdown.
   */
  async waitForAudioDrain(jitterBufferMarginS = 0.3): Promise<void> {
    if (this._publishAudioClock === null) {
      return;
    }
    const pending = this._publishAudioClock - monotonic();
    if (pending <= 0) {
      return;
    }
    const cap = this._params.audioOutMaxBufferMs / 1000.0;
    const drain = Math.min(pending, cap) + jitterBufferMarginS;
    logger.debug(`MOQ: draining ${drain.toFixed(2)}s of buffered outbound audio before shutdown`);
    await sleep(drain);
  }

  /**
   * Append an RTVI message to the transcript JSON stream.
   *
   * The record is the message plus the `seq` and `epoch` fields a
   * subscriber uses to drop replays (see `TRANSCRIPT_SEQ_FIELD`); the
   * message itself is not modified. The stream helper serializes and
   * frames the record, appending it to the ordered log so no message
   * is dropped.
   *
   * @param message The RTVI message dict.
   */
  publishTranscript(message: Record<string, unknown>): void {
    const record: Record<string, unknown> = { ...message };
    record[TRANSCRIPT_SEQ_FIELD] = this._nextSeq;
    record[TRANSCRIPT_EPOCH_FIELD] = this._epoch;
    this._nextSeq += 1;
    this._transcriptLog.push(record);
    if (!this._transcriptReplaying) {
      this._transcriptOut.append(record);
    }
  }

  /**
   * SHA-256 fingerprints (hex) of the serving cert (server mode only).
   *
   * Populated once the bot has bound; empty in client mode or
   * before `_run` has reached the listen step. Useful for
   * telling a browser client which self-signed cert to pin.
   */
  get certFingerprints(): string[] {
    return [...this._certFingerprints];
  }

  // ------------------------------------------------------------------
  // Connection lifecycle.
  // ------------------------------------------------------------------

  /**
   * Drive the MOQ session for the bot's lifetime.
   *
   * Serve mode binds once and accepts sessions until cancelled. Client
   * mode dials the relay and redials when the session drops, within
   * `MOQParams.connectionTimeout` (see `_runClient`).
   * Returns once the peer is gone, the transport has given up, or
   * `disconnect` cancels it. `onDisconnected` fires on exit
   * unless the session's end was already reported.
   *
   * The bot publishes its broadcast through `publishOrigin` and
   * consumes the peer's broadcast through a subscribe origin. In
   * serve mode these are the same origin — the
   * shared origin is what routes broadcasts between accepted
   * sessions. In client mode they must be distinct: with a single
   * shared origin, the relay's announcement of the peer broadcast
   * lands in the consume origin — which is also the publish origin —
   * so the client re-announces the peer's path as its own and the
   * relay routes our subscription back to us, where no producer
   * exists, killing it with `Mux('... cancelled')`.
   */
  protected async _run(): Promise<void> {
    try {
      if (this._params.serve) {
        await this._runServe();
      } else {
        await this._runClient();
      }
    } finally {
      this._audioOut = null;
      this._certFingerprints = [];
      if (this._sessionUp || !this._sessionReported) {
        this._sessionUp = false;
        await this._callbacks.onDisconnected();
      }
    }
  }

  /** Fire `onConnected` for a session (or the serve bind) that is now up. */
  protected async _reportSessionUp(): Promise<void> {
    if (!this._sessionUp) {
      this._sessionUp = true;
      this._sessionReported = true;
      await this._callbacks.onConnected();
    }
  }

  /** Fire `onDisconnected` for an established session that has ended. */
  protected async _reportSessionDown(): Promise<void> {
    if (this._sessionUp) {
      this._sessionUp = false;
      await this._callbacks.onDisconnected();
    }
  }

  protected _logPublished(): void {
    logger.debug(
      `MOQ: published broadcast ${_repr(this._broadcastPath)} ` +
        `(transcript: ${_repr(this._params.transcriptTrack)}, ` +
        `audio: ${_repr(this._params.audioOutTrack)})`,
    );
  }

  /** Bind the serve socket, accept sessions, and forward the peer's tracks. */
  protected async _runServe(): Promise<void> {
    const taskManager = this._taskManager;
    if (taskManager === null) {
      throw new Error(
        "MOQTransportClient.setup() must run before _run(); " +
          "input/output processors forward setup on the pipeline's first frame.",
      );
    }
    logger.debug(`MOQ: serving ${this._bind} as ${this._broadcastPath}`);
    try {
      await _withContext(
        this._makeTransport(
          this._publishOrigin,
          this._subscribeOrigin,
        ) as MoqAsyncContext<MoqServer>,
        async (server) => {
          this._certFingerprints = server.certFingerprints();
          logger.debug(
            `MOQ: bound on ${server.localAddr} (cert sha256: [${this._certFingerprints.map(_repr).join(", ")}])`,
          );
          this._logPublished();
          await this._reportSessionUp();

          // Drive the accept loop in the background. serve() holds
          // each session task until the session closes, so memory
          // doesn't grow with past connections.
          const serveTask = taskManager.createTask(
            () => abortable(server.serve()),
            `${this}::moq_serve`,
          );
          try {
            // Drive the subscribe side. The output side keeps
            // writing frames into this._audioOut /
            // this._transcriptOut from whichever task is running
            // the pipeline.
            await this._consumePeer(this._subscribeOrigin);
          } finally {
            await taskManager.cancelTask(serveTask);
          }
        },
      );
    } catch (e) {
      rethrowIfCancelled(e);
      if (_isNormalClose(this._moq, e)) {
        // The peer closed its session (or the bot did, via
        // disconnect()). Not an error: code=0 is a clean close,
        // expected at end-of-call.
        logger.debug(`MOQ transport closed: ${_text(e)}`);
      } else {
        await this._fail(e);
      }
    } finally {
      await this._reportPeerGone();
    }
  }

  /**
   * Dial the relay and keep a session up until the peer is gone.
   *
   * A session that drops is redialed with backoff for as long as the
   * peer may be missing (`connectionTimeout`, see
   * `_peerWaitRemaining`). So is a session a subscribe stream
   * errored beneath: the relay is reachable either way, but only a
   * fresh session can serve the peer's tracks again. A dial the relay
   * refuses on authentication grounds ends the loop at once, since the
   * same token would be refused again. When the loop gives up on a
   * peer it had seen, that peer is reported disconnected first, so a
   * bot's usual `on_client_disconnected` handling ends the call.
   */
  protected async _runClient(): Promise<void> {
    while (true) {
      let error: unknown = null;
      let peerLeft: boolean;
      try {
        peerLeft = await this._runClientSession();
      } catch (e) {
        rethrowIfCancelled(e);
        if (e instanceof _ConsumerFailure) {
          const cause = e.cause;
          if (!this._moq.isMoqError(cause)) {
            await this._reportPeerGone();
            await this._fail(cause instanceof Error ? cause : e);
            return;
          }
          // A subscribe stream failing beneath a live session is the
          // peer's path through the relay, not the session: a peer that
          // dropped uncleanly leaves a group range the relay cannot
          // serve, so the subscription a redial resumes at is errored
          // (moq-ffi renders it `Error.Audio("moq: internal error")`)
          // until a fresh session starts. Drop this one for a new one,
          // as the served-nothing watchdog does.
          error = cause;
          peerLeft = false;
          logger.warning(
            `MOQ: peer tracks errored on a live session (${_text(cause)}); ` +
              "dropping it for a fresh one",
          );
        } else {
          error = e;
          peerLeft = false;
        }
      }

      if (peerLeft) {
        await this._reportPeerGone();
        return;
      }

      if (error === null) {
        error = this._sessionCloseError;
      }
      if (error !== null && _isUnauthorized(this._moq, error)) {
        await this._reportPeerGone();
        await this._fail(error, { category: this._authCategory(error) });
        return;
      }

      const remaining = this._peerWaitRemaining();
      if (remaining <= 0) {
        await this._reportPeerGone();
        const gaveUp = new ConnectionError(
          "relay session not re-established within " +
            `${this._params.connectionTimeout.toFixed(0)}s`,
          { cause: error },
        );
        await this._fail(gaveUp, { category: ErrorCategory.CONNECTIVITY, permanent: true });
        return;
      }

      this._redialAttempt += 1;
      const delay = Math.min(
        _tuning._RECONNECT_BACKOFF_INITIAL_S * 2 ** (this._redialAttempt - 1),
        _tuning._RECONNECT_BACKOFF_MAX_S,
        remaining,
      );
      // The count opens at detection, not at the loss itself: a
      // relay that vanished without closing is noticed by the
      // traffic-stall watchdog (see _sessionStalled), so this line
      // can trail the outage by up to _SESSION_STALL_S.
      logger.warning(
        `MOQ: session lost (${error !== null ? _text(error) : "closed"}); redialing in ${delay.toFixed(1)}s ` +
          `(attempt ${this._redialAttempt}; ` +
          `will keep redialing for up to ${remaining.toFixed(0)}s)`,
      );
      await this._reportSessionDown();
      await sleep(delay);
    }
  }

  /**
   * Run one dialed session to its end.
   *
   * @returns `true` when the peer is gone: it never appeared, it said
   *   goodbye, or its tracks ended and it did not reappear within
   *   `connectionTimeout` on this session. `false` when the session itself
   *   closed, or when the peer is announced but its tracks keep ending or
   *   serve nothing, which is what a failed relay between the peers looks
   *   like: the caller redials with a fresh publisher. Raises what the dial
   *   raised, so the caller can tell a refused dial from a dropped session,
   *   and `_ConsumerFailure` when reading the peer's tracks failed on a
   *   session that is still up.
   */
  protected async _runClientSession(): Promise<boolean> {
    const taskManager = this._taskManager;
    if (taskManager === null) {
      throw new Error(
        "MOQTransportClient.setup() must run before _run(); " +
          "input/output processors forward setup on the pipeline's first frame.",
      );
    }
    // Fresh origins per dial: announcements belong to the session that
    // delivered them, and a redial must present a new publisher (see
    // _rebuildPublishSide).
    if (this._connectedOnce) {
      await this._rebuildPublishSide();
    }
    const subscribeOrigin = this._moq.createOriginProducer();
    logger.debug(`MOQ: connecting to ${this._urlForLogs} as ${this._broadcastPath}`);
    return await _withContext(
      this._makeTransport(this._publishOrigin, subscribeOrigin) as MoqAsyncContext<MoqClient>,
      async (client) => {
        const session = client.session;
        if (session === null) {
          throw new Error("moq.Client exposes its session once connected");
        }
        if (this._connectedOnce) {
          // The outage ends when the peer is back, not here: a relay
          // that accepts the dial and closes the session at once
          // must not restart the count (see _onPeerAvailable).
          logger.info(`MOQ: session re-established with ${this._urlForLogs}; waiting for the peer`);
        } else {
          this._connectedOnce = true;
          this._logPublished();
        }
        await this._reportSessionUp();

        this._sessionCloseError = null;
        this._peerDataSeen = false;
        const closed = taskManager.createTask(
          () => this._sessionClosed(session),
          `${this}::moq_session_closed`,
        );
        const consume = taskManager.createTask(
          () => _capture(() => this._consumePeer(subscribeOrigin)),
          `${this}::moq_consume`,
        );
        const stalled = taskManager.createTask(
          () => this._sessionStalled(session),
          `${this}::moq_session_stalled`,
        );
        try {
          const [done] = await wait([closed, consume, stalled], { returnWhen: FIRST_COMPLETED });
          if (done.has(consume) && !done.has(closed) && !done.has(stalled)) {
            await wait([closed], { timeout: _tuning._SESSION_CLOSE_GRACE_S });
          }
          if (closed.done()) {
            return false;
          }
          if (stalled.done()) {
            logger.warning(
              `MOQ: no inbound traffic for ${_tuning._SESSION_STALL_S.toFixed(0)}s; ` +
                "treating the session as dead",
            );
            return false;
          }
          // The session is up, and the consume loop has decided or failed.
          const [peerGone, failure] = consume.result() as [boolean | null, unknown];
          if (failure !== null) {
            throw new _ConsumerFailure(_text(failure), { cause: failure });
          }
          if (peerGone) {
            return true;
          }
          logger.warning("MOQ: dropping the session for a fresh one");
          return false;
        } finally {
          for (const task of [closed, consume, stalled]) {
            if (!task.done()) {
              await taskManager.cancelTask(task);
            }
          }
        }
      },
    );
  }

  /** Return when the session is closed by either side, however it closed. */
  protected async _sessionClosed(session: MoqSession): Promise<void> {
    try {
      await abortable(session.closed());
    } catch (e) {
      rethrowIfCancelled(e);
      this._sessionCloseError = e;
      logger.debug(`MOQ: session closed: ${_text(e)}`);
    }
  }

  /**
   * Return when the session's inbound byte counter stops moving.
   *
   * A healthy session receives keepalive/ACK traffic every few
   * seconds even when nothing is being published, so a counter frozen
   * for `_SESSION_STALL_S` means the network path is dead. QUIC
   * itself only notices such a loss at its idle timeout (~30 s in
   * moq-native, not tunable through moq-ffi); returning early is what
   * starts the redial at the stall threshold instead. Never returns when the
   * backend reports no counters (the WebSocket fallback), leaving
   * `session.closed()` as the only signal.
   */
  protected async _sessionStalled(session: MoqSession): Promise<void> {
    let stats: (() => MoqSessionStats) | null =
      typeof session.stats === "function" ? session.stats.bind(session) : null;
    let last: number | bigint | null = null;
    let lastChanged = monotonic();
    while (true) {
      let received: number | bigint | null = null;
      if (stats !== null) {
        try {
          received = stats().bytesReceived;
        } catch (e) {
          rethrowIfCancelled(e);
          logger.debug(`MOQ: session.stats() raised: ${_text(e)}`);
          stats = null;
        }
      }
      if (received === null) {
        stats = null;
        await sleep(3600);
        continue;
      }
      if (received !== last) {
        last = received;
        lastChanged = monotonic();
      } else if (monotonic() - lastChanged >= _tuning._SESSION_STALL_S) {
        return;
      }
      await sleep(_tuning._SESSION_STALL_POLL_S);
    }
  }

  /**
   * Return the seconds left of `connectionTimeout` for a missing peer.
   *
   * The count starts the first time this is asked while the peer is
   * missing and runs until `_peerIsBack`, across redials and
   * subscriptions, so none of them gets a fresh allowance.
   */
  protected _peerWaitRemaining(): number {
    const now = monotonic();
    if (this._peerMissingSince === null) {
      this._peerMissingSince = now;
    }
    return this._params.connectionTimeout - (now - this._peerMissingSince);
  }

  /** Stop the `connectionTimeout` count: the peer is with us. */
  protected _peerIsBack(): void {
    this._peerMissingSince = null;
    this._redialAttempt = 0;
  }

  /**
   * Record that the peer's broadcast is announced on the current session.
   *
   * The first time, the peer has joined, which is all a join takes: a
   * client may hold its first message until it is ready to hear the
   * bot. After that an announcement alone never ends an outage: a
   * relay keeps announcing a path whose route died, and a relay that
   * accepts a dial and closes the session at once would otherwise
   * restart the count on every attempt. An outage ends when the
   * peer's data flows again (see `_onPeerData`).
   */
  protected async _onPeerAvailable(): Promise<void> {
    this._peerGoodbye = false;
    if (!this._peerConnected) {
      this._peerConnected = true;
      this._peerIsBack();
      await this._callbacks.onClientConnected();
    }
  }

  /**
   * Record the first record or audio frame after a subscription to the peer.
   *
   * Data is the sign of life: it ends an outage in progress.
   */
  protected async _onPeerData(): Promise<void> {
    if (this._peerDataSeen) {
      return;
    }
    this._peerDataSeen = true;
    if (this._peerDataEvent !== null) {
      this._peerDataEvent.set();
    }
    if (this._peerMissingSince !== null) {
      logger.info("MOQ: peer data flowing again; outage over");
    }
    this._peerIsBack();
  }

  /** Fire `onClientDisconnected` once for a peer that had been seen. */
  protected async _reportPeerGone(): Promise<void> {
    if (!this._peerConnected) {
      return;
    }
    this._peerConnected = false;
    await this._callbacks.onClientDisconnected();
  }

  /**
   * Report a transport failure through `onError`.
   *
   * @param exc The failure.
   * @param options.category Why it failed, when known. A permanent category
   *   (a refused credential, say) marks the transport unusable on its own.
   * @param options.permanent Mark the transport unusable regardless of
   *   category, for a failure that will not clear by itself.
   */
  protected async _fail(
    exc: unknown,
    options: { category?: ErrorCategory | null; permanent?: boolean } = {},
  ): Promise<void> {
    const category = options.category ?? null;
    const permanent = options.permanent ?? false;
    if (category === null && !permanent) {
      logger.error(`MOQ transport error: ${_text(exc)}`, exc);
    } else {
      logger.error(`MOQ transport error: ${_text(exc)}`);
    }
    await this._callbacks.onError(_text(exc), exc, category, permanent);
  }

  /** Map a refused token (see `_isUnauthorized`) to its error category. */
  protected _authCategory(exc: unknown): ErrorCategory {
    if (this._moq.isForbidden(exc)) {
      return ErrorCategory.AUTHORIZATION;
    }
    return ErrorCategory.AUTHENTICATION;
  }

  /**
   * Return the async-context-manager that owns the MOQ session.
   *
   * Client mode dials the relay; serve mode binds a local socket and
   * accepts incoming sessions. See `_run` for why the origins
   * are shared in serve mode but distinct in client mode.
   */
  protected _makeTransport(
    publishOrigin: MoqOriginProducer,
    subscribeOrigin: MoqOriginProducer,
  ): MoqAsyncContext<MoqServer> | MoqAsyncContext<MoqClient> {
    if (this._params.serve) {
      // Serve mode always resolves a concrete listen address (the
      // constructor defaults it); only client mode leaves it null.
      if (this._bind === null) {
        throw new Error("serve mode requires a bind address");
      }
      const options: MoqServerOptions = { publish: publishOrigin, subscribe: subscribeOrigin };
      if (this._params.serveTlsCert && this._params.serveTlsKey) {
        options.tlsCert = [this._params.serveTlsCert];
        options.tlsKey = [this._params.serveTlsKey];
      } else {
        options.tlsGenerate = [this._params.serveTlsHost];
      }
      return this._moq.createServer(this._bind, options);
    }

    // `bind` is optional here: unset dials from an ephemeral source
    // port; set pins a specific local address/port.
    const options: MoqClientOptions = {
      tlsVerify: this._params.verifySsl,
      bind: this._bind,
      // This transport owns retry: `_runClient` redials with
      // backoff, a stall watchdog, and a fresh publisher per dial.
      // The library's own reconnect wraps a refused session's close
      // in a retry-timeout error, hiding the code
      // `_isUnauthorized` reads.
      reconnect: false,
      publish: publishOrigin,
      subscribe: subscribeOrigin,
    };
    if (this._params.clientTlsCert && this._params.clientTlsKey) {
      options.tlsCert = this._params.clientTlsCert;
      options.tlsKey = this._params.clientTlsKey;
    }
    if (this._params.clientTlsRoots && this._params.clientTlsRoots.length > 0) {
      options.tlsRoots = this._params.clientTlsRoots;
    }
    if (this._params.clientTlsFingerprints && this._params.clientTlsFingerprints.length > 0) {
      options.tlsFingerprints = this._params.clientTlsFingerprints;
    }
    return this._moq.createClient(this._url, options);
  }

  /**
   * Wait for the peer broadcast and forward its audio and transcript tracks.
   *
   * @returns `true` when the peer is gone from this session's point of
   *   view: it never appeared within `connectionTimeout`, it said goodbye,
   *   or its tracks ended and it did not reappear in time. `false` when this
   *   session should be dropped for a fresh one: the peer is announced but
   *   its tracks ended twice, or served nothing. Whether a gone peer is gone
   *   for good is the caller's call (see `_reportPeerGone`).
   *
   * In client mode the peer's tracks ending without its session-ending
   * marker gets one more subscription on the same session. A peer that
   * merely redialed re-announces within a moment and the second
   * subscription carries on, which keeps two peers from redialing each
   * other in a loop.
   *
   * Cancellation flows through the moq consumers themselves: every
   * consumer we open is tracked in `_activeConsumers` so
   * `disconnect()` can call `.cancel()` on it, which makes the
   * relevant `await` return `null` cleanly. No bespoke race-with-
   * an-event pattern needed.
   */
  protected async _consumePeer(origin: MoqOriginProducer): Promise<boolean> {
    const consumer = origin.consume();
    let retried = false;
    while (true) {
      logger.debug(`MOQ: waiting for peer broadcast ${_repr(this._peerBroadcastPath)}`);
      const announced = this._track(consumer.announcedBroadcast(this._peerBroadcastPath));
      let peerBroadcast: MoqBroadcastConsumer;
      try {
        peerBroadcast = await waitFor(
          () => abortable(announced.available()),
          Math.max(this._peerWaitRemaining(), 0),
        );
      } catch (e) {
        if (e instanceof TimeoutError) {
          logger.warning(
            `MOQ: peer broadcast ${_repr(this._peerBroadcastPath)} did not appear ` +
              `within ${_pyFloat(this._params.connectionTimeout)}s`,
          );
          return true;
        }
        if (e instanceof CancelledError || e instanceof StopAsyncIteration) {
          return true;
        }
        throw e;
      }

      logger.debug(`MOQ: peer broadcast ${_repr(this._peerBroadcastPath)} available`);
      // The subscription a peer joins on gets no silence watchdog: a
      // client may hold its first message until it is ready to hear
      // the bot. Every later subscription is checked.
      const watchdog = !this._params.serve && this._peerConnected;
      await this._onPeerAvailable();
      const delivered = await this._forwardPeer(peerBroadcast, watchdog);
      if (this._params.serve || this._peerGoodbye) {
        return true;
      }
      if (watchdog && !delivered) {
        logger.warning(
          `MOQ: peer broadcast ${_repr(this._peerBroadcastPath)} is announced but ` +
            `served nothing within ${_tuning._PEER_DATA_GRACE_S.toFixed(0)}s`,
        );
        return false;
      }
      if (retried) {
        return false;
      }
      retried = true;
      logger.warning(
        "MOQ: peer tracks ended without a session-ending marker; " +
          "subscribing again on this session",
      );
    }
  }

  /**
   * Pump the peer's tracks until they end; true when anything arrived.
   *
   * With `watchdog` a subscription that delivers nothing within
   * `_PEER_DATA_GRACE_S` is cancelled, since a relay keeps announcing
   * a path whose route died and serves nothing on it.
   */
  protected async _forwardPeer(
    peerBroadcast: MoqBroadcastConsumer,
    watchdog: boolean,
  ): Promise<boolean> {
    const taskManager = this._taskManager;
    if (taskManager === null) {
      throw new Error("MOQTransportClient.setup() must run before _run()");
    }
    this._peerDataSeen = false;
    const dataEvent = new Event();
    this._peerDataEvent = dataEvent;
    const pumps = taskManager.createTask(
      () => _capture(() => this._forwardPeerTracks(peerBroadcast)),
      `${this}::moq_peer_tracks`,
    );
    let waiter: Task<unknown> | null = null;
    let failure: unknown;
    try {
      if (watchdog) {
        waiter = taskManager.createTask(() => dataEvent.wait(), `${this}::moq_peer_data`);
        await wait([pumps, waiter], {
          timeout: _tuning._PEER_DATA_GRACE_S,
          returnWhen: FIRST_COMPLETED,
        });
        if (!pumps.done() && !this._peerDataSeen) {
          this._cancelConsumers();
        }
      }
      [, failure] = (await pumps) as [unknown, unknown];
    } catch (e) {
      if (e instanceof CancelledError && !pumps.done()) {
        await taskManager.cancelTask(pumps);
      }
      throw e;
    } finally {
      if (waiter !== null && !waiter.done()) {
        await taskManager.cancelTask(waiter);
      }
      this._peerDataEvent = null;
    }
    if (failure !== null) {
      throw failure;
    }
    return this._peerDataSeen;
  }

  /**
   * Run the peer audio pump and the peer transcript (RTVI) pump side by side.
   *
   * Both catch CancelledError internally; on disconnect,
   * `consumer.cancel()` on their moq consumers makes each loop exit
   * cleanly. Settled gathering so that if one raises, the
   * other is still waited for instead of being left running as an
   * orphaned task; the first real exception is then re-raised so
   * callers see the same failure they would have without it.
   */
  protected async _forwardPeerTracks(peerBroadcast: MoqBroadcastConsumer): Promise<void> {
    const results = await gatherSettled(
      () => this._forwardPeerAudio(peerBroadcast),
      () => this._forwardPeerTranscript(peerBroadcast),
    );
    for (const result of results) {
      if (result instanceof Error && !(result instanceof CancelledError)) {
        throw result;
      }
    }
  }

  /** Cancel every tracked moq consumer so its pending `await` returns. */
  protected _cancelConsumers(): void {
    for (const c of this._activeConsumers) {
      try {
        c.cancel();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`MOQ: consumer.cancel() raised: ${_text(e)}`);
      }
    }
    this._activeConsumers = [];
  }

  /** Read the catalog, subscribe to the first audio track, pump PCM. */
  protected async _forwardPeerAudio(peerBroadcast: MoqBroadcastConsumer): Promise<void> {
    if (!this._params.audioInEnabled) {
      return;
    }

    // @moq/publish.Broadcast publishes an initial catalog before the
    // mic permission resolves, so the first frame typically has no
    // audio. Wait for an update that does — the catalog subscription
    // is an async iterator that emits each refresh — capped so we
    // don't hang forever if the peer never adds audio at all. The
    // subscribe itself is inside the guard: a relay still announcing a
    // path whose route died refuses the subscription as the peer's
    // tracks ending, not as a transport failure.
    let catalog = null as MoqCatalog | null;
    try {
      const catalogSub = this._track(await abortable(peerBroadcast.subscribeCatalog()));
      await timeout(this._params.connectionTimeout, async () => {
        for await (const nextCatalog of _iterate(catalogSub)) {
          if (_isNonEmpty(nextCatalog.audio)) {
            catalog = nextCatalog;
            break;
          }
          logger.debug(
            "MOQ: peer catalog has no audio yet " +
              `(video=[${Object.keys(nextCatalog.video).map(_repr).join(", ")}]); waiting for refresh`,
          );
        }
      });
    } catch (e) {
      if (e instanceof CancelledError || e instanceof StopAsyncIteration) {
        return;
      }
      if (this._moq.isMoqError(e)) {
        if (!_isPeerGone(this._moq, e)) {
          throw e;
        }
        logger.debug(`MOQ: peer catalog subscription ended: ${_text(e)}`);
        return;
      }
      if (e instanceof TimeoutError) {
        logger.warning(
          "MOQ: peer broadcast never advertised audio within " +
            `${_pyFloat(this._params.connectionTimeout)}s`,
        );
        return;
      }
      throw e;
    }

    if (catalog === null || !_isNonEmpty(catalog.audio)) {
      logger.warning("MOQ: peer closed before publishing audio in catalog");
      return;
    }

    const [trackName, audio] = Object.entries(catalog.audio)[0] as [string, MoqAudioRendition];
    if (audio.codec !== "opus") {
      logger.warning(
        `MOQ: peer audio codec ${_repr(audio.codec)} != opus; subscribe may fail. Skipping.`,
      );
      return;
    }

    const targetRate = this._params.audioInSampleRate as number;
    // The moq-rs Opus decoder (as of 0.2.17) won't remap channels.
    // `@moq/publish`'s browser-side encoder tends to publish stereo
    // even when the source MediaStreamTrack reports mono, because
    // `MediaStreamAudioSourceNode.channelCount` defaults to 2 and
    // the encoder falls back to that when `track.getSettings()`
    // omits `channelCount` (common on macOS). We decode at the
    // source channel count and downmix below.
    const sourceChannels = audio.channelCount;
    logger.debug(
      `MOQ: subscribing to peer audio ${_repr(trackName)} ` +
        `(source rate=${audio.sampleRate}Hz, channels=${sourceChannels}, ` +
        `output rate=${targetRate}Hz, ` +
        `max_latency_ms=${this._params.audioInMaxLatencyMs})`,
    );
    await this._callbacks.onTrackSubscribed(
      new MOQTrack({
        broadcastPath: this._peerBroadcastPath,
        name: trackName,
        trackType: MOQTrackType.AUDIO,
      }),
    );

    try {
      const consumer = this._track(
        await abortable(
          peerBroadcast.decodeAudio(trackName, audio, {
            format: "S16",
            sampleRate: targetRate,
            channels: sourceChannels,
            maxAgeUs: this._params.audioInMaxLatencyMs * 1000,
          }),
        ),
      );
      for await (const frame of _iterate(consumer)) {
        if (frame.data && frame.data.length > 0) {
          await this._onPeerData();
          let pcm = frame.data;
          if (sourceChannels > 1) {
            pcm = _downmixS16ToMono(pcm, sourceChannels);
          }
          await this._callbacks.onAudioReceived(pcm, targetRate);
        }
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        // pass
      } else if (this._moq.isMoqError(e)) {
        if (!_isPeerGone(this._moq, e)) {
          throw e;
        }
        logger.debug(`MOQ: peer audio subscription ended: ${_text(e)}`);
      } else {
        throw e;
      }
    }
  }

  /**
   * Subscribe to the peer's transcript stream and forward RTVI messages inbound.
   *
   * Symmetric with the bot's own `transcript` stream (see
   * `publishTranscript`): the client appends each RTVI message
   * as a record on the JSON stream; the `subscribe_json_stream`
   * consumer yields them, already parsed, in order — every message,
   * losslessly. Delivered via `MOQCallbacks.onMessageReceived`,
   * which `MOQTransport` wires to push an
   * `InputTransportMessageFrame` into the pipeline, handled by
   * `RTVIProcessor` the same way as any other transport. This
   * is what lets `client-ready` (for protocol version negotiation),
   * typed text input, function-call results, and any other
   * client→server RTVI traffic reach the bot over MoQ.
   */
  protected async _forwardPeerTranscript(peerBroadcast: MoqBroadcastConsumer): Promise<void> {
    const trackName = this._params.transcriptTrack;
    logger.debug(`MOQ: subscribing to peer transcript ${_repr(trackName)}`);
    let dropped = 0;
    try {
      const consumer = this._track(
        await abortable(peerBroadcast.subscribeJsonStream(trackName, { compression: true })),
      );
      for await (const record of _iterate(consumer)) {
        if (typeof record !== "object" || record === null || Array.isArray(record)) {
          logger.warning(
            `MOQ: expected RTVI object on transcript stream, got ${_pyTypeName(record)}`,
          );
          continue;
        }
        await this._onPeerData();
        const message = this._acceptPeerRecord(record as Record<string, unknown>);
        if (message === null) {
          dropped += 1;
          continue;
        }
        if (message.label === "moq-transport") {
          // Intra-transport signals never reach the pipeline. The
          // peer's session-ending marker says its tracks are about
          // to end because it is leaving.
          if (message.type === "session-ending") {
            this._peerGoodbye = true;
          }
          continue;
        }
        await this._callbacks.onMessageReceived(message);
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        // pass
      } else if (this._moq.isMoqError(e)) {
        if (!_isPeerGone(this._moq, e)) {
          throw e;
        }
        logger.debug(`MOQ: peer transcript subscription ended: ${_text(e)}`);
      } else {
        throw e;
      }
    } finally {
      if (dropped) {
        logger.debug(`MOQ: dropped ${dropped} replayed transcript record(s) from the peer`);
      }
    }
  }

  /**
   * Return the RTVI message in a peer transcript record, or `null` for a replay.
   *
   * Records carry `seq` and `epoch` (see `TRANSCRIPT_SEQ_FIELD`). A
   * record at or below the last `seq` seen for the current `epoch`
   * has already been delivered. A different `epoch` is a new peer
   * instance whose count starts over. A record without `seq` comes
   * from a peer that predates the fields and is delivered as is.
   *
   * @param record The parsed record from the peer's transcript stream.
   * @returns The message with the transport fields removed, or `null`.
   */
  protected _acceptPeerRecord(record: Record<string, unknown>): Record<string, unknown> | null {
    const seq = record[TRANSCRIPT_SEQ_FIELD];
    if (typeof seq !== "number" || !Number.isInteger(seq)) {
      return record;
    }
    const epoch = record[TRANSCRIPT_EPOCH_FIELD] ?? null;
    if (epoch !== this._peerEpoch) {
      this._peerEpoch = epoch;
      this._peerLastSeq = -1;
    }
    if (seq <= this._peerLastSeq) {
      return null;
    }
    this._peerLastSeq = seq;
    const message: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (k !== TRANSCRIPT_SEQ_FIELD && k !== TRANSCRIPT_EPOCH_FIELD) {
        message[k] = v;
      }
    }
    return message;
  }

  /**
   * Remember a consumer so `disconnect()` can cancel it.
   *
   * Each moq consumer (announced-broadcast, catalog, track, audio,
   * media) exposes a synchronous `.cancel()` that terminates any
   * in-flight `await`. Tracking them lets us tear down a session
   * without racing on an external cancel event.
   */
  protected _track<T extends MoqConsumer>(consumer: T): T {
    this._activeConsumers.push(consumer);
    return consumer;
  }

  /**
   * Publish the intra-transport `session-ending` marker, exactly once.
   *
   * The marker tells the browser-side MoQ transport the call is over:
   * stop reconnecting, drain the jitter buffer, close the audio
   * decoder cleanly — without that heads-up, WebTransport just
   * vanishes underneath Chrome's WebCodecs decoder and can crash the
   * renderer ("Aw snap"). It is published the moment the first holder
   * releases the session (see `_release`), before any audio
   * drain: everything between that release and full teardown — the
   * paced drain alone can run to `audioOutMaxBufferMs` — is
   * invisible to the browser, which otherwise sits on a call that is
   * already over with no way to tell.
   */
  protected _publishSessionEnding(): void {
    if (this._sessionEndingSentAt !== null) {
      return;
    }
    this._sessionEndingSentAt = monotonic();
    try {
      this.publishTranscript({ label: "moq-transport", type: "session-ending" });
    } catch (e) {
      rethrowIfCancelled(e);
      logger.debug(`MOQ: could not send session-ending notification: ${_text(e)}`);
    }
  }

  /**
   * Disconnect from the MOQ relay.
   *
   * Tears the session down: finishes the published tracks, cancels
   * the open consumers and the connection task. The `session-ending`
   * notification itself is published by the first holder release (see
   * `_publishSessionEnding`); here we only wait out whatever
   * is left of its settle window so the record reaches the wire
   * before the connection task is cancelled.
   */
  async disconnect(): Promise<void> {
    this._publishSessionEnding();
    const settle =
      _tuning._SESSION_ENDING_SETTLE_S - (monotonic() - (this._sessionEndingSentAt ?? 0));
    if (settle > 0) {
      await sleep(settle);
    }

    // Cancel any open consumers so their async iterations terminate.
    this._cancelConsumers();

    // Finish what we published before dropping it. `finish()` on the
    // audio track flushes samples still inside the encoder, and
    // finishing the broadcast unannounces it — a dropped producer is
    // instead lingered by the origin, so the relay keeps advertising a
    // dead bot to anyone browsing the namespace until it expires.
    // Tracks first, then the broadcast that carries them.
    const producers: [
      MoqAudioProducer | MoqJsonStreamProducer | MoqBroadcastProducer | null,
      string,
    ][] = [
      [this._audioOut, "audio track"],
      [this._transcriptOut, "transcript stream"],
      [this._publishBroadcast, "broadcast"],
    ];
    for (const [producer, what] of producers) {
      if (producer === null) {
        continue;
      }
      try {
        producer.finish();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.debug(`MOQ: finishing the ${what} raised: ${_text(e)}`);
      }
    }
    this._audioOut = null;

    if (this._connectionTask !== null && this._taskManager !== null) {
      await this._taskManager.cancelTask(this._connectionTask);
      this._connectionTask = null;
    }
  }

  /**
   * Unconditionally tear down the underlying MOQ connection.
   *
   * Called as a last-resort safety net from
   * `MOQInputTransport.cleanup`/`MOQOutputTransport.cleanup`
   * (the FrameProcessor lifecycle hook, always invoked regardless of
   * whether `stop()`/`cancel()` already released the session), so
   * we guard against repeating the work. Prefer `stop`/
   * `cancel` to end the session during normal shutdown — those
   * wait for every holder to release before tearing anything down.
   */
  async cleanup(): Promise<void> {
    if (this._cleanedUp) {
      return;
    }
    this._cleanedUp = true;
    await this.disconnect();
  }

  /**
   * Release one holder's claim on the session, draining first if asked.
   *
   * The session-ending marker is published on the FIRST release,
   * before any drain (see `_publishSessionEnding`) so the
   * browser learns the call is over while the final audio is still
   * playing out, not after. The session itself is only actually
   * disconnected once every holder (input and output) has released
   * it — see `_holders`.
   */
  protected async _release(options: { drain: boolean }): Promise<void> {
    this._publishSessionEnding();
    if (options.drain) {
      await this.waitForAudioDrain();
    }
    this._holders -= 1;
    if (this._holders > 0) {
      return;
    }
    await this.cleanup();
  }

  /**
   * Release this holder's claim on the session, draining buffered audio first.
   *
   * Called by both `MOQInputTransport.stop` and
   * `MOQOutputTransport.stop`. Safe regardless of which one
   * runs first: the session only actually disconnects once both
   * have released their claim, and by the time the last one does,
   * every audio frame written by the output side has already been
   * drained. Draining twice (once per caller) is harmless — the
   * second call just observes the clock has already caught up. The
   * session-ending marker goes out with the FIRST release, before
   * either drain — it no longer waits for the audio to finish.
   */
  async stop(): Promise<void> {
    await this._release({ drain: true });
  }

  /**
   * Release this holder's claim on the session immediately, without draining.
   *
   * Called by both `MOQInputTransport.cancel` and
   * `MOQOutputTransport.cancel`: cancellation is a hard stop,
   * so there's nothing to drain, and the session disconnects as soon
   * as both have released their claim.
   */
  async cancel(): Promise<void> {
    await this._release({ drain: false });
  }
}

/** MOQ input transport: subscribes to the peer's audio track. */
export class MOQInputTransport extends BaseInputTransport {
  protected _client: MOQTransportClient;
  declare protected _params: MOQParams;

  /**
   * Initialize the MOQ input transport.
   *
   * @param client MOQTransportClient instance managing the MoQ session.
   * @param params MOQ transport configuration parameters.
   * @param options Additional arguments passed to the parent class.
   */
  constructor(client: MOQTransportClient, params: MOQParams, options: FrameProcessorOptions = {}) {
    super(params, options);
    this._client = client;
    this._params = params;
  }

  /**
   * Forward setup to the shared MOQTransportClient so it can create tasks.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);

    await this._client.setup(setup);
    this._client.connect();
  }

  /** Cleanup resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Auto-connect to the MOQ relay when the pipeline starts.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);

    await this.setTransportReady(frame);
  }

  /**
   * Stop the MOQ input transport.
   *
   * Releases this transport's claim on the shared session (see
   * `MOQTransportClient.stop`). `EndFrame` reaches this
   * (upstream) input transport before it reaches
   * `MOQOutputTransport` downstream, so this call alone
   * doesn't end the session — the client waits for the output
   * transport to release its own claim (after draining its buffered
   * audio) before actually disconnecting.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the MOQ input transport.
   *
   * Releases this transport's claim on the shared session. Unlike
   * `stop()`, cancellation is immediate — there's no audio to
   * drain.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._client.cancel();
  }

  /**
   * Push a received audio frame downstream.
   *
   * @param audio Raw mono 16-bit PCM audio bytes.
   * @param sampleRate Sample rate of `audio`, in Hz.
   */
  async pushReceivedAudio(audio: Uint8Array, sampleRate: number): Promise<void> {
    // The MoQ session comes up during setup(), so a fast peer's audio can
    // arrive before StartFrame has created the audio queue
    // (_createAudioTask). Drop it instead of crashing the session task
    // with an error.
    if (this._audioTask === null) {
      return;
    }
    await this.pushAudioFrame(new InputAudioRawFrame({ audio, sampleRate, numChannels: 1 }));
  }

  /**
   * Push a received RTVI message to `RTVIProcessor` upstream.
   *
   * Called by `MOQTransport` for every record delivered on the
   * peer's transcript stream. `RTVIProcessor` sits upstream of this
   * input transport (it's prepended by `PipelineWorker` when
   * `enableRtvi=true`), so pushing upstream is the direct route.
   *
   * @param message The parsed RTVI message.
   */
  async pushReceivedMessage(message: Record<string, unknown>): Promise<void> {
    await this.pushFrame(new InputTransportMessageFrame({ message }), FrameDirection.UPSTREAM);
  }
}

/** MOQ output transport: writes audio + transcript frames to MOQ tracks. */
export class MOQOutputTransport extends BaseOutputTransport {
  protected _client: MOQTransportClient;
  declare protected _params: MOQParams;

  /**
   * Initialize the MOQ output transport.
   *
   * @param client MOQTransportClient instance managing the MoQ session.
   * @param params MOQ transport configuration parameters.
   * @param options Additional arguments passed to the parent class.
   */
  constructor(client: MOQTransportClient, params: MOQParams, options: FrameProcessorOptions = {}) {
    super(params, options);
    this._client = client;
    this._params = params;
  }

  /**
   * Forward setup to the shared MOQTransportClient so it can create tasks.
   *
   * @param setup Configuration object containing setup parameters.
   */
  override async setup(setup: FrameProcessorSetup): Promise<void> {
    await super.setup(setup);
    await this._client.setup(setup);
    // Open the publishAudio track before connecting: the broadcast is
    // already on the origin, so this is what guarantees it carries audio
    // before _run() attaches that origin to a session and anyone can
    // subscribe.
    this._client.openAudioTrack(this.sampleRate);
    logger.debug(`MOQ output: sample_rate=${this.sampleRate}, chunk_size=${this.audioChunkSize}`);
    this._client.connect();
  }

  /**
   * Start the MOQ output transport.
   *
   * @param frame The start frame containing initialization parameters.
   */
  override async start(frame: StartFrame): Promise<void> {
    await super.start(frame);
    await this.setTransportReady(frame);
  }

  /**
   * Stop the MOQ output transport.
   *
   * On graceful end (an `EndFrame` — pushed by `EndWorkerFrame`
   * from an `end_call` tool, for example) let the moq audio buffer
   * drain fully before releasing this transport's claim on the
   * shared session (see `MOQTransportClient.stop`). Without
   * this the bot's final TTS utterance gets clipped: base_output's
   * stop() unblocks as soon as every audio frame has been *written*
   * to moq's pacing queue, but moq buffers up to
   * `audioOutMaxBufferMs` of paced audio that still has
   * to reach the browser and drain the client jitter buffer before
   * it actually plays.
   *
   * @param frame The end frame signaling transport shutdown.
   */
  override async stop(frame: EndFrame): Promise<void> {
    await super.stop(frame);
    await this._client.stop();
  }

  /**
   * Cancel the MOQ output transport.
   *
   * Releases this transport's claim on the shared session. Unlike
   * `stop()`, cancellation is immediate — there's no audio to
   * drain.
   *
   * @param frame The cancel frame signaling immediate cancellation.
   */
  override async cancel(frame: CancelFrame): Promise<void> {
    await super.cancel(frame);
    await this._client.cancel();
  }

  /** Cleanup resources. */
  override async cleanup(): Promise<void> {
    await super.cleanup();
    await this._client.cleanup();
  }

  /**
   * Cut the cancelled utterance on interruption.
   *
   * `cutAudio` re-anchors the publishAudio pacing clock so the
   * next utterance plays immediately, and publishes an epoch
   * discontinuity so the player drops the cancelled utterance's
   * buffered write-ahead instead of playing it out. Uninterruptible
   * audio already handed to moq is re-published after the cut, so a
   * protected announcement keeps playing through the interruption.
   *
   * @param frame The frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    if (frame instanceof InterruptionFrame) {
      await this._client.cutAudio();
    }
    await super.processFrame(frame, direction);
  }

  /**
   * Publish a transport message (RTVI JSON) on the transcript stream.
   *
   * @param frame The transport message frame to send.
   */
  protected async _sendMessage(
    frame: OutputTransportMessageFrame | OutputTransportMessageUrgentFrame,
  ): Promise<void> {
    try {
      this._client.publishTranscript(frame.message as Record<string, unknown>);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.warning(`Failed to publish transport message: ${_text(e)}`);
    }
  }

  /**
   * Write audio frames to the bot's audio track and transport messages to the session.
   *
   * @param frame The frame to write.
   * @returns Whether the transport took the frame.
   */
  override async writeFrame(frame: Frame): Promise<boolean> {
    let written = false;
    if (frame instanceof OutputAudioRawFrame) {
      written = await this._writeAudioFrame(frame);
    } else if (
      frame instanceof OutputTransportMessageFrame ||
      frame instanceof OutputTransportMessageUrgentFrame
    ) {
      await this._sendMessage(frame);
      written = true;
    }
    return written;
  }

  /**
   * Write an audio frame to the bot's audio track.
   *
   * @param frame The output audio frame to write.
   * @returns True if the audio frame was written successfully, false otherwise.
   */
  protected async _writeAudioFrame(frame: OutputAudioRawFrame): Promise<boolean> {
    try {
      await this._client.publishAudio(frame.audio, { interruptible: frame.interruptible });
      return true;
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`Error writing audio frame: ${_text(e)}`);
      return false;
    }
  }
}

export interface MOQTransportOptions {
  /** Relay host address. Defaults to "localhost". */
  host?: string;
  /** Relay port number. Defaults to 4080. */
  port?: number;
  /** MOQ endpoint path on the relay. Defaults to "/moq". */
  path?: string;
  /** Optional name for the input processor. */
  inputName?: string | null;
  /** Optional name for the output processor. */
  outputName?: string | null;
  /** The `moq` binding. Defaults to the one registered with `setMoqBinding()`. */
  moq?: MoqBinding | null;
}

/**
 * MOQ transport that connects to a MOQ relay via a `moq` binding.
 *
 * @example
 * const transport = new MOQTransport(
 *   new MOQParams({ audioInEnabled: true, audioOutEnabled: true, namespace: "my-room" }),
 *   { host: "localhost", port: 4080 },
 * );
 *
 * transport.addEventHandler("on_connected", async (transport) => {
 *   console.log("Connected to MOQ relay");
 * });
 *
 * Event handlers available:
 *
 * - `on_connected` — a session with the relay is established, the
 *   first and every redialed one (or the serve bind is up)
 * - `on_disconnected` — the session ended. Client mode redials after
 *   it, so end the call from `on_client_disconnected` instead
 * - `on_client_connected` — peer broadcast announced (client joined);
 *   receives the client as `{"id": peer_id}`
 * - `on_client_disconnected` — the peer is gone: it said goodbye, or
 *   it stayed missing for `connectionTimeout`; receives the client
 *   as `{"id": peer_id}`
 * - `on_track_subscribed` — remote track subscription succeeded
 * - `on_error` — error in the underlying transport; receives the
 *   message and the exception
 *
 * A transport error also reaches the pipeline as an `ErrorFrame` from
 * the input transport. A relay that refuses the dial on authentication
 * grounds, or that cannot be re-established within
 * `connectionTimeout`, leaves the transport unable to do its job, and
 * the pipeline worker's `processorUnusablePolicy` decides whether
 * the pipeline ends.
 */
export class MOQTransport extends BaseTransport {
  protected _params: MOQParams;
  protected _client: MOQTransportClient;
  protected _input: MOQInputTransport | null = null;
  protected _output: MOQOutputTransport | null = null;

  /**
   * Initialize the MOQ transport.
   *
   * @param params MOQ configuration parameters.
   * @param options.host Relay host address.
   * @param options.port Relay port number.
   * @param options.path MOQ endpoint path on the relay.
   * @param options.inputName Optional name for the input processor.
   * @param options.outputName Optional name for the output processor.
   * @param options.moq The `moq` binding.
   */
  constructor(params: MOQParams, options: MOQTransportOptions = {}) {
    super({ inputName: options.inputName ?? null, outputName: options.outputName ?? null });

    const host = options.host ?? "localhost";
    const port = options.port ?? 4080;
    const path = options.path ?? "/moq";
    this._params = params;

    const callbacks = new MOQCallbacks({
      onConnected: () => this._onConnected(),
      onDisconnected: () => this._onDisconnected(),
      onClientConnected: () => this._onClientConnected(),
      onClientDisconnected: () => this._onClientDisconnected(),
      onTrackSubscribed: (track) => this._onTrackSubscribed(track),
      onError: (message, exception, category, permanent) =>
        this._onError(message, exception, category, permanent),
      onAudioReceived: (audio, sampleRate) => this._onAudioReceived(audio, sampleRate),
      onMessageReceived: (message) => this._onMessageReceived(message),
    });
    // Serve mode needs a concrete listen address; client mode passes
    // the optional local bind straight through (`null` = ephemeral).
    const bind = params.bind || (params.serve ? `[::]:${port}` : null);
    this._client = new MOQTransportClient({
      params,
      url: params.relayUrl || `https://${host}:${port}${path}`,
      bind,
      callbacks,
      moq: options.moq ?? null,
    });

    this._registerEventHandler("on_connected");
    this._registerEventHandler("on_disconnected");
    this._registerEventHandler("on_client_connected");
    this._registerEventHandler("on_client_disconnected");
    this._registerEventHandler("on_track_subscribed");
    this._registerEventHandler("on_error");
  }

  /** Get the input transport for receiving media. */
  input(): MOQInputTransport {
    if (!this._input) {
      this._input = new MOQInputTransport(this._client, this._params, { name: this._inputName });
    }
    return this._input;
  }

  /** Get the output transport for sending media. */
  output(): MOQOutputTransport {
    if (!this._output) {
      this._output = new MOQOutputTransport(this._client, this._params, { name: this._outputName });
    }
    return this._output;
  }

  /**
   * SHA-256 fingerprints (hex) of the serving cert (server mode only).
   *
   * Populated once the bot has bound; empty in client mode or before
   * the session bring-up has reached the listen step. Useful for
   * telling a browser client which self-signed cert to pin.
   */
  get certFingerprints(): string[] {
    return this._client.certFingerprints;
  }

  /**
   * Disconnect from the MOQ relay.
   *
   * See `MOQTransportClient.disconnect` for details.
   */
  async disconnect(): Promise<void> {
    await this._client.disconnect();
  }

  // ------------------------------------------------------------------
  // MOQTransportClient callbacks.
  // ------------------------------------------------------------------

  /** Handle a MOQ session (client or server) being established. */
  protected async _onConnected(): Promise<void> {
    await this._callEventHandler("on_connected");
  }

  /** Handle the MOQ session ending. */
  protected async _onDisconnected(): Promise<void> {
    await this._callEventHandler("on_disconnected");
  }

  /** Handle the peer's broadcast being announced. */
  protected async _onClientConnected(): Promise<void> {
    await this._callEventHandler("on_client_connected", { id: this._params.peerId });
    if (this._input) {
      await this._input.pushFrame(new ClientConnectedFrame());
    }
  }

  /** Handle the peer's broadcast going away. */
  protected async _onClientDisconnected(): Promise<void> {
    await this._callEventHandler("on_client_disconnected", { id: this._params.peerId });
  }

  /**
   * Handle a remote track subscription succeeding.
   *
   * @param track The subscribed track's identity.
   */
  protected async _onTrackSubscribed(track: MOQTrack): Promise<void> {
    await this._callEventHandler("on_track_subscribed", track);
  }

  /**
   * Handle an error from the underlying MOQ transport.
   *
   * Fires `on_error` and pushes an `ErrorFrame` from the input
   * transport (the output transport when there is no input), so the
   * pipeline sees the failure as it would from any other transport.
   *
   * @param message Human-readable description of the error.
   * @param exception The underlying exception.
   * @param category Why it failed, when known.
   * @param permanent Whether the transport can no longer do its job.
   */
  protected async _onError(
    message: string,
    exception: unknown,
    category: ErrorCategory | null = null,
    permanent = false,
  ): Promise<void> {
    await this._callEventHandler("on_error", message, exception);
    const processor = this._input ?? this._output;
    if (processor === null) {
      logger.error(`MOQ transport error with no input or output transport: ${message}`);
      return;
    }
    await processor.pushError(message, {
      exception,
      category,
      forceTreatAsPermanent: permanent,
    });
  }

  /**
   * Handle decoded PCM audio received from the peer's audio track.
   *
   * @param audio Raw mono 16-bit PCM audio bytes.
   * @param sampleRate Sample rate of `audio`, in Hz.
   */
  protected async _onAudioReceived(audio: Uint8Array, sampleRate: number): Promise<void> {
    if (this._input !== null) {
      await this._input.pushReceivedAudio(audio, sampleRate);
    }
  }

  /**
   * Handle an RTVI message received from the peer's transcript stream.
   *
   * @param message The parsed RTVI message.
   */
  protected async _onMessageReceived(message: Record<string, unknown>): Promise<void> {
    if (this._input !== null) {
      await this._input.pushReceivedMessage(message);
    }
  }
}
