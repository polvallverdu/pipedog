// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/sip/connection.py

/**
 * SIP connection implementation for Pipecat.
 *
 * This module provides `SIPConnection`, the protocol object behind `SIPTransport`. It wraps the
 * baresip binding (see `baresip.ts`) — registration, inbound and outbound calls, DTMF, hold and
 * transfer, and programmatic audio/video access — and exposes them as plain methods plus
 * `BaseObject` events, all in SIP vocabulary. The Daily-compatible dial-in/dial-out vocabulary
 * lives one layer up, in the transport.
 *
 * The sharing model, from the outside in:
 *
 * - **One SIP stack per process.** The first connection to `connect()` starts it and fixes the
 *   runtime-wide settings; the last to `disconnect()` closes it (reference-counted).
 * - **One user agent — one registration — per address-of-record.** Cached and shared: any number
 *   of connections on the same account reuse it, and the last of them to disconnect unregisters
 *   it, so a closed bot leaves no binding behind at the registrar. A registered account sends its
 *   calls through the registrar too, on the connection the registration keeps alive (see
 *   `registrar` on `SIPConnection`).
 * - **N connections per address-of-record, one call per connection.** A connection is a call
 *   slot. Each inbound INVITE is routed to the first idle connection bound to the account — the
 *   claim is synchronous, so two INVITEs can never land on one connection — and refused with 486
 *   when every connection is busy (the stack's own `maxConcurrentCalls` cap refuses even
 *   earlier). That cap defaults to 2 and is runtime-wide, so holding more than two calls at once
 *   means passing a raised `maxConcurrentCalls` on **every** connection.
 *
 * So "one registration, N concurrent conversations" is spelled: one process, one runtime, one user
 * agent for the account, and N connections — typically one per pipeline/transport.
 *
 * PORTING NOTES:
 * - DIVERGENCE: the baresip binding has no JavaScript port. `baresip.ts` holds its interface and
 *   stubs the two entry points (`Runtime.start`, `UserAgent.create`) with "not ported yet", so
 *   `connect()` throws until a backend exists. Everything else is ported.
 * - Python keyword arguments of the binding's methods are trailing options objects; dicts of
 *   SIP headers are plain objects; `tuple`s are arrays.
 * - The log bridge routes the binding's records into the logger without loguru's `bind()` fields.
 */

import { createTask, Lock, rethrowIfCancelled, shield, type Task } from "@pipedog/asyncio";
import { BaseObject, type BaseObjectOptions } from "@pipedog/core/utils/base_object";
import { type LogLevel, logger } from "@pipedog/core/utils/logger";
import { acquires, releases } from "@pipedog/core/utils/shared";
import {
  Account,
  type AudioInfo,
  AudioNotActive,
  AudioRestarted,
  BaresipError,
  type BaresipLogRecord,
  baresipLogger,
  type Call,
  type CallStats,
  CloseCause,
  Config,
  type DigitEvent,
  Event,
  Runtime,
  type StackEvent,
  UserAgent,
  type VideoFrame,
  VideoNotActive,
  VideoRestarted,
} from "./baresip.ts";
import { SIPMediaEncryption } from "./media_encryption.ts";

/** Whether two values are equal the way Python compares dicts, tuples and scalars. */
function pyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => pyEqual(v, b[i]));
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return (
      ka.length === kb.length && ka.every((k) => k in b && pyEqual((a as any)[k], (b as any)[k]))
    );
  }
  return false;
}

/**
 * Routes the binding's `baresip.*` records into the logger.
 *
 * The binding logs through its own logger, so without a bridge the native stack's warnings never
 * reach pipecat's output.
 */
export class _BaresipLogBridge {
  emit(record: BaresipLogRecord): void {
    const n = record.levelno;
    const level: LogLevel =
      n >= 50
        ? "CRITICAL"
        : n >= 40
          ? "ERROR"
          : n >= 30
            ? "WARNING"
            : n >= 20
              ? "INFO"
              : n >= 10
                ? "DEBUG"
                : "TRACE";
    logger.log(level, record.message, record.error);
  }
}

/**
 * Attach the bridge once, when the runtime first starts.
 *
 * Deliberately not at import time: an application that configures the `baresip` logger itself
 * should not have handlers added just by importing this module.
 */
export function _installBaresipLogBridge(): void {
  if (!baresipLogger.handlers.some((h: any) => h.bridge instanceof _BaresipLogBridge)) {
    const bridge = new _BaresipLogBridge();
    const handler = ((record: BaresipLogRecord) => bridge.emit(record)) as ((
      record: BaresipLogRecord,
    ) => void) & { bridge?: _BaresipLogBridge };
    handler.bridge = bridge;
    baresipLogger.addHandler(handler);
  }
}

// The binding's log-level names mapped onto the gate the bridge sits behind.
const _STDLIB_LOG_LEVELS: Record<string, number> = {
  debug: 10,
  info: 20,
  warning: 30,
  error: 40,
};

/** The close reason reported when a call's audio received nothing for `rtpTimeout` seconds. */
export const RTP_TIMEOUT_CLOSE_REASON = "rtp timeout";

// How long a closing connection waits for the registrar to confirm the unregister before giving
// up on it: a dead registrar must not hold up shutdown, and the binding expires on its own anyway.
const _UNREGISTER_TIMEOUT = 2.0;

const _JITTER_BUFFER_MODES = ["off", "fixed", "adaptive"];

/**
 * The receive jitter buffer a connection runs unless told otherwise: fixed, 40 ms. A fixed buffer
 * holds every packet for its minimum and returns to it after any disturbance, and its minimum is
 * the arrival excursion it absorbs before discarding frames — 40 ms is over ten times the jitter
 * measured on a datacentre SIP path, at 60 ms less turn latency than the stack's own 100–200 ms.
 * The stack's setting remains available as `["fixed", [100, 200]]`.
 */
export const DEFAULT_JITTER_BUFFER: [string, [number, number]] = ["fixed", [40, 60]];

/** Python's `repr` of a value, as far as the error messages here show one. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value)) {
    const items = value.map(pyRepr);
    return value.length === 1 ? `(${items[0]},)` : `(${items.join(", ")})`;
  }
  if (typeof value === "object") {
    return `{${Object.entries(value as object)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

/**
 * Validate the jitter-buffer arguments; a range given alone means a fixed buffer.
 *
 * Neither given selects `DEFAULT_JITTER_BUFFER`.
 */
export function _normalizeJitterBuffer(
  mode: string | null,
  ms: [number, number] | number[] | null,
): [string | null, [number, number] | null] {
  if (mode === null && ms === null)
    return [DEFAULT_JITTER_BUFFER[0], [...DEFAULT_JITTER_BUFFER[1]]];
  if (mode !== null && !_JITTER_BUFFER_MODES.includes(mode)) {
    throw new Error(
      `jitter_buffer_mode must be one of ${pyRepr(_JITTER_BUFFER_MODES)}, got ${pyRepr(mode)}`,
    );
  }
  if (ms === null) {
    if (mode === "fixed" || mode === "adaptive") {
      throw new Error(`jitter_buffer_mode=${pyRepr(mode)} needs jitter_buffer_ms=(min, max)`);
    }
    return [mode, null];
  }
  if (mode === "off") {
    throw new Error("jitter_buffer_ms has no effect with jitter_buffer_mode='off'");
  }
  let lo: number;
  let hi: number;
  try {
    const values = Array.from(ms as ArrayLike<unknown>).map((v) => {
      // Python's int(): a string must be an integer literal ("3.5" is refused), a float truncates.
      if (typeof v === "string" && !/^[+-]?\d+(_\d+)*$/.test(v.trim())) {
        throw new TypeError("not an integer literal");
      }
      const n = typeof v === "string" ? Number(v.trim().replaceAll("_", "")) : Number(v);
      if (v === null || v === undefined || typeof v === "object" || !Number.isFinite(n)) {
        throw new TypeError("not a number");
      }
      return Math.trunc(n);
    });
    if (values.length !== 2) throw new TypeError("not a pair");
    [lo, hi] = values as [number, number];
  } catch (e) {
    rethrowIfCancelled(e);
    throw new Error(`jitter_buffer_ms must be a (min, max) pair in ms, got ${pyRepr(ms)}`);
  }
  if (!(lo > 0 && lo <= hi)) {
    throw new Error(`jitter_buffer_ms needs 0 < min <= max, got ${pyRepr(ms)}`);
  }
  return [mode ?? "fixed", [lo, hi]];
}

/** Check a `sipPort`: an integer from 1 to 65535, or null. */
export function _validateSipPort(port: number | null | undefined): number | null {
  if (port === null || port === undefined) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || !(port > 0 && port < 65536)) {
    throw new Error(`sip_port must be an integer in 1-65535, got ${pyRepr(port)}`);
  }
  return port;
}

/**
 * Check `extraConfig` lines and return them as an array.
 *
 * @throws Error `lines` is a bare string, or an entry is not a non-empty single line.
 */
