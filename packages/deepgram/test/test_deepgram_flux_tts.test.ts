// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_deepgram_flux_tts.py

/** Tests for DeepgramFluxTTSService. */

import { afterEach, expect, spyOn, test } from "bun:test";
import { sleep, waitFor } from "@pipedog/asyncio";
import {
  BotStoppedSpeakingFrame,
  EndFrame,
  ErrorFrame,
  type Frame,
  InterruptionFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMMessagesTransformFrame,
  LLMTextFrame,
  PipelineFlushFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStartedFrame,
  TTSStoppedFrame,
  TTSTextFrame,
  TTSUpdateSettingsFrame,
  VADUserStartedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import { Pipeline } from "@pipedog/core/pipeline/pipeline";
import { PipelineWorker } from "@pipedog/core/pipeline/worker";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { LLMContextAggregatorPair } from "@pipedog/core/processors/aggregators/llm_response_universal";
import { FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { TextAggregationMode, TTSService } from "@pipedog/core/services/tts_service";
import { runTest, SleepFrame } from "@pipedog/core/tests/utils";
import { logger } from "@pipedog/core/utils/logger";
import { WorkerRunner } from "@pipedog/core/workers/runner";
import type { Server, ServerWebSocket } from "bun";

import { DeepgramFluxTTSService, type DeepgramFluxTTSSettings } from "../src/flux/tts.ts";

type Dict = Record<string, any>;

const AUDIO_CHUNK_1 = new Uint8Array(1024).map((_, i) => (i % 2 === 0 ? 0x00 : 0x01));
const AUDIO_CHUNK_2 = new Uint8Array(1024).map((_, i) => (i % 2 === 0 ? 0x02 : 0x03));

interface Captured {
  messages: Dict[];
  request_path?: string;
  request_paths?: string[];
  auth_header?: string | null;
  speech_started?: boolean;
}

interface _HandlerOptions {
  warningFirst?: boolean;
  endTurn?: boolean;
  rejectConfigure?: boolean;
  audioDelay?: number;
  lastChunk?: Uint8Array;
  interruptReply?: Dict | null;
  interruptReplyDelay?: number;
}

interface _ConnectionData {
  chain: Promise<void>;
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Build a fake Flux TTS server following the documented turn flow.
 *
 * With `endTurn: false` the handler withholds SpeechMetadata, leaving the
 * turn open the way it is while Flux is still synthesizing audio. With
 * `rejectConfigure: true` it answers a Configure with ConfigureFailure.
 * `lastChunk` is the turn's audio after Flushed, and `interruptReply`
 * answers an Interrupt `interruptReplyDelay` seconds after it arrives.
 *
 * Messages are handled one at a time, in order, as `async for` does upstream.
 */
function _fluxServer(captured: Captured, options: _HandlerOptions = {}): Server<_ConnectionData> {
  const warningFirst = options.warningFirst ?? false;
  const endTurn = options.endTurn ?? true;
  const rejectConfigure = options.rejectConfigure ?? false;
  const audioDelay = options.audioDelay ?? 0;
  const lastChunk = options.lastChunk ?? AUDIO_CHUNK_2;
  const interruptReply = options.interruptReply ?? null;
  const interruptReplyDelay = options.interruptReplyDelay ?? 0;

  async function handle(ws: ServerWebSocket<_ConnectionData>, raw: string | Buffer) {
    const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString()) as Dict;
    captured.messages.push(msg);
    if (msg.type === "Speak" && !captured.speech_started) {
      captured.speech_started = true;
      ws.send(
        JSON.stringify({
          type: "Connected",
          request_id: "test-request",
          model_name: "flux-alexis-en",
        }),
      );
      if (warningFirst) {
        ws.send(
          JSON.stringify({
            type: "Warning",
            code: "TEXT_TRUNCATED",
            description: "Input text was truncated.",
          }),
        );
      }
      ws.send(JSON.stringify({ type: "SpeechStarted", speech_id: "dg_sp_test" }));
    } else if (msg.type === "Configure" && rejectConfigure) {
      ws.send(
        JSON.stringify({
          type: "ConfigureFailure",
          code: "SPEED_OUT_OF_RANGE",
          field: "speed",
          value: msg.speed,
          description: "Speed must be between 0.5 and 1.5.",
        }),
      );
    } else if (msg.type === "Interrupt" && interruptReply) {
      // Answered in the background, as `asyncio.create_task(reply_later(...))`.
      setTimeout(() => {
        try {
          ws.send(JSON.stringify(interruptReply));
        } catch {
          // connection closed
        }
      }, interruptReplyDelay * 1000);
    } else if (msg.type === "Flush") {
      await Bun.sleep(audioDelay * 1000);
      // Flux sends the flush ack before the turn's remaining audio;
      // SpeechMetadata arrives only after all audio.
      ws.send(AUDIO_CHUNK_1);
      ws.send(JSON.stringify({ type: "Flushed", speech_id: "dg_sp_test" }));
      ws.send(lastChunk);
      if (endTurn) {
        ws.send(
          JSON.stringify({
            type: "SpeechMetadata",
            speech_id: "dg_sp_test",
            audio_duration_ms: 100,
            input_character_count: 17,
            billable_character_count: 17,
          }),
        );
      }
    }
  }

  return Bun.serve<_ConnectionData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      captured.request_path = `${url.pathname}${url.search}`;
      captured.request_paths = [...(captured.request_paths ?? []), captured.request_path];
      captured.auth_header = request.headers.get("Authorization");
      if (srv.upgrade(request, { data: { chain: Promise.resolve() } })) {
        return undefined;
      }
      return new Response("upgrade failed\n", { status: 400 });
    },
    websocket: {
      message(ws, message) {
        ws.data.chain = ws.data.chain.then(() => handle(ws, message)).catch(() => {});
      },
    },
  });
}

