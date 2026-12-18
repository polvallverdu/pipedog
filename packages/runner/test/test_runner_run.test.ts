// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_runner_run.py

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "@pipedog/asyncio";
import { type FileStorage, LocalFileStorage } from "@pipedog/core/utils/file_storage";
import { logger } from "@pipedog/core/utils/logger";
import { isOriginAllowed } from "@pipedog/core/utils/security/allowed_origins";
import { generateSessionTokens, livekitCredentials } from "../src/livekit.ts";
import {
  _deps,
  _resetRunnerGlobals,
  _webrtcHandlers,
  type BotModule,
  RunnerApp,
  TRANSPORT_ROUTE_DEPENDENCIES,
} from "../src/run.ts";
import { serve } from "../src/serve.ts";
import {
  LiveKitRunnerArguments,
  type RunnerArguments,
  SIPRunnerArguments,
  WebSocketRunnerArguments,
} from "../src/types.ts";

// `patch("pipecat.runner.sip.DailyRESTHelper")` replaces a name in a module under test, and
// `patch.object(run.uvicorn, "run")` the server; Bun has no such hook, so the modules are
// replaced (`mock.module`) and restored. The real `serve` is kept for the WebSocket tests.
const realServe = serve;
const realDaily = { ...(await import("@pipedog/transport-daily/utils")) };
const fakeServe = mock(async (_app: RunnerApp, _options?: unknown) => ({
  host: "localhost",
  port: 7860,
  url: "http://localhost:7860",
  close: async () => {},
}));
mock.module("../src/serve.ts", () => ({ serve: fakeServe }));

const proc = (globalThis as any).process;
const realDeps = { ..._deps };
afterEach(() => {
  Object.assign(_deps, realDeps);
  mock.module("@pipedog/transport-daily/utils", () => realDaily);
});

// The route dependency groups the runner checks, e.g. "daily" or "telephony".
const ROUTE_GROUPS = Object.keys(TRANSPORT_ROUTE_DEPENDENCIES);

// A module that can't be imported, to make a transport unavailable.
const MISSING_MODULE = "pipecat_test_missing_module";

// Prefixes of the environment the runner reads, cleared so a developer's .env doesn't leak in.
const RUNNER_ENV_PREFIXES = ["DAILY_", "LIVEKIT_", "PIPECAT_", "SIP_"];

const ALL_TRANSPORTS = [
  "webrtc",
  "daily",
  "livekit",
  "twilio",
  "telnyx",
  "plivo",
  "exotel",
  "amazon_connect",
  "websocket",
  "moq",
  "sip",
];

type BotMock = ReturnType<typeof mock<(runnerArgs: RunnerArguments) => Promise<unknown>>>;

/** A bot file, as the runner finds it. */
function botModule(
  bot?: (runnerArgs: RunnerArguments) => Promise<unknown>,
  createFileStorage?: () => FileStorage | null,
): BotModule & { bot: BotMock } {
  return {
    bot: mock(bot ?? (async (_runnerArgs: RunnerArguments) => {})),
    ...(createFileStorage ? { createFileStorage } : {}),
  };
}

/** A bot file's `createFileStorage()` returning the given backend. */
function storageFactory(storage: FileStorage | null): () => FileStorage | null {
  return () => storage;
}

type StorageMock = FileStorage & {
  save: ReturnType<typeof mock>;
  delete: ReturnType<typeof mock>;
};

/** A stand-in uploads backend whose `save` and `delete` are mocks. */
function fakeStorage(save: (name: string, contents: Uint8Array) => Promise<string>): StorageMock {
  return {
    save: mock(save),
    delete: mock(async (_url: string) => {}),
  } as unknown as StorageMock;
}

async function waitUntil(condition: () => boolean, timeout = 5.0): Promise<void> {
  const deadline = Date.now() / 1000 + timeout;
  while (!condition()) {
    if (Date.now() / 1000 > deadline) throw new Error("timed out waiting for the condition");
    await sleep(0.01);
  }
}

/** What a test sends to the app, like Starlette's `TestClient`. */
class Client {
  constructor(readonly app: RunnerApp) {}

  get(path: string): Promise<Response> {
    return this.app.fetch(new Request(`http://testserver${path}`));
  }

  post(
    path: string,
    options: {
      json?: unknown;
      content?: string;
      files?: { file: [string, string] };
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...options.headers };
    let body: string | FormData | undefined;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["content-type"] = "application/json";
    } else if (options.content !== undefined) {
      body = options.content;
    } else if (options.files) {
      body = new FormData();
      const [name, contents] = options.files.file;
      body.append("file", new File([contents], name));
    }
    return this.app.fetch(
      new Request(`http://testserver${path}`, { method: "POST", headers, body }),
    );
  }
}

interface Runner {
  app: RunnerApp;
  /** The bot, a mock. */
  bot: BotMock;
  /** The logger's `error` and `info`, as mocks. */
  logger: { error: ReturnType<typeof spyOn>; info: ReturnType<typeof spyOn> };
  /** The mock standing in for the server: called once if `main()` got as far as serving. */
  server: typeof fakeServe;
  output: string;
  /** What the WebRTC request handler was constructed with. */
  webrtcHandlers: { iceServers: unknown }[];
  client(): Client;
}

interface RunnerOptions {
  /** Route dependency groups whose modules are importable, the rest are not. `null` keeps the real dependencies. */
  enabled?: Iterable<string> | null;
  /** The bot file. Defaults to one whose `bot` is a mock; `null` has none. */
  module?: BotModule | null;
  /** Environment variables to set. */
  env?: Record<string, string>;
}

/**
 * Run the development runner's `main()` without starting the server.
 *
 * `body` runs while the environment and the dependencies are still patched; the
 * `Runner` is returned afterwards for what it was given.
 */
async function runner(
  argv: string[] = [],
  options: RunnerOptions = {},
  body?: (r: Runner) => Promise<void> | void,
): Promise<Runner> {
  const module = options.module === undefined ? botModule() : options.module;
  const enabled = options.enabled === null ? null : new Set(options.enabled ?? ROUTE_GROUPS);
  const savedEnv = { ...proc.env };
  const savedExitCode = proc.exitCode;
  const savedDependencies = { ...TRANSPORT_ROUTE_DEPENDENCIES };
  const savedWrite = proc.stdout.write;
  const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
  const infoSpy = spyOn(logger, "info").mockImplementation(() => {});
  const warningSpy = spyOn(logger, "warning").mockImplementation(() => {});
  const debugSpy = spyOn(logger, "debug").mockImplementation(() => {});
  let output = "";
  try {
    for (const name of Object.keys(proc.env)) {
      if (RUNNER_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) delete proc.env[name];
    }
    Object.assign(proc.env, options.env ?? {});
    if (enabled !== null) {
      for (const group of ROUTE_GROUPS) {
        TRANSPORT_ROUTE_DEPENDENCIES[group] = enabled.has(group) ? [] : [MISSING_MODULE];
      }
    }
    proc.stdout.write = (chunk: string | Uint8Array): boolean => {
      output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      return true;
    };
    _resetRunnerGlobals();
    const app = new RunnerApp({ botModule: module });
    fakeServe.mockClear();
    await main({ argv, app, handleSignals: false });
    const handler = _webrtcHandlers.get(app) as { _iceServers: unknown } | undefined;
    const r: Runner = {
      app,
      bot: module?.bot as BotMock,
      logger: { error: errorSpy, info: infoSpy },
      server: fakeServe,
      get output() {
        return output;
      },
      webrtcHandlers: handler ? [{ iceServers: handler._iceServers }] : [],
      client: () => new Client(app),
    };
    if (body) await body(r);
    return r;
  } finally {
    proc.stdout.write = savedWrite;
    for (const key of Object.keys(proc.env)) delete proc.env[key];
    Object.assign(proc.env, savedEnv);
    proc.exitCode = savedExitCode;
    for (const key of Object.keys(TRANSPORT_ROUTE_DEPENDENCIES)) {
      delete TRANSPORT_ROUTE_DEPENDENCIES[key];
    }
    Object.assign(TRANSPORT_ROUTE_DEPENDENCIES, savedDependencies);
    for (const spy of [errorSpy, infoSpy, warningSpy, debugSpy]) spy.mockRestore();
  }
}

