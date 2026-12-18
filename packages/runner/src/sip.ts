// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/runner/sip.py

/**
 * The SIP account a bot registers with, for the development runner and for bots.
 *
 * Three ways to use it, from least to most involved:
 *
 * - **Normal.** Declare a `"sip"` factory in `transportParams` and call
 *   `createTransport()`:
 *
 *   ```ts
 *   const transportParams = {
 *     sip: () => new SIPParams({ audioInEnabled: true, audioOutEnabled: true }),
 *   };
 *
 *   async function bot(runnerArgs: RunnerArguments) {
 *     const transport = await createTransport(runnerArgs, transportParams);
 *   }
 *   ```
 *
 *   Under the development runner the arguments already carry the account. On
 *   Pipecat Cloud the bot receives plain `RunnerArguments`, and
 *   `createTransport` resolves the account itself: from
 *   `runnerArgs.body["sip_client"]` (what a Daily SIP trunk sends for each
 *   call) or from `SIP_USER`/`SIP_PASS`/`SIP_DOMAIN`. It never provisions a
 *   client.
 * - **Configured.** The same code reads deployment settings from the
 *   environment, listed below: media-NAT traversal, the registration interval,
 *   the fallback transport, logging. A bot that needs the account itself, to
 *   log its URI or to delete a client it provisioned, calls `configure()`,
 *   `sipRunnerArguments()` and `cleanup()` (example below).
 * - **Advanced.** Build `SIPRunnerArguments` or a `SIPConnection` by hand:
 *   codecs, the jitter buffer, an instance id, a network interface, DTMF mode.
 *
 * Functions:
 *
 * - configure(): Resolve the SIP account, in order: a `sip_client` block in
 *   the request body, the environment, or a temporary Daily SIP client it
 *   creates. Returns a SIPClientConfig.
 * - sipRunnerArguments(): Turn a resolved account plus the environment's SIP
 *   settings into the `SIPRunnerArguments` that `createTransport` takes.
 * - cleanup(): Delete a SIP client that configure() created.
 * - resolveMediaNatParams(): Resolve the baresip account `extraParams`,
 *   enabling `medianat=stun` by default for NAT traversal.
 * - parseJitterBuffer(): Parse `SIP_JITTER_BUFFER` into the receive
 *   jitter-buffer arguments.
 *
 * Environment variables:
 *
 * - SIP_USER / SIP_DOMAIN (optional) - Existing SIP account to use (along with
 *   SIP_PASS). A `sip_client` block in the request body takes precedence;
 *   without either, a temporary SIP client is created automatically.
 * - DAILY_API_KEY - Daily API key for SIP client creation (required when no
 *   account is provided).
 * - SIP_TRANSPORT (optional) - SIP transport protocol ("udp", "tcp", or "tls").
 *   Defaults to "udp" for an account from the environment and "tls" for a
 *   provisioned Daily SIP client or an account from the request body; a body
 *   that names its own `transport` wins over this variable. Over TLS the
 *   server's certificate is verified; SIP_CA_FILE names the CA certificate of a
 *   server with a private or self-signed one.
 * - SIP_REG_INTERVAL (optional) - Seconds between registration refreshes,
 *   default 240; 0 disables registration (trunk mode). A registered account
 *   sends every call through its registrar, on the connection the registration
 *   keeps alive, so the far end sees the registrar's address; an unregistered
 *   one calls the host in the address dialled.
 * - SIP_RTP_TIMEOUT (optional) - Seconds without received audio after which a
 *   call is closed as dead, so a hang-up that never arrives does not leave the
 *   session running; default 30, 0 turns it off.
 * - SIP_AUDIO_CODECS (optional) - Comma-separated codec preference list by
 *   stack name, e.g. "opus/48000/2,PCMU/8000/1".
 * - SIP_AUTH_USER (optional) - Digest username when it differs from the user
 *   part of the address (credential-list trunks).
 * - SIP_INSTANCE_ID (optional) - A stable UUID for RFC 5626 `+sip.instance`.
 * - SIP_MEDIA_ENCRYPTION (optional) - "none" (default) or "srtp". "srtp"
 *   encrypts every call and refuses a received call that offers no SRTP; "none"
 *   still encrypts a received call whose caller offers SRTP.
 * - SIP_EXTRA_PARAMS (optional) - Comma-separated raw baresip account
 *   parameters (`key=value`), passed verbatim; wins over SIP_STUN_SERVER.
 * - SIP_EXTRA_CONFIG (optional) - Semicolon-separated raw lines for the SIP
 *   stack's configuration (`key value`), passed verbatim: the escape hatch for
 *   stack settings with no variable of their own. "sip_verify_server no" turns
 *   TLS verification off, for a development server only.
 * - SIP_STUN_SERVER (optional) - STUN server for the default media-NAT traversal
 *   (medianat=stun, default stun.l.google.com); set to "off" to disable. Ignored
 *   when SIP_EXTRA_PARAMS is set. The address STUN reports does not reach the bot
 *   through a symmetric NAT; that deployment needs a peer that latches onto the
 *   bot's RTP source address, or medianat=turn via SIP_EXTRA_PARAMS.
 * - SIP_NET_INTERFACE (optional) - Restrict the stack to one local interface, by
 *   name or address: "127.0.0.1" for a registrar on loopback, or one address of
 *   a multi-homed host. Unset lets the OS pick the source address.
 * - SIP_PORT (optional) - A fixed local SIP port, for inbound calls over UDP and
 *   TCP. The stack opens the next port for TLS, but without a server certificate
 *   a peer cannot connect to it. Unset binds an ephemeral port, which suits a
 *   registering bot; set it for trunk mode (SIP_REG_INTERVAL=0) behind a carrier
 *   that routes to host:port.
 * - SIP_JITTER_BUFFER (optional) - The receive jitter buffer: "off",
 *   "fixed:MIN-MAX" or "adaptive:MIN-MAX" in milliseconds (a bare "MIN-MAX"
 *   means fixed). Unset selects the transport's default, a fixed 40-60 ms;
 *   the stack's own setting is "fixed:100-200".
 * - SIP_NATIVE_LOG_LEVEL (optional) - Lowest severity captured from the native
 *   SIP stack: "debug", "info", "warning" (default) or "error".
 * - SIP_TRACE (optional) - "true" logs every SIP message verbatim, auth
 *   material included. Never in production.
 *
 * DIVERGENCE: upstream's `aiohttp.ClientSession` argument is dropped; the
 * Daily REST helper uses `fetch`.
 *
 * Example, the configured layer:
 *
 * ```ts
 * import { cleanup, configure, sipRunnerArguments } from "@pipedog/runner/sip";
 * import { createTransport } from "@pipedog/runner/utils";
 *
 * async function bot(runnerArgs: RunnerArguments) {
 *   const config = await configure({ body: runnerArgs.body });
 *   try {
 *     const sipArgs = sipRunnerArguments(config, runnerArgs);
 *     const transport = await createTransport(sipArgs, transportParams);
 *     // ...
 *   } finally {
 *     await cleanup(config);
 *   }
 * }
 * ```
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { logger } from "@pipedog/core/utils/logger";
import { DailyRESTHelper, DailySIPClientParams } from "@pipedog/transport-daily/utils";
import { SIPMediaEncryption } from "@pipedog/transport-sip/media_encryption";

import { type RunnerArguments, SIPRunnerArguments } from "./types.ts";

function getenv(name: string): string | undefined {
  return (globalThis as any).process?.env?.[name];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * STUN server baresip uses to discover and advertise its public media address
 * (`medianat=stun`) when the user has not supplied their own
 * `SIP_EXTRA_PARAMS`. Override with `SIP_STUN_SERVER`; disable with
 * `SIP_STUN_SERVER=off`.
 */