/** `async with serve(...)`: run `fn` against a fake server, then stop it. */
async function _withServer<T>(
  captured: Captured,
  options: _HandlerOptions,
  fn: (url: string) => Promise<T>,
): Promise<T> {
  const server = _fluxServer(captured, options);
  try {
    return await fn(`ws://127.0.0.1:${server.port}/v2/speak`);
  } finally {
    server.stop(true);
  }
}

/** `parse_qs(urlparse(path).query)`. */
function _parseQs(path: string | undefined): Record<string, string[]> {
  const params = new URL(path ?? "", "http://localhost").searchParams;
  const out: Record<string, string[]> = {};
  for (const key of new Set(params.keys())) {
    out[key] = params.getAll(key);
  }
  return out;
}

function _isError(frame: Frame): boolean {
  return frame instanceof ErrorFrame;
}

const restorers: (() => void)[] = [];

afterEach(() => {
  while (restorers.length > 0) restorers.pop()!();
});

test("test_flux_tts_protocol_roundtrip", async () => {
  // Speak/Flush are sent, and audio (including post-Flushed audio) is emitted.
  const captured: Captured = { messages: [] };

  const [downFrames, upFrames] = await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    return await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.3 }),
        // The output transport sends this once playback ends; runTest has no
        // transport.
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  expect(downFrames.some((f) => f instanceof TTSStartedFrame)).toBe(true);
  expect(downFrames.some((f) => f instanceof TTSAudioRawFrame)).toBe(true);
  expect(downFrames.some((f) => f instanceof TTSStoppedFrame)).toBe(true);
  expect([...downFrames, ...upFrames].some(_isError)).toBe(false);

  const audioFrames = downFrames.filter(
    (f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame,
  );
  expect(audioFrames.every((f) => f.sampleRate === 24000)).toBe(true);
  expect(audioFrames.every((f) => f.numChannels === 1)).toBe(true);
  // Audio sent after Flushed but before SpeechMetadata must not be dropped.
  expect(concat(...audioFrames.map((f) => f.audio))).toEqual(concat(AUDIO_CHUNK_1, AUDIO_CHUNK_2));

  expect(captured.auth_header).toBe("Token test-key");
  const query = _parseQs(captured.request_path);
  expect(query.model).toEqual(["flux-heather-en"]);
  expect(query.encoding).toEqual(["linear16"]);
  expect(query.sample_rate).toEqual(["24000"]);

  const typesSent = captured.messages.map((m) => m.type);
  expect(typesSent).toContain("Flush");
  const speakMsg = captured.messages.find((m) => m.type === "Speak")!;
  // In the default token streaming mode, text is sent verbatim.
  expect(speakMsg.text).toBe("Hello from Flux.");
});