function routePaths(app: RunnerApp): Set<string> {
  return new Set(app.routes.map((route) => route.path));
}

/**
 * Connect to `path` on a served app; resolves with the close code once the
 * server closes the socket, or "accepted" if the connection was opened.
 */
async function connect(
  app: RunnerApp,
  path: string,
  headers: Record<string, string> = {},
): Promise<number | "accepted"> {
  const server = await realServe(app, { host: "127.0.0.1", port: 0 });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers } as any);
    return await new Promise((resolve, reject) => {
      let opened = false;
      ws.addEventListener("open", () => {
        opened = true;
      });
      ws.addEventListener("close", (event) => {
        // The bot stub returns at once, so an accepted socket closes with 1000.
        resolve(event.code === 4003 ? 4003 : opened ? "accepted" : event.code);
      });
      ws.addEventListener("error", () => {
        if (!opened) reject(new Error("connection failed"));
      });
    });
  } finally {
    await server.close();
  }
}

/** The arguments the bot was last called with. */
function lastBotArgs<T = RunnerArguments>(bot: BotMock): T {
  return bot.mock.calls[bot.mock.calls.length - 1]![0] as unknown as T;
}

const { main } = await import("../src/run.ts");

describe("TestTransportRoutes", () => {
  // Each transport's routes exist only when its dependencies are installed.

  test("test_each_transport_needs_its_modules", async () => {
    const telephony = ["twilio", "telnyx", "plivo", "exotel", "amazon_connect", "websocket"];
    const cases: Record<string, string[]> = {
      "@pipedog/transport-daily": ["daily"],
      "@pipedog/transport-smallwebrtc": ["webrtc"],
      "@pipedog/transport-livekit": ["livekit"],
      "@pipedog/transport-websocket": telephony,
      "@pipedog/transport-moq": ["moq"],
      "@pipedog/transport-sip/transport": ["sip"],
    };
    await runner([], { enabled: null }, async (r) => {
      const client = r.client();
      const status = async () => ((await (await client.get("/status")).json()) as any).transports;
      const available: string[] = await status();
      for (const [module, transports] of Object.entries(cases)) {
        _deps.isModuleAvailable = (name) => name !== module && realDeps.isModuleAvailable(name);
        expect(await status(), module).toEqual(available.filter((t) => !transports.includes(t)));
      }
    });
  });

  test("test_a_transport_needs_every_one_of_its_modules", async () => {
    await runner([], { enabled: null }, async (r) => {
      const saved = { ...TRANSPORT_ROUTE_DEPENDENCIES };
      try {
        Object.assign(TRANSPORT_ROUTE_DEPENDENCIES, {
          websocket: ["@pipedog/asyncio", MISSING_MODULE],
          daily: ["@pipedog/asyncio", "@pipedog/core"],
        });
        const status = ((await (await r.client().get("/status")).json()) as any).transports;
        expect(status).not.toContain("websocket");
        expect(status).toContain("daily");
      } finally {
        Object.assign(TRANSPORT_ROUTE_DEPENDENCIES, saved);
      }
    });
  });

  test("test_telephony_providers_share_the_telephony_dependencies", async () => {
    await runner([], { enabled: ["websocket"] }, async (r) => {
      expect(((await (await r.client().get("/status")).json()) as any).transports).toEqual([
        "websocket",
      ]);
    });
    await runner([], { enabled: ["telephony"] }, async (r) => {
      expect(((await (await r.client().get("/status")).json()) as any).transports).toEqual([
        "twilio",
        "telnyx",
        "plivo",
        "exotel",
        "amazon_connect",
      ]);
    });
  });

  test("test_webrtc_routes_are_skipped_when_aiortc_is_missing", async () => {
    // WebRTC routes should be optional when the webrtc extra is not installed.
    const r = await runner([], { enabled: ROUTE_GROUPS.filter((g) => g !== "webrtc") });
    expect(routePaths(r.app).has("/api/offer")).toBe(false);
    expect(r.webrtcHandlers).toEqual([]);
    expect(r.logger.info).not.toHaveBeenCalled();
  });

  test("test_webrtc_routes_are_registered_when_webrtc_is_available", async () => {
    const r = await runner();
    const paths = routePaths(r.app);
    expect(paths.has("/api/offer")).toBe(true);
    expect(paths.has("/files/{filename:path}")).toBe(true);
  });

  test("test_download_file_404s_when_downloads_folder_unconfigured", async () => {
    // GET /files/<name> 404s cleanly, rather than 500ing on a stale attribute name.
    await runner([], {}, async (r) => {
      const response = await r.client().get("/files/report.txt");
      expect(response.status).toBe(404);
    });
  });

  test("test_download_file_serves_file_from_downloads_folder", async () => {
    // GET /files/<name> serves the file when a downloads folder is configured.
    const tmpdirPath = mkdtempSync(join(tmpdir(), "runner-dl-"));
    try {
      writeFileSync(join(tmpdirPath, "report.txt"), "hello");
      await runner(["--downloads-folder", tmpdirPath], {}, async (r) => {
        const response = await r.client().get("/files/report.txt");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("hello");
      });
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  test("test_webrtc_handler_gets_no_ice_servers_when_unconfigured", async () => {
    // The bot peer keeps its previous behaviour when nothing is configured.
    const r = await runner();
    expect(r.webrtcHandlers[0]!.iceServers).toBeNull();
  });

  test("test_webrtc_handler_gets_the_configured_ice_servers", async () => {
    // Configured STUN and TURN servers must reach the bot's peer connection.
    const turn =
      '{"urls": "turn:turn.example.com:3478", "username": "user", "credential": "secret"}';
    const r = await runner(["--ice-servers", "stun:stun.l.google.com:19302", turn]);
    const { IceServer } = await import("@pipedog/transport-smallwebrtc/connection");
    expect(r.webrtcHandlers[0]!.iceServers).toEqual([
      new IceServer({ urls: "stun:stun.l.google.com:19302" }),
      new IceServer({ urls: "turn:turn.example.com:3478", username: "user", credential: "secret" }),
    ]);
  });

  test("test_websocket_routes_are_skipped_when_websocket_is_missing", async () => {
    // Plain WebSocket routes should be optional.
    const r = await runner([], { enabled: ROUTE_GROUPS.filter((g) => g !== "websocket") });
    expect(routePaths(r.app).has("/ws-client")).toBe(false);
  });

  test("test_websocket_routes_are_registered_when_websocket_is_available", async () => {
    const r = await runner();
    expect(routePaths(r.app).has("/ws-client")).toBe(true);
  });

  test("test_telephony_routes_are_skipped_when_websocket_is_missing", async () => {
    // Telephony WebSocket routes should be optional.
    const r = await runner([], { enabled: ROUTE_GROUPS.filter((g) => g !== "telephony") });
    expect(routePaths(r.app).has("/ws")).toBe(false);
  });

  test("test_telephony_routes_are_registered_when_websocket_is_available", async () => {
    const r = await runner();
    expect(routePaths(r.app).has("/ws")).toBe(true);
  });

  test("test_selected_telephony_transport_serves_the_provider_webhook", async () => {
    await runner(["-t", "twilio", "-x", "example.ngrok.io"], {}, async (r) => {
      const response = await r.client().post("/");
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('<Stream url="wss://example.ngrok.io/ws">');
    });
  });

  test("test_daily_routes_are_skipped_when_daily_is_missing", async () => {
    const r = await runner([], { enabled: ROUTE_GROUPS.filter((g) => g !== "daily") });
    const paths = routePaths(r.app);
    expect(paths.has("/daily")).toBe(false);
    expect(paths.has("/daily-dialin-webhook")).toBe(false);
  });

  // The Daily transport is not ported, so `-t daily` is refused and /daily and
  // /daily-dialin-webhook are never registered.
  test.todo(
    "test_daily_routes_are_registered_when_daily_is_available (needs unported module @pipedog/runner/daily)",
  );
  test.todo(
    "test_daily_dialin_webhook_answers_when_enabled (needs unported module @pipedog/runner/daily)",
  );
});

describe("TestSIPRoutes", () => {
  // The SIP trunk webhook and /start with transport "sip".

  const SIP_CLIENT = {
    username: "trunk-0a1b2c3d-9f8e7d6c5b4a3f2e",
    password: "per-call-secret",
    domain: "acme.sip-us.daily.co",
    transport: "udp",
  };

  const notification = (overrides: Record<string, unknown> = {}) => ({
    event: "sip_trunk.incoming",
    trunk: { id: "trunk-1", trunk_name: "support" },
    sip_client: SIP_CLIENT,
    call: { sipCallIdHeader: "call-abc", From: "+15550001", To: "sip:x" },
    domain: "acme",
    ...overrides,
  });

  test("test_trunk_webhook_is_skipped_when_sip_is_missing", async () => {
    const r = await runner(["-t", "sip"], { enabled: ROUTE_GROUPS.filter((g) => g !== "sip") });
    expect(routePaths(r.app).has("/daily-sip-trunk-webhook")).toBe(false);
  });

  test("test_trunk_webhook_is_registered", async () => {
    const r = await runner(["-t", "sip"]);
    expect(routePaths(r.app).has("/daily-sip-trunk-webhook")).toBe(true);
  });

  test("test_trunk_webhook_rejects_non_json", async () => {
    const r = await runner(["-t", "sip"], {}, async (r) => {
      const response = await r.client().post("/daily-sip-trunk-webhook", {
        content: "not json",
        headers: { "Content-Type": "application/json" },
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as any).detail).toBe("Invalid JSON payload");
    });
    expect(r.bot).not.toHaveBeenCalled();
  });

  test("test_trunk_webhook_acknowledges_the_test_probe_without_starting", async () => {
    const r = await runner(["-t", "sip"], {}, async (r) => {
      const response = await r
        .client()
        .post("/daily-sip-trunk-webhook", { json: { event: "sip_trunk.test", timestamp: 1 } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "OK" });
    });
    expect(r.bot).not.toHaveBeenCalled();
  });

  test("test_trunk_webhook_never_falls_back_to_the_environment_account", async () => {
    const env = { SIP_USER: "1001", SIP_PASS: "secret", SIP_DOMAIN: "sip.example.com" };
    const r = await runner(["-t", "sip"], { env }, async (r) => {
      for (const body of [
        notification({ sip_client: null }),
        notification({ sip_client: { username: "u", domain: "d" } }),
        notification({ call: {} }),
      ]) {
        const response = await r.client().post("/daily-sip-trunk-webhook", { json: body });
        expect(response.status).toBe(400);
        expect(((await response.json()) as any).detail).toContain("sip_client");
      }
    });
    expect(r.bot).not.toHaveBeenCalled();
  });

  test("test_trunk_webhook_starts_the_bot_on_the_notified_account", async () => {
    const body = notification();
    const r = await runner(["-t", "sip"], {}, async (r) => {
      const response = await r.client().post("/daily-sip-trunk-webhook", { json: body });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "OK", sessionId: "call-abc" });
      await waitUntil(() => r.bot.mock.calls.length > 0);
    });

    expect(r.bot).toHaveBeenCalledTimes(1);
    const runnerArgs = lastBotArgs<SIPRunnerArguments>(r.bot);
    expect(runnerArgs).toBeInstanceOf(SIPRunnerArguments);
    expect(runnerArgs.user).toBe(SIP_CLIENT.username);
    expect(runnerArgs.password).toBe("per-call-secret");
    expect(runnerArgs.domain).toBe("acme.sip-us.daily.co");
    expect(runnerArgs.transport).toBe("udp");
    expect(runnerArgs.body).toEqual(body);
    expect(runnerArgs.sessionId).toBe("call-abc");
    expect(runnerArgs.handleSigint).toBe(false);
  });

  test("test_start_sip_starts_the_bot_from_the_body_account", async () => {
    const r = await runner([], {}, async (r) => {
      const response = await r
        .client()
        .post("/start", { json: { transport: "sip", body: { sip_client: SIP_CLIENT } } });
      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect("sessionId" in result).toBe(true);
      await waitUntil(() => r.bot.mock.calls.length > 0);
      const runnerArgs = lastBotArgs<SIPRunnerArguments>(r.bot);
      expect(runnerArgs).toBeInstanceOf(SIPRunnerArguments);
      expect(runnerArgs.user).toBe(SIP_CLIENT.username);
      expect(runnerArgs.body).toEqual({ sip_client: SIP_CLIENT });
      expect(runnerArgs.sessionId).toBe(result.sessionId);
    });
    expect(r.bot).toHaveBeenCalledTimes(1);
  });

  test("test_start_sip_without_any_account_is_a_400", async () => {
    const helperCls = mock((_options: unknown) => {});
    class HelperMock {
      constructor(options: unknown) {
        helperCls(options);
      }
    }
    mock.module("@pipedog/transport-daily/utils", () => ({
      ...realDaily,
      DailyRESTHelper: HelperMock,
    }));
    const r = await runner([], {}, async (r) => {
      const response = await r.client().post("/start", { json: { transport: "sip" } });
      expect(response.status).toBe(400);
      expect(((await response.json()) as any).detail).toContain("SIP account");
    });
    expect(helperCls).not.toHaveBeenCalled();
    expect(r.bot).not.toHaveBeenCalled();
  });

  // `-t daily` is refused: the Daily transport is not ported.
  test.todo(
    "test_start_sip_is_rejected_by_a_daily_only_server (needs unported module @pipedog/runner/daily)",
  );

  test("pipedog: /start for sip is rejected by a server restricted to another transport", async () => {
    const r = await runner(["-t", "webrtc"], {}, async (r) => {
      const response = await r
        .client()
        .post("/start", { json: { transport: "sip", body: { sip_client: SIP_CLIENT } } });
      expect(response.status).toBe(400);
      expect(((await response.json()) as any).detail).toContain("not allowed");
    });
    expect(r.bot).not.toHaveBeenCalled();
  });
});

describe("TestStartupMessage", () => {
  test("test_sip_lists_start_and_the_trunk_webhook", async () => {
    const r = await runner(["-t", "sip"]);
    expect(r.output).toContain("Bot ready! (SIP)");
    expect(r.output).toContain("POST http://localhost:7860/start");
    expect(r.output).toContain("http://localhost:7860/daily-sip-trunk-webhook");

    const disabled = await runner(["-t", "sip"], {
      enabled: ROUTE_GROUPS.filter((g) => g !== "sip"),
    });
    expect(disabled.output).toContain("SIP disabled");
  });

  test("test_all_transports_shows_open_url_and_transport_status", async () => {
    const r = await runner([], { enabled: ["telephony", "websocket"] });

    // The install hints name pipedog packages, not pipecat extras.
    expect(r.output).toContain(
      "\n" +
        "🚀 Bot ready!\n" +
        "   → Open: http://localhost:7860\n" +
        "   → Enabled transports: telephony, websocket\n" +
        "   → Disabled transports: daily (not ported to pipedog yet), " +
        "livekit (install @pipedog/transport-livekit), " +
        "webrtc (install @pipedog/transport-smallwebrtc), " +
        "moq (not ported to pipedog yet), " +
        "sip (install @pipedog/transport-sip)\n" +
        "   → Allowed origins: all (no restriction)\n" +
        "\n",
    );
  });

  test("test_all_transports_omits_disabled_status_when_all_enabled", async () => {
    const r = await runner();

    expect(r.output).toContain(
      "\n" +
        "🚀 Bot ready!\n" +
        "   → Open: http://localhost:7860\n" +
        "   → Enabled transports: daily, livekit, webrtc, telephony, websocket, moq, sip\n" +
        "   → Allowed origins: all (no restriction)\n" +
        "\n",
    );
  });

  test("test_webrtc_uses_root_open_url", async () => {
    const r = await runner(["-t", "webrtc"]);

    expect(r.output).toContain("   → Open: http://localhost:7860\n");
    expect(r.output).not.toContain("7860/client");
  });

  test.todo("test_daily_uses_root_open_url (needs unported module @pipedog/runner/daily)");

  test("test_loopback_host_prints_no_mobile_link", async () => {
    const r = await runner(["-t", "webrtc", "--host", "127.0.0.1"]);
    expect(r.output).not.toContain("Mobile");
  });

  // DIVERGENCE: no QR encoder is bundled, so only the link is printed.
  test.skip("test_network_host_prints_mobile_link_and_qr (no QR encoder is bundled)", () => {});

  test("pipedog: network host prints the mobile link", async () => {
    const r = await runner(["-t", "webrtc", "--host", "192.168.1.20"]);

    expect(r.output).toContain("   → Mobile: pipecat://connect?url=http://192.168.1.20:7860\n");
  });

  test("test_all_interfaces_uses_lan_address", async () => {
    const os = proc.getBuiltinModule("node:os");
    const interfaces = spyOn(os, "networkInterfaces").mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "10.0.0.5" }],
    });
    try {
      const r = await runner(["--host", "0.0.0.0"]);
      expect(r.output).toContain("   → Mobile: pipecat://connect?url=http://10.0.0.5:7860\n");
    } finally {
      interfaces.mockRestore();
    }
  });

  test.todo(
    "test_daily_mobile_link_names_no_transport (needs unported module @pipedog/runner/daily)",
  );

  test("test_telephony_keeps_provider_endpoint_details", async () => {
    const r = await runner(["-t", "twilio", "-x", "example.ngrok.io"]);

    expect(r.output).toContain("   → Open: http://localhost:7860\n");
    expect(r.output).toContain("   → XML webhook: http://localhost:7860/\n");
    expect(r.output).toContain("   → WebSocket:   ws://localhost:7860/ws\n");
  });
});

