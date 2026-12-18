// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_runner_sip.py

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DailySIPClientObject } from "@pipedog/transport-daily/utils";
import { SIPMediaEncryption } from "@pipedog/transport-sip/media_encryption";
import { main, RunnerApp } from "../src/run.ts";
import {
  cleanup,
  configure,
  parseJitterBuffer,
  resolveMediaNatParams,
  SIPClientConfig,
  sipRunnerArguments,
} from "../src/sip.ts";
import { CallData, RunnerArguments, SIPRunnerArguments } from "../src/types.ts";

// `patch("pipecat.runner.sip.X", ...)` replaces a name in the module under test; Bun has no
// such hook, so the modules are replaced (`mock.module`) for the span of a test and restored.
const realDaily = { ...(await import("@pipedog/transport-daily/utils")) };
const realSip = { configure, cleanup };

const CLIENT = new DailySIPClientObject({
  username: "pipecat-abcd1234",
  domain: "mydomain.sip-us.daily.co",
  sipUri: "sip:pipecat-abcd1234@mydomain.sip-us.daily.co",
  password: "s3cretpass12",
  expiresAt: "2026-09-18T12:00:00.000Z",
});

const ENV_ACCOUNT = {
  SIP_USER: "1001",
  SIP_PASS: "secret",
  SIP_DOMAIN: "sip.example.com",
};

// The sip_client block of a Daily SIP-trunk notification, as pluot-core sends it.
const BODY_CLIENT = {
  username: "trunk-0a1b2c3d-9f8e7d6c5b4a3f2e",
  password: "per-call-secret",
  domain: "acme.sip-us.daily.co",
  sip_uri: "sip:trunk-0a1b2c3d-9f8e7d6c5b4a3f2e@acme.sip-us.daily.co",
  expires_at: "2026-10-08T12:00:00.000Z",
  transport: "udp",
  preferred_registrar_ip: "10.0.0.5",
};

const proc = (globalThis as any).process;
const savedEnv = { ...proc.env };
const savedExitCode = proc.exitCode;

/** `patch.dict("os.environ", env, clear=True)`: the environment becomes exactly `env`. */
function setEnv(env: Record<string, string>): void {
  for (const key of Object.keys(proc.env)) delete proc.env[key];
  Object.assign(proc.env, env);
}

afterEach(() => {
  setEnv(savedEnv as Record<string, string>);
  proc.exitCode = savedExitCode;
  mock.module("@pipedog/transport-daily/utils", () => realDaily);
  mock.module("../src/sip.ts", () => ({ ...realSip }));
});

interface HelperMock {
  /** `patch("pipecat.runner.sip.DailyRESTHelper")`'s class mock. */
  helperCls: ReturnType<typeof mock>;
  createSipClient: ReturnType<typeof mock>;
  deleteSipClient: ReturnType<typeof mock>;
}

/** Replace `DailyRESTHelper` with a mock class; every instance shares the same methods. */
function patchHelper(): HelperMock {
  const createSipClient = mock(async (_params: unknown) => CLIENT);
  const deleteSipClient = mock(async (_username: string) => true);
  const helperCls = mock((_options: unknown) => {});
  class HelperMock {
    createSipClient = createSipClient;
    deleteSipClient = deleteSipClient;
    constructor(options: unknown) {
      helperCls(options);
    }
  }
  mock.module("@pipedog/transport-daily/utils", () => ({
    ...realDaily,
    DailyRESTHelper: HelperMock,
  }));
  return { helperCls, createSipClient, deleteSipClient };
}