test("test_flux_uninterruptible_speech_waits_for_audio_after_interruption", async () => {
  // An uninterruptible utterance survives barge-in before Flux returns its audio.
  const captured: Captured = { messages: [] };
  const [down, up] = await _withServer(captured, { audioDelay: 0.2 }, async (url) => {
    const tts = new DeepgramFluxTTSService({ apiKey: "test-key", url, sampleRate: 24000 });
    const speech = new TTSSpeakFrame({ text: "Mm-hmm.", appendToContext: false });
    speech.interruptible = false;
    return await waitFor(
      () =>
        runTest(tts, {
          framesToSend: [
            speech,
            new SleepFrame({ sleep: 0.05 }),
            new VADUserStartedSpeakingFrame(),
            new InterruptionFrame(),
            new SleepFrame({ sleep: 0.3 }),
            new BotStoppedSpeakingFrame(),
          ],
        }),
      5,
    );
  });
  expect(captured.messages.some((message) => message.type === "Interrupt")).toBe(false);
  expect([...down, ...up].some(_isError)).toBe(false);
  const audio = down.filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame);
  expect(concat(...audio.map((f) => f.audio))).toEqual(concat(AUDIO_CHUNK_1, AUDIO_CHUNK_2));
  const text = down.filter((f): f is TTSTextFrame => f instanceof TTSTextFrame);
  expect(text.map((f) => f.text)).toEqual(["Mm-hmm."]);
  expect([...audio, ...text].every((f) => !f.interruptible)).toBe(true);
});

test("test_flux_tts_token_streaming_sends_tokens_verbatim", async () => {
  // In the default TOKEN mode, LLM tokens map 1:1 to Speak messages, unaltered.
  const captured: Captured = { messages: [] };

  const [downFrames, upFrames] = await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    return await runTest(ttsService, {
      framesToSend: [
        new LLMFullResponseStartFrame(),
        new LLMTextFrame({ text: "Unbelieva" }),
        new LLMTextFrame({ text: "ble" }),
        new LLMTextFrame({ text: " isn't it?" }),
        new LLMFullResponseEndFrame(),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  expect([...downFrames, ...upFrames].some(_isError)).toBe(false);
  expect(downFrames.some((f) => f instanceof TTSAudioRawFrame)).toBe(true);

  const speakTexts = captured.messages.filter((m) => m.type === "Speak").map((m) => m.text);
  // No spaces may be inserted between tokens: Flux never strips whitespace
  // between Speak messages, so an added space would split words.
  expect(speakTexts).toEqual(["Unbelieva", "ble", " isn't it?"]);
  expect(captured.messages.filter((m) => m.type === "Flush").length).toBe(1);
});

test("test_flux_tts_sentence_mode_appends_trailing_space", async () => {
  // In SENTENCE mode a trailing space separates consecutive generations.
  const captured: Captured = { messages: [] };

  const [downFrames, upFrames] = await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
      textAggregationMode: TextAggregationMode.SENTENCE,
    });

    return await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.3 }),
        new BotStoppedSpeakingFrame(),
      ],
    });
  });

  expect([...downFrames, ...upFrames].some(_isError)).toBe(false);
  const speakMsg = captured.messages.find((m) => m.type === "Speak")!;
  expect(speakMsg.text).toBe("Hello from Flux. ");
});

test("test_flux_tts_interruption_sends_interrupt_and_keeps_connection", async () => {
  // Interrupt reports the audio played, only when it has advanced, without reconnecting.
  const captured: Captured = { messages: [] };

  await _withServer(captured, { endTurn: false, audioDelay: 0.3 }, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.5 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.1 }),
        // Interrupted before any of its audio arrives, so no more has played.
        new TTSSpeakFrame({ text: "Still here." }),
        new SleepFrame({ sleep: 0.1 }),
        new InterruptionFrame(),
        // The server reads the Interrupt once its audio delay is over.
        new SleepFrame({ sleep: 0.4 }),
      ],
    });
  });

  expect(captured.request_paths!.length).toBe(1);
  // The first turn's 42 ms of audio has all played.
  const interrupts = captured.messages.filter((m) => m.type === "Interrupt");
  expect(interrupts).toEqual([
    { type: "Interrupt", playback_offset: { type: "time_ms", value: 42 } },
    { type: "Interrupt" },
  ]);
  const speakTexts = captured.messages.filter((m) => m.type === "Speak").map((m) => m.text);
  expect(speakTexts).toEqual(["Hello from Flux.", "Still here."]);
});

