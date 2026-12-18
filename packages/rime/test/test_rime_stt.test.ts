// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_rime_stt.py

/**
 * Rime STT settings, optional dependency and client lifecycle.
 *
 * Porting notes:
 * - `monkeypatch.setattr(rime, "Rime", ...)` becomes the service's `client` option: there is no
 *   JavaScript SDK, so the client is injected (see `src/_sdk.ts`).
 * - `tests/rime_stt_helpers.py` (`FakeRime`, `Capture`, `harness`, `send`) and
 *   `tests/frame_processor_helpers.py` are ported locally, trimmed to what this file uses.
 */

import { describe, expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  type Frame,
  STTUpdateSettingsFrame,
  StartFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessor,
  FrameProcessorSetup,
} from "@pipedog/core/processors/frame_processor";
import { Language } from "@pipedog/core/transcriptions/language";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { RimeSTTService } from "../src/stt.ts";

type Any = any;

class FakeRime {
  stt = this;
  streams: Any[] = [];
  closed = false;

  stream(): Any {
    throw new Error("not used by these tests");
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class Capture extends FrameProcessor {
  frames: Frame[] = [];
  #waiters: Array<() => void> = [];

  constructor() {
    super({ enableDirectMode: true });
  }

  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    this.frames.push(frame);
    for (const wake of this.#waiters.splice(0)) wake();
    await this.pushFrame(frame, direction);
  }

  async waitFor<T extends Frame>(cls: new (...args: Any[]) => T, count = 1): Promise<T[]> {
    const matching = () => this.frames.filter((f): f is T => f instanceof cls);
    const deadline = Date.now() + 2000;
    while (matching().length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("timeout");
      await Promise.race([
        new Promise<void>((resolve) => this.#waiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, remaining)),
      ]);
    }
    return matching();
  }
}

async function harness(
  service: RimeSTTService,
  body: (after: Capture, before: Capture) => Promise<void>,
): Promise<void> {
  const manager = new TaskManager();
  const setup = new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    taskManager: manager,
    enableMetrics: true,
    enableUsageMetrics: true,
  });
  const before = new Capture();
  const after = new Capture();
  before.link(service);
  service.link(after);
  const processors = [before, service, after];
  for (const processor of processors) await processor.setup(setup);
  await before.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
  // The service creates its client before passing StartFrame on.
  const deadline = Date.now() + 2000;
  while (after.frames.length === 0) {
    if (Date.now() > deadline) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(before.frames.filter((f) => f instanceof ErrorFrame)).toEqual([]);
  try {
    await body(after, before);
  } finally {
    for (const processor of processors) await processor.cleanup();
    for (const task of [...manager.currentTasks()]) await manager.cancelTask(task);
  }
}

async function send(service: RimeSTTService, ...frames: Frame[]): Promise<void> {
  for (const frame of frames) await service.processFrame(frame, FrameDirection.DOWNSTREAM);
}

const Settings = RimeSTTService.Settings;

describe("TestRimeSTT", () => {
  test("test_default_settings_and_lazy_client", () => {
    const service: Any = new RimeSTTService({ apiKey: "test" });
    const settings = service.settings;
    expect(settings.model).toBeNull();
    expect(settings.language).toBe("en");
    expect(settings.mode).toBe("written");
    expect([...settings.contextTerms]).toEqual([]);
    expect(settings.outputContract).toBe("revised_hypotheses");
    // Construction must not create a client.
    expect(service._client).toBeNull();
  });

  test("test_invalid_construction_settings_raise", () => {
    expect(
      () => new RimeSTTService({ apiKey: "test", settings: new Settings({ model: "unknown" }) }),
    ).toThrow(/model/);
    expect(
      () =>
        new RimeSTTService({ apiKey: "test", settings: new Settings({ mode: "invalid" as Any }) }),
    ).toThrow(/mode/);
  });

  test("test_language_is_stored_as_its_tag", async () => {
    const service: Any = new RimeSTTService({
      apiKey: "test",
      client: new FakeRime() as Any,
      settings: new Settings({ language: Language.ES }),
    });
    expect(typeof service.settings.language).toBe("string");
    expect(service.settings.language).toBe("es");
    await harness(service, async () => {
      await send(
        service,
        new STTUpdateSettingsFrame({ delta: new Settings({ language: Language.EN_US }) }),
      );
      expect(typeof service.settings.language).toBe("string");
      expect(service.settings.language).toBe("en-US");
      await send(
        service,
        new STTUpdateSettingsFrame({ delta: new Settings({ language: "xx-YY" }) }),
      );
      expect(service.settings.language).toBe("xx-YY");
    });
  });

  const invalidTerms: Array<[string[], string]> = [
    [[""], "nonempty"],
    [["Rime", "  "], "nonempty"],
    [["call <|endoftext|> now"], "control markers"],
    [["x".repeat(1025)], "1,024"],
    [["x".repeat(512), "y".repeat(511)], "1,024"],
  ];
  invalidTerms.forEach(([terms, match], i) => {
    test(`test_invalid_context_terms[${i}]`, () => {
      expect(
        () =>
          new RimeSTTService({ apiKey: "test", settings: new Settings({ contextTerms: terms }) }),
      ).toThrow(match);
    });
  });

  test("test_context_terms_at_the_byte_limit", () => {
    const terms = ["x".repeat(511), "y".repeat(511)];
    const service: Any = new RimeSTTService({
      apiKey: "test",
      settings: new Settings({ contextTerms: terms }),
    });
    expect([...service.settings.contextTerms]).toEqual(terms);
  });

  test("test_model_and_extra_updates_are_ignored", async () => {
    const service: Any = new RimeSTTService({ apiKey: "test", client: new FakeRime() as Any });
    const delta = new Settings({ language: "es", model: "unknown" });
    delta.extra = { speed: 2 };
    await harness(service, async (_after, upstream) => {
      await send(service, new STTUpdateSettingsFrame({ delta }));
      expect(service.settings.language).toBe("es");
      expect(service.settings.model).toBeNull();
      expect(service.settings.extra).toEqual({});
      expect(upstream.frames.filter((f) => f instanceof ErrorFrame)).toEqual([]);
    });
  });

  test("test_invalid_settings_update_is_rejected_whole", async () => {
    const service: Any = new RimeSTTService({ apiKey: "test", client: new FakeRime() as Any });
    await harness(service, async (_after, upstream) => {
      await send(
        service,
        new STTUpdateSettingsFrame({
          delta: new Settings({ language: "es-MX", mode: "invalid" }),
        }),
      );
      const errors = await upstream.waitFor(ErrorFrame);
      expect(errors[0]?.category).toBe(ErrorCategory.APPLICATION);
      expect(errors[0]?.error).toContain("mode");
      expect(service.settings.language).toBe("en");
      expect(service.isUsable).toBe(true);
      await send(
        service,
        new STTUpdateSettingsFrame({ delta: new Settings({ language: "es-MX" }) }),
      );
      expect(service.settings.language).toBe("es-MX");
    });
  });

  // DIVERGENCE: upstream patches the `Rime` constructor and asserts it is called with
  // `api_key="secret"`. There is no JavaScript SDK (the client is injected through the `client`
  // option and `createRimeClient` throws "not ported yet"), so the constructor arguments cannot
  // be observed.
  test.skip("test_client_is_created_on_start_and_closed_on_cleanup", () => {});

  // DIVERGENCE: upstream checks the ImportError hint when the `rimelabs_sdk` Python package is
  // missing; the TypeScript port has no optional SDK import.
  test.skip("test_missing_sdk_installation_hint", () => {});
});
