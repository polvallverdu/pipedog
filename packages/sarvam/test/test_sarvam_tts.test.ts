// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_sarvam_tts.py

/**
 * Tests for SarvamTTSService and SarvamHttpTTSService.
 *
 * Porting notes:
 * - `monkeypatch.setattr("...websocket_connect", fake.connect)` assigns the service instance's
 *   `_websocketConnect`; the `sarvam` fixture becomes a `FakeSarvam` passed to the builders.
 * - `_FakeSession` (aiohttp) becomes a fake `fetch` that records the JSON body of each POST,
 *   since `SarvamHttpTTSService` takes a `fetch`.
 * - The `warnings` fixture (`logger.add(..., level="WARNING")`) is `logger.addSink`.
 * - Constructor arguments `voice_id` and `model` are deprecated upstream and not ported, so the
 *   cases that build services with them are skipped.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  StartFrame,
  TTSSpeakFrame,
  TTSStoppedFrame,
  TTSUpdateSettingsFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import type { TTSSettings } from "@pipedog/core/services/settings";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";
import { SarvamHttpTTSService, SarvamTTSService } from "../src/tts.ts";

type Any = any;
type Dict = Record<string, any>;

const V4_FLASH = "bulbul:v4-flash";

/** A Sarvam connection: records what the service sends and answers each
 * text message with `replyToText`, if set. */
class FakeWebsocket {
  url: string;
  state: State = State.OPEN;
  sent: Dict[] = [];
  #replyToText: string | null;
  #replies = new Queue<string | null>();

  constructor(url: string, replyToText: string | null) {
    this.url = url;
    this.#replyToText = replyToText;
  }

  get model(): string {
    return new URL(this.url).searchParams.get("model") as string;
  }

  get configs(): Dict[] {
    return this.sent.filter((m) => m.type === "config").map((m) => m.data);
  }

  async send(message: string): Promise<void> {
    this.sent.push(JSON.parse(message));
    if (this.#replyToText && this.sent[this.sent.length - 1]!.type === "text") {
      this.#replies.putNowait(this.#replyToText);
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#replies.putNowait(null);
  }

  [Symbol.asyncIterator]() {
    return this;
  }

  async next(): Promise<IteratorResult<string>> {
    const reply = await this.#replies.get();
    if (reply === null) return { done: true, value: undefined };
    return { done: false, value: reply };
  }
}

/** Stands in for `websocketConnect`, opening fake Sarvam connections. */
class FakeSarvam {
  replyToText: string | null;
  connections: FakeWebsocket[] = [];

  constructor(replyToText: string | null = null) {
    this.replyToText = replyToText;
  }

  connect = async (url: string): Promise<FakeWebsocket> => {
    const websocket = new FakeWebsocket(url, this.replyToText);
    this.connections.push(websocket);
    return websocket;
  };

  /** The last config the service sent. */
  get config(): Dict {
    const configs = this.connections[this.connections.length - 1]!.configs;
    expect(configs.length).toBeGreaterThan(0); // no config message was sent
    return configs[configs.length - 1]!;
  }

  /** Point `service` at this fake instead of the network. */
  attach<T>(service: T): T {
    (service as Any)._websocketConnect = this.connect;
    return service;
  }
}

/** Records the JSON body of each POST. */
class FakeSession {
  payloads: Dict[] = [];

  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.payloads.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ audios: [""], request_id: "test" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

/** Passes frames on, so the service under test has neighbours. */
class Passthrough extends FrameProcessor {
  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Any, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }
}

/** Set up and start `service` in an output at a rate no Sarvam model defaults to. */
async function running(service: FrameProcessor, fn: () => Promise<void>): Promise<void> {
  const manager = new TaskManager();
  const setup = new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager: manager,
    audioOutSampleRate: 16000,
  });
  const before = new Passthrough();
  const after = new Passthrough();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) await processor.setup(setup);
  await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  try {
    await fn();
  } finally {
    for (const processor of processors) await processor.cleanup();
    for (const task of [...manager.currentTasks()]) await manager.cancelTask(task);
  }
}

async function update(service: FrameProcessor, delta: TTSSettings): Promise<void> {
  await service.processFrame(new TTSUpdateSettingsFrame({ delta }), FrameDirection.DOWNSTREAM);
}

function settingsOf(service: SarvamHttpTTSService): Any {
  const settings = service.settings;
  expect(settings).toBeInstanceOf(SarvamHttpTTSService.Settings);
  return settings;
}

