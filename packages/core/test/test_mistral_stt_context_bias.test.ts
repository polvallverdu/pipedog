// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_mistral_stt_context_bias.py

/**
 * Unit tests for MistralSTTService context biasing.
 *
 * Upstream monkeypatches `Mistral` with a client whose
 * `audio.realtime.connect(...)` records its keyword arguments. The port speaks
 * the realtime WebSocket protocol directly (see `packages/mistral/src/stt.ts`),
 * so the fake here is a local server (`Bun.serve`) that opens the session and
 * records the `session.update` the service sends; the model is the `model`
 * query parameter of the connection, and the connect kwargs are the fields of
 * `session`. Like upstream's `FakeConnection`, the server sends no
 * transcription events.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import { runTest } from "@pipedog/core/tests/utils";
import { type LogRecord, logger } from "@pipedog/core/utils/logger";
import {
  MistralSTTService,
  MistralSTTSettings,
  type MistralSTTSettingsOptions,
} from "../../mistral/src/stt.ts";

const BIAS_MODEL = "voxtral-mini-transcribe-realtime-3";

type Dict = Record<string, any>;

interface Session {
  model: string | null;
  /** The `session` of the `session.update` the service sent. */
  update: Dict | null;
}

let server: ReturnType<typeof Bun.serve>;
const sessions: Session[] = [];

beforeAll(() => {
  server = Bun.serve<Session>({
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      const data: Session = { model: url.searchParams.get("model"), update: null };
      sessions.push(data);
      return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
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
      message(ws, raw) {
        const event = JSON.parse(String(raw));
        if (event.type === "session.update") ws.data.update = event.session;
      },
    },
  });
});

afterAll(() => {
  server.stop(true);
});

// The `warnings` fixture: WARNING-and-above log messages.
let warnings: string[] = [];
let removeSink: (() => void) | null = null;

beforeEach(() => {
  sessions.length = 0;
  warnings = [];
  removeSink = logger.addSink((record: LogRecord) => {
    if (record.level !== "TRACE" && record.level !== "DEBUG" && record.level !== "INFO") {
      warnings.push(record.message);
    }
  });
});

afterEach(() => {
  removeSink?.();
  removeSink = null;
});

/** Run the service against the fake realtime server; returns what `connect` received. */
async function _run(settings: MistralSTTSettingsOptions): Promise<{ model: string | null } & Dict> {
  const service = new MistralSTTService({
    apiKey: "test",
    baseUrl: `http://127.0.0.1:${server.port}`,
    settings: new MistralSTTSettings(settings),
  });
  await runTest(service, { framesToSend: [] });
  // Let the server handle the last client message.
  for (let i = 0; i < 50 && sessions[0]?.update === null; i++) {
    await sleep(0.01);
  }
  const session = sessions[0]!;
  return { ...(session.update ?? {}), model: session.model };
}

test("test_context_bias_forwarded_when_sdk_and_model_support_it", async () => {
  const captured = await _run({ model: BIAS_MODEL, contextBias: ["Pipecat", "Voxtral"] });

  expect(captured.context_bias).toEqual(["Pipecat", "Voxtral"]);
  expect(captured.model).toBe(BIAS_MODEL);
});

test("test_context_bias_not_sent_to_unsupported_model", async () => {
  // The default 2602 model does not accept session-level context biasing.
  const captured = await _run({ contextBias: ["Pipecat"] });

  expect("context_bias" in captured).toBe(false);
  expect(warnings.some((m) => m.includes("does not support context biasing"))).toBe(true);
});

// DIVERGENCE: upstream checks that the installed mistralai SDK's `connect`
// accepts `context_bias` (mistralai>=3.6.0) and warns otherwise. The port
// speaks the realtime protocol directly, with no SDK, so there is no SDK
// version to lack support.
test.skip("test_context_bias_skipped_when_sdk_lacks_support", () => {});
