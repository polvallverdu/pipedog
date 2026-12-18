// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_assemblyai_sync_stt.py

/**
 * Tests for the AssemblyAI Sync STT service.
 *
 * Porting notes:
 * - aiohttp's `web.Application` test server becomes `Bun.serve` on an
 *   ephemeral port; `aiohttp_session` is not needed (the service uses `fetch`).
 * - Python's `[frame async for frame in service.run_stt(WAV)]` becomes `collect()`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { abortable, CancelledError } from "@pipedog/asyncio";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  ErrorFrame,
  type Frame,
  LLMContextAssistantTurnFrame,
  STTUpdateSettingsFrame,
  StartFrame,
  TranscriptionFrame,
  VADUserStartedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { ASSEMBLYAI_SYNC_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import { Language } from "@pipedog/core/transcriptions/language";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { AssemblyAISyncSTTService } from "../src/stt.ts";

type Dict = Record<string, any>;

const WAV = new TextEncoder().encode("RIFF....WAVEfmt ");

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

interface Captured {
  headers?: Record<string, string>;
  parts?: Record<string, string | Uint8Array>;
  audioType?: string;
  audioFilename?: string;
  warms?: Record<string, string>[];
  raw?: string;
}

/** A server serving /v1/transcribe and /v1/warm, recording what each request carried. */
function _app(
  captured: Captured,
  options: { status?: number; body?: Dict; warmStatus?: number } = {},
): string {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/warm") {
        captured.warms = [...(captured.warms ?? []), Object.fromEntries(request.headers.entries())];
        return Response.json({ warm: "toasty" }, { status: options.warmStatus ?? 200 });
      }
      if (url.pathname === "/v1/transcribe" && request.method === "POST") {
        captured.headers = Object.fromEntries(request.headers.entries());
        captured.parts = {};
        captured.raw = await request.clone().text();
        const form = await request.formData();
        for (const [name, value] of form.entries()) {
          if (name === "audio" && typeof value !== "string") {
            captured.parts.audio = new Uint8Array(await value.arrayBuffer());
            // Bun normalizes the part's type to audio/x-wav when parsing; the raw body is checked too.
            captured.audioType = captured.raw?.match(
              /name="audio".*?\r\nContent-Type: ([^\r]+)/s,
            )?.[1];
            captured.audioFilename = value.name;
          } else if (typeof value === "string") {
            captured.parts[name] = value;
          } else {
            captured.parts[name] = await value.text();
          }
        }
        return Response.json(options.body ?? { text: "Hello there", words: [] }, {
          status: options.status ?? 200,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return `http://localhost:${server.port}`;
}

function _service(
  baseUrl: string,
  options: Partial<ConstructorParameters<typeof AssemblyAISyncSTTService>[0]> = {},
): AssemblyAISyncSTTService {
  return new AssemblyAISyncSTTService({ apiKey: "test-key", baseUrl, ...options });
}

function _bare(
  options: Partial<ConstructorParameters<typeof AssemblyAISyncSTTService>[0]> = {},
): AssemblyAISyncSTTService {
  return new AssemblyAISyncSTTService({ apiKey: "k", ...options });
}

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

function _config(captured: Captured): Dict {
  return JSON.parse(captured.parts?.config as string);
}

async function collect(gen: AsyncGenerator<Frame | null, void, unknown>): Promise<Frame[]> {
  const out: Frame[] = [];
  for await (const frame of gen) {
    if (frame !== null) out.push(frame);
  }
  return out;
}

/** Transcribe one segment and return the frames it yields. */
async function _transcribe(service: AssemblyAISyncSTTService): Promise<Frame[]> {
  return collect(service.runStt(WAV));
}

/** Transcribe one segment and return the conversation context its request carried. */
async function _contextSent(
  service: AssemblyAISyncSTTService,
  captured: Captured,
): Promise<string[] | undefined> {
  await _transcribe(service);
  return _config(captured).conversation_context;
}

async function _running(
  service: AssemblyAISyncSTTService,
  body: () => Promise<void>,
): Promise<void> {
  await service.setup(frameProcessorSetup(new TaskManager()));
  try {
    await service.processFrame(new StartFrame(), FrameDirection.DOWNSTREAM);
    await body();
  } finally {
    await service.cleanup();
  }
}

/** Deliver the agent's completed replies, as the assistant aggregator does. */
async function _reply(service: AssemblyAISyncSTTService, ...replies: string[]): Promise<void> {
  for (const text of replies) {
    const frame = new LLMContextAssistantTurnFrame({ text, timestamp: "" });
    await service.processFrame(frame, FrameDirection.DOWNSTREAM);
  }
}

async function _waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Run a segment and return the reported error.
 *
 * Errors are classified as the base class pushes them, not as `runStt` yields
 * them, so a test reading `category` or `isUsable` has to go through
 * `processGenerator` the way the pipeline does.
 */
async function _runAndReport(service: AssemblyAISyncSTTService): Promise<ErrorFrame> {
  const pushed: Frame[] = [];
  (service as any).pushFrame = async (frame: Frame) => {
    pushed.push(frame);
  };
  await service.processGenerator(service.runStt(WAV));
  return pushed.at(-1) as ErrorFrame;
}

//
// Settings
//

describe("Settings", () => {
  test("test_defaults_use_the_sync_model_and_english", () => {
    const service = _bare();

    expect(service.settings.model).toBe("universal-3-6-pro");
    // The base class converts the Language enum to AssemblyAI's code at init.
    expect(service.settings.language).toBe("en");
  });

  test("test_ttfs_latency_defaults_to_the_service_constant", () => {
    const service = _bare();

    expect(service.serviceMetadataFrame().ttfsP99Latency).toBe(ASSEMBLYAI_SYNC_TTFS_P99);
  });

  test("test_language_converts_to_the_assemblyai_code", () => {
    const service = _bare();

    expect(service.languageToServiceLanguage(Language.ES_US)).toBe("es");
  });
});

//
// Request construction
//

describe("Request construction", () => {
  test("test_transcribe_posts_the_audio_and_config_parts", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));

    const [frame] = (await _transcribe(service)) as TranscriptionFrame[];

    expect(frame?.text).toBe("Hello there");
    expect(captured.headers?.authorization).toBe("test-key");
    expect(captured.headers?.["x-aai-model"]).toBe("universal-3-6-pro");
    expect(captured.parts?.audio).toEqual(WAV);
    expect(captured.audioType).toBe("audio/wav");
    expect(captured.audioFilename).toBe("audio.wav");
    expect(_config(captured)).toEqual({ language_codes: ["en"] });
  });

  test.each(["universal-3-5-pro", "assemblyai-stt-3-7"])(
    "test_an_explicit_model_routes_the_request[%s]",
    async (model) => {
      const captured: Captured = {};
      const service = _service(_app(captured), {
        settings: new AssemblyAISyncSTTService.Settings({ model }),
      });

      await _transcribe(service);

      expect(captured.headers?.["x-aai-model"]).toBe(model);
    },
  );

  test("test_config_carries_prompt_and_keyterms", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        prompt: "Transcribe this call.",
        keytermsPrompt: ["Pipecat", "AssemblyAI"],
      }),
    });

    await _transcribe(service);

    const config = _config(captured);
    expect(config.prompt).toBe("Transcribe this call.");
    expect(config.keyterms_prompt).toEqual(["Pipecat", "AssemblyAI"]);
  });

  test("test_config_carries_declared_language_codes", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        languageCodes: [Language.EN, Language.ES],
      }),
    });

    await _transcribe(service);

    expect(_config(captured).language_codes).toEqual(["en", "es"]);
  });

  test("test_language_codes_resolve_to_base_codes_deduped_in_order", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        languageCodes: [Language.ES_MX, Language.EN_US, Language.ES],
      }),
    });

    await _transcribe(service);

    expect(_config(captured).language_codes).toEqual(["es", "en"]);
  });

  test("test_language_codes_are_not_capped", async () => {
    // The Sync API sets no limit, unlike the streaming API's ten.
    const captured: Captured = {};
    const declared = [
      Language.EN,
      Language.ES,
      Language.FR,
      Language.DE,
      Language.IT,
      Language.PT,
      Language.NL,
      Language.SV,
      Language.DA,
      Language.FI,
      Language.HI,
      Language.JA,
    ];
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({ languageCodes: declared }),
    });

    await _transcribe(service);

    expect(_config(captured).language_codes.length).toBe(declared.length);
  });

  test("test_language_codes_win_over_the_single_language", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        language: Language.FR,
        languageCodes: [Language.EN, Language.ES],
      }),
    });

    await _transcribe(service);

    expect(_config(captured).language_codes).toEqual(["en", "es"]);
  });

  test("test_the_single_language_is_used_when_no_codes_are_declared", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        language: Language.FR,
        languageCodes: [],
      }),
    });

    await _transcribe(service);

    expect(_config(captured).language_codes).toEqual(["fr"]);
  });

  test("test_config_carries_timestamps_when_requested", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({ timestamps: true }),
    });

    await _transcribe(service);

    expect(_config(captured).timestamps).toBe(true);
  });

  test("test_timestamps_are_omitted_by_default", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));

    await _transcribe(service);

    expect("timestamps" in _config(captured)).toBe(false);
  });

  test("test_config_part_is_omitted_when_nothing_applies", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({ language: null }),
    });

    await _transcribe(service);

    expect("config" in (captured.parts as Dict)).toBe(false);
  });
});