export function _validateExtraConfig(lines: readonly string[] | null | undefined): string[] {
  if (lines === null || lines === undefined) return [];
  if (typeof lines === "string") {
    throw new Error("extra_config must be a tuple of lines, not a single string");
  }
  const checked = Array.from(lines);
  for (const line of checked) {
    if (
      typeof line !== "string" ||
      !line.trim() ||
      ["\n", "\r", "\0"].some((c) => line.includes(c))
    ) {
      throw new Error(`extra_config entries must be non-empty single lines, got ${pyRepr(line)}`);
    }
  }
  return checked;
}

// Headers the stack writes on every message it sends, with their compact forms. A custom one would
// sit next to the stack's own, and the far end would read a malformed message.
const _STACK_HEADERS = new Set([
  "via",
  "from",
  "to",
  "call-id",
  "cseq",
  "max-forwards",
  "content-length",
  "v",
  "f",
  "t",
  "i",
  "l",
]);

// The stack's buffer for the custom headers of the message that ends a call, in bytes. The headers
// are held there as "Name: value\r\n" lines with a terminator, so their lines must come to less
// than this.
const _HEADERS_MAX_BYTES = 2048;

/**
 * Check one custom SIP header and return its value as a string.
 *
 * @throws Error A name that is empty, holds a colon, a space or a line break, or is one the stack
 *   writes itself; a value that is null, or holds a line break or a NUL.
 */
export function _validateHeader(name: unknown, value: unknown): string {
  if (typeof name !== "string" || !name || ["\r", "\n", ":", " "].some((c) => name.includes(c))) {
    throw new Error(`invalid SIP header name ${pyRepr(name)}`);
  }
  if (_STACK_HEADERS.has(name.toLowerCase())) {
    throw new Error(`SIP header ${name} is written by the SIP stack and cannot be set`);
  }
  if (value === null || value === undefined) {
    throw new Error(`SIP header ${name}: the value is None`);
  }
  const text = String(value);
  if (["\r", "\n", "\0"].some((c) => text.includes(c))) {
    throw new Error(`SIP header ${name}: the value must be a single line of text`);
  }
  return text;
}

/**
 * Check custom SIP headers and return a copy, or null for no headers.
 *
 * Hang-up headers, refusals and transfers all run this check, so their headers are accepted or
 * refused the same way, and headers stored for later (see `SIPConnection.setHangupHeaders`) fail
 * where they were given and not while the call is being torn down.
 *
 * @throws Error `headers` is not a plain object, a header fails `_validateHeader`, or the headers
 *   are too long for the stack to carry.
 */
export function _validateHeaders(
  headers: Record<string, unknown> | null | undefined,
): Record<string, string> | null {
  if (!headers) return null;
  if (typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error(`SIP headers must be a dict of names to values, got ${pyRepr(headers)}`);
  }
  if (Object.keys(headers).length === 0) return null;
  const checked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    checked[name] = _validateHeader(name, value);
  }
  const encoder = new TextEncoder();
  let size = 0;
  for (const [name, value] of Object.entries(checked)) {
    size += encoder.encode(`${name}: ${value}\r\n`).length;
  }
  if (size >= _HEADERS_MAX_BYTES) {
    throw new Error(`SIP headers must come to less than ${_HEADERS_MAX_BYTES} bytes, got ${size}`);
  }
  return checked;
}

export interface _RuntimeSettingsOptions {
  netInterface?: string | null;
  sipPort?: number | null;
  exposeHeaders?: string[];
  maxConcurrentCalls?: number | null;
  rtpTimeout?: number;
  instanceId?: string | null;
  videoSize?: [number, number];
  videoFps?: number;
  videoBitrate?: number;
  nativeLogLevel?: string;
  sipTrace?: boolean;
  jitterBufferMode?: string | null;
  jitterBufferMs?: [number, number] | null;
  extraConfig?: string[];
}

/**
 * Runtime-wide baresip settings, fixed by the first connection.
 *
 * The SIP stack is one per process, so these knobs cannot vary between connections; a later
 * connection asking for different values is a configuration error, not a preference. Immutable:
 * `replace` returns a changed copy.
 */
export class _RuntimeSettings {
  readonly netInterface: string | null;
  readonly sipPort: number | null;
  readonly exposeHeaders: readonly string[];
  readonly maxConcurrentCalls: number | null;
  readonly rtpTimeout: number;
  readonly instanceId: string | null;
  readonly videoSize: readonly [number, number];
  readonly videoFps: number;
  readonly videoBitrate: number;
  readonly nativeLogLevel: string;
  readonly sipTrace: boolean;
  readonly jitterBufferMode: string | null;
  readonly jitterBufferMs: readonly [number, number] | null;
  readonly extraConfig: readonly string[];

  constructor(options: _RuntimeSettingsOptions = {}) {
    this.netInterface = options.netInterface ?? null;
    this.sipPort = options.sipPort ?? null;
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
    this.jitterBufferMode = options.jitterBufferMode ?? null;
    this.jitterBufferMs = options.jitterBufferMs ?? null;
    this.extraConfig = options.extraConfig ?? [];
  }

  /** A copy with some fields changed (`dataclasses.replace`). */
  replace(changes: _RuntimeSettingsOptions): _RuntimeSettings {
    return new _RuntimeSettings({ ...(this as unknown as _RuntimeSettingsOptions), ...changes });
  }

  equals(other: _RuntimeSettings | null): boolean {
    return other !== null && pyEqual({ ...this }, { ...other });
  }

  toString(): string {
    const fields = Object.entries({ ...this })
      .map(([k, v]) => `${k}=${pyRepr(v)}`)
      .join(", ");
    return `_RuntimeSettings(${fields})`;
  }

  /**
   * These settings as the binding's `Config` object.
   *
   * The object form matters: `exposeHeaders` and `instanceId` are applied by `Runtime.start()`
   * only when it receives a `Config` — rendered text cannot carry them.
   */
  toConfig(): Config {
    return new Config({
      netInterface: this.netInterface,
      exposeHeaders: [...this.exposeHeaders],
      maxConcurrentCalls: this.maxConcurrentCalls,
      rtpTimeout: this.rtpTimeout,
      instanceId: this.instanceId,
      videoSize: [...this.videoSize],
      videoFps: this.videoFps,
      videoBitrate: this.videoBitrate,
      nativeLogLevel: this.nativeLogLevel,
      sipTrace: this.sipTrace,
      extraConfigText:
        this._sipListenConfig() + this._jitterBufferConfig() + this._extraConfigText(),
    });
  }

  /**
   * The SIP port as the stack's own `sip_listen` config line.
   *
   * `Config` has no typed field for it. The stack requires an address in the line but binds the
   * port on each interface it uses (see `netInterface`), so the address is always `0.0.0.0`.
   * Unset renders nothing, and the stack binds an ephemeral port.
   */
  protected _sipListenConfig(): string {
    if (this.sipPort === null) return "";
    return `sip_listen 0.0.0.0:${this.sipPort}\n`;
  }

  /**
   * The receive jitter buffer as the stack's own config lines.
   *
   * `Config` has no typed field for `audio_jitter_buffer_*`, so the lines go through its raw-text
   * escape hatch. A connection always carries a mode (the constructor resolves null to the
   * default); settings built without one render nothing and leave the stack's compiled setting in
   * place.
   */
  protected _jitterBufferConfig(): string {
    if (this.jitterBufferMode === null) return "";
    const lines = [`audio_jitter_buffer_type ${this.jitterBufferMode}`];
    if (this.jitterBufferMs !== null) {
      const [lo, hi] = this.jitterBufferMs;
      lines.push(`audio_jitter_buffer_ms ${lo}-${hi}`);
    }
    return lines.map((line) => `${line}\n`).join("");
  }

  /**
   * The application's own `extraConfig` lines, one per line.
   *
   * They come after the lines this class renders. The stack reads the first line for a setting,
   * so they cannot override a setting the other arguments make. Nothing given renders nothing.
   */
  protected _extraConfigText(): string {
    return this.extraConfig.map((line) => `${line}\n`).join("");
  }

  /**
   * The level for the `baresip` logger gate these settings need.
   *
   * The SIP trace is emitted at DEBUG, so enabling it must open the gate that far; otherwise the
   * gate follows `nativeLogLevel`.
   */
  get stdlibLogLevel(): number {
    if (this.sipTrace) return 10;
    return _STDLIB_LOG_LEVELS[this.nativeLogLevel] ?? 30;
  }
}

/** Whether a finished task ended in an error or a cancellation. */
function _failed(future: Task<unknown>): boolean {
  return future.done() && (future.cancelled() || future.exception() !== undefined);
}

/** Mark a background task's error as seen; its awaiters report it. */
function _consumeException(future: Task<unknown>): void {
  if (!future.cancelled()) future.exception();
}

/** Cancel an account's registration that nobody is left to wait for. */
function _cancelRegistration(entry: [UserAgent, Task<unknown>] | null | undefined): void {
  if (entry && !entry[1].done()) entry[1].cancel();
}

