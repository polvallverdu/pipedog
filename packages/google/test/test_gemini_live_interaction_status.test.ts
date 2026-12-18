// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_live_interaction_status.py

/**
 * Tests for model capability detection and interaction-status turn gating.
 *
 * Models that perform background reasoning report an `interactionStatus` on
 * `serverContent`: `turnComplete` only closes an output chunk, while the
 * status says whether the server is still working. These tests run the service
 * against a fake Live session, deliver server messages through it, and assert
 * on the frames the service pushes downstream and the config it connects with.
 */

import { expect, mock, test } from "bun:test";
import type { LiveConnectConfig, LiveServerMessage } from "@google/genai";
import { sleep } from "@pipedog/asyncio";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  InterruptionFrame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  TTSStoppedFrame,
} from "@pipedog/core/frames/frames";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { LLMAssistantAggregator } from "@pipedog/core/processors/aggregators/llm_response_universal";
import type { FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { LOG_LEVELS, logger } from "@pipedog/core/utils/logger";
import { GeminiLiveLLMService } from "../src/gemini_live/llm.ts";
import {
  BOT_AUDIO,
  connectionDropped,
  FakeLiveAPI,
  type FakeLiveSession,
  LivePipeline,
  waitUntil,
} from "./gemini_live_helpers.ts";

const THINKING_MODEL = "models/gemini-3.8-live-extended-thinking";

// The held-turn watchdog's timeout.
const DEFERRED_TURN_COMPLETE_TIMEOUT_SECS = 30.0;

// The frames that end a bot turn.
const TURN_END_FRAMES: unknown[] = [TTSStoppedFrame, LLMFullResponseEndFrame];

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** A server message with the given turnComplete, interactionStatus and transcript. */
function _message(
  options: { turnComplete?: boolean; status?: string | null; transcript?: string | null } = {},
): LiveServerMessage {
  return {
    serverContent: {
      turnComplete: options.turnComplete ? true : undefined,
      interactionStatus: (options.status ?? undefined) as never,
      outputTranscription: options.transcript ? { text: options.transcript } : undefined,
    },
  };
}

function _service(
  live: FakeLiveAPI,
  model: string = THINKING_MODEL,
  settings: Record<string, unknown> = {},
): GeminiLiveLLMService {
  return live.service({ settings: new GeminiLiveLLMService.Settings({ model, ...settings }) });
}

/** Run a connected service, with no frames recorded yet. */
async function _running(
  options: { model?: string; processors?: FrameProcessor[] },
  body: (pipeline: LivePipeline, session: FakeLiveSession) => Promise<void>,
): Promise<void> {
  const live = new FakeLiveAPI();
  const pipeline = new LivePipeline(
    _service(live, options.model ?? THINKING_MODEL),
    options.processors,
  );
  await pipeline.running(async () => {
    await live.connected();
    await pipeline.send();
    pipeline.downstream.frames.length = 0;
    await body(pipeline, live.session);
  });
}

/** Deliver server messages and wait for the frames they make to come out. */
async function _deliver(
  pipeline: LivePipeline,
  session: FakeLiveSession,
  ...messages: LiveServerMessage[]
): Promise<void> {
  session.deliver(...messages);
  await session.handled();
  await pipeline.send();
}

/** Have the server start a bot reply, and forget the frames that started it. */
async function _startBotTurn(pipeline: LivePipeline, session: FakeLiveSession): Promise<void> {
  await _deliver(pipeline, session, BOT_AUDIO);
  pipeline.downstream.frames.length = 0;
}

function _frameTypes(pipeline: LivePipeline): unknown[] {
  return pipeline.downstream.frames.map((f) => f.constructor);
}

function _turnEndTypes(pipeline: LivePipeline): unknown[] {
  return _frameTypes(pipeline).filter((t) => TURN_END_FRAMES.includes(t));
}

/** The config a service connects with. */
async function _connectConfig(
  model: string,
  settings: Record<string, unknown> = {},
): Promise<LiveConnectConfig> {
  const live = new FakeLiveAPI();
  await new LivePipeline(_service(live, model, settings)).running(async () => {
    await live.connected();
  });
  return live.configs[0] as LiveConnectConfig;
}

/** Collect the warnings logged while `body` runs. */
async function _warnings(body: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) lines.push(`${record.message}\n`);
  });
  try {
    await body();
  } finally {
    remove();
  }
  return lines.join("");
}