export const DEFAULT_STUN_SERVER = "stun:stun.l.google.com:19302";

export interface SIPClientConfigOptions {
  /** SIP username. */
  user: string;
  /** SIP password. */
  password: string;
  /** SIP domain to register with. */
  domain: string;
  /** SIP transport protocol ("udp", "tcp", or "tls"). */
  transport: string;
  /** The account's dialable SIP URI (`null` when the account came from the environment). */
  sipUri?: string | null;
  /**
   * True when configure() created the account as an ephemeral Daily SIP client:
   * pass the config to cleanup() when done.
   */
  provisioned?: boolean;
}

/** Configuration returned when configuring a SIP account. */
export class SIPClientConfig {
  /** SIP username. */
  user: string;
  /** SIP password. */
  password: string;
  /** SIP domain to register with. */
  domain: string;
  /** SIP transport protocol ("udp", "tcp", or "tls"). */
  transport: string;
  /** The account's dialable SIP URI (`null` when the account came from the environment). */
  sipUri: string | null;
  /** True when configure() created the account as an ephemeral Daily SIP client. */
  provisioned: boolean;

  constructor(options: SIPClientConfigOptions) {
    this.user = options.user;
    this.password = options.password;
    this.domain = options.domain;
    this.transport = options.transport;
    this.sipUri = options.sipUri ?? null;
    this.provisioned = options.provisioned ?? false;
  }
}