test("test_flux_tts_interruption_leaves_no_active_audio_context", async () => {
  // A barge-in sends Interrupt and leaves no context for in-flight audio.
  //
  // Binary frames carry no speech_id, so audio is attributed to whichever
  // context is active. Clearing it is what keeps audio the server generated
  // before it processed the Interrupt out of the next turn.
  const captured: Captured = { messages: [] };

  const ttsService = await _withServer(captured, { endTurn: false }, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.2 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });
    return ttsService;
  });

  expect(captured.messages.some((m) => m.type === "Interrupt")).toBe(true);
  expect(ttsService.getActiveAudioContextId()).toBeNull();
  expect(ttsService.getAudioContexts().length).toBe(0);
});

test("test_flux_tts_completed_turn_is_not_interrupted", async () => {
  // A barge-in after the turn ended server-side sends no Interrupt.
  //
  // A context is removed once its SpeechMetadata arrives, so an interruption
  // past that point has no turn left to cancel.
  const captured: Captured = { messages: [] };

  await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    await runTest(ttsService, {
      framesToSend: [
        new TTSSpeakFrame({ text: "Hello from Flux." }),
        new SleepFrame({ sleep: 0.3 }),
        new InterruptionFrame(),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });
  });

  expect(captured.messages.some((m) => m.type === "Interrupt")).toBe(false);
});

// Two seconds of 24 kHz audio, still playing when a test barges in.
const LONG_AUDIO = new Uint8Array(96000);

/** Speak, barge in while the audio plays and return what Flux received and the frames. */
async function _bargeIn(
  speech: TTSSpeakFrame,
  handlerOptions: _HandlerOptions = {},
): Promise<[Dict[], Frame[]]> {
  const captured: Captured = { messages: [] };

  const downFrames = await _withServer(
    captured,
    { lastChunk: LONG_AUDIO, ...handlerOptions },
    async (url) => {
      const ttsService = new DeepgramFluxTTSService({
        apiKey: "test-key",
        url,
        sampleRate: 24000,
      });

      const [down] = await runTest(ttsService, {
        framesToSend: [
          speech,
          new SleepFrame({ sleep: 0.3 }),
          new InterruptionFrame(),
          new SleepFrame({ sleep: 0.2 }),
        ],
      });
      return down;
    },
  );

  return [captured.messages, downFrames];
}

function _transforms(frames: Frame[]) {
  return frames
    .filter(
      (frame): frame is LLMMessagesTransformFrame => frame instanceof LLMMessagesTransformFrame,
    )
    .map((frame) => frame.transform);
}

test("test_flux_tts_interrupts_a_finished_turn_that_is_still_playing", async () => {
  // A barge-in after Flux finished the turn, while its audio plays, still asks what was heard.
  const [messages] = await _bargeIn(new TTSSpeakFrame({ text: "Hello from Flux." }));

  const interrupts = messages.filter((m) => m.type === "Interrupt");
  expect(interrupts.length).toBe(1);
  // About 300 ms of the two seconds have played.
  const value = interrupts[0]!.playback_offset.value;
  expect(value).toBeGreaterThan(0);
  expect(value).toBeLessThan(1500);
});

test("test_flux_tts_leaves_uninterruptible_speech_playing", async () => {
  // A barge-in while uninterruptible speech plays sends no Interrupt.
  const speech = new TTSSpeakFrame({ text: "Transferring you now." });
  speech.interruptible = false;

  const [messages] = await _bargeIn(speech);

  expect(messages.some((m) => m.type === "Interrupt")).toBe(false);
});

test("test_flux_tts_interruption_corrects_assistant_context", async () => {
  // Flux's spoken text replaces only the interrupted assistant message.
  const [, frames] = await _bargeIn(new TTSSpeakFrame({ text: "Hello  from Flux." }), {
    interruptReply: {
      type: "SpeechInterrupted",
      audio_played_ms: 300,
      text_spoken: " Hello from ",
    },
  });

  const transforms = _transforms(frames);
  expect(transforms.length).toBe(1);
  const transform = transforms[0]!;
  const earlier = { role: "assistant", content: "Earlier reply." };
  const interrupted = { role: "assistant", content: "Hello from Flux. Another sentence." };
  const user = { role: "user", content: "Wait, actually" };
  const newer = { role: "assistant", content: "Sure, what would you like?" };
  const corrected = { role: "assistant", content: "Hello from" };
  expect(transform([earlier, interrupted])).toEqual([earlier, corrected]);
  expect(transform([earlier])).toEqual([earlier]);
  // A late answer still corrects the reply before the user's next message,
  // never a newer reply.
  expect(transform([interrupted, user])).toEqual([corrected, user]);
  expect(transform([interrupted, user, newer])).toEqual([interrupted, user, newer]);
});