/** Drop the connection `times` times, waiting for each reconnect. */
async function _reconnect(live: FakeLiveAPI, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    live.session.deliver(connectionDropped());
    await live.connected(live.attempts + 1);
  }
}

/** Make the held-turn watchdog's timeout last `to` seconds while `body` runs. */
async function _shortenedDeferredTimeout(to: number, body: () => Promise<void>): Promise<void> {
  const cls = GeminiLiveLLMService as unknown as { _DEFERRED_TURN_COMPLETE_TIMEOUT_SECS: number };
  if (cls._DEFERRED_TURN_COMPLETE_TIMEOUT_SECS !== DEFERRED_TURN_COMPLETE_TIMEOUT_SECS) {
    throw new Error("the held-turn watchdog's timeout is not the expected duration");
  }
  cls._DEFERRED_TURN_COMPLETE_TIMEOUT_SECS = to;
  try {
    await body();
  } finally {
    cls._DEFERRED_TURN_COMPLETE_TIMEOUT_SECS = DEFERRED_TURN_COMPLETE_TIMEOUT_SECS;
  }
}

// ---------------------------------------------------------------------------
// Model capability detection
// ---------------------------------------------------------------------------

for (const [model, expected] of [
  ["models/gemini-2.5-flash-native-audio-preview-12-2025", true],
  ["models/gemini-3-pro-preview", false],
  ["models/gemini-3.8-live", true],
  ["models/gemini-3.8-live-extended-thinking", true],
  ["models/gemini-4-live", true],
  ["models/gemini-2.0-flash-live-001", true],
] as const) {
  /**
   * Gemini 3.x models before 3.8 lack NON_BLOCKING; everything else has it.
   *
   * Intermediate function call results need NON_BLOCKING calls, so the service
   * accepts them exactly where the model supports NON_BLOCKING.
   */
  test(`test_non_blocking_tool_support_by_model[${model}-${expected ? "True" : "False"}]`, () => {
    const service = _service(new FakeLiveAPI(), model);
    expect(service.acceptsIntermediateFunctionCallResults).toBe(expected);
  });
}

for (const [model, expected] of [
  ["models/gemini-2.0-flash-live-001", false],
  ["models/gemini-2.5-flash-native-audio-preview-12-2025", false],
  // Vertex AI puts a dotted version after "gemini-live-".
  ["gemini-live-2.5-flash-native-audio", false],
  ["models/gemini-3-pro-preview", true],
  ["models/gemini-3.8-live", true],
  ["models/gemini-3.8-live-extended-thinking", true],
  ["models/gemini-4-live", true],
  // Gemini Live 1 is numbered apart from Gemini versions.
  ["models/gemini-live-1", true],
  // A number outside the version position isn't a version.
  ["tunedModels/gemini-voice-agent-2", true],
] as const) {
  /**
   * Only Gemini 2.x uses the older protocol; every later model, Gemini Live 1 included, the 3.x one.
   *
   * The 3.x protocol only runs inference over a seeded context after a
   * realtime input, so the service follows the seed with one.
   */
  test(`test_gemini_3_protocol_detection[${model}-${expected ? "True" : "False"}]`, async () => {
    let session!: FakeLiveSession;
    await _running({ model }, async (pipeline, s) => {
      session = s;
      await pipeline.send(
        new LLMContextFrame({
          context: new LLMContext({ messages: [{ role: "user", content: "Hello" }] }),
        }),
      );
      await waitUntil(() => session.clientContents().length > 0, "the seeded context");
      await pipeline.send();
    });

    expect(session.realtimeInputs()).toEqual(expected ? [{ text: " " }] : []);
  });
}

for (const [model, expectedLevel] of [
  // Live thinking models require a thinking_level; an unset one defaults.
  ["models/gemini-3.8-live-extended-thinking", "LOW"],
  ["models/gemini-3.8-live", null],
  ["models/gemini-2.0-flash-live-001", null],
  ["models/gemini-2.5-flash-exp-native-audio-thinking-dialog", null],
] as const) {
  /** Models that require a thinking_level get one; other models get no config. */
  test(`test_thinking_level_defaults_only_on_live_thinking_models[${model}-${expectedLevel ?? "None"}]`, async () => {
    const thinking = (await _connectConfig(model)).thinkingConfig;

    if (expectedLevel === null) {
      expect(thinking ?? null).toBeNull();
    } else {
      expect(thinking).not.toBeNull();
      expect(thinking).toBeDefined();
      expect(thinking?.thinkingLevel).toBe(expectedLevel);
    }
  });
}