describe("TestStartRoute", () => {
  test("test_start_rejects_disabled_transport_before_running_bot", async () => {
    const r = await runner(
      [],
      { enabled: ROUTE_GROUPS.filter((g) => g !== "daily") },
      async (r) => {
        const response = await r.client().post("/start", { json: { transport: "daily" } });

        expect(response.status).toBe(400);
        expect(((await response.json()) as any).detail).toBe(
          "Transport 'daily' is disabled in this runner environment. " +
            "Check the startup banner for enabled transports.",
        );
      },
    );
    expect(r.bot).not.toHaveBeenCalled();
  });

  test("pipedog: /start for an unported transport says so when its routes are forced on", async () => {
    await runner([], {}, async (r) => {
      const response = await r.client().post("/start", { json: { transport: "daily" } });
      expect(response.status).toBe(400);
      expect(((await response.json()) as any).detail).toContain("not ported to pipedog yet");
    });
  });
});

describe("TestFileUploadsRoute", () => {
  // POST /files must always be registered so an unconfigured uploads folder
  // fails with a clear 503 from the handler itself, rather than 404ing on the
  // exact path and falling through to a redirect.

  test("test_registers_the_route_even_without_storage_configured", async () => {
    const r = await runner();
    expect(routePaths(r.app).has("/files")).toBe(true);
  });

  test("test_returns_503_directly_when_storage_not_configured", async () => {
    await runner([], {}, async (r) => {
      const response = await r.client().post("/files", { files: { file: ["a.txt", "hi"] } });

      expect(response.status).toBe(503);
    });
  });

  test("test_saves_file_when_storage_is_configured", async () => {
    const storage = fakeStorage(async () => "pipecat:abc123");
    const module = botModule(undefined, storageFactory(storage));

    await runner([], { module }, async (r) => {
      const response = await r.client().post("/files", { files: { file: ["a.txt", "hello"] } });

      expect(response.status).toBe(200);
      expect(((await response.json()) as any).source).toEqual({
        type: "url",
        url: "pipecat:abc123",
      });
    });
  });

  test("test_storage_save_failure_returns_clean_500", async () => {
    // A backend-specific save error (not just OSError) becomes a clean 500.
    const storage = fakeStorage(async () => {
      throw new Error("AccessDenied: no PutObject");
    });
    const module = botModule(undefined, storageFactory(storage));

    await runner([], { module }, async (r) => {
      const response = await r.client().post("/files", { files: { file: ["a.txt", "hello"] } });

      expect(response.status).toBe(500);
      expect(((await response.json()) as any).detail).toBe("Failed to save file");
    });
  });
});