/**
 * The process-wide SIP stack, shared by every connection.
 *
 * Reference-counted: the first `acquire` starts the runtime, the last `release` closes it. User
 * agents are cached per address-of-record so several connections can share one registration, and
 * inbound calls on a shared account are routed to an idle connection (or rejected when none is
 * free).
 */
export class _SharedRuntime {
  #lock = new Lock();
  #runtime: Runtime | null = null;
  #settings: _RuntimeSettings | null = null;
  #owners = 0;
  #uas = new Map<string, UserAgent>();
  #uaAccounts = new Map<string, Record<string, unknown>>();
  #uaUsers = new Map<string, number>();
  #bindings = new Map<string, SIPConnection[]>();
  #registrations = new Map<string, [UserAgent, Task<unknown>]>();
  #pendingTasks = new Set<Task<unknown>>();

  /**
   * Start (or reuse) the runtime and count an owner.
   *
   * @param settings The runtime-wide settings this owner needs.
   * @returns The running runtime.
   * @throws Error The runtime is already up with different runtime-wide settings.
   */
  async acquire(settings: _RuntimeSettings): Promise<Runtime> {
    return await this.#lock.run(async () => {
      if (this.#runtime === null) {
        // Bridge and open the gate before the stack's first line so the requested verbosity is
        // captured from the start.
        _installBaresipLogBridge();
        baresipLogger.setLevel(settings.stdlibLogLevel);
        const runtime = new Runtime();
        await runtime.start(settings.toConfig());
        this.#runtime = runtime;
        this.#settings = settings;
      } else if (!settings.equals(this.#settings)) {
        throw new Error(
          "the SIP runtime is already up with different runtime-wide " +
            `settings (${this.#settings}); all SIPConnections in a process ` +
            "must agree on net_interface, sip_port, expose_headers, " +
            "max_concurrent_calls, rtp_timeout, instance_id, " +
            "native_log_level, sip_trace, the jitter buffer, extra_config, " +
            "and the video parameters",
        );
      }
      this.#owners += 1;
      return this.#runtime;
    });
  }

  /** Drop one owner; the last one closes the runtime. */
  async release(): Promise<void> {
    let runtime: Runtime | null = null;
    const last = await this.#lock.run(async () => {
      if (this.#owners === 0) return false;
      this.#owners -= 1;
      if (this.#owners > 0) return false;
      runtime = this.#runtime;
      this.#runtime = null;
      this.#settings = null;
      this.#uas.clear();
      this.#uaAccounts.clear();
      this.#uaUsers.clear();
      this.#bindings.clear();
      for (const entry of this.#registrations.values()) _cancelRegistration(entry);
      this.#registrations.clear();
      return true;
    });
    if (last && runtime !== null) await (runtime as Runtime).close();
  }

  /**
   * Get the account's user agent and route its inbound calls.
   *
   * The first binding for an address-of-record allocates the user agent and installs the inbound
   * dispatcher; later bindings share it. An inbound call goes to the first bound connection
   * without an active call, and is rejected when every connection is busy. A connection with
   * `routeInbound=false` (a consult/transfer leg) gets the shared user agent to place its outbound
   * call but is left out of the inbound routing list.
   */
  async bindUa(account: Account, connection: SIPConnection): Promise<UserAgent> {
    const aor = `sip:${account.user}@${account.domain}`;
    return await this.#lock.run(async () => {
      let connections = this.#bindings.get(aor);
      if (connections === undefined) {
        connections = [];
        this.#bindings.set(aor, connections);
      }
      if (
        this.#uas.has(aor) &&
        !pyEqual(connection._accountKwargs, this.#uaAccounts.get(aor) ?? null)
      ) {
        throw new Error(
          `a user agent for ${aor} is already up with different account ` +
            "parameters; connections sharing an address-of-record must agree " +
            "on transport, registrar, password, auth_user, audio_codecs, " +
            "dtmf_mode, media_encryption, and extra_params (only " +
            "reg_interval may differ)",
        );
      }
      if (!this.#uas.has(aor)) {
        const ua = await UserAgent.create(this.#runtime, account);
        this.#uas.set(aor, ua);
        this.#uaAccounts.set(aor, { ...connection._accountKwargs });
        const pending = this.#pendingTasks;
        const bound = connections;

        const routeIncoming = (call: Call): void => {
          for (const candidate of [...bound]) {
            if (candidate.takeIncoming(call)) return;
          }
          logger.warning(`SIP incoming call from ${call.peer}: all connections busy`);
          const task = createTask(() => _rejectQuietly(call));
          pending.add(task);
          task.addDoneCallback(() => pending.delete(task));
        };

        ua.onIncoming(routeIncoming);
      }
      this.#uaUsers.set(aor, (this.#uaUsers.get(aor) ?? 0) + 1);
      if (connection._routeInbound && !connections.includes(connection)) {
        connections.push(connection);
      }
      return this.#uas.get(aor) as UserAgent;
    });
  }

  /**
   * Register an account's user agent once for all its connections.
   *
   * Every register request makes the stack replace the account's registration, and the replaced
   * one is withdrawn with an `expires=0` REGISTER for the same contact, which a registrar can
   * apply after the new binding and so remove it. The first connection to need the registration
   * sends it; the others await its outcome. A failed registration is not kept, so a later
   * connection tries again.
   *
   * The registration runs in its own task, so a connection cancelled while it waits leaves the
   * registration to the others. The account's last connection cancels a registration still in
   * flight when it unbinds.
   *
   * @param aor The account's address-of-record.
   * @param ua The account's shared user agent, from `bindUa`.
   * @throws RegistrationError The registration failed.
   */
  async registerUa(aor: string, ua: UserAgent): Promise<void> {
    // Wrapped: an async function must not return a Task, or the Task would be adopted (awaited).
    const { task: registration } = await this.#lock.run(async () => {
      const entry = this.#registrations.get(aor);
      if (entry === undefined || entry[0] !== ua || _failed(entry[1])) {
        const task = createTask(() => ua.register(), `sip-register-${aor}`);
        task.addDoneCallback(_consumeException);
        this.#registrations.set(aor, [ua, task]);
        return { task };
      }
      return { task: entry[1] };
    });
    await shield(registration);
  }

  /**
   * Stop routing inbound calls to a connection.
   *
   * The account's last connection also unregisters the user agent, so the registrar stops
   * forwarding calls to a bot that is gone. A failed or unanswered unregister is logged and
   * otherwise ignored: the binding expires at the registrar on its own. A registration still in
   * flight is cancelled, since nobody is left to wait for it.
   */
  async unbind(aor: string, connection: SIPConnection): Promise<void> {
    const ua = await this.#lock.run(async () => {
      const connections = this.#bindings.get(aor);
      if (connections) {
        const index = connections.indexOf(connection);
        if (index >= 0) connections.splice(index, 1);
      }
      const remaining = (this.#uaUsers.get(aor) ?? 0) - 1;
      if (remaining > 0) {
        this.#uaUsers.set(aor, remaining);
        return null;
      }
      this.#uaUsers.delete(aor);
      const found = this.#uas.get(aor) ?? null;
      this.#uas.delete(aor);
      this.#uaAccounts.delete(aor);
      const entry = this.#registrations.get(aor);
      this.#registrations.delete(aor);
      _cancelRegistration(entry);
      return found;
    });
    if (ua === null) return;
    try {
      await ua.unregister({ timeout: _UNREGISTER_TIMEOUT });
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof BaresipError)) throw e;
      logger.debug(`SIP unregister of ${aor} on disconnect: ${e.message}`);
    }
  }
}

async function _rejectQuietly(call: Call): Promise<void> {
  try {
    await call.reject();
  } catch (e) {
    rethrowIfCancelled(e);
    if (!(e instanceof BaresipError)) throw e;
    logger.debug(`rejecting surplus SIP call: ${e.message}`);
  }
}

let _SHARED = new _SharedRuntime();

/** Replace the process-wide shared runtime (tests start each case from a fresh one). */
export function _setSharedRuntime(shared: _SharedRuntime): void {
  _SHARED = shared;
}

