// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_smallest_stt.py

/**
 * Tests for SmallestSTTService's Pulse 2.0 model support.
 *
 * Porting notes:
 * - `pytest.raises(ValueError, match="English-only")` -> `toThrow("English-only")`.
 * - `monkeypatch.setattr("...websocket_connect", ...)` -> assigning the service
 *   instance's `_websocketConnect`.
 * - `parse_qs(...)` -> `URLSearchParams.getAll`, which also returns lists.
 */

import { expect, test } from "bun:test";
import { suspend } from "@pipedog/asyncio";
import {
  ErrorFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { STTSettings } from "@pipedog/core/services/settings";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { SmallestSTTModel, SmallestSTTService } from "../src/stt.ts";

type Dict = Record<string, any>;

/** A Smallest connection that records what is sent and replies once audio arrives.
 *
 * The iterator parks until `close()`, so the receive loop never reconnects
 * on its own.
 */
class FakeWebsocket {
  query: URLSearchParams;
  state: State = State.OPEN;
  sent: (string | Uint8Array)[] = [];
  #replies: Dict[];
  #incoming: (string | null)[] = [];
  #wake: (() => void) | null = null;
  #waiting = false;

  constructor(url: string, replies: Dict[]) {
    this.query = new URL(url).searchParams;
    this.#replies = replies;
  }

  /** Whether the service has handled every reply and waits for the next message. */
  get answered(): boolean {
    return this.#replies.length === 0 && this.#incoming.length === 0 && this.#waiting;
  }

  async send(message: string | Uint8Array): Promise<void> {
    this.sent.push(message);
    if (message instanceof Uint8Array) {
      for (const reply of this.#replies) {
        this.#incoming.push(JSON.stringify(reply));
      }
      this.#replies = [];
      this.#wake?.();
    }
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.#incoming.push(null);
    this.#wake?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async (): Promise<IteratorResult<string>> => {
        this.#waiting = true;
        while (this.#incoming.length === 0) {
          await suspend<void>((resolve) => {
            this.#wake = () => resolve();
            return () => {
              this.#wake = null;
            };
          });
        }
        this.#wake = null;
        const message = this.#incoming.shift() as string | null;
        this.#waiting = false;
        if (message === null) {
          return { done: true, value: undefined };
        }
        return { done: false, value: message };
      },
    };
  }
}

/** Answer each connection with a fake socket, returning the sockets opened. */
function _patchServer(service: SmallestSTTService, replies: Dict[] | null = null): FakeWebsocket[] {
  const connections: FakeWebsocket[] = [];
  (service as any)._websocketConnect = async (url: string) => {
    connections.push(new FakeWebsocket(url, [...(replies ?? [])]));
    return connections[connections.length - 1];
  };
  return connections;
}

function _audio(userId = ""): UserAudioRawFrame {
  return new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
    userId,
  });
}

function settingsOf(service: SmallestSTTService): any {
  return (service as any)._settings;
}

test("test_default_model_is_pulse", () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  expect(settingsOf(service).model).toBe(SmallestSTTModel.PULSE);
});

test("test_pulse_2_defaults_to_english", () => {
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({ model: SmallestSTTModel.PULSE_2 }),
  });
  expect(settingsOf(service).language).toBe("en");
});

test("test_pulse_2_accepts_regional_english_string", () => {
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({
      model: SmallestSTTModel.PULSE_2,
      language: "en-US" as Language,
    }),
  });
  expect(settingsOf(service).language).toBe("en");
});

test("test_pulse_2_rejects_non_english_language_at_construction", () => {
  expect(
    () =>
      new SmallestSTTService({
        apiKey: "test-key",
        settings: new SmallestSTTService.Settings({
          model: SmallestSTTModel.PULSE_2,
          language: Language.HI,
        }),
      }),
  ).toThrow("English-only");
});

test("test_pulse_rejects_english_only_restriction_does_not_apply", () => {
  // Non-English languages are fine on the default `pulse` model.
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({ language: Language.HI }),
  });
  expect(settingsOf(service).language).toBe("hi");
});