/** A configured thinking_level is never overridden by the default. */
test("test_explicit_thinking_level_is_kept", async () => {
  const config = await _connectConfig(THINKING_MODEL, { thinking: { thinkingLevel: "HIGH" } });

  expect(config.thinkingConfig).toBeDefined();
  expect(config.thinkingConfig?.thinkingLevel).toBe("HIGH");
});

/** Defaulting the level keeps the rest of the config and leaves settings untouched. */
test("test_thinking_level_default_merges_with_other_thinking_settings", async () => {
  const live = new FakeLiveAPI();
  const service = _service(live, THINKING_MODEL, { thinking: { includeThoughts: true } });
  await new LivePipeline(service).running(async () => {
    await live.connected();
  });

  const thinking = live.configs[0]?.thinkingConfig;
  expect(thinking).toBeDefined();
  expect(thinking?.includeThoughts).toBe(true);
  expect(thinking?.thinkingLevel).toBe("LOW");
  expect(service.settings).toBeInstanceOf(GeminiLiveLLMService.Settings);
  expect((service.settings as { thinking: unknown }).thinking).toEqual({ includeThoughts: true });
});

// ---------------------------------------------------------------------------
// interaction_status gating
// ---------------------------------------------------------------------------

/** IN_PROGRESS means background work continues, so the bot turn stays open. */
test("test_turn_complete_while_in_progress_holds_end_of_turn", async () => {
  await _running({}, async (pipeline, session) => {
    await _startBotTurn(pipeline, session);

    await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));

    // end-of-turn frames must wait for an idle status
    expect(_frameTypes(pipeline)).toEqual([]);
  });
});

for (const idleStatus of ["IDLE", "REQUIRES_ACTION"]) {
  /** Either spelling of the idle status releases the held end-of-turn frames. */
  test(`test_idle_status_closes_a_held_turn[${idleStatus}]`, async () => {
    await _running({}, async (pipeline, session) => {
      await _startBotTurn(pipeline, session);

      await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
      expect(_frameTypes(pipeline)).toEqual([]);

      await _deliver(pipeline, session, _message({ status: idleStatus }));

      expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
    });
  });
}

/** A turn_complete that already reports idle needs no deferral. */
test("test_turn_complete_bundled_with_idle_closes_immediately", async () => {
  await _running({}, async (pipeline, session) => {
    await _startBotTurn(pipeline, session);

    await _deliver(pipeline, session, _message({ turnComplete: true, status: "IDLE" }));

    expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
  });
});

/** Models that never report a status keep the plain turn_complete behavior. */
test("test_turn_complete_without_interaction_status_closes_turn", async () => {
  await _running(
    { model: "models/gemini-2.5-flash-native-audio-preview-12-2025" },
    async (pipeline, session) => {
      await _startBotTurn(pipeline, session);

      await _deliver(pipeline, session, _message({ turnComplete: true }));

      expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
    },
  );
});

/** An UNSPECIFIED status carries no information and must not defer the turn. */
test("test_unspecified_status_does_not_hold_the_turn", async () => {
  await _running({}, async (pipeline, session) => {
    await _startBotTurn(pipeline, session);

    await _deliver(
      pipeline,
      session,
      _message({ turnComplete: true, status: "INTERACTION_STATUS_UNSPECIFIED" }),
    );

    expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
  });
});

/** An idle status outside a deferred turn is a no-op. */
test("test_idle_without_a_held_turn_pushes_nothing", async () => {
  await _running({}, async (pipeline, session) => {
    await _deliver(pipeline, session, _message({ status: "IDLE" }));

    expect(_frameTypes(pipeline)).toEqual([]);
  });
});

/** After a barge-in the held turn is dropped, so a later idle doesn't close the next reply. */
test("test_interruption_discards_a_held_turn", async () => {
  await _running({}, async (pipeline, session) => {
    await _startBotTurn(pipeline, session);

    await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
    await pipeline.send(new InterruptionFrame());
    await _startBotTurn(pipeline, session);

    await _deliver(pipeline, session, _message({ status: "IDLE" }));

    // an interrupted turn must not be closed later
    expect(_frameTypes(pipeline)).toEqual([]);
  });
});

/** The watchdog closes the turn if the server never reports going idle. */
test("test_held_turn_is_released_when_idle_never_arrives", async () => {
  await _shortenedDeferredTimeout(0.05, async () => {
    await _running({}, async (pipeline, session) => {
      await _startBotTurn(pipeline, session);

      await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
      expect(_frameTypes(pipeline)).toEqual([]);

      await waitUntil(() => _frameTypes(pipeline).length > 0, "the watchdog to close the turn");

      expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
    });
  });
});