export interface SIPConnectionOptions extends BaseObjectOptions {
  /** The user part of `sip:user@domain`. */
  user: string;
  /** Registration domain; may carry a port. */
  domain: string;
  /** Authentication password; may be empty. */
  password?: string;
  /**
   * Digest username when the credential store keys it differently from `user` (credential-list
   * trunks).
   */
  authUser?: string | null;
  /**
   * SIP transport: "udp", "tcp", or "tls". Over TLS the server's certificate is verified: it has
   * to chain to a trusted CA and name the host connected to, or registration and calls fail. For a
   * server with a private or self-signed certificate, point the `SIP_CA_FILE` environment variable
   * at its CA certificate; a server reached by IP address needs a certificate that carries that
   * address.
   */
  transport?: string;
  /**
   * The server the account registers with and sends every call through, the way a desk phone or
   * softphone does. null (the default) means the account's own domain,
   * `sip:<domain>;transport=<transport>`; give an address when the server is another host, such as
   * a session border controller in front of the domain. The bot then holds one connection, which
   * the registration refresh keeps alive, so the far end's hang-up reaches it on a long call too.
   *
   * Two things follow. The far end sees the registrar's address, not the bot's, so an
   * address-based access list on a trunk has to admit the registrar. And a registrar that does not
   * relay calls to other domains refuses them. To call such a domain directly, use a connection
   * that does not register, addressed at that domain:
   *
   *     const carrier = new SIPConnection({
   *       user: "bot", domain: "trunk.carrier.example.com", regInterval: 0,
   *     });
   *
   * It needs an address of its own: a connection on a registered account's address shares that
   * account's route.
   *
   * An account that does not register has no registrar: with null its calls go straight to the
   * host in the address dialled. An `outbound=` entry in `extraParams` names the server itself,
   * and null then adds nothing.
   */
  registrar?: string | null;
  /**
   * Seconds between registration refreshes. The stack refreshes at about 90% of the interval, and
   * over TCP or TLS that refresh is the only traffic on the connection inbound calls arrive on.
   * The default, 240, refreshes every 216 s, inside the idle timeouts of the common cloud NAT
   * gateways (AWS 350 s, Azure 240 s), so the connection is not dropped between calls. 0 disables
   * registration entirely (trunk mode): the connection dials directly and never registers. Without
   * a registration binding, dial-in requires the peer or provider to reach this host's listening
   * socket directly — see the trunk-mode notes in `transport.ts`.
   */
  regInterval?: number;
  /** Codec preference order by stack name; null uses the binding's default. */
  audioCodecs?: string[] | null;
  /** How DTMF is sent: "rtpevent", "info", or "auto". */
  dtmfMode?: string;
  /**
   * Whether call media is encrypted, a `SIPMediaEncryption`. `NONE` (the default) places
   * unencrypted calls and accepts a received call either way, encrypting it when the caller offers
   * SRTP. `SRTP` encrypts every call and refuses a received one that offers none.
   * `mediaEncrypted` reports what the active call ended up with.
   */
  mediaEncryption?: SIPMediaEncryption | string;
  /**
   * Extra baresip account parameters, each a `"key=value"` string, appended verbatim to the SIP
   * address-of-record — the escape hatch for account directives pipecat does not model. Media-NAT
   * traversal is the common case: `["medianat=stun", "stunserver=stun:HOST:PORT"]` behind an
   * endpoint-independent NAT, `medianat=turn` behind a symmetric one — see the NAT notes on the
   * class for which one a deployment needs (`stunserver` has no effect without `medianat`). Values
   * are passed through unchanged; null (the default) adds nothing.
   */
  extraParams?: string[] | null;
  /**
   * The receive jitter buffer: `"off"`, `"fixed"`, or `"adaptive"`; null (the default), with no
   * range, selects `DEFAULT_JITTER_BUFFER` — a fixed 40–60 ms buffer. The stack's own compiled
   * setting, a fixed 100–200 ms, is `["fixed", [100, 200]]`. Media waits here before the
   * transport reads it, so the setting is turn latency. A fixed buffer holds exactly its minimum
   * on every packet (the maximum is unused) and returns to it after any disturbance; an adaptive
   * one starts at its minimum, widens once packets miss their deadline, and does not narrow again
   * for the rest of the call. A packet arriving later than the minimum plus one packet time is
   * discarded, so the minimum is the jitter tolerance. This is the only receive buffer in the
   * transport's path: the stack's playout buffer sits downstream of the audio tap. Runtime-wide.
   */
  jitterBufferMode?: string | null;
  /**
   * `[min, max]` in milliseconds for a fixed or adaptive buffer; given alone it selects
   * `"fixed"`. Not accepted with `"off"`. Runtime-wide.
   */
  jitterBufferMs?: [number, number] | null;
  /**
   * Restrict the stack to one local interface, by name or address. null (the default) is correct
   * for production: the stack sees every interface and the OS routing table picks the source
   * address per destination. Set it only to force a specific egress — `"127.0.0.1"` for loopback
   * targets, or one address of a multi-homed host. This is a restriction filter, not a listen
   * address: a value like `"0.0.0.0"` matches no real interface and breaks all address selection.
   * Runtime-wide.
   */
  netInterface?: string | null;
  /**
   * The local SIP port, e.g. `5060`. The stack binds it on each interface it uses, so
   * `netInterface` decides the addresses. UDP and TCP listen on this port. The stack also opens
   * the next port for TLS (`5060` gives `5061`), but it has no server certificate, so a TLS
   * connection from a peer fails its handshake there: a fixed port cannot take inbound calls over
   * TLS. null (the default) binds an ephemeral port, which is correct for a registering
   * connection: the registration tells the server where the bot is. Set it for trunk mode
   * (`regInterval: 0`) behind a carrier that routes INVITEs to a fixed `host:port`. Interface
   * discovery skips loopback, so a test with both ends on one machine also needs
   * `netInterface: "127.0.0.1"`. A fixed port does not cross NAT: the host still needs a public
   * address or a port forward. One process holds the port, so bots that share a host need
   * distinct ports. Runtime-wide.
   */
  sipPort?: number | null;
  /** SIP header names whose values ride on call events. Runtime-wide. */
  exposeHeaders?: string[];
  /**
   * Stack-wide simultaneous-call cap; further inbound INVITEs are refused with 486. null means
   * unlimited. Runtime-wide.
   */
  maxConcurrentCalls?: number | null;
  /**
   * Seconds without received audio after which a call is declared dead and closed (close reason
   * `"rtp timeout"`) — catches peers that vanish without a BYE, and a BYE that never arrives
   * because the path it would travel on has gone. Only the audio stream is timed, so video that
   * carries no picture never closes a call, and RTCP counts as well as RTP. The clock starts when
   * the call is established and starts again whenever its media changes, so a hold by either side
   * never trips it; a call that is answered and never receives audio is closed after this many
   * seconds. Defaults to 30; 0 disables detection. Runtime-wide.
   */
  rtpTimeout?: number;
  /**
   * A canonical lowercase UUID identifying this endpoint across restarts, carried on registration
   * Contacts as `+sip.instance` (RFC 5626): a supporting registrar replaces a restarted bot's
   * stale binding instead of stacking a new one. Supply the same value every run; null sends no
   * instance parameter. Runtime-wide.
   */
  instanceId?: string | null;
  /** Video geometry for both directions. Runtime-wide. */
  videoSize?: [number, number];
  /** Transmit frame pacing. Runtime-wide. */
  videoFps?: number;
  /** VP8 encoder target in bits/second. Runtime-wide. */
  videoBitrate?: number;
  /**
   * Lowest severity captured from the native SIP stack's own logging ("debug", "info", "warning",
   * or "error"); records surface in pipecat's log output. Runtime-wide.
   */
  nativeLogLevel?: string;
  /**
   * Log every SIP message sent and received, verbatim — the tool for signaling and SDP/media-path
   * debugging. The trace contains call metadata and digest authentication material, so keep it
   * off in production. Runtime-wide.
   */
  sipTrace?: boolean;
  /**
   * Extra lines for the SIP stack's configuration, each a `"key value"` string in baresip's own
   * config syntax, appended verbatim after the lines the other arguments produce — the escape
   * hatch for stack settings pipecat does not model. The stack reads the first line for a setting,
   * so a line for one that an argument here already sets is ignored: use the argument. One use is
   * a development server whose TLS certificate cannot be verified: `["sip_verify_server no"]`
   * turns verification off for every TLS connection, so never set it for production traffic; a
   * private or self-signed certificate is better served by pointing `SIP_CA_FILE` at its CA. null
   * (the default) adds nothing. Runtime-wide.
   */
  extraConfig?: string[] | null;
  /**
   * Whether the shared inbound dispatcher routes incoming calls to this connection
   * (per-connection, not runtime-wide). A consult/transfer leg sets `false` so an inbound INVITE
   * is never handed to it while it sits idle between `connect()` and `dial()`; see
   * `consultConnection()`.
   */
  routeInbound?: boolean;
}

