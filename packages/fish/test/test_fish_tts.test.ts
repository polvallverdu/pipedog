// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_fish_tts.py

/** Unit tests for Fish Audio TTS. */

import { describe, expect, test } from "bun:test";
import { decode, encode } from "@msgpack/msgpack";
import { abortable } from "@pipedog/asyncio";
import { BaseExpressionAdapter } from "@pipedog/core/adapters/tts/base_expression_adapter";
import {
  ErrorFrame,
  type Frame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
} from "@pipedog/core/frames/frames";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest } from "@pipedog/core/tests/utils";
import { NOT_GIVEN } from "@pipedog/core/utils/types";
import { FishAudioS2ExpressionAdapter } from "../src/fish_adapter.ts";
import { FishAudioTTSService } from "../src/tts.ts";

// Tests reach into protected members.
type Any = any;
type Dict = Record<string, any>;

/** A Fish Audio socket that records connects and sends, and answers a flush with audio. */
class FakeFishWebsocket {
  state = State.OPEN;
  connects: [string, Any][] = [];
  sent: Dict[] = [];
  audioChunks: Uint8Array[];
  #incoming: Uint8Array[] = [];
  #waiters: ((v: Uint8Array | null) => void)[] = [];

  constructor(audioChunks: Iterable<Uint8Array> = []) {
    this.audioChunks = [...audioChunks];
  }

