// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_gemini_stt.py

/**
 * Tests for Gemini Live STT transcription handling and config building.
 *
 * PORTING NOTES:
 * - Upstream patches `pipecat.services.google.gemini_live.stt.Client` while the
 *   service is constructed. Here the fake client is assigned to the service's
 *   `_client` (the google-genai client, created lazily on first connect).
 * - The JS SDK's Live API is callback based: `live.connect({ model, config,
 *   callbacks })` resolves with a session, and server messages arrive through
 *   `callbacks.onmessage` instead of `session.receive()`. `FakeSession` calls
 *   `onmessage` when an audio chunk is sent. `Session.sendRealtimeInput()` is
 *   synchronous and takes one params object, so a failing send throws
 *   synchronously. Audio `Blob.data` is base64 in the JS SDK, so it is decoded
 *   before comparing with the sent bytes.
 * - Upstream's `answered()` checks that the receive loop is waiting on an empty
 *   queue. The JS queue doesn't expose its waiters, so the service's
 *   `_handleServerMessage` is wrapped to count the messages it has finished
 *   handling, and `answered()` checks that every delivered message was handled.
 * - Server messages and configs use the JS SDK's camelCase field names
 *   (`serverContent`, `interimInputTranscription`, `languageCode`). `Modality.TEXT`
 *   is the `"TEXT"` string.
 * - pipedog opens the session on StartFrame, in the background, unless
 *   `awaitConnectionOnStart` is set (upstream connects in `setup()`), so
 *   `connectedConfig` sets it to connect during `setup()`.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported locally.
 * - The pytest `live` fixture becomes `beforeEach` assigning `live`.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  UserStoppedSpeakingFrame,
  VADUserStartedSpeakingFrame,
  VADUserStoppedSpeakingFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { runTest, SleepFrame, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { GeminiSTTService, type GeminiSTTSettingsOptions } from "../src/gemini_live/stt.ts";

type Internals = any;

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

function b64decode(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

/** A Live session that records what is sent and replies to audio. */
class FakeSession {
  live: FakeLive;
  sent: Record<string, Internals>[] = [];
  failSends: boolean;
  onmessage: (message: unknown) => void;

  constructor(live: FakeLive, onmessage: (message: unknown) => void) {
    this.live = live;
    this.failSends = live.failSends;
    this.onmessage = onmessage;
  }

  sendRealtimeInput(params: Record<string, Internals>): void {
    this.sent.push(params);
    if (this.failSends) {
      throw new Error("gone");
    }
    if ("audio" in params && this.live.replies.length > 0) {
      for (const message of this.live.replies.shift()!) {
        this.live.delivered += 1;
        this.onmessage(message);
      }
    }
  }

  close(): void {}

  /** Whether `chunks` audio chunks arrived and the service handled their replies. */
  answered(chunks: number): boolean {
    return this.audio.length === chunks && this.live.handled === this.live.delivered;
  }

  get audio(): Uint8Array[] {
    return this.sent.filter((call) => "audio" in call).map((call) => b64decode(call.audio.data));
  }
}

/**
 * Stands in for `client.aio.live`, recording each session it opens.
 *
 * `replies` holds, per audio chunk sent, the server messages to answer with.
 * Only the first session fails its sends when `failSends` is set.
 */
class FakeLive {
  configs: Internals[] = [];
  sessions: FakeSession[] = [];
  replies: Internals[][] = [];
  failSends = false;
  delivered = 0;
  handled = 0;

  async connect({
    config,
    callbacks,
  }: {
    model: string;
    config: Internals;
    callbacks: { onmessage: (message: unknown) => void };
  }): Promise<FakeSession> {
    this.configs.push(config);
    const session = new FakeSession(this, callbacks.onmessage);
    this.failSends = false;
    this.sessions.push(session);
    return session;
  }
}

/** Point the service at `live`, counting the server messages it has handled. */
function useLive(service: Internals, live: FakeLive): void {
  service._client = { live };
  const handle = service._handleServerMessage.bind(service);
  service._handleServerMessage = async (message: unknown) => {
    try {
      await handle(message);
    } finally {
      live.handled += 1;
    }
  };
}

let live: FakeLive;

beforeEach(() => {
  live = new FakeLive();
});

function makeService(
  settingsOptions: GeminiSTTSettingsOptions = {},
  awaitConnectionOnStart = false,
): GeminiSTTService {
  const service = new GeminiSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    awaitConnectionOnStart,
    settings: new GeminiSTTService.Settings(settingsOptions),
  });
  useLive(service, live);
  return service;
}