/**
 * A SIP endpoint handling one call at a time.
 *
 * Wraps the baresip binding: registration (or registration-less trunk operation), one inbound or
 * outbound call, DTMF in both directions, hold/resume, blind and attended transfer, and the
 * programmatic audio/video taps the transport consumes. Constructor arguments are plain types
 * only — the binding never appears in application signatures.
 *
 * Runtime-wide arguments (`netInterface`, `sipPort`, `exposeHeaders`, `maxConcurrentCalls`, the
 * jitter buffer, the logging parameters, `extraConfig`, and the video parameters) configure the
 * process-wide SIP stack and are fixed by the first connection to connect; every later connection
 * must pass the same values.
 *
 * Event handlers available:
 *
 * - connected: the connection is attached to the running SIP stack (fires once, after the shared
 *   connect work completes).
 * - disconnected: the connection detached from the stack.
 * - registered: registration succeeded; receives the address-of-record.
 * - incoming: an inbound call arrived and this connection took it; receives a payload dict
 *   (`sessionId`, `direction`, `sipFrom`, `sipTo`, `displayName`, `sipHeaders`).
 * - call_progress: the outbound call is ringing or in early dialog; receives a payload dict.
 * - call_established: media is up — the call is answered and audio RTP flows (not merely the SIP
 *   handshake); receives a payload dict.
 * - call_closed: the call ended; receives a payload dict with `reason` and `established` (whether
 *   call_established had fired).
 * - call_failed: an outbound call ended without establishing; receives a payload dict with
 *   `error` (the typed failure's name) and `message`.
 * - dtmf: the far end pressed a key; receives the binding's DigitEvent and the call's session id.
 * - info: the far end sent a SIP INFO request on the call; receives a payload dict with
 *   `sessionId`, `contentType` (empty when the request had none) and `body` (the raw bytes,
 *   exactly as sent). A PBX or contact-center platform uses INFO to pass an application event
 *   inside a call; what the body means is between the two sides. DTMF sent as INFO arrives as
 *   `dtmf`, not here.
 * - remote_hold: the far end put the call on hold or resumed it; receives a payload dict with
 *   `on` (bool).
 * - renegotiated: an established call renegotiated (a mid-call re-INVITE offer arrived, or the
 *   peer answered ours); receives a payload dict with `sdp` (`"offer"` or `"answer"`).
 * - audio_warning: the call's audio layer reported a warning; receives the warning, the call
 *   direction ("in"/"out"), and the session id.
 * - media_restarted: a renegotiation replaced the media streams; receives `"audio"` or `"video"`.
 *   Consumers should rebuild resamplers and re-read geometry.
 *
 * @example
 * const connection = new SIPConnection({ user: "1001", domain: "example.com", password: "..." });
 *
 * connection.eventHandler("incoming", async (connection, data) => {
 *   await connection.answer();
 * });
 *
 * Behind NAT, media needs an address in the SDP that the peer can reach. It is set through
 * `extraParams` (raw baresip account parameters).
 *
 * `medianat=stun` advertises the address a STUN server reports back. That address reaches the bot
 * behind an endpoint-independent NAT — a home or office NAT, or a host with a one-to-one public
 * address such as an EC2 Elastic IP. Behind an endpoint-dependent ("symmetric") NAT, an AWS NAT
 * Gateway among them, it does not: the NAT allocates a fresh external port per destination, so the
 * port STUN reported is valid only towards the STUN server, and the peer's RTP to the advertised
 * port is dropped — the bot receives nothing. Two things carry media across such a NAT:
 *
 * - The peer latches onto the source address and port the bot's RTP actually arrives from, rather
 *   than trusting the SDP ("symmetric RTP"; the `Symmetric RTP` setting on a Twilio Elastic SIP
 *   Trunk). baresip sends from call establishment, so there is always something to latch onto.
 *   This is per peer: every carrier or SBC the bot talks to has to do it.
 * - `medianat=turn` works whatever the peer does. baresip allocates a relayed address on a TURN
 *   server, advertises that in the SDP, and binds the peer's RTP and RTCP addresses on the relay,
 *   for the cost of one relay hop of latency. It takes four parameters: `medianat=turn`,
 *   `stunserver=turn:HOST:3478` (the scheme must be `turn:` or `turns:`; UDP unless the URI
 *   carries `?transport=tcp`), and `stunuser` / `stunpass`, both mandatory.
 *
 * `medianat=ice` is for a peer that also speaks ICE, never a PSTN SIP trunk:
 *
 * @example
 * const connection = new SIPConnection({
 *   user: "1001",
 *   domain: "example.com",
 *   password: "...",
 *   extraParams: ["medianat=stun", "stunserver=stun:stun.l.google.com:19302"],
 * });
 */
export class SIPConnection extends BaseObject {
  protected readonly _account: Account;
  /**
   * The account-defining arguments, kept so `consultConnection()` can build a sibling on the same
   * account (regInterval is overridden there).
   */
  readonly _accountKwargs: Record<string, unknown>;
  protected _settings: _RuntimeSettings;
  // Per-connection: a consult/transfer leg opts out of inbound routing so a call never lands on it
  // while it is briefly idle between connect and dial.
  readonly _routeInbound: boolean;
  #ua: UserAgent | null = null;
  protected _connected = false;
  protected _call: Call | null = null;
  protected _callIncoming = false;
  // Claims the connection while dial() awaits the stack, so takeIncoming() can't hand an inbound
  // INVITE to it mid-dial.
  #dialing = false;
  // Set by hangup(); a close it caused is not a call failure.
  #hangupRequested = false;
  // "Connect" for the transport means media is up — the call is answered AND audio RTP flows — not
  // merely the SIP handshake. These track that, per call (reset in #attachCall).
  #callEstablished = false;
  protected _answered = false;
  #audioRtp = false;
  #finalStats: CallStats | null = null;
  #establishTask: Task<unknown> | null = null;
  #callListener: ((event: StackEvent) => void) | null = null;
  #dtmfListener: ((event: DigitEvent) => void) | null = null;
  #infoListener: ((event: { contentType: string; body: Uint8Array }) => void) | null = null;
  #warningListener: ((warning: unknown) => void) | null = null;
  #emitTasks = new Set<Task<unknown>>();

  /**
   * Initialize the connection.
   *
   * @param options See `SIPConnectionOptions`; extra `BaseObject` options are passed to the parent.
   */
  constructor(options: SIPConnectionOptions) {
    super(options);
    const transport = options.transport ?? "udp";
    const regInterval = options.regInterval ?? 240;
    const dtmfMode = options.dtmfMode ?? "rtpevent";
    const password = options.password ?? "";
    const authUser = options.authUser ?? null;
    const registrar = options.registrar ?? null;
    const audioCodecs = options.audioCodecs ?? null;
    const extraParams = options.extraParams ?? null;
    const mediaEncryption = SIPMediaEncryption.parse(
      options.mediaEncryption === undefined ? SIPMediaEncryption.NONE : options.mediaEncryption,
    );
    this._account = new Account({
      user: options.user,
      domain: options.domain,
      password,
      // `registrar or default`: an empty string also falls back to the default.
      registrar:
        registrar ||
        SIPConnection._defaultRegistrar(options.domain, transport, regInterval, extraParams),
      regInterval,
      transport,
      dtmfMode,
      authUser,
      mediaEncryption,
      ...(audioCodecs !== null ? { audioCodecs: [...audioCodecs] } : {}),
      ...(extraParams !== null ? { extraParams: [...extraParams] } : {}),
    });
    this._accountKwargs = {
      user: options.user,
      domain: options.domain,
      password,
      authUser,
      transport,
      registrar,
      audioCodecs: audioCodecs !== null ? [...audioCodecs] : null,
      dtmfMode,
      mediaEncryption,
      extraParams: extraParams !== null ? [...extraParams] : null,
    };
    const [jitterBufferMode, jitterBufferMs] = _normalizeJitterBuffer(
      options.jitterBufferMode ?? null,
      options.jitterBufferMs ?? null,
    );
    this._settings = new _RuntimeSettings({
      netInterface: options.netInterface ?? null,
      sipPort: _validateSipPort(options.sipPort),
      rtpTimeout: options.rtpTimeout ?? 30,
      instanceId: options.instanceId ?? null,
      exposeHeaders: [...(options.exposeHeaders ?? [])],
      maxConcurrentCalls: options.maxConcurrentCalls === undefined ? 2 : options.maxConcurrentCalls,
      videoSize: [...(options.videoSize ?? [640, 480])] as [number, number],
      videoFps: options.videoFps ?? 30.0,
      videoBitrate: options.videoBitrate ?? 1_000_000,
      nativeLogLevel: options.nativeLogLevel ?? "warning",
      sipTrace: options.sipTrace ?? false,
      jitterBufferMode,
      jitterBufferMs,
      extraConfig: _validateExtraConfig(options.extraConfig),
    });
    this._routeInbound = options.routeInbound ?? true;

    this._registerEventHandler("connected");
    this._registerEventHandler("disconnected");
    this._registerEventHandler("registered");
    this._registerEventHandler("incoming");
    this._registerEventHandler("remote_hold");
    this._registerEventHandler("renegotiated");
    this._registerEventHandler("call_progress");
    this._registerEventHandler("call_established");
    this._registerEventHandler("call_closed");
    this._registerEventHandler("call_failed");
    this._registerEventHandler("dtmf");
    this._registerEventHandler("info");
    this._registerEventHandler("audio_warning");
    this._registerEventHandler("media_restarted");
  }

  /** The connection's address-of-record, `sip:user@domain`. */
  get aor(): string {
    return `sip:${this._account.user}@${this._account.domain}`;
  }

  /** Whether the connection is attached to the running SIP stack. */
  get isConnected(): boolean {
    return this._connected;
  }

  /** Whether a call currently occupies this connection. */
  get hasActiveCall(): boolean {
    return this._call !== null;
  }