test("test_switching_to_pulse_2_with_non_english_language_raises", async () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  const connections = _patchServer(service);

  const [, up] = await runTest(service, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new STTSettings({ model: SmallestSTTModel.PULSE_2, language: Language.HI }),
      }),
    ],
  });

  const errors = up.filter((f) => f instanceof ErrorFrame) as ErrorFrame[];
  expect(errors.length).toBe(1);
  expect(errors[0]!.error).toContain("English-only");
  expect(settingsOf(service).model).toBe(SmallestSTTModel.PULSE);
  expect(connections.length).toBe(1);
});

test("test_switching_to_pulse_2_with_regional_english_string_succeeds", async () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  const connections = _patchServer(service);

  await runTest(service, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new STTSettings({
          model: SmallestSTTModel.PULSE_2,
          language: "en-US" as Language,
        }),
      }),
    ],
  });

  expect(settingsOf(service).model).toBe(SmallestSTTModel.PULSE_2);
  expect(connections.length).toBe(2);
  expect(connections[connections.length - 1]!.query.getAll("model")).toEqual([
    SmallestSTTModel.PULSE_2,
  ]);
  expect(connections[connections.length - 1]!.query.getAll("language")).toEqual(["en"]);
});

test("test_emotion_and_gender_detection_default_on", () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  expect(settingsOf(service).emotionDetection).toBe(true);
  expect(settingsOf(service).genderDetection).toBe(true);
});

test("test_eou_timeout_ms_defaults_unset", () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  expect(settingsOf(service).eouTimeoutMs).toBeNull();
});

test("test_eou_timeout_ms_omitted_from_url_by_default", async () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  const connections = _patchServer(service);

  await runTest(service, { framesToSend: [] });

  expect(connections[0]!.query.has("eou_timeout_ms")).toBe(false);
});

test("test_eou_timeout_ms_included_in_url_when_set", async () => {
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({ eouTimeoutMs: 300 }),
  });
  const connections = _patchServer(service);

  await runTest(service, { framesToSend: [] });

  expect(connections[0]!.query.getAll("eou_timeout_ms")).toEqual(["300"]);
});

test("test_diarize_requests_word_timestamps", async () => {
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({
      diarize: true,
      speakerFormat: "{speaker}: {text}",
    }),
  });
  const connections = _patchServer(service);

  await runTest(service, { framesToSend: [] });

  const query = connections[0]!.query;
  expect(query.getAll("diarize")).toEqual(["true"]);
  expect(query.getAll("word_timestamps")).toEqual(["true"]);
  expect(query.has("speaker_format")).toBe(false);
});

test("test_diarized_final_emits_one_frame_per_speaker_run", async () => {
  const service = new SmallestSTTService({
    apiKey: "test-key",
    settings: new SmallestSTTService.Settings({
      diarize: true,
      speakerFormat: "{speaker}: {text}",
    }),
  });
  const connections = _patchServer(service, [
    {
      transcript: "Hello, there. Hi.",
      is_final: true,
      words: [
        { word: "Hello,", speaker: 0 },
        { word: "there.", speaker: 0 },
        { word: "Hi.", speaker: 1 },
      ],
    },
  ]);

  const [down] = await runTest(service, {
    framesToSend: [
      _audio("session-user"),
      new WaitUntilFrame({
        condition: () => connections.length > 0 && connections[0]!.answered,
      }),
    ],
  });

  const frames = down.filter((f) => f instanceof TranscriptionFrame) as TranscriptionFrame[];
  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "0", number: 1 }), "0: Hello, there."],
    [new TranscriptionSpeaker({ label: "1", number: 2 }), "1: Hi."],
  ]);
  expect(frames.every((f) => f.userId === "session-user")).toBe(true);
});

test("test_speaker_format_update_does_not_reconnect", async () => {
  const service = new SmallestSTTService({ apiKey: "test-key" });
  const connections = _patchServer(service);

  await runTest(service, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new SmallestSTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
      }),
    ],
  });

  expect(settingsOf(service).speakerFormat).toBe("{speaker}: {text}");
  expect(connections.length).toBe(1);
});