test("test_flux_tts_interruption_without_spoken_words_keeps_the_message", async () => {
  // No whole word reported played leaves the interrupted message as it is.
  const [, frames] = await _bargeIn(new TTSSpeakFrame({ text: "1,2,3,4,5,6,7,8,9,10" }), {
    interruptReply: { type: "SpeechInterrupted", audio_played_ms: 300, text_spoken: "" },
  });

  expect(_transforms(frames)).toEqual([]);
});

test("test_flux_tts_interrupted_speech_outside_context_corrects_nothing", async () => {
  // Speech kept out of the context is not corrected.
  const [, frames] = await _bargeIn(
    new TTSSpeakFrame({ text: "Let me check.", appendToContext: false }),
    {
      interruptReply: {
        type: "SpeechInterrupted",
        audio_played_ms: 300,
        text_spoken: "Let ",
      },
    },
  );

  expect(_transforms(frames)).toEqual([]);
});

/** Interrupts and flushes the way RTVI's `send-text` does before running the LLM. */
class _SendText extends FrameProcessor {
  override async processFrame(frame: Frame, direction: any): Promise<void> {
    await super.processFrame(frame, direction);
    await this.pushFrame(frame, direction);
  }

  async interruptAndFlush(): Promise<boolean> {
    await this.broadcastInterruption();
    return await this.pipelineWorker.flushPipeline({ timeout: 2.0 });
  }
}

const _SPEECH_INTERRUPTED = {
  type: "SpeechInterrupted",
  audio_played_ms: 300,
  text_spoken: "Hello ",
};

/**
 * Speak, barge in and flush; return what the flush saw.
 *
 * Flux answers the Interrupt with `fluxAnswer` `fluxAnswersAfter` seconds
 * later (never when null). With `playing: false` the turn's audio has played
 * out before the barge-in.
 */
async function _flushAfterBargeIn(options: {
  fluxAnswersAfter: number | null;
  fluxAnswer?: Dict;
  playing?: boolean;
}): Promise<{ flushed?: boolean; waited?: number; assistant?: unknown }> {
  const fluxAnswer = options.fluxAnswer ?? _SPEECH_INTERRUPTED;
  const playing = options.playing ?? true;
  const captured: Captured = { messages: [] };
  const context = new LLMContext({
    messages: [{ role: "user", content: "Tell me something." }],
  });
  const result: { flushed?: boolean; waited?: number; assistant?: unknown } = {};

  await _withServer(
    captured,
    {
      lastChunk: playing ? LONG_AUDIO : AUDIO_CHUNK_2,
      interruptReply: options.fluxAnswersAfter !== null ? fluxAnswer : null,
      interruptReplyDelay: options.fluxAnswersAfter ?? 0,
    },
    async (url) => {
      const ttsService = new DeepgramFluxTTSService({
        apiKey: "test-key",
        url,
        sampleRate: 24000,
      });
      const sendText = new _SendText();
      const worker = new PipelineWorker(
        new Pipeline([sendText, ttsService, new LLMContextAggregatorPair(context).assistant()]),
        { cancelOnIdleTimeout: false },
      );
      const runner = new WorkerRunner({ handleSigint: false });
      await runner.addWorkers(worker);
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      worker.eventHandler("on_pipeline_started", async () => markStarted());

      const drive = async () => {
        await started;
        await worker.queueFrame(new TTSSpeakFrame({ text: "Hello from Flux." }));
        await sleep(0.3);
        const start = performance.now();
        result.flushed = await sendText.interruptAndFlush();
        result.waited = (performance.now() - start) / 1000;
        result.assistant = context.messages[context.messages.length - 1]!.content;
        await worker.queueFrame(new EndFrame());
      };

      await waitFor(() => Promise.all([runner.run(), drive()]), 10);
    },
  );

  return result;
}