function service(sarvam: FakeSarvam, settings: Dict = {}): SarvamTTSService {
  const options = { model: V4_FLASH, ...settings };
  return sarvam.attach(
    new SarvamTTSService({
      apiKey: "test-key",
      settings: new SarvamTTSService.Settings(options),
    }),
  );
}

function httpService(session: FakeSession, settings: Dict = {}): SarvamHttpTTSService {
  const options = { model: V4_FLASH, ...settings };
  return new SarvamHttpTTSService({
    apiKey: "test-key",
    fetch: session.fetch as typeof fetch,
    settings: new SarvamHttpTTSService.Settings(options),
  });
}

/** Synthesize on a set-up service and return the payload it posted. */
async function synthesize(svc: SarvamHttpTTSService, session: FakeSession): Promise<Dict> {
  for await (const _ of svc.runTts("hello", "ctx")) {
    // drain
  }
  return session.payloads[session.payloads.length - 1]!;
}

/** Collect loguru warnings. */
const sinkCleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of sinkCleanups.splice(0)) cleanup();
});
function warningsFixture(): string[] {
  const messages: string[] = [];
  sinkCleanups.push(
    logger.addSink((record) => {
      if (record.level === "WARNING" || record.level === "ERROR") messages.push(record.message);
    }),
  );
  return messages;
}

test("test_websocket_service_defaults_to_v4_flash", async () => {
  const sarvam = new FakeSarvam();
  const svc = sarvam.attach(new SarvamTTSService({ apiKey: "test-key" }));

  await running(svc, async () => {});

  expect(settingsOf(svc).model).toBe(V4_FLASH);
  expect(sarvam.connections[0]!.model).toBe(V4_FLASH);
  expect(settingsOf(svc).voice).toBe("shubh_en_narration_gentle");
});

test("test_http_service_defaults_to_v4_flash", () => {
  const svc = new SarvamHttpTTSService({
    apiKey: "test-key",
    fetch: new FakeSession().fetch as typeof fetch,
  });

  expect(settingsOf(svc).model).toBe(V4_FLASH);
  expect(settingsOf(svc).voice).toBe("shubh_en_narration_gentle");
});

test("test_bulbul_v3_keeps_its_own_default_voice", () => {
  const svc = new SarvamTTSService({
    apiKey: "test-key",
    settings: new SarvamTTSService.Settings({ model: "bulbul:v3" }),
  });

  expect(settingsOf(svc).voice).toBe("shubh");
});

describe("test_a_v3_voice_without_a_model_stays_on_v3", () => {
  // v4-flash refuses every v3 voice, so the old default model is kept.
  const cases: [string, ((sarvam: FakeSarvam, session: FakeSession) => Any) | null][] = [
    // As `pipecat init` generates it: `voice=os.getenv("SARVAM_VOICE_ID")`, no model.
    [
      "websocket",
      (sarvam) =>
        sarvam.attach(
          new SarvamTTSService({
            apiKey: "test-key",
            settings: new SarvamTTSService.Settings({ voice: "priya" }),
          }),
        ),
    ],
    [
      "http",
      (_sarvam, session) =>
        new SarvamHttpTTSService({
          apiKey: "test-key",
          fetch: session.fetch as typeof fetch,
          settings: new SarvamHttpTTSService.Settings({ voice: "priya" }),
        }),
    ],
    // DIVERGENCE: the deprecated `voice_id` constructor argument is not ported.
    ["websocket-voice_id", null],
    ["http-voice_id", null],
  ];

  for (const [id, build] of cases) {
    if (build === null) {
      test.skip(`[${id}] (deprecated voice_id constructor argument is not ported)`, () => {});
      continue;
    }
    test(`[${id}]`, async () => {
      const warnings = warningsFixture();
      const sarvam = new FakeSarvam();
      const session = new FakeSession();
      const svc = build(sarvam, session);

      let request: Dict = {};
      await running(svc, async () => {
        if (svc instanceof SarvamTTSService) {
          expect(sarvam.connections[0]!.model).toBe("bulbul:v3");
          request = sarvam.config;
        } else {
          request = await synthesize(svc, session);
        }
      });

      expect(settingsOf(svc).model).toBe("bulbul:v3");
      expect(settingsOf(svc).voice).toBe("priya");
      expect(request.model).toBe("bulbul:v3");
      expect(request.speaker).toBe("priya");
      expect(svc.sampleRate).toBe(24000);
      expect(Number.parseInt(request.speech_sample_rate, 10)).toBe(24000);
      expect(warnings.some((m) => m.includes("'priya'") && m.includes('model: "bulbul:v3"'))).toBe(
        true,
      );
    });
  }
});

