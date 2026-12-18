// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tavus_transport.py

/**
 * Tests for the Tavus transport.
 *
 * DIVERGENCES from upstream: pipedog's members are `#private`, so the tests reach the
 * client through its public API instead of assigning `_client`, `_initialize`,
 * `_conversation_id`, `_audio_queue` and friends:
 *
 * - `DailyTransportClient` is replaced with `mock.module` (upstream's `monkeypatch.setattr`).
 * - The conversation comes from a fake `fetch` handed to the client (upstream replaces
 *   `_initialize`), and the shared Daily client's `sendMessage` is a mock.
 * - The send task is started with `startSendTask()` rather than by running
 *   `_send_task_handler` directly, and the resampler reset is observed through the audio
 *   of the next utterance rather than `_resampler.flush()`.
 * - The pacing interval is observed through the sleep of the second `writeFrame`.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import * as asyncio from "@pipedog/asyncio";
import { createStreamResampler } from "@pipedog/core/audio/utils";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  CORE_DELIVERY,
  EMPHASIS_DELIVERY,
  ExpressionDelivery,
  FAST_DELIVERY,
  SLOW_DELIVERY,
} from "@pipedog/core/expressive/expression";
import { ExpressionGuidance, ExpressionPolicy } from "@pipedog/core/expressive/policy";
import {
  OutputAudioRawFrame,
  type OutputTransportMessageUrgentFrame,
  StartFrame,
  TextType,
  TTSStoppedFrame,
  TTSTextFrame,
} from "@pipedog/core/frames/frames";
import {
  FrameDirection,
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { BaseOutputTransport } from "@pipedog/core/transports/base_output";
import { TaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { LOG_LEVELS, logger } from "@pipedog/core/utils/logger";
import * as dailyTransport from "@pipedog/transport-daily/transport";

import {
  TAVUS_DELIVERY_EMOTIONS,
  TavusEmotion,
  TavusOutputTransport,
  TavusParams,
  TavusTransport,
  TavusTransportClient,
  tavusPolicyWarning,
} from "../src/transport.ts";

type Any = any;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: Any,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

// Like upstream's `monkeypatch.setattr(tavus, "DailyTransportClient", ...)` and
// `patch("asyncio.sleep")`. Replace the module rather than spying on a namespace object.
const originalAsyncio = { ...asyncio };
const originalDaily = { ...dailyTransport };
afterEach(() => {
  mock.module("@pipedog/asyncio", () => originalAsyncio);
  mock.module("@pipedog/transport-daily/transport", () => originalDaily);
});

/** Make the transport build `factory(options)` wherever it would build a `DailyTransportClient`. */
function patchDailyClient(factory: (options: Any) => Any): void {
  // A plain function, so `new` yields the object the factory returns.
  // biome-ignore lint/complexity/useArrowFunction: an arrow function can't be called with `new`.
  const FakeDailyTransportClient = function (options: Any) {
    return factory(options);
  } as Any;
  mock.module("@pipedog/transport-daily/transport", () => ({
    ...originalDaily,
    DailyTransportClient: FakeDailyTransportClient,
  }));
}

/** A fake Tavus API: `POST /conversations` returns `conversationIds` in turn, `.../end` succeeds. */
function makeFakeTavus(conversationIds: () => string, delaySecs = 0) {
  const calls: { url: string; method: string }[] = [];
  const fetchFn = mock(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET" });
    if (url.endsWith("/conversations")) {
      if (delaySecs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delaySecs * 1000));
      }
      return new Response(
        JSON.stringify({
          conversation_id: conversationIds(),
          conversation_url: "https://example.daily.co/room",
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 200 });
  });
  return { calls, fetchFn: fetchFn as Any };
}

function makeClient(fetchFn: Any, extra: Any = {}): TavusTransportClient {
  return new TavusTransportClient({
    botName: "Pipecat",
    callbacks: {} as Any,
    apiKey: "test-key",
    replicaId: "replica",
    fetch: fetchFn,
    ...extra,
  });
}

