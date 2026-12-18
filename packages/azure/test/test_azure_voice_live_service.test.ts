// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_voice_live_service.py

/**
 * Tests for Azure Voice Live service configuration.
 *
 * Porting note: upstream patches the module's `websocket_connect`; here the
 * service's `_websocketConnect` is replaced.
 */

import { expect, test } from "bun:test";

import { TimeoutError } from "@pipedog/asyncio";
import { FunctionSchema } from "@pipedog/core/adapters/llm/schemas/function_schema";
import { ToolsSchema } from "@pipedog/core/adapters/llm/schemas/tools_schema";
import {
  EndFrame,
  InputAudioRawFrame,
  LLMContextFrame,
  LLMServiceMetadataFrame,
  LLMSetToolsFrame,
  LLMUpdateSettingsFrame,
  MetricsFrame,
  TTSAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { LLMUsageMetricsData } from "@pipedog/core/metrics/metrics";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { ConnectionClosedError } from "@pipedog/core/services/websocket_service";
import { runTest } from "@pipedog/core/tests/utils";
import { logger } from "@pipedog/core/utils/logger";

import * as events from "../src/voice_live/events.ts";
import {
  AzureVoiceLiveLLMService,
  type AzureVoiceLiveLLMServiceOptions,
} from "../src/voice_live/llm.ts";
import {
  audioDelta,
  connected,
  SESSION_CREATED,
  SESSION_UPDATED,
  sessionProperties,
  VoiceLive,
  voiceLiveService,
} from "./azure_voice_live_helpers.ts";

// The protected members these tests reach into, as upstream does.
type Internals = any;

function _service(
  options: Partial<AzureVoiceLiveLLMServiceOptions> & {
    session?: events.SessionProperties | null;
  } = {},
): AzureVoiceLiveLLMService {
  const { session = null, ...rest } = options;
  return voiceLiveService(session, rest);
}

/** Collect the warnings logged while `fn` runs. */
async function _warnings(fn: () => unknown): Promise<string> {
  let sink = "";
  const remove = logger.addSink((record) => {
    if (["WARNING", "ERROR", "CRITICAL"].includes(record.level)) {
      sink += `${record.message}\n`;
    }
  });
  try {
    await fn();
  } finally {
    remove();
  }
  return sink;
}

const ENDPOINTS: [string, string][] = [
  [
    "https://my-resource.services.ai.azure.com",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "https://my-resource.services.ai.azure.com/",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "my-resource.services.ai.azure.com",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "https://my-resource.cognitiveservices.azure.com",
    "wss://my-resource.cognitiveservices.azure.com/voice-live/realtime",
  ],
  [
    "ws://my-resource.services.ai.azure.com",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "HTTPS://my-resource.services.ai.azure.com",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
  [
    "WSS://my-resource.services.ai.azure.com/voice-live/realtime",
    "wss://my-resource.services.ai.azure.com/voice-live/realtime",
  ],
];

test.each(ENDPOINTS)("test_endpoint_is_normalized_to_a_websocket_url[%s]", (endpoint, expected) => {
  // The portal shows an https resource endpoint, not the realtime URL.
  expect(_service({ endpoint }).baseUrl).toBe(expected);
});

test("test_credentials_are_required", () => {
  expect(
    () => new AzureVoiceLiveLLMService({ endpoint: "https://my-resource.services.ai.azure.com" }),
  ).toThrow(Error);
});

test("test_token_provider_is_accepted_without_an_api_key", () => {
  const provider = async () => "token";

  const service = new AzureVoiceLiveLLMService({
    endpoint: "https://my-resource.services.ai.azure.com",
    tokenProvider: provider,
  });

  expect(service.apiKey).toBeNull();
});

test("test_the_default_session_speaks_with_an_azure_voice", () => {
  const service = _service();

  expect(service.settings.model).toBe("gpt-4o-mini");
  const voice: Internals = sessionProperties(service).voice;
  expect(voice).toBeInstanceOf(events.AzureStandardVoice);
  expect(voice.name).toBe("en-US-Ava:DragonHDLatestNeural");
});

test("test_azure_realtime_is_left_to_pick_its_own_voice", () => {
  // `azure-realtime` rejects Azure standard voices and picks a native one when none is sent.
  const service = _service({
    settings: new AzureVoiceLiveLLMService.Settings({ model: "azure-realtime" }),
  });

  expect(sessionProperties(service).voice).toBeNull();
});

const MANUAL_CASES: [string, events.SessionPropertiesOptions, boolean][] = [
  ["unset", {}, false],
  ["none", { turnDetection: null }, true],
  ["false", { turnDetection: false }, true],
  [
    "configured",
    { turnDetection: new events.TurnDetection({ type: "azure_semantic_vad" }) },
    false,
  ],
];

test.each(MANUAL_CASES)(
  "test_manual_mode_matches_what_the_session_update_sends[%s]",
  (_id, sessionOptions, manual) => {
    // The service and the wire have to agree on who is detecting turns.
    //
    // An unset `turn_detection` is omitted from the session update, leaving
    // Voice Live's own VAD running, so it is not manual mode. In manual mode the
    // service proposes no turns, so it recommends no turn strategies.
    const service = _service({ session: new events.SessionProperties(sessionOptions) });
    const session = sessionProperties(service);
    const dump = new events.SessionUpdateEvent({ session: session.modelCopy() }).modelDump({
      excludeNone: true,
    });
    const wireDisablesDetection = "turn_detection" in dump.session && !dump.session.turn_detection;

    expect(service.serviceMetadataFrame().userTurnStrategies === null).toBe(manual);
    expect(wireDisablesDetection).toBe(manual);
  },
);

test("test_a_model_update_is_reported_as_unsupported", async () => {
  // The model is fixed by the connection URL, so an update can't take effect.
  await connected(_service(), {}, async (live) => {
    const sink = await _warnings(() =>
      live.send(
        new LLMUpdateSettingsFrame({
          delta: AzureVoiceLiveLLMService.Settings.fromMapping({ model: "gpt-realtime" }),
        }),
      ),
    );

    expect(sink).toContain("model");
    expect(live.socket.sent).toEqual([]);
  });
});

const MODALITY_CASES: [string, events.Modality[], boolean][] = [
  ["audio", ["text", "audio"], true],
  ["text-only", ["text"], false],
];

test.each(MODALITY_CASES)(
  "test_a_text_only_session_update_leaves_out_the_voice[%s]",
  async (_id, modalities, sendsVoice) => {
    // Voice Live rejects a repeated update naming a voice when audio is off.
    const service = _service({
      session: new events.SessionProperties({
        modalities,
        voice: new events.AzureStandardVoice({ name: "en-US-Ava:DragonHDLatestNeural" }),
        inputAudioTranscription: null,
      }),
    });
    await connected(service, { sessionReady: false }, async (live) => {
      await live.socket.feed(SESSION_CREATED);

      const [update] = live.socket.ofType("session.update");
      expect(update).toBeDefined();
      expect("voice" in update!.session).toBe(sendsVoice);
      expect(sessionProperties(service).voice).not.toBeNull();
    });
  },
);

test("test_a_model_given_in_settings_selects_the_connection_model", async () => {
  // The connection URL picks the model, so a model set only in settings must reach it.
  const service = _service({
    settings: new AzureVoiceLiveLLMService.Settings({ model: "gpt-realtime" }),
  });

  await connected(service, { sessionReady: false }, async (live) => {
    expect(live.connections.length).toBe(1);
    const [uri] = live.connections[0]!;
    expect(uri).toContain("model=gpt-realtime");
  });
});

const OUTPUT_RATE_CASES: [number, string][] = [
  [8000, "pcm16_8000hz"],
  [16000, "pcm16_16000hz"],
  [24000, "pcm16"],
];

test.each(OUTPUT_RATE_CASES)(
  "test_output_sample_rate_selects_the_matching_format[%d]",
  async (outputRate, expectedFormat) => {
    // Voice Live picks the output rate through the format, not a rate field.
    const service = _service();

    await connected(
      service,
      { audioInSampleRate: 16000, audioOutSampleRate: outputRate },
      async (live) => {
        await live.socket.feed(audioDelta());

        expect(sessionProperties(service).outputAudioFormat).toBe(expectedFormat);
        const audios = live.ofTypes(TTSAudioRawFrame);
        expect(audios.length).toBe(1);
        expect(audios[0]!.sampleRate).toBe(outputRate);
      },
    );
  },
);

test("test_a_g711_output_format_is_replaced_with_a_warning", async () => {
  // Output frames carry PCM, so the transport's rate decides the format.
  const service = _service({
    session: new events.SessionProperties({ outputAudioFormat: "g711_ulaw" }),
  });

  const sink = await _warnings(() =>
    connected(
      service,
      { sessionReady: false, audioInSampleRate: 8000, audioOutSampleRate: 8000 },
      async () => {},
    ),
  );

  expect(sink).toContain("g711_ulaw");
  expect(sessionProperties(service).outputAudioFormat).toBe("pcm16_8000hz");
});

test("test_unsupported_output_sample_rate_falls_back_to_24khz", async () => {
  const service = _service();

  await connected(
    service,
    { audioInSampleRate: 16000, audioOutSampleRate: 44100 },
    async (live) => {
      await live.socket.feed(audioDelta());

      expect(sessionProperties(service).outputAudioFormat).toBe("pcm16");
      const audios = live.ofTypes(TTSAudioRawFrame);
      expect(audios.length).toBe(1);
      expect(audios[0]!.sampleRate).toBe(24000);
    },
  );
});

test("test_input_sample_rate_is_sent_as_configured", async () => {
  const service = _service();

  await connected(
    service,
    { sessionReady: false, audioInSampleRate: 8000, audioOutSampleRate: 24000 },
    async (live) => {
      await live.socket.feed(SESSION_CREATED);

      const updates = live.socket.ofType("session.update");
      expect(updates.length).toBe(1);
      expect(updates[0]!.session.input_audio_format).toBe("pcm16");
      expect(updates[0]!.session.input_audio_sampling_rate).toBe(8000);
    },
  );
});

test("test_a_g711_input_format_is_replaced_with_a_warning", async () => {
  // Input frames carry PCM, whatever format the session properties name.
  const service = _service({
    session: new events.SessionProperties({
      inputAudioFormat: "g711_ulaw",
      inputAudioTranscription: null,
    }),
  });

  const sink = await _warnings(() =>
    connected(
      service,
      { sessionReady: false, audioInSampleRate: 8000, audioOutSampleRate: 8000 },
      async () => {},
    ),
  );

  expect(sink).toContain("g711_ulaw");
  expect(sessionProperties(service).inputAudioFormat).toBe("pcm16");
});

const TRANSCRIPTION_CASES: [string, (() => events.SessionProperties) | null, boolean][] = [
  ["defaults", null, false],
  [
    "left-out",
    () =>
      new events.SessionProperties({
        voice: new events.AzureStandardVoice({ name: "en-US-Andrew" }),
      }),
    true,
  ],
  [
    "explicitly-disabled",
    () => new events.SessionProperties({ inputAudioTranscription: null }),
    false,
  ],
  [
    "configured",
    () =>
      new events.SessionProperties({
        inputAudioTranscription: new events.InputAudioTranscription({ model: "azure-speech" }),
      }),
    false,
  ],
];

test.each(TRANSCRIPTION_CASES)(
  "test_session_properties_without_transcription_warn[%s]",
  async (_id, session, warns) => {
    // The caller's turns reach the context only as transcripts.
    const sink = await _warnings(() => _service({ session: session ? session() : null }));

    expect(sink.includes("input_audio_transcription")).toBe(warns);
  },
);

test("test_a_session_update_without_transcription_warns", async () => {
  await connected(_service(), {}, async (live) => {
    const sink = await _warnings(() =>
      live.send(
        new LLMUpdateSettingsFrame({
          delta: new AzureVoiceLiveLLMService.Settings({
            sessionProperties: new events.SessionProperties({ modalities: ["text", "audio"] }),
          }),
        }),
      ),
    );

    expect(sink).toContain("input_audio_transcription");
  });
});

test("test_settings_from_mapping_routes_session_keys", () => {
  // Plain dicts of session keys land in session_properties, not extra.
  const settings: Internals = AzureVoiceLiveLLMService.Settings.fromMapping({
    model: "gpt-realtime",
    temperature: 0.7,
    modalities: ["audio"],
  });

  expect(settings.model).toBe("gpt-realtime");
  expect(settings.sessionProperties).toBeInstanceOf(events.SessionProperties);
  expect(settings.sessionProperties.modalities).toEqual(["audio"]);
  expect(Object.keys(settings.extra).length).toBe(0);
});

test("test_a_failed_disconnect_still_lets_the_service_send", async () => {
  // Sends are dropped while disconnecting, so a disconnect that fails must not mute the service.
  await connected(_service(), {}, async (live) => {
    live.socket.closeError = new Error("close failed");
    await live.send(new EndFrame());

    await live.service.sendClientEvent(new events.InputAudioBufferClearEvent());

    expect(live.socket.kinds()).toEqual(["input_audio_buffer.clear"]);
  });
});

const CLOSE_CASES: [string, () => Error | null][] = [
  ["clean-close", () => null],
  ["error-close", () => new ConnectionClosedError(null, "")],
];

test.each(CLOSE_CASES)(
  "test_a_lost_connection_is_reported_once_as_permanent[%s]",
  async (_id, error) => {
    // Without its connection the service can't respond; the unusable policy decides next.
    await connected(_service(), {}, async (live) => {
      live.socket.end(error());
      await live.waitFor(() => live.errors.length > 0);

      await live.service.sendClientEvent(new events.InputAudioBufferClearEvent());

      expect(live.errors.length).toBe(1);
      expect(live.service.isUsable).toBe(false);
      // The lost connection is dropped, so nothing more is sent on it.
      expect(live.socket.sent).toEqual([]);
    });
  },
);

test("test_a_failed_connect_is_reported_as_permanent", async () => {
  // Without a connection the service can't respond; the unusable policy decides next.
  const service = _service();

  await connected(
    service,
    { connectError: new TimeoutError("timed out during opening handshake") },
    async (live) => {
      expect(live.errors.length).toBe(1);
      expect(service.isUsable).toBe(false);
    },
  );
});

test("test_closing_the_connection_itself_reports_nothing", async () => {
  await connected(_service(), {}, async (live) => {
    await live.send(new EndFrame());

    expect(live.errors).toEqual([]);
    expect(live.service.isUsable).toBe(true);
  });
});

test("test_sending_on_a_closed_connection_reports_nothing", async () => {
  // The receive loop reports the lost connection; each send would report it again.
  await connected(_service(), {}, async (live) => {
    live.socket.sendError = new ConnectionClosedError(null, "");

    await live.service.sendClientEvent(new events.InputAudioBufferClearEvent());

    expect(live.errors).toEqual([]);
  });
});

test("test_reset_conversation_before_any_context_is_a_no_op", async () => {
  await connected(_service(), {}, async (live) => {
    await live.service.resetConversation();

    expect(live.connections.length).toBe(1);
    expect(live.socket.sent).toEqual([]);
  });
});

test("test_reset_conversation_sends_the_history_to_the_new_session", async () => {
  await connected(_service(), {}, async (live) => {
    await live.startConversation(
      new LLMContext({ messages: [{ role: "user", content: "remember this" }] }),
    );

    await live.service.resetConversation();
    expect(live.connections.length).toBe(2);
    await live.socket.feed(SESSION_UPDATED);

    expect(live.socket.userTexts()).toEqual(["remember this"]);
    expect(live.socket.ofType("response.create").length).toBe(1);
  });
});

test("test_session_properties_in_an_update_set_the_top_level_fields", () => {
  // `session_properties` replaces the stored one, and its values reach the top level.
  const settings: Internals = _service().settings;
  expect(settings).toBeInstanceOf(AzureVoiceLiveLLMService.Settings);

  const changed = settings.applyUpdate(
    new AzureVoiceLiveLLMService.Settings({
      sessionProperties: new events.SessionProperties({
        model: "gpt-realtime",
        instructions: "Be brief.",
      }),
    }),
  );

  expect(settings.model).toBe("gpt-realtime");
  expect(settings.systemInstruction).toBe("Be brief.");
  expect(Object.keys(changed)).toEqual(expect.arrayContaining(["model", "systemInstruction"]));
});

test("test_top_level_fields_win_over_session_properties_in_the_same_update", () => {
  const settings: Internals = _service().settings;
  expect(settings).toBeInstanceOf(AzureVoiceLiveLLMService.Settings);

  settings.applyUpdate(
    new AzureVoiceLiveLLMService.Settings({
      systemInstruction: "Top level.",
      sessionProperties: new events.SessionProperties({ instructions: "Session." }),
    }),
  );

  expect(settings.systemInstruction).toBe("Top level.");
  expect(settings.sessionProperties).toBeInstanceOf(events.SessionProperties);
  expect(settings.sessionProperties.instructions).toBe("Top level.");
});

test("test_a_response_asked_for_before_the_session_is_ready_waits_for_it", async () => {
  // Voice Live applies the first session.update before it can answer.
  await connected(_service(), { sessionReady: false }, async (live) => {
    await live.send(
      new LLMContextFrame({
        context: new LLMContext({ messages: [{ role: "user", content: "Hello" }] }),
      }),
    );
    expect(live.socket.ofType("response.create")).toEqual([]);

    await live.socket.feed(SESSION_UPDATED);

    expect(live.socket.ofType("response.create").length).toBe(1);
  });
});

test.each([
  ["api-key", false],
  ["token-provider", true],
])(
  "test_connect_authenticates_with_the_configured_credential[%s]",
  async (_id, useTokenProvider) => {
    const tokenProvider = async () => "entra-token";

    let service: AzureVoiceLiveLLMService;
    if (useTokenProvider) {
      service = new AzureVoiceLiveLLMService({
        endpoint: "https://my-resource.services.ai.azure.com",
        tokenProvider,
      });
    } else {
      service = _service();
    }

    await connected(service, { sessionReady: false }, async (live) => {
      expect(live.connections.length).toBe(1);
      const [, headers] = live.connections[0]!;

      if (useTokenProvider) {
        expect(headers).toEqual({ Authorization: "Bearer entra-token" });
      } else {
        expect(headers).toEqual({ "api-key": "test-key" });
      }
    });
  },
);

test("test_frames_reach_voice_live_and_pass_through", async () => {
  // Audio is streamed and a tools update is sent as a session update; every frame
  // continues downstream.
  const service = _service();
  const live = new VoiceLive(service);

  const tools = new ToolsSchema({
    standardTools: [
      new FunctionSchema({
        name: "get_current_weather",
        description: "Get the weather.",
        properties: {},
        required: [],
      }),
    ],
  });
  const audio = new InputAudioRawFrame({
    audio: new Uint8Array(3200),
    sampleRate: 16000,
    numChannels: 1,
  });

  (service as Internals)._websocketConnect = live.connect;
  await runTest(service, {
    framesToSend: [audio, new LLMSetToolsFrame({ tools })],
    expectedDownFrames: [LLMServiceMetadataFrame, InputAudioRawFrame, LLMSetToolsFrame],
  });

  expect(live.socket.kinds()).toContain("input_audio_buffer.append");
  expect(live.socket.kinds()).toContain("session.update");
});

test("test_response_done_reports_cached_and_audio_tokens", async () => {
  await connected(_service(), { enableUsageMetrics: true }, async (live) => {
    await live.socket.feed({
      type: "response.done",
      event_id: "ev_done",
      response: {
        id: "resp_1",
        status: "completed",
        usage: {
          total_tokens: 1500,
          input_tokens: 1200,
          output_tokens: 300,
          input_token_details: { cached_tokens: 1000, text_tokens: 400, audio_tokens: 800 },
          output_token_details: { text_tokens: 60, audio_tokens: 240 },
        },
      },
    });

    const usages = live
      .ofTypes(MetricsFrame)
      .flatMap((frame) => frame.data)
      .filter((data): data is LLMUsageMetricsData => data instanceof LLMUsageMetricsData)
      .map((data) => data.value);
    expect(usages.length).toBe(1);
    const tokens = usages[0]!;
    expect([tokens.promptTokens, tokens.completionTokens, tokens.totalTokens]).toEqual([
      1200, 300, 1500,
    ]);
    expect(tokens.cacheReadInputTokens).toBe(1000);
    expect(tokens.inputAudioTokens).toBe(800);
    expect(tokens.outputAudioTokens).toBe(240);
  });
});