describe("test_an_explicit_model_with_a_v3_voice_is_left_alone", () => {
  const cases: [string, (() => Any) | null][] = [
    [
      "websocket",
      () =>
        new SarvamTTSService({
          apiKey: "test-key",
          settings: new SarvamTTSService.Settings({ model: V4_FLASH, voice: "priya" }),
        }),
    ],
    [
      "http",
      () =>
        new SarvamHttpTTSService({
          apiKey: "test-key",
          fetch: new FakeSession().fetch as typeof fetch,
          settings: new SarvamHttpTTSService.Settings({ model: V4_FLASH, voice: "priya" }),
        }),
    ],
    // DIVERGENCE: the deprecated `model` / `voice_id` constructor arguments are not ported.
    ["websocket-deprecated-model", null],
  ];

  for (const [id, build] of cases) {
    if (build === null) {
      test.skip(`[${id}] (deprecated model and voice_id constructor arguments are not ported)`, () => {});
      continue;
    }
    test(`[${id}]`, () => {
      const warnings = warningsFixture();
      const svc = build();

      expect(settingsOf(svc).model).toBe(V4_FLASH);
      expect(settingsOf(svc).voice).toBe("priya");
      expect(warnings.some((m) => m.includes("bulbul:v3 voice"))).toBe(false);
    });
  }
});

test("test_a_v4_flash_voice_without_a_model_uses_v4_flash", async () => {
  const warnings = warningsFixture();
  const sarvam = new FakeSarvam();
  const svc = sarvam.attach(
    new SarvamTTSService({
      apiKey: "test-key",
      settings: new SarvamTTSService.Settings({ voice: "ritu_hi_edtech" }),
    }),
  );

  await running(svc, async () => {});

  expect(settingsOf(svc).model).toBe(V4_FLASH);
  expect(sarvam.connections[0]!.model).toBe(V4_FLASH);
  expect(warnings.some((m) => m.includes("bulbul:v3 voice"))).toBe(false);
});

test("test_a_runtime_v3_voice_on_v4_flash_is_left_to_the_api", async () => {
  // Sarvam rejects the voice with a 400 that names it, so Pipecat neither switches nor warns.
  const warnings = warningsFixture();
  const sarvam = new FakeSarvam();
  const svc = service(sarvam);

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ voice: "priya" }));
  });

  expect(settingsOf(svc).model).toBe(V4_FLASH);
  expect(sarvam.connections.length).toBe(1);
  expect(sarvam.config.speaker).toBe("priya");
  expect(warnings.some((m) => m.includes("bulbul:v3 voice"))).toBe(false);
});

test("test_v4_flash_defaults", async () => {
  // The service has to land on the same speaker and rate the API defaults to.
  const sarvam = new FakeSarvam();
  const svc = service(sarvam);

  await running(svc, async () => {});

  expect(settingsOf(svc).voice).toBe("shubh_en_narration_gentle");
  expect(svc.sampleRate).toBe(24000);
  expect(sarvam.config.speech_sample_rate).toBe("24000");
  expect(settingsOf(svc).enablePreprocessing).toBe(true);
});

describe("test_both_models_send_every_voice_control", () => {
  // Sarvam takes pace, pitch, loudness and temperature on v3 and v4-flash alike.
  for (const model of ["bulbul:v3", V4_FLASH]) {
    test(`[${model}]`, async () => {
      const sarvam = new FakeSarvam();
      const svc = service(sarvam, {
        model,
        voice: null,
        pitch: 0.3,
        loudness: 1.5,
        pace: 1.2,
        temperature: 0.9,
      });

      await running(svc, async () => {});

      const config = sarvam.config;
      expect(config.pitch).toBe(0.3);
      expect(config.loudness).toBe(1.5);
      expect(config.pace).toBe(1.2);
      expect(config.temperature).toBe(0.9);
    });
  }
});

test("test_a_runtime_temperature_update_reaches_v4_flash", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam);

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ temperature: 0.9 }));
  });

  expect(sarvam.config.temperature).toBe(0.9);
});

test("test_v4_flash_clamps_pace_to_its_own_range", () => {
  const svc = service(new FakeSarvam(), { pace: 2.5 });

  expect(settingsOf(svc).pace).toBe(2.0);
});