export interface ConfigureOptions {
  /**
   * The session's request body (`runnerArgs.body`), read only for its
   * `sip_client` block; anything else is ignored.
   */
  body?: unknown;
  /** Daily API key. Defaults to DAILY_API_KEY. */
  apiKey?: string | null;
  /** Ephemeral client expiration time in hours. */
  clientExpDuration?: number;
  /** Username prefix for the ephemeral client. */
  prefix?: string;
}

/**
 * Configure the SIP account for a bot to register with.
 *
 * This function will, in order:
 * 1. Use the account in `body["sip_client"]` when the request body carries
 *    one with a `username` and `domain` (what a Daily SIP trunk sends for
 *    each call: `username`, `password`, `domain`, and optionally
 *    `transport` and `sip_uri`).
 * 2. Use an existing account from the SIP_USER/SIP_DOMAIN environment variables
 * 3. Create an ephemeral SIP client on your Daily domain if no account is provided
 *
 * An ephemeral client gets a random `<prefix>-<hex>` username and expires
 * on its own after `clientExpDuration` hours; delete it earlier with
 * cleanup() when the bot shuts down. It registers over TLS by default, as
 * does an account from the body, while an account from the environment
 * defaults to UDP; `SIP_TRANSPORT` overrides all three, and a body that
 * names its own `transport` wins over the variable.
 *
 * @param options Body, API key, client expiration (hours) and username prefix.
 * @returns The account plus, when provisioned through Daily or named in the
 *   body, its dialable sipUri.
 * @throws Error If no account is provided and DAILY_API_KEY is not set, or
 *   SIP client creation fails.
 */
