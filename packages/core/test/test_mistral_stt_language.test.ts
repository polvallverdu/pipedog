// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_mistral_stt_language.py

/**
 * Unit tests for MistralSTTService language hint forwarding.
 *
 * Upstream replaces the `mistralai` client with a fake whose
 * `audio.realtime.connect` captures its keyword arguments. The port speaks the
 * SDK's realtime WebSocket protocol directly, so the fake here is a local
 * server: the session fields the SDK's `connect()` takes arrive in the
 * `session.update` event, and the model in the `model` query parameter.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  MistralSTTService,
  MistralSTTSettings,
  type MistralSTTSettingsOptions,
} from "../../mistral/src/stt.ts";
import { runTest } from "../src/tests/utils.ts";
import { Language } from "../src/transcriptions/language.ts";
import { LOG_LEVELS, type LogRecord, logger } from "../src/utils/logger.ts";

const LANG_MODEL = "voxtral-mini-transcribe-realtime-3";

interface Captured {
  model: string | null;
  /** The `session` of the client's `session.update`, once it arrived. */
  session: Record<string, unknown> | null;
}

let server: ReturnType<typeof Bun.serve>;
let captured: Captured;

beforeAll(() => {
  server = Bun.serve<{ model: string | null }>({
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      const data = { model: url.searchParams.get("model") };
      return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        captured.model = ws.data.model;
        ws.send(
          JSON.stringify({
            type: "session.created",
            session: {
              request_id: "req_1",
              model: ws.data.model,
              audio_format: { encoding: "pcm_s16le", sample_rate: 16000 },
              target_streaming_delay_ms: null,
            },
          }),
        );
      },
      // Like upstream's FakeConnection, no events follow.
      message(_ws, message) {
        const event = JSON.parse(String(message));
        if (event.type === "session.update") captured.session = event.session;
      },
    },
  });
});

afterAll(() => {
  server.stop(true);
});

// The `warnings` fixture: WARNING (and above) log messages of the test.
let warnings: string[];
let removeSink: () => void;

beforeEach(() => {
  captured = { model: null, session: null };
  warnings = [];
  removeSink = logger.addSink((record: LogRecord) => {
    if (LOG_LEVELS[record.level] >= LOG_LEVELS.WARNING) warnings.push(record.message);
  });
});

afterEach(() => {
  removeSink();
});

/** Run the service against the fake realtime server. */
async function _run(settings: MistralSTTSettingsOptions = {}): Promise<Record<string, unknown>> {
  const service = new MistralSTTService({
    apiKey: "test",
    baseUrl: `http://localhost:${server.port}`,
    settings: new MistralSTTSettings(settings),
  });
  await runTest(service, { framesToSend: [] });
  // The update is sent during setup, before the socket is closed; wait for
  // the server to have read it.
  for (let i = 0; i < 100 && captured.session === null; i++) {
    await Bun.sleep(10);
  }
  expect(captured.session).not.toBeNull();
  return captured.session as Record<string, unknown>;
}

test("test_language_forwarded_when_sdk_and_model_support_it", async () => {
  const session = await _run({ model: LANG_MODEL, language: Language.FR_FR });

  // BCP-47 hint "fr-FR" is normalized to the base ISO-639-1 code.
  expect(session.language).toEqual("fr");
  expect(captured.model).toEqual(LANG_MODEL);
});

test("test_language_not_sent_to_unsupported_model", async () => {
  // The default 2602 model does not accept a session language hint.
  const session = await _run({ language: Language.FR });

  expect("language" in session).toBe(false);
  expect(warnings.some((m) => m.includes("does not support a language hint"))).toBe(true);
});

// DIVERGENCE: upstream checks that the installed mistralai SDK's `connect()`
// accepts `language` (mistralai>=3.6.0) and warns otherwise. The port speaks
// the realtime protocol directly, without the SDK, so there is no SDK version
// to lack support.
test.skip("test_language_skipped_when_sdk_lacks_support", () => {});

test("test_no_language_no_warning", async () => {
  const session = await _run();

  expect("language" in session).toBe(false);
  expect(warnings.some((m) => m.includes("mistralai") || m.includes("language"))).toBe(false);
});