/**
 * Server messages restart the watchdog, so a reply still streaming past
 * the timeout window is not forced closed; the watchdog fires only once the
 * server actually goes silent.
 */
test("test_streaming_content_keeps_held_turn_open", async () => {
  await _shortenedDeferredTimeout(0.1, async () => {
    await _running({}, async (pipeline, session) => {
      await _startBotTurn(pipeline, session);

      await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
      // Stream transcription chunks across several timeout windows.
      for (let i = 0; i < 5; i++) {
        await sleep(0.05);
        await _deliver(pipeline, session, _message({ transcript: "still talking " }));
      }

      // a held turn must stay open while content is still streaming
      expect(_frameTypes(pipeline)).not.toContain(LLMFullResponseEndFrame);

      await waitUntil(
        () => _frameTypes(pipeline).includes(LLMFullResponseEndFrame),
        "the watchdog to close the turn",
      );

      expect(_frameTypes(pipeline).slice(-2)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);
    });
  });
});

for (const closingStatus of ["REQUIRES_ACTION", "INTERACTION_STATUS_UNSPECIFIED"]) {
  /** A held turn is superseded, not closed twice, by a turn_complete that ends the turn. */
  test(`test_closing_turn_complete_supersedes_a_held_turn[${closingStatus}]`, async () => {
    await _running({}, async (pipeline, session) => {
      await _startBotTurn(pipeline, session);

      await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
      await _deliver(pipeline, session, _message({ turnComplete: true, status: closingStatus }));

      expect(_frameTypes(pipeline)).toEqual([TTSStoppedFrame, LLMFullResponseEndFrame]);

      // Nothing is held any more, so an idle status during the next reply
      // leaves that reply open.
      await _startBotTurn(pipeline, session);
      await _deliver(pipeline, session, _message({ status: "IDLE" }));

      // the superseded turn was closed again
      expect(_turnEndTypes(pipeline)).toEqual([]);
    });
  });
}

// ---------------------------------------------------------------------------
// Unsupported-SDK warning
// ---------------------------------------------------------------------------

/** Connect `connects` times, returning whatever was logged at WARNING. */
async function _warningsWhile(
  model: string,
  options: { sdkHasField: boolean; connects?: number },
): Promise<string> {
  const cls = GeminiLiveLLMService as unknown as { _SDK_SUPPORTS_INTERACTION_STATUS: boolean };
  const original = cls._SDK_SUPPORTS_INTERACTION_STATUS;
  cls._SDK_SUPPORTS_INTERACTION_STATUS = options.sdkHasField;
  try {
    const live = new FakeLiveAPI();
    return await _warnings(async () => {
      await new LivePipeline(_service(live, model)).running(async () => {
        await live.connected();
        await _reconnect(live, (options.connects ?? 1) - 1);
      });
    });
  } finally {
    cls._SDK_SUPPORTS_INTERACTION_STATUS = original;
  }
}

/** A thinking model on an SDK without the field can't get the turn gating. */
test("test_warns_when_sdk_predates_interaction_status", async () => {
  const output = await _warningsWhile(THINKING_MODEL, { sdkHasField: false });

  expect(output).toContain("google-genai");
  // the warning must name the version that fixes it
  expect(output).toMatch(/google-genai>=\d+\.\d+\.\d+/);
});

/** With a current SDK there is nothing to warn about. */
test("test_no_warning_when_sdk_supports_interaction_status", async () => {
  const output = await _warningsWhile(THINKING_MODEL, { sdkHasField: true });

  expect(output).not.toContain("interaction_status");
});

for (const model of [
  "models/gemini-3.8-live",
  "models/gemini-2.5-flash-native-audio-preview-12-2025",
  "models/gemini-2.5-flash-exp-native-audio-thinking-dialog",
]) {
  /** Models that never report a status lose nothing on an older SDK. */
  test(`test_no_warning_for_models_that_report_no_status[${model}]`, async () => {
    const output = await _warningsWhile(model, { sdkHasField: false });

    expect(output).not.toContain("interaction_status");
  });
}

/** Reconnects must not repeat the warning. */
test("test_sdk_warning_is_logged_once", async () => {
  const output = await _warningsWhile(THINKING_MODEL, { sdkHasField: false, connects: 3 });

  expect(output.split("Upgrade to google-genai").length - 1).toBe(1);
});

// ---------------------------------------------------------------------------
// Tool behavior declarations
// ---------------------------------------------------------------------------