test("test_flux_tts_flush_after_barge_in_waits_for_spoken_text", async () => {
  // A flush after a barge-in settles once the context holds only the words played.
  const result = await _flushAfterBargeIn({ fluxAnswersAfter: 0.2 });

  expect(result.flushed).toBeTruthy();
  expect(result.assistant).toBe("Hello");
  expect(result.waited!).toBeGreaterThan(0.15);
  expect(result.waited!).toBeLessThan(0.45);
});

test("test_flux_tts_flush_stops_waiting_when_flux_never_answers", async () => {
  // A flush waits for Flux's answer only so long.
  const result = await _flushAfterBargeIn({ fluxAnswersAfter: null });

  expect(result.flushed).toBeTruthy();
  expect(result.assistant).toBe("Hello from Flux.");
  expect(result.waited!).toBeGreaterThan(0.45);
  expect(result.waited!).toBeLessThan(0.8);
});

test("test_flux_tts_flush_settles_when_flux_ignores_the_interrupt", async () => {
  // An Interrupt Flux ignores, with no words to report, releases the flush at once.
  const result = await _flushAfterBargeIn({
    fluxAnswersAfter: 0.1,
    fluxAnswer: { type: "Warning", code: "NO_ACTIVE_SPEECH" },
  });

  expect(result.flushed).toBeTruthy();
  expect(result.assistant).toBe("Hello from Flux.");
  expect(result.waited!).toBeGreaterThan(0.05);
  expect(result.waited!).toBeLessThan(0.4);
});

test("test_flux_tts_flush_held_while_releasing_stays_held", async () => {
  // A probe held while earlier ones are being released waits for its own release.
  //
  // The second probe has to arrive inside the release's await, which no
  // sequence of frames reproduces reliably, so the test drives the hold directly.
  const ttsService = new DeepgramFluxTTSService({ apiKey: "test-key", sampleRate: 24000 });
  type _Held = {
    _holdFlushProbe(probe: PipelineFlushFrame): void;
    _releaseFlushProbes(): Promise<void>;
    _heldFlushProbes: PipelineFlushFrame[];
    _flushHoldTask: unknown;
    createTask(...args: unknown[]): unknown;
    cancelTask(...args: unknown[]): Promise<void>;
  };
  const service = ttsService as unknown as _Held;
  const first = new PipelineFlushFrame();
  const second = new PipelineFlushFrame();
  const timer = { name: "timer" };

  const pushSpy = spyOn(TTSService.prototype, "pushFrame").mockImplementation(async () => {});
  restorers.push(() => pushSpy.mockRestore());
  const createSpy = spyOn(service, "createTask").mockImplementation((coroutine: unknown) => {
    // The coroutine is never run: close it by dropping it.
    void coroutine;
    return timer;
  });
  restorers.push(() => createSpy.mockRestore());
  const cancelSpy = spyOn(service, "cancelTask").mockImplementation(async () => {
    // A second barge-in's flush arrives while the first hold's timer is cancelled.
    service._holdFlushProbe(second);
    await sleep(0);
  });
  restorers.push(() => cancelSpy.mockRestore());

  service._holdFlushProbe(first);
  await service._releaseFlushProbes();

  expect(pushSpy.mock.calls.map((call) => call[0])).toEqual([first]);
  expect(service._heldFlushProbes).toEqual([second]);
  expect(service._flushHoldTask).toBe(timer);
});

test("test_flux_tts_flush_without_barge_in_is_not_held", async () => {
  // A flush with nothing playing, so no Interrupt sent, is not held.
  const result = await _flushAfterBargeIn({ fluxAnswersAfter: 0.2, playing: false });

  expect(result.flushed).toBeTruthy();
  expect(result.waited!).toBeLessThan(0.1);
});

test("test_flux_tts_warning_is_not_fatal", async () => {
  // A server Warning is logged but does not produce an ErrorFrame.
  const captured: Captured = { messages: [] };

  const [downFrames, upFrames] = await _withServer(
    captured,
    { warningFirst: true },
    async (url) => {
      const ttsService = new DeepgramFluxTTSService({
        apiKey: "test-key",
        url,
        sampleRate: 24000,
      });

      return await runTest(ttsService, {
        framesToSend: [
          new TTSSpeakFrame({ text: "Hello from Flux." }),
          new SleepFrame({ sleep: 0.3 }),
          new BotStoppedSpeakingFrame(),
        ],
      });
    },
  );

  expect([...downFrames, ...upFrames].some(_isError)).toBe(false);
  expect(downFrames.some((f) => f instanceof TTSAudioRawFrame)).toBe(true);
});