export async function configure(options: ConfigureOptions = {}): Promise<SIPClientConfig> {
  const { body = null, clientExpDuration = 2.0, prefix = "pipecat" } = options;

  const bodyClient = isRecord(body) ? body.sip_client : null;
  if (isRecord(bodyClient) && bodyClient.username && bodyClient.domain) {
    const user = bodyClient.username as string;
    const domain = bodyClient.domain as string;
    return new SIPClientConfig({
      user,
      password: (bodyClient.password as string) || "",
      domain,
      transport: (bodyClient.transport as string) || getenv("SIP_TRANSPORT") || "tls",
      sipUri: (bodyClient.sip_uri as string) || `sip:${user}@${domain}`,
    });
  }

  const envUser = getenv("SIP_USER");
  const envDomain = getenv("SIP_DOMAIN");
  if (envUser && envDomain) {
    return new SIPClientConfig({
      user: envUser,
      password: getenv("SIP_PASS") ?? "",
      domain: envDomain,
      transport: getenv("SIP_TRANSPORT") ?? "udp",
    });
  }

  const apiKey = options.apiKey || getenv("DAILY_API_KEY");
  if (!apiKey) {
    throw new Error(
      "A SIP account is required: set SIP_USER/SIP_PASS/SIP_DOMAIN, or set " +
        "DAILY_API_KEY to provision a temporary Daily SIP client automatically. " +
        "Get your API key from https://dashboard.daily.co/developers",
    );
  }

  const dailyRestHelper = new DailyRESTHelper({
    dailyApiKey: apiKey,
    dailyApiUrl: getenv("DAILY_API_URL") ?? "https://api.daily.co/v1",
  });

  const username = `${prefix}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  logger.info(`Creating temporary Daily SIP client: ${username}`);
  const client = await dailyRestHelper.createSipClient(
    new DailySIPClientParams({
      username,
      expiresInSeconds: Math.trunc(clientExpDuration * 60 * 60),
    }),
  );
  logger.info(`Created Daily SIP client: ${client.sipUri}`);

  return new SIPClientConfig({
    user: client.username,
    password: client.password || "",
    domain: client.domain,
    transport: getenv("SIP_TRANSPORT") ?? "tls",
    sipUri: client.sipUri,
    provisioned: true,
  });
}

/**
 * Delete the SIP client that configure() created, if any.
 *
 * A no-op for accounts that came from the environment.
 *
 * @param config The configuration configure() returned.
 * @param options `apiKey`: Daily API key. Defaults to DAILY_API_KEY.
 */
export async function cleanup(
  config: SIPClientConfig,
  options: { apiKey?: string | null } = {},
): Promise<void> {
  if (!config.provisioned) return;

  const apiKey = options.apiKey || getenv("DAILY_API_KEY");
  if (!apiKey) return;

  const dailyRestHelper = new DailyRESTHelper({
    dailyApiKey: apiKey,
    dailyApiUrl: getenv("DAILY_API_URL") ?? "https://api.daily.co/v1",
  });
  try {
    await dailyRestHelper.deleteSipClient(config.user);
    logger.info(`Deleted Daily SIP client: ${config.user}`);
  } catch (e) {
    rethrowIfCancelled(e);
    // The client expires on its own; a failed delete must not turn a
    // clean shutdown into an error.
    logger.warning(`Failed to delete Daily SIP client ${config.user}: ${e}`);
  }
}

/**
 * Parse `SIP_JITTER_BUFFER` into `SIPConnection`'s jitter-buffer arguments.
 *
 * Accepted forms: `off`; `fixed:MIN-MAX` or `adaptive:MIN-MAX` with the range
 * in milliseconds; a bare `MIN-MAX`, which means fixed. Unset or empty selects
 * the transport's default (see `DEFAULT_JITTER_BUFFER` in
 * `@pipedog/transport-sip/connection`).
 *
 * @param spec The raw `SIP_JITTER_BUFFER` value, or `null`.
 * @returns `[mode, [min, max]]`, either or both `null` when not specified.
 * @throws Error (upstream's `ValueError`) The value is not one of the accepted forms.
 */
export function parseJitterBuffer(
  spec: string | null | undefined,
): [string | null, [number, number] | null] {
  if (spec === null || spec === undefined || !spec.trim()) return [null, null];
  const text = spec.trim().toLowerCase();
  if (text === "off") return ["off", null];
  let mode: string;
  let span: string;
  const colon = text.indexOf(":");
  if (colon < 0) {
    mode = "fixed";
    span = text;
  } else {
    mode = text.slice(0, colon);
    span = text.slice(colon + 1);
  }
  if (mode !== "fixed" && mode !== "adaptive") {
    throw new Error(`expected off, fixed:MIN-MAX or adaptive:MIN-MAX, got ${pyRepr(spec)}`);
  }
  const dash = span.indexOf("-");
  const lo = dash < 0 ? span.trim() : span.slice(0, dash).trim();
  const hi = dash < 0 ? "" : span.slice(dash + 1).trim();
  if (!(dash >= 0 && /^\d+$/.test(lo) && /^\d+$/.test(hi))) {
    throw new Error(`expected a MIN-MAX range in milliseconds, got ${pyRepr(spec)}`);
  }
  const loN = Number.parseInt(lo, 10);
  const hiN = Number.parseInt(hi, 10);
  if (!(loN > 0 && loN <= hiN)) {
    throw new Error(`MIN must be greater than 0 and no more than MAX, got ${pyRepr(spec)}`);
  }
  return [mode, [loN, hiN]];
}

/** Python's `repr()` of a string, for error messages. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return quote + value.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`) + quote;
}