describe("TestConfigure", () => {
  test("test_env_account_used_as_is", async () => {
    setEnv(ENV_ACCOUNT);
    const { helperCls } = patchHelper();

    const config = await configure();

    expect(helperCls).not.toHaveBeenCalled();
    expect(config.user).toBe("1001");
    expect(config.password).toBe("secret");
    expect(config.domain).toBe("sip.example.com");
    expect(config.transport).toBe("udp");
    expect(config.sipUri).toBeNull();
    expect(config.provisioned).toBe(false);
  });

  test("test_provisions_ephemeral_client", async () => {
    setEnv({ DAILY_API_KEY: "test-key" });
    const { createSipClient } = patchHelper();

    const config = await configure({ clientExpDuration: 1.0 });

    const params = createSipClient.mock.calls[0]![0] as any;
    expect(params.username.startsWith("pipecat-")).toBe(true);
    expect(params.expiresInSeconds).toBe(3600);
    expect(config.user).toBe("pipecat-abcd1234");
    expect(config.password).toBe("s3cretpass12");
    expect(config.domain).toBe("mydomain.sip-us.daily.co");
    expect(config.transport).toBe("tls");
    expect(config.sipUri).toBe("sip:pipecat-abcd1234@mydomain.sip-us.daily.co");
    expect(config.provisioned).toBe(true);
  });

  test("test_provisions_with_custom_prefix", async () => {
    setEnv({ DAILY_API_KEY: "test-key" });
    const { createSipClient } = patchHelper();

    await configure({ prefix: "mybot" });

    const params = createSipClient.mock.calls[0]![0] as any;
    expect(params.username.startsWith("mybot-")).toBe(true);
  });

  test("test_no_account_and_no_api_key_raises", async () => {
    setEnv({});
    let error: unknown;
    try {
      await configure();
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toContain("DAILY_API_KEY");
  });

  test("test_body_account_wins_over_env_and_never_provisions", async () => {
    setEnv({ ...ENV_ACCOUNT, DAILY_API_KEY: "test-key" });
    const { helperCls } = patchHelper();

    const config = await configure({ body: { sip_client: BODY_CLIENT } });

    expect(helperCls).not.toHaveBeenCalled();
    expect(config.user).toBe(BODY_CLIENT.username);
    expect(config.password).toBe("per-call-secret");
    expect(config.domain).toBe("acme.sip-us.daily.co");
    expect(config.transport).toBe("udp");
    expect(config.sipUri).toBe(BODY_CLIENT.sip_uri);
    expect(config.provisioned).toBe(false);
  });

  test("test_body_password_optional_and_sip_uri_composed", async () => {
    const client = { username: "u1", domain: "d.example" };
    setEnv({});
    const config = await configure({ body: { sip_client: client } });

    expect(config.password).toBe("");
    expect(config.sipUri).toBe("sip:u1@d.example");
  });

  test("test_body_transport_precedence", async () => {
    const client = { username: "u1", domain: "d.example" };
    setEnv({});
    expect((await configure({ body: { sip_client: client } })).transport).toBe("tls");
    setEnv({ SIP_TRANSPORT: "tcp" });
    expect((await configure({ body: { sip_client: client } })).transport).toBe("tcp");
    expect(
      (await configure({ body: { sip_client: { ...client, transport: "udp" } } })).transport,
    ).toBe("udp");
  });

  test("test_body_without_a_usable_account_falls_through", async () => {
    for (const body of [null, {}, { sip_client: null }, { sip_client: { username: "only" } }]) {
      setEnv(ENV_ACCOUNT);
      const { helperCls } = patchHelper();
      const config = await configure({ body });
      expect(config.user).toBe("1001");
      expect(helperCls).not.toHaveBeenCalled();
    }
  });
});

describe("TestSipRunnerArguments", () => {
  const CONFIG = new SIPClientConfig({
    user: "u1",
    password: "p1",
    domain: "d.example",
    transport: "tcp",
    sipUri: "sip:u1@d.example",
  });

  test("test_maps_account_and_defaults_with_empty_environment", () => {
    setEnv({});
    const args = sipRunnerArguments(CONFIG);

    expect(args).toBeInstanceOf(SIPRunnerArguments);
    expect([args.user, args.password, args.domain, args.transport]).toEqual([
      "u1",
      "p1",
      "d.example",
      "tcp",
    ]);
    expect(args.audioCodecs).toBeNull();
    expect(args.authUser).toBeNull();
    expect(args.extraParams).toEqual(["medianat=stun", "stunserver=stun:stun.l.google.com:19302"]);
    expect(args.regInterval).toBe(240);
    expect(args.rtpTimeout).toBe(30);
    expect(args.instanceId).toBeNull();
    expect(args.nativeLogLevel).toBe("warning");
    expect(args.sipTrace).toBe(false);
    expect(args.netInterface).toBeNull();
    expect(args.sipPort).toBeNull();
    expect(args.jitterBufferMode).toBeNull();
    expect(args.jitterBufferMs).toBeNull();
    expect(args.mediaEncryption).toBe(SIPMediaEncryption.NONE);
    expect(args.extraConfig).toBeNull();
    expect(args.body).toEqual({});
    expect(args.sessionId).toBeNull();
    expect(args.handleSigint).toBe(false);
    expect(args.cliArgs).toBeNull();
  });

  test("test_applies_every_environment_setting", () => {
    setEnv({
      SIP_AUDIO_CODECS: "opus/48000/2, PCMU/8000/1",
      SIP_AUTH_USER: "digest-user",
      SIP_EXTRA_PARAMS: "medianat=turn,stunserver=turn:t:3478",
      SIP_REG_INTERVAL: "240",
      SIP_RTP_TIMEOUT: "30",
      SIP_INSTANCE_ID: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
      SIP_NATIVE_LOG_LEVEL: "debug",
      SIP_TRACE: "true",
      SIP_NET_INTERFACE: "127.0.0.1",
      SIP_PORT: "5060",
      SIP_JITTER_BUFFER: "adaptive:20-100",
      SIP_MEDIA_ENCRYPTION: "SRTP",
      SIP_EXTRA_CONFIG: "sip_verify_server no; rtp_ports 20000-20100;",
    });
    const args = sipRunnerArguments(CONFIG);

    expect(args.audioCodecs).toEqual(["opus/48000/2", "PCMU/8000/1"]);
    expect(args.authUser).toBe("digest-user");
    expect(args.extraParams).toEqual(["medianat=turn", "stunserver=turn:t:3478"]);
    expect(args.regInterval).toBe(240);
    expect(args.rtpTimeout).toBe(30);
    expect(args.instanceId).toBe("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0");
    expect(args.nativeLogLevel).toBe("debug");
    expect(args.sipTrace).toBe(true);
    expect(args.netInterface).toBe("127.0.0.1");
    expect(args.sipPort).toBe(5060);
    expect(args.jitterBufferMode).toBe("adaptive");
    expect(args.jitterBufferMs).toEqual([20, 100]);
    expect(args.mediaEncryption).toBe(SIPMediaEncryption.SRTP);
    expect(args.extraConfig).toEqual(["sip_verify_server no", "rtp_ports 20000-20100"]);
  });

  test("test_without_runner_args_keeps_the_base_defaults", () => {
    setEnv({});
    const args = sipRunnerArguments(CONFIG);

    const defaults = new RunnerArguments();
    for (const name of Object.keys(defaults)) {
      expect((args as any)[name], name).toEqual((defaults as any)[name]);
    }
  });

  test("test_carries_the_session_over", () => {
    const session: Record<string, unknown> = {
      handleSigint: true,
      handleSigterm: true,
      pipelineIdleTimeoutSecs: null,
      body: { sip_client: BODY_CLIENT, call: { From: "+1" } },
      callData: new CallData({ callId: "CA1" }),
      sessionId: "call-1",
      cliArgs: { verbose: 1 },
      fileStorage: {},
    };
    const base = new RunnerArguments();
    const defaults = new RunnerArguments();
    for (const [name, value] of Object.entries(session)) {
      expect(value, name).not.toEqual((defaults as any)[name]);
      (base as any)[name] = value;
    }
    setEnv({});
    const args = sipRunnerArguments(CONFIG, base);

    for (const [name, value] of Object.entries(session)) {
      expect((args as any)[name], name).toBe(value);
    }
  });

  test("test_carries_every_base_field", () => {
    // Covers fields added to RunnerArguments later, too.
    const base = new RunnerArguments();
    const sentinels: Record<string, object> = {};
    for (const name of Object.keys(base)) sentinels[name] = {};
    for (const [name, sentinel] of Object.entries(sentinels)) (base as any)[name] = sentinel;
    setEnv({});
    const args = sipRunnerArguments(CONFIG, base);

    for (const [name, sentinel] of Object.entries(sentinels)) {
      expect((args as any)[name], name).toBe(sentinel);
    }
  });

  test("test_sip_arguments_carry_the_session_but_not_their_account", () => {
    const old = new SIPRunnerArguments({
      user: "old",
      domain: "old.example",
      password: "old-secret",
      transport: "tls",
      sipPort: 5070,
      sessionId: "call-9",
    });
    setEnv({});
    const args = sipRunnerArguments(CONFIG, old);

    expect([args.user, args.domain, args.password, args.transport, args.sipPort]).toEqual([
      "u1",
      "d.example",
      "p1",
      "tcp",
      null,
    ]);
    expect(args.sessionId).toBe("call-9");
  });

  test("test_rejects_malformed_environment", () => {
    for (const [env, name] of [
      [{ SIP_REG_INTERVAL: "soon" }, "SIP_REG_INTERVAL"],
      [{ SIP_JITTER_BUFFER: "fixed:60-40" }, "SIP_JITTER_BUFFER"],
      [{ SIP_PORT: "five" }, "SIP_PORT"],
      [{ SIP_MEDIA_ENCRYPTION: "dtls" }, "SIP_MEDIA_ENCRYPTION"],
    ] as const) {
      setEnv(env);
      expect(() => sipRunnerArguments(CONFIG)).toThrow(name);
    }
  });
});

describe("TestCleanup", () => {
  test("test_deletes_provisioned_client", async () => {
    const config = new SIPClientConfig({
      user: "pipecat-abcd1234",
      password: "s3cretpass12",
      domain: "mydomain.sip-us.daily.co",
      transport: "tls",
      provisioned: true,
    });
    setEnv({ DAILY_API_KEY: "test-key" });
    const { deleteSipClient } = patchHelper();

    await cleanup(config);

    expect(deleteSipClient).toHaveBeenCalledTimes(1);
    expect(deleteSipClient).toHaveBeenCalledWith("pipecat-abcd1234");
  });

  test("test_env_account_is_left_alone", async () => {
    const config = new SIPClientConfig({
      user: "1001",
      password: "secret",
      domain: "sip.example.com",
      transport: "udp",
    });
    setEnv({ DAILY_API_KEY: "test-key" });
    const { helperCls } = patchHelper();

    await cleanup(config);

    expect(helperCls).not.toHaveBeenCalled();
  });

  test("test_delete_failure_does_not_raise", async () => {
    const config = new SIPClientConfig({
      user: "pipecat-abcd1234",
      password: "s3cretpass12",
      domain: "mydomain.sip-us.daily.co",
      transport: "tls",
      provisioned: true,
    });
    setEnv({ DAILY_API_KEY: "test-key" });
    const { deleteSipClient } = patchHelper();
    deleteSipClient.mockImplementation(async () => {
      throw new Error("boom");
    });

    await cleanup(config); // must not raise
  });
});

describe("TestResolveMediaNatParams", () => {
  const STUN = ["medianat=stun", "stunserver=stun:stun.l.google.com:19302"];

  test("test_explicit_params_win_verbatim", () => {
    // SIP_EXTRA_PARAMS takes over unchanged; no default is added.
    const result = resolveMediaNatParams("medianat=ice,stunserver=stun:x:3478");
    expect(result).toEqual(["medianat=ice", "stunserver=stun:x:3478"]);
  });

  test("test_default_enables_stun", () => {
    setEnv({});
    expect(resolveMediaNatParams(null)).toEqual(STUN);
  });

  test("test_stun_server_off_disables", () => {
    setEnv({ SIP_STUN_SERVER: "off" });
    expect(resolveMediaNatParams(null)).toBeNull();
  });

  test("test_custom_stun_server", () => {
    setEnv({ SIP_STUN_SERVER: "stun:stun.example.com:3478" });
    expect(resolveMediaNatParams(null)).toEqual([
      "medianat=stun",
      "stunserver=stun:stun.example.com:3478",
    ]);
  });

  test("test_bare_stun_server_gets_scheme", () => {
    // A server given without a URI scheme is normalized to stun:host:port.
    setEnv({ SIP_STUN_SERVER: "stun.example.com:3478" });
    expect(resolveMediaNatParams(null)).toEqual([
      "medianat=stun",
      "stunserver=stun:stun.example.com:3478",
    ]);
  });
});

const PROVISIONED_CONFIG = new SIPClientConfig({
  user: "pipecat-abcd1234",
  password: "s3cretpass12",
  domain: "mydomain.sip-us.daily.co",
  transport: "tls",
  sipUri: "sip:pipecat-abcd1234@mydomain.sip-us.daily.co",
  provisioned: true,
});

describe("TestParseJitterBuffer", () => {
  test("test_unset_or_empty_keeps_the_stack_default", () => {
    expect(parseJitterBuffer(null)).toEqual([null, null]);
    expect(parseJitterBuffer("  ")).toEqual([null, null]);
  });

  test("test_off", () => {
    expect(parseJitterBuffer("off")).toEqual(["off", null]);
  });

  test("test_mode_with_range", () => {
    expect(parseJitterBuffer("fixed:40-60")).toEqual(["fixed", [40, 60]]);
    expect(parseJitterBuffer("Adaptive: 20 - 100")).toEqual(["adaptive", [20, 100]]);
  });

  test("test_bare_range_means_fixed", () => {
    expect(parseJitterBuffer("40-60")).toEqual(["fixed", [40, 60]]);
  });

  test("test_rejects_malformed_values", () => {
    for (const spec of [
      "sometimes:20-40",
      "fixed",
      "fixed:20",
      "fixed:60-40",
      "fixed:0-40",
      "20",
    ]) {
      expect(() => parseJitterBuffer(spec), spec).toThrow();
    }
  });
});

describe("TestRunSip", () => {
  // The runner's direct SIP mode: env parsing and the cleanup-in-finally contract.
  let configureMock: ReturnType<typeof mock>;
  let cleanupMock: ReturnType<typeof mock>;

  beforeEach(() => {
    configureMock = mock(async (_options: unknown) => PROVISIONED_CONFIG);
    cleanupMock = mock(async (_config: unknown) => {});
  });

  /** Run the runner's `main()` with `-t sip -d`. */
  async function runSip(
    env: Record<string, string>,
    bot: ReturnType<typeof mock>,
    options: { runnerBody?: string; fileStorage?: object } = {},
  ): Promise<void> {
    const argv = ["-t", "sip", "-d"];
    if (options.runnerBody) argv.push("--runner-body", options.runnerBody);
    const app = new RunnerApp();
    app.setBotModule({
      bot: bot as any,
      ...(options.fileStorage ? { createFileStorage: () => options.fileStorage as any } : {}),
    });
    mock.module("../src/sip.ts", () => ({
      ...realSip,
      configure: configureMock,
      cleanup: cleanupMock,
    }));
    setEnv(env);
    await main({ argv, app });
  }

  test("test_non_integer_reg_interval_exits", async () => {
    const bot = mock(async (_args: unknown) => {});
    await runSip({ SIP_REG_INTERVAL: "not-an-int" }, bot);

    // `SystemExit`: the process exit code is set.
    expect(proc.exitCode).toBe(1);
    expect(bot).not.toHaveBeenCalled();
    expect(cleanupMock).not.toHaveBeenCalled(); // failed before provisioning's try/finally
  });

  test("test_malformed_jitter_buffer_exits", async () => {
    const bot = mock(async (_args: unknown) => {});
    await runSip({ SIP_JITTER_BUFFER: "fixed:60-40" }, bot);

    expect(proc.exitCode).toBe(1);
    expect(bot).not.toHaveBeenCalled();
    expect(cleanupMock).not.toHaveBeenCalled(); // failed before provisioning's try/finally
  });

  test("test_cleanup_runs_when_bot_raises", async () => {
    const bot = mock(async (_args: unknown) => {
      throw new Error("bot boom");
    });
    const env = {
      SIP_REG_INTERVAL: "900",
      SIP_RTP_TIMEOUT: "45",
      SIP_NET_INTERFACE: "127.0.0.1",
      SIP_JITTER_BUFFER: "adaptive:20-100",
    };
    await expect(runSip(env, bot)).rejects.toThrow("bot boom");

    expect(cleanupMock).toHaveBeenCalledTimes(1); // cleanup runs in finally even on bot error
    const runnerArgs = bot.mock.calls[0]![0] as SIPRunnerArguments;
    expect(runnerArgs.regInterval).toBe(900);
    expect(runnerArgs.rtpTimeout).toBe(45);
    expect(runnerArgs.netInterface).toBe("127.0.0.1");
    expect(runnerArgs.jitterBufferMode).toBe("adaptive");
    expect(runnerArgs.jitterBufferMs).toEqual([20, 100]);
    expect(runnerArgs.handleSigint).toBe(true);
  });

  test("test_runner_body_file_reaches_configure_and_the_bot", async () => {
    const bot = mock(async (_args: unknown) => {});
    const body = { sip_client: BODY_CLIENT, dialout: { to: "sip:callee@example.com" } };
    const file = join(mkdtempSync(join(tmpdir(), "pipedog-sip-")), "body.json");
    writeFileSync(file, JSON.stringify(body));
    await runSip({}, bot, { runnerBody: file });

    expect((configureMock.mock.calls[0]![0] as any).body).toEqual(body);
    const runnerArgs = bot.mock.calls[0]![0] as RunnerArguments;
    expect(runnerArgs.body).toEqual(body);
    expect(runnerArgs.sessionId).not.toBeNull();
  });

  test("test_upload_storage_reaches_the_bot", async () => {
    const bot = mock(async (_args: unknown) => {});
    const storage = {};
    await runSip({}, bot, { fileStorage: storage });

    expect((bot.mock.calls[0]![0] as RunnerArguments).fileStorage).toBe(storage);
  });
});