test("test_flux_tts_configure_failure_pushes_error", async () => {
  // A rejected settings update reaches application code as a non-fatal error.
  const captured: Captured = { messages: [] };

  const [downFrames, upFrames] = await _withServer(
    captured,
    { rejectConfigure: true },
    async (url) => {
      const ttsService = new DeepgramFluxTTSService({
        apiKey: "test-key",
        url,
        sampleRate: 24000,
      });

      return await runTest(ttsService, {
        framesToSend: [
          new TTSSpeakFrame({ text: "Hello from Flux." }),
          new SleepFrame({ sleep: 0.3 }),
          new BotStoppedSpeakingFrame(),
          new TTSUpdateSettingsFrame({
            delta: new DeepgramFluxTTSService.Settings({ speed: 1.1 }),
          }),
          new SleepFrame({ sleep: 0.3 }),
        ],
      });
    },
  );

  expect(captured.messages.some((m) => m.type === "Configure")).toBe(true);
  const errors = [...downFrames, ...upFrames].filter(
    (f): f is ErrorFrame => f instanceof ErrorFrame,
  );
  // ConfigureFailure should surface as an ErrorFrame
  expect(errors.length).toBeGreaterThan(0);
  expect(errors[0]!.error).toContain("SPEED_OUT_OF_RANGE");
});

test("test_flux_tts_query_params", async () => {
  // Connection config and settings appear as query parameters.
  const captured: Captured = { messages: [] };

  const ttsService = await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 8000,
      mipOptOut: true,
      tag: ["tag-a", "tag-b"],
      settings: new DeepgramFluxTTSService.Settings({
        voice: "flux-thalia-en",
        speed: 1.05,
        expressivity: -1,
        normalizeVolume: false,
      }),
    });

    await runTest(ttsService, { framesToSend: [] });
    return ttsService;
  });

  const query = _parseQs(captured.request_path);
  expect(query.model).toEqual(["flux-thalia-en"]);
  expect(ttsService.settings.model).toBe("flux-thalia-en");
  expect(query.encoding).toEqual(["linear16"]);
  expect(query.sample_rate).toEqual(["8000"]);
  expect(query.speed).toEqual(["1.05"]);
  expect(query.expressivity).toEqual(["-1"]);
  expect(query.normalize_volume).toEqual(["false"]);
  expect(query.mip_opt_out).toEqual(["true"]);
  expect(query.tag).toEqual(["tag-a", "tag-b"]);
});

test("test_flux_tts_unset_voice_controls_are_omitted", async () => {
  // Speed, expressivity and normalize_volume are left out of the query string when unset.
  const captured: Captured = { messages: [] };

  await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
    });

    await runTest(ttsService, { framesToSend: [] });
  });

  const query = _parseQs(captured.request_path);
  expect("speed" in query).toBe(false);
  expect("expressivity" in query).toBe(false);
  expect("normalize_volume" in query).toBe(false);
});

/** Connect to a fake Flux server, apply a settings update and return what it received. */
async function _runSettingsUpdate(
  delta: DeepgramFluxTTSSettings,
  options: { settings?: DeepgramFluxTTSSettings } = {},
): Promise<[DeepgramFluxTTSService, Captured]> {
  const captured: Captured = { messages: [] };

  const ttsService = await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 24000,
      ...options,
    });

    await runTest(ttsService, {
      framesToSend: [
        new SleepFrame({ sleep: 0.1 }),
        new TTSUpdateSettingsFrame({ delta }),
        new SleepFrame({ sleep: 0.2 }),
      ],
    });
    return ttsService;
  });

  return [ttsService, captured];
}

test("test_flux_tts_speed_update_sends_configure", async () => {
  // A speed change is applied on the open connection, without reconnecting.
  const [ttsService, captured] = await _runSettingsUpdate(
    new DeepgramFluxTTSService.Settings({ speed: 1.1 }),
  );

  expect(captured.request_paths!.length).toBe(1);
  expect(captured.messages).toEqual([{ type: "Configure", speed: 1.1 }]);
  expect(ttsService.settings.speed).toBe(1.1);
});