  /** The active call's id, or null. Stable for the call's lifetime. */
  get sessionId(): string | null {
    return this._call !== null ? String(this._call.handle) : null;
  }

  /**
   * The last ended call's media statistics, or null.
   *
   * The binding's `CallStats` snapshot, captured when the call closed. RTCP-derived fields can
   * trail the call's end by up to one reporting interval.
   */
  get finalStats(): CallStats | null {
    return this.#finalStats;
  }

  /**
   * Align the connection's video geometry, before it connects.
   *
   * Called by the transport so the stack's video size and pacing always match the transport
   * params. Once the shared runtime is up the geometry is fixed; a conflicting late configuration
   * raises.
   *
   * @param size Video geometry as `[width, height]`.
   * @param fps Transmit frame pacing in frames per second.
   * @throws Error The connection is already attached to the stack with different video settings.
   */
  configureVideo(size: [number, number] | number[], fps: number): void {
    const next: [number, number] = [size[0] as number, size[1] as number];
    if (pyEqual([...this._settings.videoSize], next) && fps === this._settings.videoFps) return;
    if (this._connected) {
      throw new Error(
        "video geometry is fixed once connected: the stack runs " +
          `${pyRepr([...this._settings.videoSize])}@${this._settings.videoFps}, ` +
          `requested ${pyRepr(next)}@${fps}. Construct SIPConnection(videoSize=..., ` +
          "videoFps=...) to match the transport params.",
      );
    }
    this._settings = this._settings.replace({ videoSize: next, videoFps: fps });
  }

  /**
   * Attach to the SIP stack and register the account.
   *
   * The first connection in the process starts the stack with this connection's runtime-wide
   * settings. Registration is skipped for trunk-mode accounts (`regInterval: 0`); otherwise the
   * `registered` event fires on success.
   *
   * Safe to call from both transport halves: the work runs once. A failed connect is terminal for
   * the instance — later calls re-raise the same error rather than retrying; construct a new
   * connection to retry.
   */
  async connect(): Promise<void> {
    await _SHARED.acquire(this._settings);
    // bindUa refuses (account mismatch, UA creation failure) before counting this connection as a
    // user, so it is undone with release() alone; from registration onward the binding exists and
    // unbind() must undo it too.
    let ua: UserAgent;
    try {
      ua = await _SHARED.bindUa(this._account, this);
    } catch (e) {
      await _SHARED.release();
      throw e;
    }
    this.#ua = ua;
    try {
      if (this._account.regInterval !== 0) {
        await _SHARED.registerUa(this.aor, ua);
        await this._callEventHandler("registered", this.aor);
      }
    } catch (e) {
      await _SHARED.unbind(this.aor, this);
      await _SHARED.release();
      this.#ua = null;
      throw e;
    }
    this._connected = true;
    await this._callEventHandler("connected");
  }

  /**
   * Detach from the SIP stack, ending any active call.
   *
   * The last connection on the account unregisters it; the last connection in the process closes
   * the stack. Safe to call from both transport halves: the work runs once, on the last release.
   */
  async disconnect(): Promise<void> {
    this._connected = false;
    // A still-ringing dial's establishment watcher must not fire call_failed after teardown. (On a
    // natural close the watcher finishes by itself and delivers call_failed first.)
    if (this.#establishTask !== null) {
      this.#establishTask.cancel();
      this.#establishTask = null;
    }
    const call = this._call;
    if (call !== null) {
      try {
        await call.hangup();
      } catch (e) {
        rethrowIfCancelled(e);
        if (!(e instanceof BaresipError)) throw e;
        logger.debug(`${this} hangup on disconnect: ${e.message}`);
      }
      this.#detachCall();
    }
    await _SHARED.unbind(this.aor, this);
    await _SHARED.release();
    this.#ua = null;
    await this._callEventHandler("disconnected");
  }

  static {
    SIPConnection.prototype.connect = acquires("connection")(
      SIPConnection.prototype.connect,
    ) as SIPConnection["connect"];
    SIPConnection.prototype.disconnect = releases("connection")(
      SIPConnection.prototype.disconnect,
    ) as SIPConnection["disconnect"];
  }

  /**
   * Start an outbound call.
   *
   * Returns as soon as the INVITE is on its way; the outcome arrives as events — `call_progress`,
   * then `call_established`, or `call_failed`.
   *
   * @param uri The SIP URI to call.
   * @param options.headers Extra headers for the INVITE.
   * @param options.video Offer video (VP8). `true` offers sendrecv; a direction string offers that
   *   direction — `"inactive"` negotiates the video stream without activating it, so
   *   `setVideoDirection()` can bring video up mid-call. `false` dials with no video stream at all
   *   (it can never be added later).
   * @returns The new call's session id.
   * @throws Error Not connected, or a call is already active.
   */
  async dial(
    uri: string,
    options: { headers?: Record<string, string> | null; video?: boolean | string } = {},
  ): Promise<string> {
    const headers = options.headers ?? null;
    const video = options.video ?? false;
    if (!this._connected || this.#ua === null) {
      throw new Error("SIPConnection is not connected");
    }
    if (this._call !== null || this.#dialing) {
      throw new Error("SIPConnection already has an active call");
    }
    this.#dialing = true;
    let call: Call;
    try {
      call = await this.#ua.dial(uri, { headers, video });
      this.#attachCall(call, false);
    } finally {
      this.#dialing = false;
    }
    this.#establishTask = createTask(() => this.#watchEstablished(call));
    return String(call.handle);
  }