function makeOutputTransport(paramsOptions: Any = {}): [TavusOutputTransport, Any] {
  const client: Any = {
    queueTtsFrame: mock(async (_frame: Any) => true),
    sendRealtimeAudioFrame: mock(async (_frame: Any) => true),
    outSampleRate: 24000,
  };
  const params = new TavusParams(paramsOptions);
  return [new TavusOutputTransport(client, params), client];
}

describe("module", () => {
  test("test_audio_is_sent_faster_than_realtime_by_default", () => {
    expect(new TavusParams().audioOutSkipPacing).toBe(true);
  });

  for (const faster of [true, false]) {
    test.skip(`test_deprecated_faster_than_realtime_sets_skip_pacing[${faster ? "True" : "False"}] (deprecated: audio_out_faster_than_realtime is not ported)`, () => {});
  }

  test("test_default_params_send_audio_through_the_queue", async () => {
    // By default audio is queued for the send task rather than paced to playback time.
    const [transport, client] = makeOutputTransport();

    const frame = new OutputAudioRawFrame({
      audio: new Uint8Array(960),
      sampleRate: 24000,
      numChannels: 1,
    });
    expect(await transport.writeFrame(frame)).toBe(true);

    expect(client.queueTtsFrame).toHaveBeenCalledTimes(1);
    expect(client.queueTtsFrame).toHaveBeenCalledWith(frame);
    expect(client.sendRealtimeAudioFrame).not.toHaveBeenCalled();
  });

  test("test_opting_out_paces_audio_to_playback_time", async () => {
    // With the flag off, each frame is sent immediately and the caller paces itself.
    const [transport, client] = makeOutputTransport({ audioOutSkipPacing: false });

    const frame = new OutputAudioRawFrame({
      audio: new Uint8Array(960),
      sampleRate: 24000,
      numChannels: 1,
    });
    expect(await transport.writeFrame(frame)).toBe(true);

    expect(client.sendRealtimeAudioFrame).toHaveBeenCalledTimes(1);
    expect(client.sendRealtimeAudioFrame).toHaveBeenCalledWith(frame);
    expect(client.queueTtsFrame).not.toHaveBeenCalled();
  });

  test("test_opt_out_pacing_counts_every_output_channel", async () => {
    // The realtime pacing interval is the duration of a multichannel chunk.
    const [transport, client] = makeOutputTransport({
      audioOutSkipPacing: false,
      audioOutSampleRate: 24000,
      audioOutChannels: 2,
      audioOut10msChunks: 4,
    });
    client.setup = mock(async () => {});
    client.join = mock(async () => {});
    (transport as Any).setTransportReady = mock(async () => {});

    await transport.setup(
      frameProcessorSetup(new TaskManager(), { audioOutSampleRate: client.outSampleRate }),
    );
    await transport.start(new StartFrame());

    expect(transport.audioChunkSize).toBe(3840);

    // The clock stands still, so the second chunk waits out all of the first one's playback.
    const sleep = mock(async (_seconds: number) => {});
    mock.module("@pipedog/asyncio", () => ({
      ...originalAsyncio,
      monotonic: () => 100.0,
      sleep,
    }));
    const frame = new OutputAudioRawFrame({
      audio: new Uint8Array(3840),
      sampleRate: 24000,
      numChannels: 2,
    });
    await transport.writeFrame(frame);
    await transport.writeFrame(frame);
    const calls = sleep.mock.calls;
    // upstream: `transport._send_interval == pytest.approx(0.04)`
    expect(calls[calls.length - 1]?.[0]).toBeCloseTo(0.04, 7);
  });

  test("test_concurrent_setup_builds_a_single_daily_client", async () => {
    // The input and output transports share one client, and both set it up.
    //
    // They are set up concurrently, so a client built per caller would leave the
    // losing one orphaned, with its callback tasks running and nobody to clean
    // them up.
    const built: Any[] = [];
    patchDailyClient(() => {
      const daily = { setup: mock(async () => {}) };
      built.push(daily);
      return daily;
    });

    let count = 0;
    const tavus = makeFakeTavus(() => `conversation-${++count}`, 0.01);
    const client = makeClient(tavus.fetchFn);

    const setup = frameProcessorSetup(new TaskManager());
    await Promise.all([client.setup(setup), client.setup(setup)]);

    // The real one calls the Tavus API.
    expect(count).toBe(1);
    expect(built.length).toBe(1);
  });

  test("test_the_output_transport_joins_the_room", async () => {
    // Both transports join, so a pipeline using only the output one still joins.
    const [transport, client] = makeOutputTransport();
    client.setup = mock(async () => {});
    client.join = mock(async () => {});

    await transport.setup(frameProcessorSetup(new TaskManager()));

    expect(client.join).toHaveBeenCalledTimes(1);
  });

  test("test_the_conversation_outlives_the_first_transport_to_stop", async () => {
    // The input and output transports share one client, and both join its room.
    //
    // The input transport stops first, while the output still has audio to flush,
    // so leaving the room and ending the conversation wait for the output too.
    const daily = {
      setup: mock(async () => {}),
      join: mock(async () => {}),
      leave: mock(async () => {}),
    };
    patchDailyClient(() => daily);

    const tavus = makeFakeTavus(() => "conversation-1");
    const client = makeClient(tavus.fetchFn);
    const ended = () => tavus.calls.filter((c) => c.url.endsWith("/end"));

    const setup = frameProcessorSetup(new TaskManager());
    await Promise.all([client.setup(setup), client.setup(setup)]);
    await Promise.all([client.join(), client.join()]);

    await client.stop();
    expect(daily.leave).not.toHaveBeenCalled();
    expect(ended().length).toBe(0);

    await client.stop();
    expect(daily.leave).toHaveBeenCalledTimes(1);
    expect(ended().length).toBe(1);
  });

  test("test_the_bot_name_reaches_the_daily_client", async () => {
    // The name the caller picks is the bot's display name in the room.
    const captured: Record<string, unknown> = {};
    patchDailyClient((options) => {
      captured.botName = options.botName;
      return { setup: mock(async () => {}), join: mock(async () => {}) };
    });

    const tavus = makeFakeTavus(() => "conversation-1");
    const transport = new TavusTransport({
      botName: "Ada",
      fetch: tavus.fetchFn,
      apiKey: "test-key",
      replicaId: "replica",
    });

    // upstream sets up `transport._client`; the output transport sets up the same client.
    await transport.output().setup(frameProcessorSetup(new TaskManager()));

    expect(captured.botName).toBe("Ada");
  });
});