/** Connect a service and return the config its session was opened with. */
async function connectedConfig(settingsOptions: GeminiSTTSettingsOptions = {}): Promise<Internals> {
  const live = new FakeLive();
  const service = makeService(settingsOptions, true);
  useLive(service, live);
  await service.setup(frameProcessorSetup(new TaskManager()));
  await service.cleanup();
  return live.configs[0];
}

function interimMessage({ text, languageCode }: { text: string; languageCode?: string | null }) {
  const transcription = { text, languageCode: languageCode ?? undefined };
  return { serverContent: { interimInputTranscription: transcription } };
}

function finalMessage({ text, languageCode }: { text: string; languageCode?: string | null }) {
  const transcription = { text, languageCode: languageCode ?? undefined };
  return { serverContent: { inputTranscription: transcription } };
}

function audio(data: Uint8Array = new Uint8Array([0x01, 0x02])): InputAudioRawFrame {
  return new InputAudioRawFrame({ audio: data, sampleRate: 16000, numChannels: 1 });
}

const bytes = (s: string) => new TextEncoder().encode(s);

/** Send one audio chunk per reply and return the transcription frames pushed. */
async function transcribe(live: FakeLive): Promise<Internals[]> {
  const frames: Internals[] = [];
  for (let chunks = 1; chunks <= live.replies.length; chunks++) {
    const answered = new WaitUntilFrame({ condition: () => live.sessions[0]!.answered(chunks) });
    frames.push(audio(), answered);
  }
  const [downstream] = await runTest(makeService(), { framesToSend: frames });
  return downstream.filter(
    (f) => f instanceof InterimTranscriptionFrame || f instanceof TranscriptionFrame,
  );
}