  /**
   * Claim an inbound call for this connection, if it is idle.
   *
   * Called synchronously by the shared inbound dispatcher so exactly one connection claims each
   * call. Fires the `incoming` event; the handler answers or rejects.
   *
   * @returns True when this connection claimed the call.
   */
  takeIncoming(call: Call): boolean {
    if (!this._connected || this._call !== null || this.#dialing) return false;
    this.#attachCall(call, true);
    this.#emit("incoming", this.#callPayload());
    return true;
  }

  /**
   * Accept the active inbound call; establishment arrives as an event.
   *
   * @param options.video Accept with video (VP8).
   * @param options.headers Extra headers for the 200 OK. Not supported by the binding yet (the
   *   stack cannot attach custom headers to responses); passing them raises the binding's
   *   `UnsupportedFeatureError` until that lands.
   */
  async answer(
    options: { video?: boolean; headers?: Record<string, string> | null } = {},
  ): Promise<void> {
    const call = this.#requireCall();
    await call.answer({ video: options.video ?? false, headers: options.headers ?? null });
    // Inbound "answered": we have sent the 200 OK (the outbound analog is the CALL_ANSWERED
    // event). Connect still waits for audio RTP.
    this._answered = true;
    this.#maybeEmitConnected();
  }

  /**
   * Wait until the active call is SIP-established (the far end answered).
   *
   * This is the signaling answer (`CALL_ESTABLISHED`), not media-up: a consult leg is splice-ready
   * the moment the far end answers, before any audio flows. Used to confirm a transfer target
   * picked up before `attendedTransfer()`.
   *
   * @param timeout Seconds to wait for establishment.
   * @throws CallTimeout The call did not establish within `timeout`.
   * @throws BaresipError The far end refused or the call otherwise failed (`CallBusy`,
   *   `CallDeclined`, `CallFailed`).
   */
  async waitEstablished(timeout = 30.0): Promise<void> {
    const call = this.#requireCall();
    await call.waitEstablished(timeout);
  }

  /**
   * Refuse the active inbound call before it is answered.
   *
   * The status tells the far end what to do next, and switches and contact-center platforms act on
   * it: 486 (the default) says this endpoint is busy, 480 that it is unavailable for now, 503 that
   * the call should be tried elsewhere, 603 that it is declined. With no arguments the call is
   * refused with `486 Busy Here`.
   *
   * @example
   * connection.eventHandler("incoming", async (connection, data) => {
   *   if (overloaded()) {
   *     await connection.reject({ status: 503, headers: { "Retry-After": "30" } });
   *   }
   * });
   *
   * @param options.status The SIP status of the refusal, 300 to 699.
   * @param options.reason The reason phrase; null sends the standard phrase for the status.
   * @param options.headers Extra headers for the refusal, name to value.
   * @throws Error A status outside 300-699, or a header name or value that cannot go on the wire.
   */
  async reject(
    options: {
      status?: number;
      reason?: string | null;
      headers?: Record<string, string> | null;
    } = {},
  ): Promise<void> {
    const call = this.#requireCall();
    await call.reject({
      status: options.status ?? 486,
      reason: options.reason ?? null,
      headers: _validateHeaders(options.headers),
    });
  }

  /**
   * Hang up the active call; valid in any state.
   *
   * The BYE carries the headers given to `setHangupHeaders()`, if any.
   */
  async hangup(): Promise<void> {
    const call = this.#requireCall();
    // Local hangup of a still-ringing dial is a stop, not a failure; the establishment watcher
    // stays quiet on the close it causes.
    this.#hangupRequested = true;
    await call.hangup();
  }

  /**
   * Set the custom headers for the message that ends the active call.
   *
   * A contact-center platform reads its routing instructions from the BYE the bot sends: where the
   * caller goes next, and why. The stack keeps the headers and sends them however the call ends:
   * on the BYE from `hangup()` or `disconnect()` (which is how a pipeline's `EndFrame` ends it),
   * on the BYE sent when the call receives no audio for `rtpTimeout` seconds, and on this side's
   * answer when the far end hangs up first. Call it at any time once the call is answered; each
   * call replaces the headers set before.
   *
   * The headers belong to the active call only and are dropped when it ends.
   *
   * @example
   * await connection.setHangupHeaders({ "X-RouteType": "queue", "X-RouteValue": "billing" });
   *
   * @param headers Header names to values, or null to send none.
   * @throws Error No call is active, or it is not answered yet; or a header name or value that
   *   cannot go on the wire.
   */
  async setHangupHeaders(headers: Record<string, string> | null): Promise<void> {
    const call = this.#requireCall();
    if (!this._answered) {
      throw new Error("SIPConnection: hang-up headers need an answered call");
    }
    await call.setHangupHeaders(_validateHeaders(headers));
  }

  /** Send DTMF digits on the active call. */
  async sendDtmf(digits: string): Promise<void> {
    const call = this.#requireCall();
    await call.sendDtmf(digits);
  }

  /** Put the active call on hold. */
  async hold(): Promise<void> {
    const call = this.#requireCall();
    await call.hold();
  }

  /** Resume the active call from hold. */
  async resume(): Promise<void> {
    const call = this.#requireCall();
    await call.resume();
  }

  /**
   * Blind-transfer the active call (REFER).
   *
   * On success the call closes — that is the protocol, not an error.
   *
   * @param uri The SIP URI the far end should call.
   * @param options.headers Context for the party the far end calls, such as
   *   `{"User-to-User": "56a390f3;encoding=hex"}` or a case number in an `X-` header. They travel
   *   attached to `uri`, escaped, and the far end sets them on the call it places; whether it does
   *   is the far end's choice. null sends the bare URI.
   * @throws Error A header with an invalid name or value, or one that defines the call itself
   *   (From, To, Call-ID, Via, Contact and the like).
   * @throws TransferFailed The far end refused or the transfer failed.
   */
  async transfer(
    uri: string,
    options: { headers?: Record<string, string> | null } = {},
  ): Promise<void> {
    const call = this.#requireCall();
    await call.transfer(uri, { headers: _validateHeaders(options.headers) });
  }

  /**
   * Splice the active call together with a consult call.
   *
   * @param consult The connection holding the consultation leg.
   */
  async attendedTransfer(consult: SIPConnection): Promise<void> {
    const call = this.#requireCall();
    const consultCall = consult._call;
    if (consultCall === null) {
      throw new Error("consult SIPConnection has no active call");
    }
    await call.attendedTransfer(consultCall);
  }

  /**
   * Pick the registrar for an account that was given none.
   *
   * A registering account uses its own domain, so its registration and its calls travel on one
   * connection that the registration refresh keeps alive. Two accounts get no registrar, and their
   * calls go straight to the host in the address dialled: one that does not register, and one
   * whose `extraParams` already name the server.
   *
   * @param domain The account's registration domain; may carry a port.
   * @param transport The account's SIP transport: "udp", "tcp" or "tls".
   * @param regInterval Seconds between registration refreshes; 0 means the account does not
   *   register.
   * @param extraParams The account's raw stack parameters, or null.
   * @returns The registrar as `sip:<domain>;transport=<transport>`, or null for no registrar.
   */
  protected static _defaultRegistrar(
    domain: string,
    transport: string,
    regInterval: number,
    extraParams: readonly string[] | null,
  ): string | null {
    // The stack's raw account parameters that name the server every request is sent through:
    // `outbound` for one server, and `outbound1` / `outbound2` for a first and a second. An
    // account that sets any of them has chosen its own server.
    const raw = ["outbound=", "outbound1=", "outbound2="];
    if (regInterval === 0 || (extraParams ?? []).some((p) => raw.some((r) => p.startsWith(r)))) {
      return null;
    }
    return `sip:${domain};transport=${transport}`;
  }

  /**
   * A second connection on this account for a transfer/consult leg.
   *
   * Registration-less (`regInterval: 0`): the shared runtime caches one UserAgent per
   * address-of-record, so the sibling reuses this connection's already-registered UA to place the
   * outbound leg — no second binding to clobber the first. Both calls live in the one runtime,
   * which is all a Replaces splice needs (the stack resolves call handles globally, not per UA).
   * It also opts out of inbound routing (`routeInbound: false`) so an incoming call is never
   * handed to the consult leg while it is idle between connect and dial.
   *
   * The caller owns the returned connection's lifecycle: connect and dial it, and disconnect it
   * when done. See `SIPTransport.sipAttendedTransfer`.
   */
  consultConnection(): SIPConnection {
    const kwargs = this._accountKwargs;
    const sibling = new SIPConnection({
      regInterval: 0,
      routeInbound: false,
      user: kwargs.user as string,
      domain: kwargs.domain as string,
      password: kwargs.password as string,
      authUser: kwargs.authUser as string | null,
      transport: kwargs.transport as string,
      registrar: kwargs.registrar as string | null,
      audioCodecs: kwargs.audioCodecs as string[] | null,
      dtmfMode: kwargs.dtmfMode as string,
      mediaEncryption: kwargs.mediaEncryption as SIPMediaEncryption,
      extraParams: kwargs.extraParams as string[] | null,
    });
    // The sibling must present the SAME runtime-wide settings, or acquiring the already-running
    // runtime raises on a mismatch; share them verbatim.
    sibling._settings = this._settings;
    return sibling;
  }

  /**
   * Read received PCM from the active call.
   *
   * Non-blocking. Returns up to `maxBytes` of received PCM — whatever has arrived, not
   * all-or-nothing — and empty bytes when there is no call or nothing has arrived yet. A
   * renegotiation surfaces as the `media_restarted` event and an empty read.
   */
  readAudio(maxBytes: number): Uint8Array {
    const call = this._call;
    if (call === null) return new Uint8Array(0);
    try {
      return call.audio.read(maxBytes);
    } catch (e) {
      if (e instanceof AudioRestarted) {
        this.#emitMediaRestarted("audio");
        return new Uint8Array(0);
      }
      if (e instanceof AudioNotActive) return new Uint8Array(0);
      throw e;
    }
  }

  /**
   * Queue PCM for transmission on the active call.
   *
   * Non-blocking. Returns the number of bytes accepted — less than `pcm.length` when the transmit
   * buffer is full, in which case the remainder was not taken and should be offered again once the
   * transmit clock drains the buffer. Returns 0 with no call, transmit not up, or a renegotiation
   * in progress (which also fires `media_restarted`).
   */
  writeAudio(pcm: Uint8Array): number {
    const call = this._call;
    if (call === null) return 0;
    try {
      return call.audio.write(pcm);
    } catch (e) {
      if (e instanceof AudioRestarted) {
        this.#emitMediaRestarted("audio");
        return 0;
      }
      if (e instanceof AudioNotActive) return 0;
      throw e;
    }
  }

  /**
   * Discard audio that is written but not yet transmitted.
   *
   * The binding drains the transmit buffer on its next pacing tick, so at most one frame (~20 ms)
   * can still reach the wire. Quiet with no call or no audio — flushing nothing is not an error.
   */
  flushTx(): void {
    const call = this._call;
    if (call === null) return;
    try {
      call.audio.flushTx();
    } catch (e) {
      if (e instanceof AudioRestarted) {
        this.#emitMediaRestarted("audio");
        return;
      }
      if (e instanceof AudioNotActive) return;
      throw e;
    }
  }

  /**
   * Change the active call's video direction with a re-INVITE.
   *
   * `"sendrecv"` brings video up mid-call, `"inactive"` takes it down; the call must carry a video
   * stream (dialed or answered with video). Right after establishment the stack may refuse with
   * "retry shortly" while the ACK is still in flight.
   *
   * @throws Error No active call; or the binding's error, including the retry-shortly case and
   *   calls without a video stream.
   */
  async setVideoDirection(direction: string): Promise<void> {
    const call = this._call;
    if (call === null) throw new Error("SIPConnection has no active call");
    await call.setVideoDirection(direction);
  }

  /**
   * The active call's audio stream info, or null.
   *
   * The binding's `AudioInfo`: per-direction readiness, negotiated sample rates, and buffer
   * levels.
   */
  audioInfo(): AudioInfo | null {
    const call = this._call;
    if (call === null) return null;
    try {
      return call.audio.info();
    } catch (e) {
      if (e instanceof AudioRestarted) {
        this.#emitMediaRestarted("audio");
        return null;
      }
      if (e instanceof AudioNotActive) return null;
      throw e;
    }
  }

  /**
   * The next decoded video frame from the active call, or null.
   *
   * Non-blocking; a slow reader is skipped forward to the newest frame. Returns null when video is
   * not active on the call.
   */
  readVideoFrame(): VideoFrame | null {
    const call = this._call;
    if (call === null) return null;
    try {
      return call.video.readFrame();
    } catch (e) {
      if (e instanceof VideoRestarted) {
        this.#emitMediaRestarted("video");
        return null;
      }
      if (e instanceof VideoNotActive) return null;
      throw e;
    }
  }

  /**
   * Queue one packed I420 frame for transmission.
   *
   * Non-blocking. Returns false when the frame was refused — no call, video not active, or a
   * renegotiation gap.
   */
  writeVideoFrame(i420: Uint8Array): boolean {
    const call = this._call;
    if (call === null) return false;
    try {
      return call.video.writeFrame(i420);
    } catch (e) {
      if (e instanceof VideoRestarted) {
        this.#emitMediaRestarted("video");
        return false;
      }
      if (e instanceof VideoNotActive) return false;
      throw e;
    }
  }

  /** Ask the far end for a keyframe; a no-op without active video. */
  async requestKeyframe(): Promise<void> {
    const call = this._call;
    if (call === null) return;
    try {
      await call.video.requestKeyframe();
    } catch (e) {
      rethrowIfCancelled(e);
      if (e instanceof VideoNotActive || e instanceof VideoRestarted) return;
      throw e;
    }
  }

  #requireCall(): Call {
    if (this._call === null) throw new Error("SIPConnection has no active call");
    return this._call;
  }