//
// Transcription
//

describe("Transcription", () => {
  test("test_run_stt_yields_a_transcription_frame", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));

    const frames = await collect(service.runStt(WAV));

    expect(frames.length).toBe(1);
    expect(frames[0]).toBeInstanceOf(TranscriptionFrame);
    const frame = frames[0] as TranscriptionFrame;
    expect(frame.text).toBe("Hello there");
    expect(frame.language).toBe("en");
    expect(frame.result).toEqual({ text: "Hello there", words: [] });
  });

  test("test_run_stt_yields_nothing_for_an_empty_transcript", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured, { body: { text: "   ", words: [] } }));

    const frames = await collect(service.runStt(WAV));

    expect(frames).toEqual([]);
  });

  test("test_run_stt_yields_an_error_frame_on_a_problem_details_body", async () => {
    const captured: Captured = {};
    const service = _service(
      _app(captured, {
        status: 400,
        body: { status: 400, title: "Bad Request", detail: "invalid config part" },
      }),
    );

    const frames = await collect(service.runStt(WAV));

    expect(frames.length).toBe(1);
    expect(frames[0]).toBeInstanceOf(ErrorFrame);
    expect((frames[0] as ErrorFrame).error).toContain("Bad Request - invalid config part");
  });

  test("test_run_stt_names_the_error_code_and_message", async () => {
    const captured: Captured = {};
    const service = _service(
      _app(captured, {
        status: 413,
        body: { error_code: "audio_too_large", message: "audio exceeds 120 seconds" },
      }),
    );

    const frames = await collect(service.runStt(WAV));

    expect(frames[0]).toBeInstanceOf(ErrorFrame);
    expect((frames[0] as ErrorFrame).error).toContain("audio_too_large");
    expect((frames[0] as ErrorFrame).error).toContain("audio exceeds 120 seconds");
  });

  test("test_a_rejected_key_leaves_the_service_unusable", async () => {
    const captured: Captured = {};
    const service = _service(
      _app(captured, { status: 401, body: { status: 401, detail: "Invalid API key" } }),
    );

    const error = await _runAndReport(service);

    expect(error.category).toBe(ErrorCategory.AUTHENTICATION);
    // A key stays rejected, so the base class stops handing the service work.
    expect(service.isUsable).toBe(false);
  });

  test("test_a_server_error_leaves_the_service_usable", async () => {
    const captured: Captured = {};
    const service = _service(
      _app(captured, { status: 503, body: { error_code: "service_unavailable" } }),
    );

    const error = await _runAndReport(service);

    expect(error.category).toBe(ErrorCategory.SERVER);
    expect(service.isUsable).toBe(true);
  });

  test("test_an_oversized_segment_leaves_the_service_usable", async () => {
    const captured: Captured = {};
    const service = _service(
      _app(captured, { status: 413, body: { error_code: "audio_too_large" } }),
    );

    await _runAndReport(service);

    // One segment too long says nothing about the next one.
    expect(service.isUsable).toBe(true);
  });
});