test("test_switching_to_v4_flash_reconnects_with_its_capabilities", async () => {
  // The model is pinned on the URL, so the switch needs a new connection.
  const sarvam = new FakeSarvam();
  const svc = service(sarvam, { model: "bulbul:v3", voice: null });

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ model: V4_FLASH, pitch: 0.3 }));
  });

  const [first, second] = sarvam.connections;
  expect(first!.state).toBe(State.CLOSED);
  expect(second!.model).toBe(V4_FLASH);
  expect(sarvam.config.model).toBe(V4_FLASH);
  expect(sarvam.config.pitch).toBe(0.3);
  // bulbul:v4-flash rejects the v3 default, so the voice moves with the model.
  expect(settingsOf(svc).voice).toBe("shubh_en_narration_gentle");
  expect(sarvam.config.speaker).toBe("shubh_en_narration_gentle");
});

test("test_a_voice_switched_with_the_model_is_kept", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam, { model: "bulbul:v3", voice: null });

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ model: V4_FLASH, voice: "ritu_hi_edtech" }));
  });

  expect(settingsOf(svc).voice).toBe("ritu_hi_edtech");
  expect(sarvam.config.speaker).toBe("ritu_hi_edtech");
});

test("test_an_unsupported_model_update_is_ignored", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam, { model: "bulbul:v3", voice: null });

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ model: "bulbul:v9" }));
  });

  expect(settingsOf(svc).model).toBe("bulbul:v3");
  expect(sarvam.connections.length).toBe(1);
  expect(sarvam.connections[0]!.model).toBe("bulbul:v3");
  // Nothing changed, so no new config is sent.
  expect(sarvam.connections[0]!.configs.length).toBe(1);
});

test("test_http_payload_carries_every_voice_control", async () => {
  const session = new FakeSession();
  const svc = httpService(session, { pitch: 0.3, loudness: 1.5, temperature: 0.9 });

  let payload: Dict = {};
  await running(svc, async () => {
    payload = await synthesize(svc, session);
  });

  expect(payload.model).toBe(V4_FLASH);
  expect(payload.speaker).toBe("shubh_en_narration_gentle");
  expect(payload.pitch).toBe(0.3);
  expect(payload.loudness).toBe(1.5);
  expect(payload.temperature).toBe(0.9);
});

test("test_switching_the_http_service_to_v4_flash_takes_its_capabilities", async () => {
  // `runTts` builds the payload from the model config, so the switch has to swap it.
  const session = new FakeSession();
  const svc = httpService(session, { model: "bulbul:v3", voice: null });

  let payload: Dict = {};
  await running(svc, async () => {
    await update(
      svc,
      new SarvamHttpTTSService.Settings({ model: V4_FLASH, pitch: 0.3, loudness: 1.5 }),
    );
    payload = await synthesize(svc, session);
  });

  expect(payload.model).toBe(V4_FLASH);
  expect(payload.speaker).toBe("shubh_en_narration_gentle");
  expect(payload.pitch).toBe(0.3);
});

function errorMsg(message: string, requestId: string | null): string {
  const data: Dict = { message };
  if (requestId) data.request_id = requestId;
  return JSON.stringify({ type: "error", data });
}

test("test_a_server_error_is_reported_once_and_ends_the_turn", async () => {
  // A Sarvam error is reported once, and the turn it cut short ends right away
  // instead of waiting out stop_frame_timeout_s.
  const sarvam = new FakeSarvam(errorMsg("Unable to process text", null));
  const svc: Any = sarvam.attach(
    new SarvamTTSService({
      apiKey: "test-key",
      settings: new SarvamTTSService.Settings({ model: V4_FLASH }),
      stopFrameTimeoutS: 10,
    }),
  );
  let stoppedAt: number | null = null;
  const originalPushFrame = svc.pushFrame.bind(svc);
  svc.pushFrame = async (frame: Any, ...args: Any[]) => {
    if (frame instanceof TTSStoppedFrame && stoppedAt === null)
      stoppedAt = performance.now() / 1000;
    await originalPushFrame(frame, ...args);
  };

  const startedAt = performance.now() / 1000;
  const [down, up] = await runTest(svc, {
    framesToSend: [new TTSSpeakFrame({ text: "Hello." }), new SleepFrame({ sleep: 0.5 })],
  });

  const sarvamErrors = up.filter((f) => f instanceof ErrorFrame && f.error.includes("TTS Error"));
  expect(sarvamErrors.length).toBe(1);
  expect(down.filter((f) => f instanceof TTSStoppedFrame).length).toBe(1);
  expect(stoppedAt).not.toBeNull();
  expect((stoppedAt as unknown as number) - startedAt).toBeLessThan(5.0);
});