  #push(data: Uint8Array) {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(data);
    else this.#incoming.push(data);
  }

  async send(data: Uint8Array) {
    const message = decode(data) as Dict;
    this.sent.push(message);
    if (message.event === "flush") {
      for (const chunk of this.audioChunks) {
        this.#push(encode({ event: "audio", audio: chunk }));
      }
      this.audioChunks = [];
    }
  }

  async close() {
    this.state = State.CLOSED;
    // Ends a pending read, as closing a real socket does.
    for (const waiter of this.#waiters.splice(0)) waiter(null);
  }

  async *[Symbol.asyncIterator]() {
    while (this.state === State.OPEN) {
      const next =
        this.#incoming.shift() ??
        (await abortable(new Promise<Uint8Array | null>((resolve) => this.#waiters.push(resolve))));
      if (next === null) return;
      yield next;
    }
  }
}

/** Route the service's connection to a fake socket and record the connect call. */
function fishSocket() {
  const websocket = new FakeFishWebsocket();
  const route = (service: Any) => {
    service._websocketConnect = async (uri: string, options: Any) => {
      websocket.connects.push([uri, options]);
      return websocket;
    };
    return service;
  };
  return { websocket, route };
}

/** Run the service with a TTSSpeakFrame per text, returning [down, up] frames. */
async function _speak(service: Any, ...texts: string[]) {
  return await withTimeout(
    runTest(service, { framesToSend: texts.map((text) => new TTSSpeakFrame({ text })) }),
    5000,
  );
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function _errors(frames: Frame[]): string[] {
  return frames.filter((f): f is ErrorFrame => f instanceof ErrorFrame).map((f) => f.error);
}

describe("TestFishAudioTTS", () => {
  test("test_one_silent_context_writes_off_the_service", async () => {
    const { route } = fishSocket();
    const service: Any = route(
      new FishAudioTTSService({
        apiKey: "key",
        maxConsecutiveZeroAudioContexts: 1,
        stopFrameTimeoutS: 0.1,
      }),
    );

    const [, up] = await _speak(service, "Hello.");

    expect(_errors(up)).toEqual(["1 consecutive TTS contexts completed with no audio"]);
    expect(service.isUsable).toBe(false);
  });

  test("test_the_silent_context_limit_can_be_raised", async () => {
    const { route } = fishSocket();
    const service: Any = route(
      new FishAudioTTSService({
        apiKey: "key",
        maxConsecutiveZeroAudioContexts: 4,
        stopFrameTimeoutS: 0.1,
      }),
    );

    const [, up] = await _speak(service, "Hello.");

    expect(_errors(up).length).toBe(1);
    expect(_errors(up)[0]).toContain("completed with no audio");
    expect(service.isUsable).toBe(true);
  });

  /** Connect to a fake socket and return the start message's request. */
  async function startRequest(
    sock: ReturnType<typeof fishSocket>,
    settings?: InstanceType<typeof FishAudioTTSService.Settings>,
  ) {
    await runTest(sock.route(new FishAudioTTSService({ apiKey: "key", settings })), {
      framesToSend: [],
    });

    const message = sock.websocket.sent[0]!;
    expect(message.event).toBe("start");
    return message.request as Dict;
  }

  /** Connect to a fake socket and return the connect call's options. */
  async function connectKwargs(
    sock: ReturnType<typeof fishSocket>,
    settings?: InstanceType<typeof FishAudioTTSService.Settings>,
  ) {
    await runTest(sock.route(new FishAudioTTSService({ apiKey: "key", settings })), {
      framesToSend: [],
    });

    return sock.websocket.connects[0]![1] as Dict;
  }

  test("test_default_model_is_s3_pro", async () => {
    const kwargs = await connectKwargs(fishSocket());

    expect(kwargs.additionalHeaders.model).toBe("s3-pro");
  });

  test("test_drama_3_model_is_sent_in_handshake", async () => {
    const kwargs = await connectKwargs(
      fishSocket(),
      new FishAudioTTSService.Settings({ model: "drama-3" }),
    );

    expect(kwargs.additionalHeaders.model).toBe("drama-3");
  });

  test("test_socket_accepts_audio_messages_over_1_mib", async () => {
    const kwargs = await connectKwargs(fishSocket());

    expect(kwargs.maxSize).toBe(16 * 1024 * 1024);
  });

  test("test_start_message_omits_unset_request_settings", async () => {
    const request = await startRequest(fishSocket());

    for (const name of ["chunk_length", "min_chunk_length", "condition_on_previous_chunks"]) {
      expect(name in request).toBe(false);
    }
    expect(request.prosody).toEqual({ speed: 1.0, volume: 0 });
  });

  test("test_start_message_carries_set_request_settings", async () => {
    const request = await startRequest(
      fishSocket(),
      new FishAudioTTSService.Settings({
        chunkLength: 150,
        minChunkLength: 20,
        conditionOnPreviousChunks: false,
        prosodyNormalizeLoudness: false,
      }),
    );

    expect(request.chunk_length).toBe(150);
    expect(request.min_chunk_length).toBe(20);
    expect(request.condition_on_previous_chunks).toBe(false);
    expect(request.prosody.normalize_loudness).toBe(false);
    expect("normalize_loudness" in request).toBe(false);
  });

  test("test_nested_prosody_mapping_leaves_missing_keys_unset", () => {
    const delta: Any = FishAudioTTSService.Settings.fromMapping({ prosody: { speed: 1.2 } });

    expect(delta.prosodySpeed).toBe(1.2);
    expect(delta.prosodyVolume).toBe(NOT_GIVEN);
    expect(delta.prosodyNormalizeLoudness).toBe(NOT_GIVEN);
  });

  test("test_nested_prosody_mapping_carries_normalize_loudness", () => {
    const delta: Any = FishAudioTTSService.Settings.fromMapping({
      prosody: { normalize_loudness: false },
    });

    expect(delta.prosodyNormalizeLoudness).toBe(false);
  });

  test("test_short_audio_chunks_are_kept", async () => {
    // A decoded chunk is PCM, so a short one is real audio (an utterance's tail).
    const chunks = [
      new Uint8Array(320).map((_, i) => (i % 2 === 0 ? 1 : 0)),
      new Uint8Array(2048).map((_, i) => (i % 2 === 0 ? 2 : 0)),
    ];
    const { websocket, route } = fishSocket();
    websocket.audioChunks = [...chunks];
    const service = route(new FishAudioTTSService({ apiKey: "key", stopFrameTimeoutS: 0.1 }));

    const [down] = await _speak(service, "Hello.");

    expect(
      down
        .filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame)
        .map((f) => Array.from(f.audio)),
    ).toEqual(chunks.map((c) => Array.from(c)));
  });
});

describe("TestS2ExpressionAdapter", () => {
  test("test_capabilities", () => {
    const capabilities = new FishAudioS2ExpressionAdapter().capabilities();
    expect(capabilities.allowsFreeTextSounds).toBeTruthy();
    expect(capabilities.allowsFreeTextDelivery).toBeTruthy();
    expect(capabilities.emphasis).toBeTruthy();
    expect(capabilities.sounds.map((term) => term.name)).toContain("laughing");
    // A delivery tag separates its names by spaces.
    expect(
      capabilities.delivery.every((term) => term.name.split(/\s+/).filter(Boolean).length === 1),
    ).toBe(true);
  });

  test("test_slow_and_fast_are_written_as_speaking_tags", () => {
    const adapter = new FishAudioS2ExpressionAdapter();
    const names = new Set(adapter.capabilities().delivery.map((term) => term.name));
    expect(names.has("slow") && names.has("fast")).toBe(true);
    expect(adapter.formatText("Hi.", ["calm", "slow"], null)).toBe("[calm][speaking slowly] Hi.");
    expect(adapter.formatText("Hi.", ["fast"], null)).toBe("[speaking quickly] Hi.");
  });

  test("test_a_pace_is_set_back_where_a_speed_delivery_ends", () => {
    const adapter = new FishAudioS2ExpressionAdapter();
    // Within a request, the words after the slow ones set the pace back...
    expect(adapter.formatText(", thanks.", ["calm"], ["calm", "slow"])).toBe(
      "[normal pace][calm] , thanks.",
    );
    // ...and a request that ends slow sets it back at its end.
    expect(adapter.formatEnd(["calm", "slow"])).toBe(" [normal pace]");
    expect(adapter.formatEnd(["calm"])).toBe("");
  });

  test("test_tags_where_delivery_changes", () => {
    const adapter = new FishAudioS2ExpressionAdapter();
    expect(adapter.formatText("Hi.", ["excited"], null)).toBe("[excited] Hi.");
    expect(adapter.formatText("Hi.", ["excited"], ["excited"])).toBe("Hi.");
    expect(adapter.formatText("Hi.", ["sad", "whispering"], null)).toBe("[sad][whispering] Hi.");
  });

  test("test_return_to_baseline_writes_no_tag", () => {
    // Fish reads a [neutral] tag as a delivery of its own.
    expect(new FishAudioS2ExpressionAdapter().formatText("Hi.", [], ["excited"])).toBe("Hi.");
  });

  test("test_emphasis", () => {
    const adapter = new FishAudioS2ExpressionAdapter();
    expect(adapter.formatText("now", ["emphasis"], null)).toBe("[emphasis] now");
    expect(adapter.formatText("now", ["excited", "emphasis"], ["excited"])).toBe("[emphasis] now");
  });

  test("test_sounds_and_pauses", () => {
    const adapter = new FishAudioS2ExpressionAdapter();
    expect(adapter.formatSound("clear throat")).toBe("[clear throat]");
    expect(adapter.formatPause(600)).toBe("[break]");
    expect(adapter.formatPause(1200)).toBe("[long-break]");
  });
});

describe("test_expression_adapter_follows_the_model", () => {
  test.each([
    ["s3-pro", FishAudioS2ExpressionAdapter],
    ["s3-pro-free", FishAudioS2ExpressionAdapter],
    ["s2.1-pro", FishAudioS2ExpressionAdapter],
    ["s2-pro", FishAudioS2ExpressionAdapter],
    ["s1", BaseExpressionAdapter],
    ["drama-3", BaseExpressionAdapter],
  ] as const)("test_expression_adapter_follows_the_model[%s]", (model, adapter) => {
    const service = new FishAudioTTSService({
      apiKey: "key",
      settings: new FishAudioTTSService.Settings({ model }),
    });
    expect(service.getExpressionAdapter().constructor).toBe(adapter);
  });
});