describe("TestFileStorage", () => {
  // The uploads backend comes from the bot module's `createFileStorage()`
  // when it defines one, falling back to `-u/--uploads-folder` local storage.

  /**
   * Start a session and return the arguments the bot got.
   *
   * DIVERGENCE: upstream starts a Daily session; the Daily transport is not
   * ported, so a LiveKit session, which also starts the bot at once, is used.
   */
  async function startBot(argv: string[], module: BotModule): Promise<RunnerArguments> {
    const env = {
      LIVEKIT_URL: "wss://test.livekit.cloud",
      LIVEKIT_API_KEY: "key",
      LIVEKIT_API_SECRET: "secret",
    };
    const r = await runner(argv, { module, env }, async (r) => {
      const response = await r.client().post("/start", { json: { transport: "livekit" } });
      expect(response.status).toBe(200);
      await waitUntil(() => r.bot.mock.calls.length > 0);
    });
    return lastBotArgs(r.bot);
  }

  test("test_bot_module_factory_wins_over_the_uploads_folder_flag", async () => {
    const storage = fakeStorage(async () => "x");
    const module = botModule(undefined, storageFactory(storage));

    const runnerArgs = await startBot(["-u", "/tmp/uploads"], module);

    expect(runnerArgs.fileStorage).toBe(storage);
  });

  test("test_factory_returning_none_disables_uploads_despite_the_flag", async () => {
    const module = botModule(undefined, storageFactory(null));

    const runnerArgs = await startBot(["-u", "/tmp/uploads"], module);

    expect(runnerArgs.fileStorage).toBeNull();
  });

  test("test_uploads_folder_flag_backs_uploads_with_local_storage", async () => {
    const uploadsFolder = mkdtempSync(join(tmpdir(), "runner-up-"));
    try {
      const runnerArgs = await startBot(["-u", uploadsFolder], botModule());

      expect(runnerArgs.fileStorage).toBeInstanceOf(LocalFileStorage);
    } finally {
      rmSync(uploadsFolder, { recursive: true, force: true });
    }
  });

  test("test_no_factory_and_no_flag_disables_uploads", async () => {
    // No bot in the main module nor in the working directory.
    const emptyDir = mkdtempSync(join(tmpdir(), "runner-empty-"));
    const cwd = proc.cwd();
    proc.chdir(emptyDir);
    try {
      await runner([], { module: null }, async (r) => {
        const response = await r.client().post("/files", { files: { file: ["a.txt", "hi"] } });

        expect(response.status).toBe(503);
      });
    } finally {
      proc.chdir(cwd);
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test("test_async_factory_is_rejected_loudly", async () => {
    const module = botModule(undefined, (async () => ({})) as unknown as () => null);

    // DIVERGENCE: the storage is resolved on first use rather than by `main()`, so a bot
    // module that awaits `main()` at its top level can still be found.
    const r = await runner([], { module });
    await expect(r.app.getFileStorage()).rejects.toThrow(TypeError);
  });
});

describe("TestSessionScopedUploads", () => {
  // POST /sessions/{session_id}/files mirrors Pipecat Cloud's session-scoped
  // routes; a session's uploads are tracked and deleted when the session ends.

  test("test_unknown_session_404s", async () => {
    const storage = fakeStorage(async () => "x");
    const module = botModule(undefined, storageFactory(storage));
    await runner([], { module }, async (r) => {
      const response = await r
        .client()
        .post("/sessions/nope/files", { files: { file: ["a.txt", "hi"] } });

      expect(response.status).toBe(404);
    });
    expect(storage.save).not.toHaveBeenCalled();
  });

  test("test_active_session_upload_is_saved", async () => {
    const storage = fakeStorage(async () => "pipecat:abc123");
    const module = botModule(undefined, storageFactory(storage));

    await runner([], { module }, async (r) => {
      const client = r.client();
      const sessionId = (
        (await (await client.post("/start", { json: { transport: "webrtc" } })).json()) as any
      ).sessionId;
      const response = await client.post(`/sessions/${sessionId}/files`, {
        files: { file: ["a.txt", "hi"] },
      });

      expect(response.status).toBe(200);
      expect(((await response.json()) as any).source).toEqual({
        type: "url",
        url: "pipecat:abc123",
      });
    });
  });

  test("test_session_files_route_wins_over_webrtc_session_proxy", async () => {
    // The upload route answers before the catch-all /sessions/{session_id}/{path:path}
    // proxy, or uploads would get swallowed by the proxy's 200 stub.
    await runner([], {}, async (r) => {
      const client = r.client();
      const sessionId = (
        (await (await client.post("/start", { json: { transport: "webrtc" } })).json()) as any
      ).sessionId;
      const response = await client.post(`/sessions/${sessionId}/files`, {
        files: { file: ["a.txt", "hi"] },
      });

      // The upload handler answers (503: storage unconfigured), not the proxy (200).
      expect(response.status).toBe(503);
    });
  });
});

describe("TestBotSessionCleanup", () => {
  // A session's uploads are deleted, and its routes closed, when its bot ends.

  let released = false;
  let sessionIds: string[] = [];
  let storage: StorageMock;

  function setUp(): void {
    released = false;
    sessionIds = [];
    storage = fakeStorage(async (name) => `pipecat:${name}`);
  }

  function module(error?: Error): BotModule {
    return botModule(async (runnerArgs) => {
      sessionIds.push(runnerArgs.sessionId as string);
      while (!released) await sleep(0.01);
      if (error) throw error;
    }, storageFactory(storage));
  }

  const LIVEKIT_ENV = {
    LIVEKIT_URL: "wss://test.livekit.cloud",
    LIVEKIT_API_KEY: "key",
    LIVEKIT_API_SECRET: "secret",
  };

  /**
   * Start a session, without a room, and return its uploads route.
   *
   * DIVERGENCE: upstream starts a Daily session; the Daily transport is not
   * ported, so a LiveKit session, which also runs the bot as a tracked session, is used.
   */
  async function startSession(client: Client): Promise<string> {
    const response = await client.post("/start", { json: { transport: "livekit" } });
    expect(response.status).toBe(200);
    await waitUntil(() => sessionIds.length > 0);
    return `/sessions/${sessionIds[sessionIds.length - 1]}/files`;
  }

  async function upload(client: Client, path: string, name: string): Promise<number> {
    return (await client.post(path, { files: { file: [name, "hi"] } })).status;
  }

  test("test_session_end_deletes_uploads_and_releases_session", async () => {
    setUp();
    await runner([], { module: module(), env: LIVEKIT_ENV }, async (r) => {
      const client = r.client();
      const files = await startSession(client);
      // The flat upload goes first: had it been tracked, it would be deleted first.
      expect(await upload(client, "/files", "flat.txt")).toBe(200);
      expect(await upload(client, files, "a.txt")).toBe(200);
      expect(await upload(client, files, "b.txt")).toBe(200);

      released = true;
      await waitUntil(() => storage.delete.mock.calls.length >= 2);

      expect(await upload(client, files, "c.txt")).toBe(404);
    });

    const deleted = storage.delete.mock.calls.map((call) => call[0]);
    expect(deleted).toEqual(["pipecat:a.txt", "pipecat:b.txt"]);
  });

  test("test_cleanup_runs_even_when_the_bot_raises", async () => {
    setUp();
    await runner([], { module: module(new Error("boom")), env: LIVEKIT_ENV }, async (r) => {
      const client = r.client();
      const files = await startSession(client);
      expect(await upload(client, files, "a.txt")).toBe(200);

      released = true;
      await waitUntil(() => storage.delete.mock.calls.length >= 1);

      expect(await upload(client, files, "b.txt")).toBe(404);
    });

    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith("pipecat:a.txt");
  });

  test("test_delete_failure_is_swallowed", async () => {
    // A backend delete error must not stop the session's other deletions.
    setUp();
    let calls = 0;
    storage.delete = mock(async (_url: string) => {
      if (calls++ === 0) throw new Error("AccessDenied");
    });
    await runner([], { module: module(), env: LIVEKIT_ENV }, async (r) => {
      const client = r.client();
      const files = await startSession(client);
      expect(await upload(client, files, "a.txt")).toBe(200);
      expect(await upload(client, files, "b.txt")).toBe(200);

      released = true;
      await waitUntil(() => storage.delete.mock.calls.length >= 2);
    });

    const deleted = storage.delete.mock.calls.map((call) => call[0]);
    expect(deleted).toEqual(["pipecat:a.txt", "pipecat:b.txt"]);
  });
});

describe("TestLiveKitRunnerRoutes", () => {
  const LIVEKIT_ENV = ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "LIVEKIT_ROOM_NAME"];
  let saved: Record<string, string | undefined> = {};
  const clear = () => {
    saved = Object.fromEntries(LIVEKIT_ENV.map((k) => [k, process.env[k]]));
    for (const k of LIVEKIT_ENV) delete process.env[k];
  };
  const restore = () => {
    for (const k of LIVEKIT_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  test("test_livekit_credentials_raises_when_unconfigured", () => {
    clear();
    try {
      expect(() => livekitCredentials()).toThrow("LIVEKIT_URL");
    } finally {
      restore();
    }
  });

  test("test_livekit_credentials_returns_configured_values", () => {
    clear();
    try {
      const env = {
        LIVEKIT_URL: "wss://test.livekit.cloud",
        LIVEKIT_API_KEY: "key",
        LIVEKIT_API_SECRET: "secret",
      };
      Object.assign(process.env, env);
      const [url, apiKey, apiSecret] = livekitCredentials();
      expect([url, apiKey, apiSecret]).toEqual([env.LIVEKIT_URL, "key", "secret"]);
    } finally {
      restore();
    }
  });

  test("test_generate_session_tokens_suffixes_identity_with_session_id", async () => {
    // Regression: fixed identities collide across concurrent sessions sharing
    // a room (e.g. a fixed LIVEKIT_ROOM_NAME), evicting the earlier participant.
    const [agentToken1, userToken1] = await generateSessionTokens(
      "shared-room",
      crypto.randomUUID(),
      "key",
      "secret",
    );
    const [agentToken2, userToken2] = await generateSessionTokens(
      "shared-room",
      crypto.randomUUID(),
      "key",
      "secret",
    );

    const identity = (token: string): string => {
      const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(payload)).sub;
    };

    const identities = new Set([
      identity(agentToken1),
      identity(userToken1),
      identity(agentToken2),
      identity(userToken2),
    ]);
    // every session/role pair should have a unique identity
    expect(identities.size).toBe(4);
  });

  test("pipedog: /start for livekit mints tokens and starts the bot as the agent", async () => {
    const env = {
      LIVEKIT_URL: "wss://test.livekit.cloud",
      LIVEKIT_API_KEY: "key",
      LIVEKIT_API_SECRET: "secret",
    };
    const r = await runner([], { env }, async (r) => {
      const response = await r.client().post("/start", {
        json: { transport: "livekit", body: { a: 1 } },
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect(result.url).toBe("wss://test.livekit.cloud");
      expect(typeof result.token).toBe("string");
      expect(typeof result.sessionId).toBe("string");
      await waitUntil(() => r.bot.mock.calls.length > 0);
      const runnerArgs = lastBotArgs<LiveKitRunnerArguments>(r.bot);
      expect(runnerArgs).toBeInstanceOf(LiveKitRunnerArguments);
      expect(runnerArgs.url).toBe("wss://test.livekit.cloud");
      expect(runnerArgs.roomName).toMatch(/^pipecat-[0-9a-f]{8}$/);
      expect(runnerArgs.sessionId).toBe(result.sessionId);
      expect(runnerArgs.body).toEqual({ a: 1 });
      const claims = (token: string) =>
        JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
      expect(claims(runnerArgs.token).video).toMatchObject({ roomJoin: true, agent: true });
      expect(claims(result.token).sub).toBe(`User-${result.sessionId.slice(0, 8)}`);
    });
    expect(r.bot).toHaveBeenCalledTimes(1);
  });
});

describe("TestWsAuthTokens", () => {
  // The HMAC WebSocket session tokens /start hands out with `--ws-auth token`.

  async function setUp(): Promise<{ r: Runner; token: () => Promise<string> }> {
    const r = await runner(["--ws-auth", "token"]);
    const token = async () =>
      (
        (await (await r.client().post("/start", { json: { transport: "websocket" } })).json()) as {
          token: string;
        }
      ).token;
    return { r, token };
  }

  async function assertAccepted(r: Runner, url: string, headers: Record<string, string> = {}) {
    r.bot.mockClear();
    expect(await connect(r.app, url, headers)).toBe("accepted");
    expect(r.bot).toHaveBeenCalledTimes(1);
  }

  async function assertRejectedWs(r: Runner, url: string, headers: Record<string, string> = {}) {
    expect(await connect(r.app, url, headers)).toBe(4003);
  }

  test("test_tokens_are_unique", async () => {
    const { token } = await setUp();
    expect(await token()).not.toEqual(await token());
  });

  test("test_fresh_token_is_accepted", async () => {
    const { r, token } = await setUp();
    await assertAccepted(r, `/ws-client?token=${await token()}`);
  });

  test("test_replayed_token_is_rejected", async () => {
    const { r, token } = await setUp();
    const t = await token();
    await assertAccepted(r, `/ws-client?token=${t}`);
    await assertRejectedWs(r, `/ws-client?token=${t}`);
  });

  test("test_expired_token_is_rejected", async () => {
    const { r, token } = await setUp();
    _deps.time = () => 1_000_000_000;
    const t = await token();
    _deps.time = () => 1_000_000_000 + 301;
    await assertRejectedWs(r, `/ws-client?token=${t}`);
  });

  test("test_tampered_signature_is_rejected", async () => {
    const { r, token } = await setUp();
    const t = await token();
    const payload = t.slice(0, t.lastIndexOf("."));
    await assertRejectedWs(r, `/ws-client?token=${payload}.badsignature`);
  });

  test("test_tampered_payload_is_rejected", async () => {
    const { r, token } = await setUp();
    const t = await token();
    const sig = t.slice(t.lastIndexOf(".") + 1);
    const badPayload = btoa(JSON.stringify({ exp: 9_999_999_999 }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    await assertRejectedWs(r, `/ws-client?token=${badPayload}.${sig}`);
  });

  test("test_malformed_token_without_a_dot_is_rejected", async () => {
    const { r } = await setUp();
    await assertRejectedWs(r, "/ws-client?token=nodothere");
  });

  test("test_malformed_token_with_bad_base64_is_rejected", async () => {
    const { r } = await setUp();
    await assertRejectedWs(r, "/ws-client?token=!!!.invalidsig");
  });

  test("test_token_is_read_from_the_authorization_bearer_header", async () => {
    const { r, token } = await setUp();
    await assertAccepted(r, "/ws-client", { Authorization: `Bearer ${await token()}` });
  });

  test("test_bearer_is_case_insensitive", async () => {
    const { r, token } = await setUp();
    await assertAccepted(r, "/ws-client", { Authorization: `BEARER ${await token()}` });
  });

  test("test_header_is_preferred_over_query_param", async () => {
    const { r, token } = await setUp();
    await assertAccepted(r, "/ws-client?token=badtoken", {
      Authorization: `Bearer ${await token()}`,
    });
  });

  test("test_missing_token_is_rejected", async () => {
    const { r } = await setUp();
    await assertRejectedWs(r, "/ws-client");
  });
});

describe("TestWsAuthRouteRegistration", () => {
  // Route registration tests for path-token WebSocket variants.

  test("test_websocket_routes_register_path_token_route", async () => {
    const r = await runner(["--ws-auth", "token"]);
    const paths = routePaths(r.app);

    expect(paths.has("/ws-client")).toBe(true);
    expect(paths.has("/ws-client/{token}")).toBe(true);
  });

  test("test_telephony_routes_register_path_token_route", async () => {
    const r = await runner(["--ws-auth", "token"]);
    const paths = routePaths(r.app);

    expect(paths.has("/ws")).toBe(true);
    expect(paths.has("/ws/{token}")).toBe(true);
  });
});

describe("TestWsAuthStartEndpoint", () => {
  // Tests for /start returning HMAC tokens when ws_auth='token'.

  async function start(
    wsAuth: string,
    transport: string,
  ): Promise<[Record<string, unknown>, Runner]> {
    const r = await runner(["--ws-auth", wsAuth]);
    const response = await r.client().post("/start", { json: { transport } });
    expect(response.status).toBe(200);
    const result = (await response.json()) as Record<string, unknown>;
    // A returned token opens the session's WebSocket.
    const token = result.token;
    if (token) {
      const path = transport === "websocket" ? "/ws-client" : "/ws";
      expect(await connect(r.app, `${path}/${token}`)).toBe("accepted");
    }
    return [result, r];
  }

  test("test_start_websocket_returns_none_when_auth_disabled", async () => {
    const [result] = await start("none", "websocket");
    expect(result.token ?? null).toBeNull();
  });

  test("test_start_websocket_returns_real_token_when_auth_enabled", async () => {
    const [result, r] = await start("token", "websocket");
    expect(result.token).not.toBeNull();
    expect(result.token).toBeDefined();
    expect(r.bot).toHaveBeenCalledTimes(1);
  });

  test("test_start_telephony_omits_token_when_auth_disabled", async () => {
    const [result] = await start("none", "twilio");
    expect("token" in result).toBe(false);
  });

  test("test_start_telephony_returns_token_when_auth_enabled", async () => {
    const [result, r] = await start("token", "twilio");
    expect(result.token ?? null).not.toBeNull();
    expect(r.bot).toHaveBeenCalledTimes(1);
  });
});

describe("TestWsAuthConnectionBehavior", () => {
  // WebSocket connection tests verifying auth enforcement at the ASGI layer.

  /** Connect to `url`, formatted with a fresh token from /start. */
  async function connectAuth(
    wsAuth: string,
    url: string,
    token = false,
  ): Promise<{ r: Runner; result: number | "accepted" }> {
    const r = await runner(["--ws-auth", wsAuth]);
    if (token) {
      const start = await r.client().post("/start", { json: { transport: "websocket" } });
      url = url.replace("{token}", ((await start.json()) as { token: string }).token);
    }
    return { r, result: await connect(r.app, url) };
  }

  async function assertRejectedAuth(wsAuth: string, url: string) {
    expect((await connectAuth(wsAuth, url)).result).toBe(4003);
  }

  // /ws-client (plain WebSocket)

  test("test_plain_ws_rejects_without_token_when_auth_enabled", async () => {
    await assertRejectedAuth("token", "/ws-client");
  });

  test("test_plain_ws_rejects_invalid_token_in_query_param", async () => {
    await assertRejectedAuth("token", "/ws-client?token=badtoken");
  });

  test("test_plain_ws_accepts_valid_token_in_query_param", async () => {
    const { r, result } = await connectAuth("token", "/ws-client?token={token}", true);
    expect(result).toBe("accepted");
    expect(lastBotArgs<WebSocketRunnerArguments>(r.bot).transportType).toBe("websocket");
  });

  test("test_plain_ws_accepts_valid_token_in_path", async () => {
    const { r, result } = await connectAuth("token", "/ws-client/{token}", true);
    expect(result).toBe("accepted");
    expect(lastBotArgs<WebSocketRunnerArguments>(r.bot).transportType).toBe("websocket");
  });

  test("test_plain_ws_allows_any_connection_when_auth_disabled", async () => {
    const { r, result } = await connectAuth("none", "/ws-client");
    expect(result).toBe("accepted");
    expect(lastBotArgs<WebSocketRunnerArguments>(r.bot).transportType).toBe("websocket");
  });

  // /ws (telephony WebSocket)

  test("test_telephony_ws_rejects_without_token_when_auth_enabled", async () => {
    await assertRejectedAuth("token", "/ws");
  });

  test("test_telephony_ws_accepts_valid_token_in_path", async () => {
    const { r, result } = await connectAuth("token", "/ws/{token}", true);
    expect(result).toBe("accepted");
    expect(lastBotArgs(r.bot)).toBeInstanceOf(WebSocketRunnerArguments);
  });

  test("test_telephony_ws_allows_any_connection_when_auth_disabled", async () => {
    const { r, result } = await connectAuth("none", "/ws");
    expect(result).toBe("accepted");
    expect(lastBotArgs(r.bot)).toBeInstanceOf(WebSocketRunnerArguments);
  });
});

describe("TestRunnerBody", () => {
  // `--runner-body` reaches WebSocket sessions, which have no /start body.

  async function telephonyBotBody(argv: string[] = []): Promise<unknown> {
    const r = await runner(argv);
    expect(await connect(r.app, "/ws")).toBe("accepted");
    return lastBotArgs(r.bot).body;
  }

  test("test_telephony_bot_gets_the_runner_body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-body-"));
    try {
      const file = join(dir, "body.yaml");
      writeFileSync(file, "image_path: cat.jpg\n");

      const body = await telephonyBotBody(["--runner-body", file]);

      expect(body).toEqual({ image_path: "cat.jpg" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("test_telephony_bot_without_a_runner_body", async () => {
    expect((await telephonyBotBody()) ?? null).toBeNull();
  });
});

describe("TestDeprecatedEvalTransportOption", () => {
  // `-t eval` is deprecated upstream (since 1.13.0); deprecated APIs are not ported.
  test.skip("test_eval_transport_runs_the_server", () => {});
});

describe("TestRunnerOutputEncoding", () => {
  // The runner's startup output survives streams that can't encode it (Windows redirects).
  // Python-only: `sys.stdout.reconfigure(encoding=...)` on a TextIOWrapper. The JS runner writes
  // strings to `process.stdout`, which encodes UTF-8.
  test.skip("test_main_prints_startup_output_to_a_cp1252_stdout", () => {});

  test.skip("test_utf8_streams_are_left_alone", () => {});

  test("test_streams_that_are_not_text_wrappers_are_skipped", async () => {
    const r = await runner();

    expect(r.server).toHaveBeenCalledTimes(1);
  });
});

describe("TestAllowedOriginsUtil", () => {
  // Unit tests for the is_origin_allowed utility.

  test("test_empty_list_allows_any_origin", () => {
    expect(isOriginAllowed("https://example.com", [])).toBe(true);
  });

  test("test_empty_list_allows_missing_origin", () => {
    expect(isOriginAllowed("", [])).toBe(true);
  });

  test("test_matching_origin_is_allowed", () => {
    expect(isOriginAllowed("https://example.com", ["https://example.com"])).toBe(true);
  });

  test("test_non_matching_origin_is_rejected", () => {
    expect(isOriginAllowed("https://evil.com", ["https://example.com"])).toBe(false);
  });

  test("test_missing_origin_is_rejected_when_origins_configured", () => {
    expect(isOriginAllowed("", ["https://example.com"])).toBe(false);
  });

  test("test_matching_is_case_insensitive", () => {
    expect(isOriginAllowed("https://Example.COM", ["https://example.com"])).toBe(true);
  });

  test("test_multiple_allowed_origins", () => {
    const allowed = ["https://a.com", "https://b.com"];
    expect(isOriginAllowed("https://a.com", allowed)).toBe(true);
    expect(isOriginAllowed("https://b.com", allowed)).toBe(true);
    expect(isOriginAllowed("https://c.com", allowed)).toBe(false);
  });
});

describe("TestWsOriginConnectionBehavior", () => {
  // WebSocket connection tests verifying origin enforcement at the ASGI layer.

  async function connectOrigin(
    url: string,
    origin: string | null,
  ): Promise<{ r: Runner; result: number | "accepted" }> {
    const headers: Record<string, string> = origin ? { Origin: origin } : {};
    const r = await runner(["--allowed-origins", "https://allowed.com"]);
    return { r, result: await connect(r.app, url, headers) };
  }

  async function assertRejectedOrigin(url: string, origin: string | null) {
    expect((await connectOrigin(url, origin)).result).toBe(4003);
  }

  // /ws-client (plain WebSocket)

  test("test_plain_ws_rejects_disallowed_origin", async () => {
    await assertRejectedOrigin("/ws-client", "https://evil.com");
  });

  test("test_plain_ws_rejects_missing_origin_when_origins_configured", async () => {
    await assertRejectedOrigin("/ws-client", null);
  });

  test("test_plain_ws_accepts_allowed_origin", async () => {
    const { r, result } = await connectOrigin("/ws-client", "https://allowed.com");
    expect(result).toBe("accepted");
    expect(r.bot).toHaveBeenCalledTimes(1);
  });

  test("test_plain_ws_allows_any_origin_when_origins_not_configured", async () => {
    const r = await runner();
    expect(await connect(r.app, "/ws-client", { Origin: "https://anyone.com" })).toBe("accepted");
    expect(r.bot).toHaveBeenCalledTimes(1);
  });

  // /ws (telephony WebSocket)

  test("test_telephony_ws_rejects_disallowed_origin", async () => {
    await assertRejectedOrigin("/ws", "https://evil.com");
  });

  test("test_telephony_ws_accepts_allowed_origin", async () => {
    const { r, result } = await connectOrigin("/ws", "https://allowed.com");
    expect(result).toBe("accepted");
    expect(r.bot).toHaveBeenCalledTimes(1);
  });
});

describe("TestIceServers", () => {
  // `--ice-servers` and `PIPECAT_ICE_SERVERS`, as /start hands them to WebRTC clients.

  async function iceConfig(
    argv: string[] = [],
    env?: Record<string, string>,
    body: Record<string, unknown> = {},
  ): Promise<any> {
    let result: any;
    await runner(argv, { env }, async (r) => {
      const response = await r.client().post("/start", { json: { transport: "webrtc", ...body } });
      expect(response.status).toBe(200);
      result = ((await response.json()) as any).iceConfig;
    });
    return result;
  }

  async function servers(argv: string[] = [], env?: Record<string, string>): Promise<any[]> {
    return (await iceConfig(argv, env)).iceServers;
  }

  /** Assert the runner refuses to start, and return the error it logged. */
  async function assertRejected(
    argv: string[] = [],
    env?: Record<string, string>,
  ): Promise<string> {
    let error = "";
    await runner(argv, { env }, (r) => {
      expect(r.server).not.toHaveBeenCalled();
      expect(r.logger.error).toHaveBeenCalledTimes(1);
      error = r.logger.error.mock.calls[0]![0] as string;
    });
    return error;
  }

  test("test_empty_input_yields_no_servers", async () => {
    for (const [argv, env] of [
      [[], undefined],
      [[], { PIPECAT_ICE_SERVERS: "" }],
      [["--ice-servers"], undefined],
    ] as const) {
      expect((await iceConfig([...argv], env)) ?? null).toBeNull();
    }
  });

  test("test_cli_tokens_of_bare_urls", async () => {
    expect(
      await servers([
        "--ice-servers",
        "stun:stun.l.google.com:19302",
        "turn:turn.example.com:3478",
      ]),
    ).toEqual([{ urls: "stun:stun.l.google.com:19302" }, { urls: "turn:turn.example.com:3478" }]);
  });

  test("test_cli_token_of_json_object_keeps_credentials", async () => {
    expect(
      await servers([
        "--ice-servers",
        '{"urls": "turn:turn.example.com:3478", "username": "u", "credential": "p"}',
      ]),
    ).toEqual([{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }]);
  });

  test("test_env_value_is_split_on_commas", async () => {
    const env = { PIPECAT_ICE_SERVERS: "stun:stun.l.google.com:19302, turn:turn.example.com:3478" };
    expect(await servers([], env)).toEqual([
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "turn:turn.example.com:3478" },
    ]);
  });

  test("test_env_value_may_be_a_json_array", async () => {
    const env = {
      PIPECAT_ICE_SERVERS:
        '[{"urls": ["turn:turn.example.com:3478"], "username": "u", "credential": "p"},' +
        ' "stun:stun.l.google.com:19302"]',
    };
    expect(await servers([], env)).toEqual([
      { urls: ["turn:turn.example.com:3478"], username: "u", credential: "p" },
      { urls: "stun:stun.l.google.com:19302" },
    ]);
  });

  test("test_null_credentials_are_dropped", async () => {
    const env = { PIPECAT_ICE_SERVERS: '{"urls": "stun:stun.example.com:3478", "username": null}' };
    expect(await servers([], env)).toEqual([{ urls: "stun:stun.example.com:3478" }]);
  });

  test("test_entry_without_urls_is_rejected", async () => {
    await assertRejected([], { PIPECAT_ICE_SERVERS: '{"username": "u", "credential": "p"}' });
  });

  test("test_unsupported_key_is_rejected", async () => {
    const error = await assertRejected([], {
      PIPECAT_ICE_SERVERS: '{"urls": "turn:turn.example.com:3478", "user": "u"}',
    });
    expect(error).toContain("'user'");
  });

  test("test_malformed_json_is_rejected", async () => {
    for (const value of ['{"urls": ', '[{"urls": "turn:turn.example.com:3478"']) {
      await assertRejected([], { PIPECAT_ICE_SERVERS: value });
    }
  });

  test("test_json_scalar_is_rejected", async () => {
    await assertRejected([], { PIPECAT_ICE_SERVERS: "[7]" });
  });

  test("test_no_ice_config_without_configuration_or_request_flag", async () => {
    expect((await iceConfig()) ?? null).toBeNull();
  });

  test("test_request_flag_still_returns_the_public_stun_fallback", async () => {
    expect(await iceConfig([], undefined, { enableDefaultIceServers: true })).toEqual({
      iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
    });
  });

  test("test_configured_servers_are_returned_to_the_client", async () => {
    const configured = { urls: "turn:turn.example.com:3478", username: "u", credential: "p" };
    expect(await iceConfig(["--ice-servers", JSON.stringify(configured)])).toEqual({
      iceServers: [configured],
    });
  });

  test("test_configured_servers_take_precedence_over_the_fallback", async () => {
    expect(
      await iceConfig(["--ice-servers", "stun:stun.example.com:3478"], undefined, {
        enableDefaultIceServers: true,
      }),
    ).toEqual({ iceServers: [{ urls: "stun:stun.example.com:3478" }] });
  });
});

describe("TestStartFileUploadUrl", () => {
  // Tests for the fileUploadUrl the /start response advertises so clients
  // never have to reconstruct the uploads route themselves.

  async function start(body: object, storage: FileStorage | null): Promise<Record<string, any>> {
    const module = botModule(undefined, storageFactory(storage));
    let result: Record<string, any> = {};
    await runner([], { module }, async (r) => {
      const response = await r.client().post("/start", { json: body });
      expect(response.status).toBe(200);
      result = (await response.json()) as Record<string, any>;
    });
    return result;
  }

  test("test_webrtc_advertises_the_session_scoped_route", async () => {
    const result = await start(
      { transport: "webrtc" },
      fakeStorage(async () => "x"),
    );
    expect(result.fileUploadUrl).toBe(`/sessions/${result.sessionId}/files`);
  });

  test("test_webrtc_omits_the_url_when_uploads_are_disabled", async () => {
    const result = await start({ transport: "webrtc" }, null);
    expect("fileUploadUrl" in result).toBe(false);
  });

  test("test_websocket_advertises_the_flat_route", async () => {
    // The websocket /start sessionId is never registered (the bot mints its
    // own at connect time), so the session-scoped route would 404.
    const result = await start(
      { transport: "websocket" },
      fakeStorage(async () => "x"),
    );
    expect(result.fileUploadUrl).toBe("/files");
  });

  test("test_telephony_advertises_nothing", async () => {
    const result = await start(
      { transport: "twilio" },
      fakeStorage(async () => "x"),
    );
    expect("fileUploadUrl" in result).toBe(false);
  });
});

describe("TestStatusTransports", () => {
  // GET /status reports only the transports /start would accept.

  async function statusTransports(
    argv: string[] = [],
    enabled: Iterable<string> = ROUTE_GROUPS,
  ): Promise<string[]> {
    let transports: string[] = [];
    await runner(argv, { enabled }, async (r) => {
      const response = await r.client().get("/status");
      expect(response.status).toBe(200);
      transports = ((await response.json()) as any).transports;
    });
    return transports;
  }

  test("test_status_filters_out_disabled_transports", async () => {
    expect(await statusTransports([], ["webrtc", "daily"])).toEqual(["webrtc", "daily"]);
  });

  test("test_status_lists_all_transports_when_enabled", async () => {
    expect(await statusTransports()).toEqual(ALL_TRANSPORTS);
  });

  test.todo(
    "test_status_with_t_reports_only_that_transport (needs unported module @pipedog/runner/daily)",
  );
  test.todo(
    "test_status_with_t_reports_nothing_when_its_routes_are_disabled (needs unported module @pipedog/runner/daily)",
  );

  test("pipedog: status with -t reports only that transport", async () => {
    expect(await statusTransports(["-t", "webrtc"])).toEqual(["webrtc"]);
  });

  test("pipedog: status with -t reports nothing when its routes are disabled", async () => {
    expect(await statusTransports(["-t", "webrtc"], [])).toEqual([]);
  });
});