  /**
   * How this connection sends DTMF: "rtpevent", "info", or "auto".
   *
   * Fixed at construction — a SIP account property, not a per-send choice.
   */
  get dtmfMode(): string {
    return this._account.dtmfMode;
  }

  /**
   * Whether the active call's audio is encrypted with SRTP.
   *
   * True once the stack reports the audio stream secured, which happens as the call is
   * established; false before that, on an unencrypted call, and without a call.
   */
  get mediaEncrypted(): boolean {
    return this._call !== null && Boolean(this._call.mediaEncrypted);
  }

  /** `"in"` or `"out"` for the active call, null without one. */
  get callDirection(): "in" | "out" | null {
    if (this._call === null) return null;
    return this._callIncoming ? "in" : "out";
  }

  #callPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const call = this._call;
    const payload: Record<string, unknown> = { sessionId: call ? String(call.handle) : null };
    if (call !== null) {
      payload.sipCallId = call.callId;
      payload.direction = this._callIncoming ? "in" : "out";
      if (this._callIncoming) {
        payload.sipFrom = call.peer;
        payload.sipTo = this.aor;
        payload.displayName = null;
        payload.sipHeaders = { ...call.headers };
      } else {
        payload.origin = this.aor;
        payload.destination = call.peer;
      }
    }
    Object.assign(payload, extra);
    return payload;
  }

  #attachCall(call: Call, incoming: boolean): void {
    this._call = call;
    this._callIncoming = incoming;
    this.#callEstablished = false;
    this._answered = false;
    this.#audioRtp = false;
    this.#hangupRequested = false;

    const onEvent = (event: StackEvent): void => {
      this.#onCallEvent(call, event);
    };

    // Capture direction and session id now: #emit runs handlers as tasks, and the call may have
    // detached by the time one executes.
    const direction = incoming ? "in" : "out";
    const sessionId = String(call.handle);

    const onDtmf = (digitEvent: DigitEvent): void => {
      this.#emit("dtmf", digitEvent, sessionId);
    };

    const onInfo = (infoEvent: { contentType: string; body: Uint8Array }): void => {
      const payload = {
        sessionId,
        contentType: infoEvent.contentType,
        body: infoEvent.body,
      };
      this.#emit("info", payload);
    };

    const onWarning = (warning: unknown): void => {
      this.#emit("audio_warning", warning, direction, sessionId);
    };

    this.#callListener = onEvent;
    this.#dtmfListener = onDtmf;
    this.#infoListener = onInfo;
    this.#warningListener = onWarning;
    call.on(onEvent);
    call.onDtmf(onDtmf);
    call.onInfo(onInfo);
    call.onAudioWarning(onWarning);
  }

  #detachCall(): void {
    const call = this._call;
    if (call === null) return;
    if (this.#callListener !== null) call.off(this.#callListener);
    if (this.#dtmfListener !== null) call.offDtmf(this.#dtmfListener);
    if (this.#infoListener !== null) call.offInfo(this.#infoListener);
    if (this.#warningListener !== null) call.offAudioWarning(this.#warningListener);
    this._call = null;
    this.#callListener = null;
    this.#dtmfListener = null;
    this.#infoListener = null;
    this.#warningListener = null;
  }

  /** Relay one stack event for the active call; runs synchronously. */
  #onCallEvent(call: Call, event: StackEvent): void {
    if (this._call !== call) return;
    if (event.event === Event.CALL_RINGING || event.event === Event.CALL_PROGRESS) {
      this.#emit("call_progress", this.#callPayload());
    } else if (event.event === Event.CALL_ANSWERED) {
      // Outbound: the peer answered (200 OK). Inbound sets this in answer() instead —
      // CALL_ANSWERED is the outbound analog.
      logger.debug("SIP: call answered (CALL_ANSWERED)");
      this._answered = true;
      this.#maybeEmitConnected();
    } else if (event.event === Event.CALL_RTPESTAB) {
      // RTP established, fired once per stream with the media name — a voice bot's media path is
      // up when audio RTP flows.
      logger.debug(`SIP: RTP established for ${pyRepr(event.text)}`);
      if ((event.text ?? "") === "audio") {
        this.#audioRtp = true;
        this.#maybeEmitConnected();
      }
    } else if (event.event === Event.CALL_ESTABLISHED) {
      // SIP handshake complete. Not the connect trigger — connect gates on media (see
      // #maybeEmitConnected); logged for diagnostics.
      logger.debug("SIP: SIP handshake established (CALL_ESTABLISHED)");
    } else if (event.event === Event.CALL_HOLD) {
      this.#emit("remote_hold", this.#callPayload({ on: true }));
    } else if (event.event === Event.CALL_RESUME) {
      this.#emit("remote_hold", this.#callPayload({ on: false }));
    } else if (event.event === Event.CALL_REMOTE_SDP) {
      // Renegotiation traffic: an incoming re-INVITE offer or the peer's answer to ours (mid-call
      // video, direction changes). Only meaningful once connected — the initial offer and answer
      // fire this too and are not "updates".
      if (this.#callEstablished) {
        this.#emit("renegotiated", this.#callPayload({ sdp: event.text ?? "" }));
      }
    } else if (event.event === Event.CALL_CLOSED) {
      this.#finalStats = call.finalStats;
      let reason = event.text ?? "";
      if (call.closeCause === CloseCause.TIMEOUT) {
        reason = RTP_TIMEOUT_CLOSE_REASON;
        logger.warning(
          "SIP: closing the call: it received no audio for " +
            `${this._settings.rtpTimeout} s (rtp_timeout). The far end is gone, ` +
            "or its hang-up never arrived.",
        );
      }
      const payload = this.#callPayload({
        reason,
        established: this.#callEstablished,
        transferred: call.closeCause === CloseCause.TRANSFERRED,
      });
      this.#detachCall();
      this.#emit("call_closed", payload);
    }
  }

  /**
   * Emit `call_established` once media is up, exactly once.
   *
   * "Connected" for the transport means the media path is live, not just that the SIP handshake
   * finished: it fires on the later of the call being answered (`CALL_ANSWERED`, or our own
   * `answer()` for an inbound call) and the first audio RTP (`CALL_RTPESTAB`). Gating here on
   * audio RTP keeps the bot's greeting from clipping into a media path that is not yet up, and
   * gating on *answered* keeps an outbound bot from greeting over ringback / early media. Because
   * it does not require the SIP handshake, a call whose ACK never arrives but whose media flows
   * still signals connect — so its paired disconnect fires on close.
   */
  #maybeEmitConnected(): void {
    if (this.#callEstablished || !(this._answered && this.#audioRtp)) return;
    this.#callEstablished = true;
    logger.debug("SIP: media connected (answered + audio RTP)");
    this.#emit("call_established", this.#callPayload());
  }

  /** Turn an outbound call's typed failure into the call_failed event. */
  async #watchEstablished(call: Call): Promise<void> {
    try {
      await call.waitEstablished();
    } catch (e) {
      rethrowIfCancelled(e);
      if (!(e instanceof BaresipError)) throw e;
      if (this.#hangupRequested) return;
      await this._callEventHandler("call_failed", {
        sessionId: String(call.handle),
        error: e.constructor.name,
        message: e.message,
      });
    }
  }

  #emitMediaRestarted(kind: string): void {
    this.#emit("media_restarted", kind);
  }

  /** Fire an event from synchronous code, keeping the task alive. */
  #emit(eventName: string, ...args: unknown[]): void {
    const task = createTask(() => this._callEventHandler(eventName, ...args));
    this.#emitTasks.add(task);
    task.addDoneCallback(() => this.#emitTasks.delete(task));
  }
}