//
// Conversation context
//

describe("Conversation context", () => {
  test("test_a_turn_is_absent_from_its_own_request_and_present_in_the_next", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));

    await collect(service.runStt(WAV));
    expect("conversation_context" in _config(captured)).toBe(false);

    await collect(service.runStt(WAV));

    expect(_config(captured).conversation_context).toEqual(["Hello there"]);
  });

  test("test_agent_replies_share_the_buffer_in_the_order_spoken", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));
    let context: string[] | undefined;
    await _running(service, async () => {
      await _transcribe(service);
      await _reply(service, "How can I help?");

      context = await _contextSent(service, captured);
    });

    expect(context).toEqual(["Hello there", "How can I help?"]);
  });

  test("test_context_evicts_the_oldest_turn_past_the_turn_cap", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), { maxContextTurns: 2 });
    let context: string[] | undefined;
    await _running(service, async () => {
      await _reply(service, "one", "two", "three");

      context = await _contextSent(service, captured);
    });

    expect(context).toEqual(["two", "three"]);
  });

  test("test_context_evicts_the_oldest_turn_past_the_char_cap", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), { maxContextChars: 10 });
    let context: string[] | undefined;
    await _running(service, async () => {
      await _reply(service, "aaaaa", "bbbbb", "ccccc");

      context = await _contextSent(service, captured);
    });

    // Eviction stops as soon as the buffer is back within budget.
    expect(context).toEqual(["bbbbb", "ccccc"]);
  });

  test("test_a_turn_longer_than_the_char_cap_is_kept_alone", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), { maxContextChars: 10 });
    let context: string[] | undefined;
    await _running(service, async () => {
      await _reply(service, "aaaaa", "b".repeat(40));

      context = await _contextSent(service, captured);
    });

    expect(context).toEqual(["b".repeat(40)]);
  });

  test("test_blank_turns_are_not_buffered", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured, { body: { text: "   ", words: [] } }));
    let context: string[] | undefined;
    await _running(service, async () => {
      await _reply(service, "   ");
      await _transcribe(service);

      context = await _contextSent(service, captured);
    });

    expect(context).toBeUndefined();
  });

  test("test_zero_max_context_turns_disables_the_buffer", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), { maxContextTurns: 0 });
    let context: string[] | undefined;
    await _running(service, async () => {
      await _transcribe(service);
      await _reply(service, "How can I help?");

      context = await _contextSent(service, captured);
    });

    expect(context).toBeUndefined();
  });

  test("test_an_explicit_context_is_sent_as_is_and_stops_buffering", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), {
      settings: new AssemblyAISyncSTTService.Settings({
        conversationContext: ["Booking a flight to Lisbon."],
      }),
    });
    let context: string[] | undefined;
    await _running(service, async () => {
      await _transcribe(service);
      await _reply(service, "How can I help?");
      expect(await _contextSent(service, captured)).toEqual(["Booking a flight to Lisbon."]);

      // With the explicit context cleared, nothing was buffered meanwhile.
      await service.processFrame(
        new STTUpdateSettingsFrame({
          delta: new AssemblyAISyncSTTService.Settings({ conversationContext: [] }),
        }),
        FrameDirection.DOWNSTREAM,
      );
      context = await _contextSent(service, captured);
    });

    expect(context).toBeUndefined();
  });
});