describe("test_gemini_stt", () => {
  test("test_interim_transcriptions_emit_interim_frames", async () => {
    live.replies = [[interimMessage({ text: "hello" })], [interimMessage({ text: "hello there" })]];

    const frames = await transcribe(live);

    expect(frames.every((f) => f instanceof InterimTranscriptionFrame)).toBe(true);
    expect(frames.map((f) => f.text)).toEqual(["hello", "hello there"]);
  });

  test("test_input_transcription_emits_finalized_frame", async () => {
    live.replies = [
      [interimMessage({ text: "hello" })],
      [finalMessage({ text: "hello there" })],
      [finalMessage({ text: "again" })],
    ];

    const frames = await transcribe(live);

    expect(frames[0]).toBeInstanceOf(InterimTranscriptionFrame);
    expect(frames[1]).toBeInstanceOf(TranscriptionFrame);
    expect(frames[1].text).toBe("hello there");
    expect(frames[1].finalized).toBe(true);
    expect(frames[2]).toBeInstanceOf(TranscriptionFrame);
    expect(frames[2].text).toBe("again");
  });

  test("test_empty_and_missing_transcriptions_are_ignored", async () => {
    live.replies = [
      [interimMessage({ text: "" })],
      [finalMessage({ text: "" })],
      [{ serverContent: null }],
    ];

    const frames = await transcribe(live);

    expect(frames).toEqual([]);
  });

  test("test_language_code_mapping", async () => {
    live.replies = [
      [finalMessage({ text: "hola", languageCode: "es-ES" })],
      [finalMessage({ text: "??", languageCode: "not-a-language" })],
    ];

    const frames = await transcribe(live);

    expect(frames[0].language).toBe(Language.ES_ES);
    expect(frames[1].language ?? null).toBeNull();
  });

  test("test_config_defaults_to_language_auto", async () => {
    const config = await connectedConfig();

    expect(config.responseModalities).toEqual(["TEXT"]);
    expect(config.inputAudioTranscription.languageAuto ?? null).not.toBeNull();
    expect(config.inputAudioTranscription.languageHints ?? null).toBeNull();
    expect(config.inputAudioTranscription.adaptationPhrases ?? null).toBeNull();
  });

  test("test_config_languages_become_hints", async () => {
    const config = await connectedConfig({ languages: [Language.ES_ES, Language.EN_US] });

    expect(config.inputAudioTranscription.languageAuto ?? null).toBeNull();
    expect(config.inputAudioTranscription.languageHints.languageCodes).toEqual(["es-ES", "en-US"]);
  });

  test("test_config_single_language_becomes_hint", async () => {
    const config = await connectedConfig({ language: "fr-FR" });

    expect(config.inputAudioTranscription.languageAuto ?? null).toBeNull();
    expect(config.inputAudioTranscription.languageHints.languageCodes).toEqual(["fr-FR"]);
  });

  test("test_config_hints_win_over_explicit_auto", async () => {
    const config = await connectedConfig({ languages: [Language.ES_ES], languageAuto: true });

    expect(config.inputAudioTranscription.languageAuto ?? null).toBeNull();
    expect(config.inputAudioTranscription.languageHints.languageCodes).toEqual(["es-ES"]);
  });

  test("test_config_auto_disabled_without_hints", async () => {
    const config = await connectedConfig({ languageAuto: false });

    expect(config.inputAudioTranscription.languageAuto ?? null).toBeNull();
    expect(config.inputAudioTranscription.languageHints ?? null).toBeNull();
  });

  test("test_config_adaptation_phrases", async () => {
    const config = await connectedConfig({ adaptationPhrases: ["oatmilk"] });

    expect(config.inputAudioTranscription.adaptationPhrases).toEqual(["oatmilk"]);
  });

  test("test_config_keeps_automatic_activity_detection", async () => {
    const config = await connectedConfig();

    expect(config.realtimeInputConfig ?? null).toBeNull();
  });

  test("test_streams_audio_continuously", async () => {
    await runTest(makeService(), {
      framesToSend: [audio(new Uint8Array([0x01, 0x02])), audio(new Uint8Array([0x03, 0x04]))],
    });

    expect(live.sessions[0]!.audio).toEqual([
      new Uint8Array([0x01, 0x02]),
      new Uint8Array([0x03, 0x04]),
    ]);
  });

  test("test_finalization_signal_sends_audio_stream_end", async () => {
    await runTest(makeService(), {
      framesToSend: [
        audio(bytes("speech")),
        new SleepFrame({ sleep: 0.02 }),
        new VADUserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.02 }),
        audio(bytes("more speech")),
      ],
    });

    const sent = live.sessions[0]!.sent;
    expect(b64decode(sent[0]!.audio.data)).toEqual(bytes("speech"));
    expect(sent[1]).toEqual({ audioStreamEnd: true });
    expect(b64decode(sent[2]!.audio.data)).toEqual(bytes("more speech"));
  });

  test("test_finalization_signal_failure_reconnects", async () => {
    live.failSends = true;

    await runTest(makeService(), {
      framesToSend: [
        new VADUserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        audio(bytes("speech")),
      ],
    });

    expect(live.sessions[0]!.sent).toEqual([{ audioStreamEnd: true }]);
    expect(live.sessions.length).toBe(2);
    expect(live.sessions[1]!.audio).toEqual([bytes("speech")]);
  });

  test("test_audio_send_failure_reconnects", async () => {
    live.failSends = true;

    await runTest(makeService(), {
      framesToSend: [audio(bytes("one")), new SleepFrame({ sleep: 0.05 }), audio(bytes("two"))],
    });

    expect(live.sessions[0]!.audio).toEqual([bytes("one")]);
    expect(live.sessions.length).toBe(2);
    expect(live.sessions[1]!.audio).toEqual([bytes("two")]);
  });

  test("test_audio_after_a_send_failure_is_not_retried_on_the_dead_session", async () => {
    live.failSends = true;

    // While the user speaks, the reconnect waits for the end of the turn.
    await runTest(makeService(), {
      framesToSend: [
        new VADUserStartedSpeakingFrame(),
        new SleepFrame({ sleep: 0.02 }),
        audio(bytes("one")),
        audio(bytes("two")),
        new VADUserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        new UserStoppedSpeakingFrame(),
        new SleepFrame({ sleep: 0.05 }),
        audio(bytes("three")),
      ],
    });

    // Neither the second chunk nor the stream end reach the dead session.
    expect(live.sessions[0]!.audio).toEqual([bytes("one")]);
    expect(live.sessions[0]!.sent.length).toBe(1);
    expect(live.sessions.length).toBe(2);
    expect(live.sessions[1]!.audio).toEqual([bytes("three")]);
  });

  test("test_update_settings_reconnects_only_on_change", async () => {
    await runTest(makeService(), {
      framesToSend: [
        new STTUpdateSettingsFrame({
          delta: new GeminiSTTService.Settings({ languages: [Language.FR_FR] }),
        }),
        new SleepFrame({ sleep: 0.05 }),
        new STTUpdateSettingsFrame({
          delta: new GeminiSTTService.Settings({ languages: [Language.FR_FR] }),
        }),
        new SleepFrame({ sleep: 0.05 }),
      ],
    });

    expect(live.configs.length).toBe(2);
    expect(live.configs[1].inputAudioTranscription.languageHints.languageCodes).toEqual(["fr-FR"]);
  });
});