/**
 * Resolve the baresip account `extraParams`, defaulting to STUN.
 *
 * `SIP_EXTRA_PARAMS` (`explicit`), if set, wins verbatim. Otherwise, unless
 * `SIP_STUN_SERVER` is "off"/"none"/empty, `medianat=stun` is enabled with that
 * STUN server (default stun.l.google.com) so baresip advertises the address the
 * STUN server reports back.
 *
 * That address reaches the bot behind an endpoint-independent NAT. Behind an
 * endpoint-dependent ("symmetric") NAT such as an AWS NAT Gateway it does not,
 * and the call needs either a peer that latches onto the bot's RTP source
 * address or `medianat=turn`, which only `SIP_EXTRA_PARAMS` can express: see
 * the NAT notes on `SIPConnection`.
 *
 * `ice` is deliberately not the default: against a non-ICE peer it gates media
 * and breaks audio, whereas `stun` runs plain RTP. It is on by default rather
 * than gated on NAT detection because a dev/deployed bot is behind NAT in the
 * common case; on a public-IP host it is harmless beyond a dependency on the
 * STUN server, which the logged message notes alongside the symmetric-NAT case.
 *
 * @param explicit The raw `SIP_EXTRA_PARAMS` value, or `null`.
 * @returns The account parameters as an array, or `null` for no extra params.
 */
export function resolveMediaNatParams(explicit: string | null | undefined): string[] | null {
  if (explicit) {
    const params = explicit
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p);
    return params.length > 0 ? params : null;
  }

  const stun = (getenv("SIP_STUN_SERVER") ?? DEFAULT_STUN_SERVER).trim();
  if (["", "off", "none", "false", "0"].includes(stun.toLowerCase())) return null;

  const stunUri = stun.startsWith("stun:") || stun.startsWith("stuns:") ? stun : `stun:${stun}`;
  logger.info(
    `SIP media-NAT: enabling medianat=stun via ${stunUri} by default. If a call has ` +
      "one-way or no audio, either this STUN server is unreachable (baresip logs " +
      "'medianat ... failed'), or a symmetric NAT (an AWS NAT Gateway) made the " +
      "advertised port unreachable and the bot received no RTP: the peer has to latch " +
      "onto the bot's RTP source address (on Twilio, the trunk's Symmetric RTP " +
      "setting), or set SIP_EXTRA_PARAMS=medianat=turn,stunserver=turn:HOST:3478," +
      "stunuser=USER,stunpass=PASS. Disable with SIP_STUN_SERVER=off.",
  );
  return ["medianat=stun", `stunserver=${stunUri}`];
}

/**
 * Turn a resolved account into the arguments `createTransport` takes.
 *
 * Applies the environment's SIP settings (`SIP_AUDIO_CODECS`,
 * `SIP_AUTH_USER`, `SIP_EXTRA_PARAMS`/`SIP_STUN_SERVER`, `SIP_REG_INTERVAL`,
 * `SIP_RTP_TIMEOUT`, `SIP_INSTANCE_ID`, `SIP_NATIVE_LOG_LEVEL`, `SIP_TRACE`,
 * `SIP_NET_INTERFACE`, `SIP_PORT`, `SIP_JITTER_BUFFER`,
 * `SIP_MEDIA_ENCRYPTION`, `SIP_EXTRA_CONFIG`) on top of the account, and
 * carries the session's runner arguments over from `runnerArgs` when given:
 * every field `RunnerArguments` declares. The development runner, its routes
 * and `createTransport()` all build their SIP arguments here, so a bot that
 * calls it gets exactly what they would.
 *
 * @param config The account, from `configure()`.
 * @param runnerArgs The session's arguments to carry over, if any.
 * @returns The SIP runner arguments.
 * @throws Error (upstream's `ValueError`) `SIP_REG_INTERVAL`, `SIP_RTP_TIMEOUT`
 *   or `SIP_PORT` is not an integer, `SIP_JITTER_BUFFER` is malformed, or
 *   `SIP_MEDIA_ENCRYPTION` names no known setting.
 */