test("test_flux_tts_cleared_speed_configures_default_rate", async () => {
  // Clearing speed restores Flux's default rate explicitly.
  const [, captured] = await _runSettingsUpdate(
    new DeepgramFluxTTSService.Settings({ speed: null }),
    { settings: new DeepgramFluxTTSService.Settings({ speed: 1.15 }) },
  );

  expect(captured.messages).toEqual([{ type: "Configure", speed: 1.0 }]);
});

test("test_flux_tts_expressivity_update_reconnects", async () => {
  // Expressivity is fixed for a connection, so a change reconnects.
  const [ttsService, captured] = await _runSettingsUpdate(
    new DeepgramFluxTTSService.Settings({ expressivity: 2 }),
  );

  expect(captured.request_paths!.length).toBe(2);
  expect("expressivity" in _parseQs(captured.request_paths![0])).toBe(false);
  expect(_parseQs(captured.request_paths![1]).expressivity).toEqual(["2"]);
  expect(captured.messages).toEqual([]);
  expect(ttsService.settings.expressivity).toBe(2);
});

test("test_flux_tts_unsupported_sample_rate_warns", async () => {
  // An unsupported sample rate is reported once, when connecting.
  const captured: Captured = { messages: [] };

  const warningSpy = spyOn(logger, "warning");
  restorers.push(() => warningSpy.mockRestore());

  await _withServer(captured, {}, async (url) => {
    const ttsService = new DeepgramFluxTTSService({
      apiKey: "test-key",
      url,
      sampleRate: 22050,
    });

    await runTest(ttsService, { framesToSend: [] });
  });

  expect(warningSpy.mock.calls.some((call) => String(call[0]).includes("22050"))).toBe(true);
  const query = _parseQs(captured.request_path);
  expect(query.sample_rate).toEqual(["22050"]);
});

/**
 * Stands in for `websockets.exceptions.InvalidStatus`, the exception
 * `websockets` raises when a handshake is rejected: it carries the HTTP
 * response with its status code and headers.
 */
class InvalidStatus extends Error {
  response: { status_code: number; headers: Headers };

  constructor(response: { status_code: number; headers: Headers }) {
    super(`server rejected WebSocket connection: HTTP ${response.status_code}`);
    this.name = "InvalidStatus";
    this.response = response;
  }
}

/** Build the exception `websockets` raises when a handshake is rejected. */
function _websocketRejection(statusCode: number, reason: string | null = null): InvalidStatus {
  const headers = reason ? new Headers({ "dg-error": reason }) : new Headers();
  return new InvalidStatus({ status_code: statusCode, headers });
}

/**
 * Upstream monkeypatches `pipecat.services.websocket_service.websocket_connect`;
 * here the service's `_websocketConnect` (the mixin's wrapper around it) is
 * replaced on the instance.
 */
function _patchWebsocketConnect(
  service: DeepgramFluxTTSService,
  fake: (...args: unknown[]) => Promise<never>,
): void {
  (service as unknown as { _websocketConnect: typeof fake })._websocketConnect = fake;
}

test("test_flux_tts_refused_setting_makes_the_service_unusable", async () => {
  // A setting Deepgram refuses won't be accepted on a retry, so the service gives up.
  const reason = "'expressivity' must be between -2 and 2. Got: 99.";

  const fakeWebsocketConnect = async (..._args: unknown[]): Promise<never> => {
    throw _websocketRejection(400, reason);
  };

  const service = new DeepgramFluxTTSService({ apiKey: "test-key", sampleRate: 24000 });
  _patchWebsocketConnect(service, fakeWebsocketConnect);
  const connectionErrors: unknown[] = [];

  service.eventHandler("on_connection_error", async (_service: unknown, error: unknown) => {
    connectionErrors.push(error);
  });

  await runTest(service, { framesToSend: [] });

  expect(service.isUsable).toBe(false);
  expect(connectionErrors).toEqual([`Deepgram refused the connection (HTTP 400): ${reason}`]);
});

test("test_flux_tts_server_error_leaves_the_service_usable", async () => {
  const fakeWebsocketConnect = async (..._args: unknown[]): Promise<never> => {
    throw _websocketRejection(503);
  };

  const service = new DeepgramFluxTTSService({ apiKey: "test-key", sampleRate: 24000 });
  _patchWebsocketConnect(service, fakeWebsocketConnect);

  await runTest(service, { framesToSend: [] });

  expect(service.isUsable).toBe(true);
});