/** A service with one sync and one async tool. */
function _toolService(live: FakeLiveAPI, model: string): GeminiLiveLLMService {
  const tools = new ToolsSchema({
    standardTools: ["sync_tool", "async_tool"].map(
      (name) => new FunctionSchema({ name, description: name, properties: {}, required: [] }),
    ),
  });
  const service = live.service({ settings: new GeminiLiveLLMService.Settings({ model }), tools });
  service.registerFunction(
    "sync_tool",
    mock(async () => {}),
    { cancellableByLlm: false },
  );
  service.registerFunction(
    "async_tool",
    mock(async () => {}),
    { cancelOnInterruption: false },
  );
  return service;
}

/** The behavior each function is declared with, by name. */
function _behaviors(config: LiveConnectConfig): Record<string, string | null> {
  expect(config.tools?.length).toBeGreaterThan(0);
  const tool = (config.tools as Record<string, unknown>[])[0] as Record<string, unknown>;
  expect(typeof tool).toBe("object");
  const decls = (tool.functionDeclarations ?? tool.function_declarations) as Record<
    string,
    unknown
  >[];
  return Object.fromEntries(decls.map((d) => [d.name as string, (d.behavior as string) ?? null]));
}

/** Connect a service with tools `connects` times. */
async function _connectToolService(model: string, connects = 1): Promise<FakeLiveAPI> {
  const live = new FakeLiveAPI();
  await new LivePipeline(_toolService(live, model)).running(async () => {
    await live.connected();
    await _reconnect(live, connects - 1);
  });
  return live;
}

for (const [model, syncBehavior] of [
  // BLOCKING is already the default outside the 3.8 Live family.
  ["models/gemini-2.0-flash-live-001", null],
  // The 3.8 Live family defaults to NON_BLOCKING, so blocking is declared.
  ["models/gemini-3.8-live", "BLOCKING"],
  // Live thinking models accept only NON_BLOCKING.
  ["models/gemini-3.8-live-extended-thinking", null],
] as const) {
  /** Synchronous tools keep blocking semantics wherever the model can honor them. */
  test(`test_sync_tools_block_where_the_model_allows_it[${model}-${syncBehavior ?? "None"}]`, async () => {
    const live = await _connectToolService(model);

    const behaviors = _behaviors(live.configs[0] as LiveConnectConfig);

    expect(behaviors.sync_tool).toBe(syncBehavior);
    expect(behaviors.async_tool).toBe("NON_BLOCKING");
  });
}

/** Synchronous tools can't block on live thinking models; say so once. */
test("test_sync_tool_on_a_strictly_non_blocking_model_warns_once", async () => {
  const output = await _warnings(async () => {
    await _connectToolService(THINKING_MODEL, 2);
  });

  expect(output.split("won't pause").length - 1).toBe(1);
});

/** On gemini-3.8-live the BLOCKING declaration restores sync semantics silently. */
test("test_no_warning_when_sync_tools_can_block", async () => {
  const output = await _warnings(async () => {
    await _connectToolService("models/gemini-3.8-live");
  });

  expect(output).not.toContain("won't pause");
});

// ---------------------------------------------------------------------------
// Context recording across an interruption
// ---------------------------------------------------------------------------

/**
 * Text streamed before a barge-in reaches the context even though the
 * turn-closing frames are still held waiting for an idle status.
 */
test("test_partial_assistant_message_survives_interruption", async () => {
  // Stream a reply that is cut short into an assistant aggregator:
  // transcription chunks arrive, turn_complete is held because the status is
  // IN_PROGRESS, then the user barges in.
  const context = new LLMContext();
  const aggregator = new LLMAssistantAggregator(context);
  await _running({ processors: [aggregator] }, async (pipeline, session) => {
    await _deliver(
      pipeline,
      session,
      _message({ transcript: "The answer " }),
      _message({ transcript: "is 42." }),
    );
    await _deliver(pipeline, session, _message({ turnComplete: true, status: "IN_PROGRESS" }));
    await pipeline.send(new InterruptionFrame());
  });

  const assistantMessages = context
    .getMessages()
    .filter(
      (m): m is Record<string, unknown> =>
        typeof m === "object" && m !== null && (m as { role?: unknown }).role === "assistant",
    );
  // the partial reply must be recorded on interruption
  expect(assistantMessages.length).toBeGreaterThan(0);
  expect(assistantMessages[assistantMessages.length - 1]?.content).toBe("The answer is 42.");
});