/** A client set up against a fake Tavus API and a fake Daily client, as `_make_emotion_client`. */
async function makeEmotionClient(): Promise<[TavusTransportClient, Any]> {
  const daily: Any = {
    setup: mock(async () => {}),
    sendMessage: mock(async (_frame: Any) => {}),
    outSampleRate: 24000,
  };
  patchDailyClient(() => daily);
  const tavus = makeFakeTavus(() => "conversation");
  const client = makeClient(tavus.fetchFn);
  await client.setup(frameProcessorSetup(new TaskManager()));
  return [client, daily];
}

function sentEmotions(daily: Any): string[] {
  return daily.sendMessage.mock.calls.map(
    (call: Any[]) => (call[0] as OutputTransportMessageUrgentFrame).message.properties.emotion,
  );
}

/** Collect the warning-level log messages emitted while `fn` runs. */
async function capturedWarnings(fn: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const remove = logger.addSink((record) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) warnings.push(record.message);
  });
  try {
    await fn();
  } finally {
    remove();
  }
  return warnings;
}

describe("emotions", () => {
  test("test_a_delivery_sends_a_set_emotion_app_message", async () => {
    // The replica reads the emotion from a conversation.set_emotion app message.
    const [client, daily] = await makeEmotionClient();

    await client.updateEmotion([ExpressionDelivery.HAPPY, EMPHASIS_DELIVERY]);

    expect(daily.sendMessage).toHaveBeenCalledTimes(1);
    const frame = daily.sendMessage.mock.calls[0][0];
    expect(frame.constructor.name).toBe("OutputTransportMessageUrgentFrame");
    expect(frame.message).toEqual({
      message_type: "conversation",
      event_type: "conversation.set_emotion",
      conversation_id: "conversation",
      properties: { emotion: "happiness" },
    });
  });

  test("test_the_emotion_is_sent_only_when_it_changes", async () => {
    // Words in the same emotion send nothing new, slow or stressed ones included.
    const [client, daily] = await makeEmotionClient();

    for (const delivery of [
      [ExpressionDelivery.SAD],
      [ExpressionDelivery.SAD],
      [ExpressionDelivery.SAD, ExpressionDelivery.SLOW],
      [ExpressionDelivery.SURPRISED],
      [ExpressionDelivery.SURPRISED, EMPHASIS_DELIVERY],
    ]) {
      await client.updateEmotion(delivery);
    }

    expect(sentEmotions(daily)).toEqual([TavusEmotion.SADNESS, TavusEmotion.SURPRISE]);
  });

  test("test_every_tavus_emotion_converts_from_a_delivery", async () => {
    const [client, daily] = await makeEmotionClient();

    for (const delivery of [
      [ExpressionDelivery.HAPPY],
      [ExpressionDelivery.SAD],
      [ExpressionDelivery.ANGRY],
      [ExpressionDelivery.SCARED],
      [ExpressionDelivery.SURPRISED],
      [ExpressionDelivery.DISGUSTED],
      [ExpressionDelivery.CONTEMPTUOUS],
      [],
    ]) {
      await client.updateEmotion(delivery);
    }

    expect(sentEmotions(daily).sort()).toEqual(Object.values(TavusEmotion).sort());
  });

  test("test_every_core_delivery_but_pace_has_an_emotion", () => {
    // The LLM is offered the core deliveries by default, and the tagger writes only them.
    const wanted = CORE_DELIVERY.filter((d) => d !== SLOW_DELIVERY && d !== FAST_DELIVERY);
    for (const delivery of wanted) {
      expect(Object.keys(TAVUS_DELIVERY_EMOTIONS)).toContain(delivery);
    }
  });

  test("test_a_delivery_tavus_has_no_emotion_for_shows_neutral", async () => {
    const [client, daily] = await makeEmotionClient();

    await client.updateEmotion([ExpressionDelivery.WARM]);
    await client.updateEmotion([ExpressionDelivery.NERVOUS, EMPHASIS_DELIVERY]);

    expect(sentEmotions(daily)).toEqual([TavusEmotion.HAPPINESS, TavusEmotion.NEUTRAL]);
  });

  test("test_the_default_deliveries_all_have_an_emotion", () => {
    // Without a delivery list, the LLM is offered the core deliveries, each mapped.
    expect(tavusPolicyWarning(null)).toBeNull();
    expect(
      tavusPolicyWarning(new ExpressionPolicy({ guidance: [ExpressionGuidance.MATCH_STYLE] })),
    ).toBeNull();
  });

  test("test_a_policy_delivery_with_no_emotion_is_warned_about", () => {
    const warning = tavusPolicyWarning(
      new ExpressionPolicy({ delivery: ["calm", "slow", "frustrated", "nervous"] }),
    );

    expect(warning).not.toBeNull();
    expect(warning).toContain("no emotion for frustrated, nervous from the expression policy");
  });

  test("test_emphasis_and_speed_alone_are_neutral_without_a_warning", async () => {
    // They are how words in the voice's baseline are spoken, not a mood.
    const [client, daily] = await makeEmotionClient();

    const warnings = await capturedWarnings(async () => {
      await client.updateEmotion([ExpressionDelivery.SAD]);
      await client.updateEmotion([EMPHASIS_DELIVERY]);
      await client.updateEmotion([ExpressionDelivery.SLOW]);
      await client.updateEmotion([ExpressionDelivery.FAST]);
    });

    expect(sentEmotions(daily)).toEqual([TavusEmotion.SADNESS, TavusEmotion.NEUTRAL]);
    expect(warnings).toEqual([]);
  });

  test("test_words_without_a_delivery_tag_return_the_replica_to_neutral", async () => {
    // Words the LLM wrote no tag for are in the voice's baseline, an empty delivery.
    const [client, daily] = await makeEmotionClient();

    await client.updateEmotion([ExpressionDelivery.HAPPY]);
    await client.updateEmotion([]);

    expect(sentEmotions(daily)).toEqual([TavusEmotion.HAPPINESS, TavusEmotion.NEUTRAL]);
  });

  test("test_words_without_any_delivery_keep_the_emotion", async () => {
    // With expressive conversation off, words carry no delivery at all.
    const [client, daily] = await makeEmotionClient();

    await client.updateEmotion([ExpressionDelivery.HAPPY]);
    await client.updateEmotion(null);

    expect(sentEmotions(daily)).toEqual([TavusEmotion.HAPPINESS]);
  });

  test("test_a_tts_text_frame_sets_the_emotion_when_the_clock_releases_it", async () => {
    // The output transport pushes a timed frame on when its words are heard.
    const pushFrame = spyOn(BaseOutputTransport.prototype, "pushFrame").mockImplementation(
      async () => {},
    );
    try {
      const [transport, client] = makeOutputTransport();
      client.updateEmotion = mock(async (_delivery: Any) => {});

      await transport.pushFrame(
        new TTSTextFrame({
          text: "Great",
          textType: TextType.WORD,
          delivery: [ExpressionDelivery.EXCITED],
        }),
        FrameDirection.DOWNSTREAM,
      );

      expect(client.updateEmotion).toHaveBeenCalledTimes(1);
      expect(client.updateEmotion).toHaveBeenCalledWith([ExpressionDelivery.EXCITED]);
    } finally {
      pushFrame.mockRestore();
    }
  });
});