//
// Pre-warming
//

describe("Pre-warming", () => {
  test("test_warm_gets_the_warm_path_with_the_model_and_no_auth", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));

    await service.warm();

    expect(captured.warms?.length).toBe(1);
    const headers = (captured.warms as Record<string, string>[])[0] as Record<string, string>;
    expect(headers["x-aai-model"]).toBe("universal-3-6-pro");
    expect("authorization" in headers).toBe(false);
  });

  test("test_a_failed_warm_is_swallowed", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured, { warmStatus: 500 }));

    // A failed warm only forfeits the latency saving; it must not raise.
    await service.warm();
  });

  test("test_speech_start_schedules_a_warm", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));
    await _running(service, async () => {
      await service.processFrame(new VADUserStartedSpeakingFrame(), FrameDirection.DOWNSTREAM);

      await _waitUntil(() => captured.warms !== undefined);
    });

    expect(captured.warms?.length).toBe(1);
  });

  test("test_speech_start_schedules_no_warm_when_pre_warming_is_off", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured), { enablePrewarming: false });
    await _running(service, async () => {
      await service.processFrame(new VADUserStartedSpeakingFrame(), FrameDirection.DOWNSTREAM);
      // Time enough for a scheduled warm to reach the server.
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(captured.warms).toBeUndefined();
  });

  test("test_cleanup_cancels_a_pending_warm", async () => {
    const service = _bare();
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let cancelled = false;

    service.warm = async () => {
      started();
      try {
        await abortable(new Promise<never>(() => {}));
      } catch (e) {
        if (e instanceof CancelledError) cancelled = true;
        throw e;
      }
    };
    await _running(service, async () => {
      await service.processFrame(new VADUserStartedSpeakingFrame(), FrameDirection.DOWNSTREAM);
      await Promise.race([
        startedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 1000)),
      ]);
    });

    expect(cancelled).toBe(true);
  });

  test("test_a_new_run_starts_on_an_empty_conversation_context", async () => {
    const captured: Captured = {};
    const service = _service(_app(captured));
    let context: string[] | undefined;
    await _running(service, async () => {
      await _reply(service, "Booking a flight to Lisbon.");
      expect(await _contextSent(service, captured)).toEqual(["Booking a flight to Lisbon."]);
    });

    await _running(service, async () => {
      context = await _contextSent(service, captured);
    });

    expect(context).toBeUndefined();
  });
});