describe("test_settings_dicts_accept_the_sarvam_api_names", () => {
  // An unaliased key lands in `extra`, which never reaches the API.
  const settingsClasses: [string, typeof SarvamTTSService.Settings][] = [
    ["SarvamTTSService.Settings", SarvamTTSService.Settings],
    ["SarvamHttpTTSService.Settings", SarvamHttpTTSService.Settings],
  ];
  const cases: [string, string, string][] = [
    ["voice_id", "voice", "priya"],
    ["speaker", "voice", "priya"],
    ["target_language_code", "language", "hi-IN"],
  ];
  for (const [clsName, settingsCls] of settingsClasses) {
    for (const [key, field, value] of cases) {
      test(`[${key}-${field}-${value}-${clsName}]`, () => {
        const settings: Any = settingsCls.fromMapping({ [key]: value });

        expect(settings[field]).toBe(value);
        expect(settings.extra).toEqual({});
      });
    }
  }
});

describe("test_a_voice_from_a_settings_dict_is_sent_as_the_speaker", () => {
  for (const key of ["voice_id", "speaker"]) {
    test(`[${key}]`, async () => {
      const sarvam = new FakeSarvam();
      const svc = service(sarvam, { model: "bulbul:v3" });

      await running(svc, async () => {
        await update(svc, SarvamTTSService.Settings.fromMapping({ [key]: "priya" }));
      });

      expect(sarvam.config.speaker).toBe("priya");
    });
  }
});

describe("test_a_voice_from_a_settings_dict_reaches_the_http_payload", () => {
  for (const key of ["voice_id", "speaker"]) {
    test(`[${key}]`, async () => {
      const session = new FakeSession();
      const svc = httpService(session, { model: "bulbul:v3" });

      let payload: Dict = {};
      await running(svc, async () => {
        await update(svc, SarvamHttpTTSService.Settings.fromMapping({ [key]: "priya" }));
        payload = await synthesize(svc, session);
      });

      expect(payload.speaker).toBe("priya");
    });
  }
});

describe("test_an_error_carries_its_request_id", () => {
  const cases: [string | null, string][] = [
    ["req-a", "TTS Error: bad text (request ID: req-a)"],
    [null, "TTS Error: bad text"],
  ];
  for (const [requestId, expected] of cases) {
    test(`[${requestId}-${expected}]`, async () => {
      const sarvam = new FakeSarvam(errorMsg("bad text", requestId));
      const svc = service(sarvam);

      const [down, up] = await runTest(svc, {
        framesToSend: [new TTSSpeakFrame({ text: "Hello." }), new SleepFrame({ sleep: 0.2 })],
      });

      const errors = up
        .filter((f): f is ErrorFrame => f instanceof ErrorFrame && f.error.includes("TTS Error"))
        .map((f) => f.error);
      expect(errors).toEqual([expected]);
      expect(down.filter((f) => f instanceof TTSStoppedFrame).length).toBe(1);
    });
  }
});

test("test_dict_id_is_sent_in_the_websocket_config", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam, { dictId: "p_5cb7faa6" });

  await running(svc, async () => {});

  expect(sarvam.config.dict_id).toBe("p_5cb7faa6");
});

test("test_a_runtime_dict_id_update_resends_the_config", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam);

  await running(svc, async () => {
    await update(svc, new SarvamTTSService.Settings({ dictId: "p_5cb7faa6" }));
  });

  expect(sarvam.connections[0]!.configs.length).toBe(2);
  expect(sarvam.config.dict_id).toBe("p_5cb7faa6");
});

test("test_dict_id_reaches_the_http_payload", async () => {
  const session = new FakeSession();
  const svc = httpService(session, { dictId: "p_5cb7faa6" });

  let payload: Dict = {};
  await running(svc, async () => {
    payload = await synthesize(svc, session);
  });

  expect(payload.dict_id).toBe("p_5cb7faa6");
});

test("test_no_dict_id_is_sent_by_default", async () => {
  const sarvam = new FakeSarvam();
  const svc = service(sarvam);
  const session = new FakeSession();
  const http = httpService(session);

  await running(svc, async () => {});
  let payload: Dict = {};
  await running(http, async () => {
    payload = await synthesize(http, session);
  });

  expect("dict_id" in sarvam.config).toBe(false);
  expect("dict_id" in payload).toBe(false);
});