//
// Audio sent to the replica
//

/** A client whose sent audio is recorded, as `_make_audio_client`. */
async function makeAudioClient(): Promise<
  [TavusTransportClient, Uint8Array[], { done: Promise<void> }]
> {
  const [client] = await makeEmotionClient();
  const sent: Uint8Array[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  client.encodeAudioAndSend = async (audio: Uint8Array, isDone: boolean, _id: string | null) => {
    if (isDone) {
      finish();
    } else {
      sent.push(audio);
    }
  };
  await client.startSendTask();
  return [client, sent, { done }];
}

function tone(rate: number, samples: number): Uint8Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.trunc(Math.sin((2 * Math.PI * 220 * i) / rate) * 8000);
  }
  return new Uint8Array(out.buffer);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function expectedAudio(clip: Uint8Array): Promise<Uint8Array> {
  const resampler = createStreamResampler({ clearAfterSecs: null });
  return concat([await resampler.resample(clip, 16000, 24000), await resampler.flush()]);
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

describe("audio sent to the replica", () => {
  test("test_an_utterance_reaches_the_replica_without_gaps", async () => {
    const [client, sent, { done }] = await makeAudioClient();
    const clip = tone(16000, 3200);
    const half = Math.trunc(clip.length / 2);

    await client.queueTtsFrame(
      new OutputAudioRawFrame({ audio: clip.slice(0, half), sampleRate: 16000, numChannels: 1 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await client.queueTtsFrame(
      new OutputAudioRawFrame({ audio: clip.slice(half), sampleRate: 16000, numChannels: 1 }),
    );
    await client.queueTtsFrame(new TTSStoppedFrame());
    await withTimeout(done, 2000);
    await client.cancelSendTask();

    expect(concat(sent)).toEqual(await expectedAudio(clip));
  });

  test("test_cancelling_the_send_task_drops_the_audio_the_resampler_holds", async () => {
    const [client, sent, { done }] = await makeAudioClient();
    // upstream feeds the resampler directly and checks `_resampler.flush()` is empty. Here the
    // send task resamples a clip, is cancelled, and the next utterance must carry none of it.
    await client.queueTtsFrame(
      new OutputAudioRawFrame({ audio: tone(16000, 1600), sampleRate: 16000, numChannels: 1 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    await client.cancelSendTask();
    sent.length = 0;
    await client.startSendTask();

    const clip = tone(16000, 3200);
    await client.queueTtsFrame(
      new OutputAudioRawFrame({ audio: clip, sampleRate: 16000, numChannels: 1 }),
    );
    await client.queueTtsFrame(new TTSStoppedFrame());
    await withTimeout(done, 2000);
    await client.cancelSendTask();

    expect(concat(sent)).toEqual(await expectedAudio(clip));
  });
});