export function sipRunnerArguments(
  config: SIPClientConfig,
  runnerArgs: RunnerArguments | null = null,
): SIPRunnerArguments {
  const parseInt10 = (raw: string): number => {
    // Python's int(): surrounding whitespace, a sign, digits and single underscores between them.
    if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(raw)) throw new Error("not an integer");
    return Number.parseInt(raw.replaceAll("_", ""), 10);
  };

  let regInterval: number;
  let rtpTimeout: number;
  try {
    regInterval = parseInt10(getenv("SIP_REG_INTERVAL") ?? "240");
    rtpTimeout = parseInt10(getenv("SIP_RTP_TIMEOUT") ?? "30");
  } catch (e) {
    rethrowIfCancelled(e);
    throw new Error("SIP_REG_INTERVAL and SIP_RTP_TIMEOUT must be integers (seconds)");
  }
  const sipPortRaw = getenv("SIP_PORT") || null;
  let sipPort: number | null = null;
  if (sipPortRaw !== null) {
    try {
      sipPort = parseInt10(sipPortRaw);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`SIP_PORT must be an integer, got ${pyRepr(sipPortRaw)}`);
    }
  }
  let jitterBufferMode: string | null;
  let jitterBufferMs: [number, number] | null;
  try {
    [jitterBufferMode, jitterBufferMs] = parseJitterBuffer(getenv("SIP_JITTER_BUFFER"));
  } catch (e) {
    rethrowIfCancelled(e);
    throw new Error(`SIP_JITTER_BUFFER: ${(e as Error).message}`);
  }
  let mediaEncryption: SIPMediaEncryption;
  try {
    mediaEncryption = SIPMediaEncryption.parse(
      getenv("SIP_MEDIA_ENCRYPTION") || SIPMediaEncryption.NONE,
    );
  } catch (e) {
    rethrowIfCancelled(e);
    throw new Error(`SIP_MEDIA_ENCRYPTION: ${(e as Error).message}`);
  }

  const codecs = getenv("SIP_AUDIO_CODECS");
  const extraConfig = getenv("SIP_EXTRA_CONFIG");
  const args = new SIPRunnerArguments({
    user: config.user,
    domain: config.domain,
    password: config.password,
    transport: config.transport,
    audioCodecs: codecs
      ? codecs
          .split(",")
          .map((c) => c.trim())
          .filter((c) => c)
      : null,
    authUser: getenv("SIP_AUTH_USER") ?? null,
    extraParams: resolveMediaNatParams(getenv("SIP_EXTRA_PARAMS")),
    regInterval,
    rtpTimeout,
    instanceId: getenv("SIP_INSTANCE_ID") ?? null,
    nativeLogLevel: getenv("SIP_NATIVE_LOG_LEVEL") ?? "warning",
    sipTrace: ["1", "true", "yes"].includes((getenv("SIP_TRACE") ?? "").toLowerCase()),
    netInterface: getenv("SIP_NET_INTERFACE") || null,
    sipPort,
    jitterBufferMode,
    jitterBufferMs,
    mediaEncryption,
    extraConfig: extraConfig
      ? extraConfig
          .split(";")
          .map((line) => line.trim())
          .filter((line) => line)
      : null,
    body: runnerArgs !== null ? runnerArgs.body : {},
    sessionId: runnerArgs !== null ? runnerArgs.sessionId : null,
  });
  if (runnerArgs !== null) {
    // Every field RunnerArguments declares (`dataclasses.fields(RunnerArguments)`).
    args.handleSigint = runnerArgs.handleSigint;
    args.handleSigterm = runnerArgs.handleSigterm;
    args.pipelineIdleTimeoutSecs = runnerArgs.pipelineIdleTimeoutSecs;
    args.body = runnerArgs.body;
    args.callData = runnerArgs.callData;
    args.sessionId = runnerArgs.sessionId;
    args.cliArgs = runnerArgs.cliArgs;
    args.fileStorage = runnerArgs.fileStorage;
  }
  return args;
}
