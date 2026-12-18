// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_cartesia_turns_stt.py

import { expect, test } from "bun:test";
import {
  EagerTranscriptionFrame,
  ErrorFrame,
  type Frame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import {
  EagerUserTurnStrategies,
  ExternalUserTurnStrategies,
} from "@pipedog/core/turns/user_turn_strategies";
import { CartesiaTurnsSTTService, type CartesiaTurnsSTTServiceOptions } from "../src/turns/stt.ts";

type Dict = Record<string, any>;

// Test access to protected members, as the Python test does.
type Internals = {
  _websocketConnect(uri: string, options?: Dict): Promise<any>;
};

/** Equivalent of Python's `parse_qs`: name -> list of values. */
function parseQs(url: string): Record<string, string[]> {
  const query: Record<string, string[]> = {};
  for (const [key, value] of new URL(url).searchParams) {
    query[key] = [...(query[key] ?? []), value];
  }
  return query;
}

/**
 * The `WebSocket` of one Cartesia Turns connection.
 *
 * Records what is sent and replays server events (see `_FakeWebsocket`).
 */
class _FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = 1;
  binaryType = "blob";
  bufferedAmount = 0;
  #pending: unknown[] = [];
  #listening = false;

  constructor(
    readonly url: string,
    private readonly owner: _FakeWebsocket,
  ) {
    super();
  }

  override addEventListener(type: string, listener: any, options?: any): void {
    super.addEventListener(type, listener, options);
    if (type === "message") {
      this.#listening = true;
    }
    if (type === "message" && this.#pending.length) {
      // The connection registers its listeners right after the factory returns.
      setTimeout(() => this.#flush(), 0);
    }
  }

  #flush(): void {
    if (!this.#listening) {
      return;
    }
    const pending = this.#pending;
    this.#pending = [];
    for (const data of pending) {
      this.dispatchEvent(Object.assign(new Event("message"), { data }));
    }
  }

  deliver(data: unknown): void {
    this.#pending.push(data);
    this.#flush();
  }

  send(message: string | Uint8Array): void {
    this.owner.send(message);
  }

  close(): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "" }));
  }
}

/**
 * A Cartesia Turns connection that records what is sent and replays server events.
 *
 * The connection is confirmed as soon as it opens, `replies` are sent once
 * the first audio arrives, and the server closes the connection when the
 * service sends `close`.
 */
class _FakeWebsocket {
  socket: _FakeSocket;
  sent: (string | Uint8Array)[] = [];
  delivered = 0;
  consumed = 0;
  waiting = false;

  constructor(
    readonly url: string,
    public replies: Dict[],
  ) {
    this.socket = new _FakeSocket(url, this);
    this.deliver({ type: "connected", request_id: "test" });
  }

  get query(): Record<string, string[]> {
    return parseQs(this.url);
  }

  /** Whether the service has handled every reply and waits for the next message. */
  get answered(): boolean {
    return this.replies.length === 0 && this.delivered === this.consumed && this.waiting;
  }

  get configs(): Dict[] {
    const messages = this.sent.filter((m) => typeof m === "string").map((m) => JSON.parse(m));
    return messages.filter((message) => message.type === "config");
  }

  deliver(reply: Dict): void {
    this.delivered += 1;
    this.socket.deliver(JSON.stringify(reply));
  }

  send(message: string | Uint8Array): void {
    this.sent.push(message);
    if (typeof message !== "string") {
      const replies = this.replies;
      this.replies = [];
      for (const reply of replies) {
        this.deliver(reply);
      }
    } else if (JSON.parse(message).type === "close") {
      this.socket.close();
    }
  }

  /** Tracks when the service waits for the next message from this connection. */
  track(connection: any): void {
    const recv = connection.recv.bind(connection);
    connection.recv = async () => {
      this.waiting = true;
      try {
        const message = await recv();
        this.consumed += 1;
        return message;
      } finally {
        this.waiting = false;
      }
    };
  }
}

class ConnectionRefusedError extends Error {
  override name = "ConnectionRefusedError";
}

/** Stands in for `websocket_connect`, failing or opening fake connections. */
class _FakeCartesia {
  replies: Dict[];
  failures: number;
  connections: _FakeWebsocket[] = [];

  constructor(options: { replies?: Dict[]; failures?: number } = {}) {
    this.replies = options.replies ?? [];
    this.failures = options.failures ?? 0;
  }

  /** Makes the service open its connections to this fake. */
  install(service: CartesiaTurnsSTTService): void {
    const internals = service as unknown as Internals;
    const connect = internals._websocketConnect.bind(service);
    internals._websocketConnect = async (uri, options = {}) => {
      let fake: _FakeWebsocket | null = null;
      const connection = await connect(uri, {
        ...options,
        webSocketFactory: async (url: string) => {
          if (this.failures) {
            this.failures -= 1;
            throw new ConnectionRefusedError("connection refused");
          }
          fake = new _FakeWebsocket(url, this.replies);
          this.connections.push(fake);
          return fake.socket as unknown as WebSocket;
        },
      });
      (fake as _FakeWebsocket | null)?.track(connection);
      return connection;
    };
  }
}

function _service(
  options: Partial<CartesiaTurnsSTTServiceOptions> = {},
  fake: _FakeCartesia | null = null,
): CartesiaTurnsSTTService {
  const service = new CartesiaTurnsSTTService({
    apiKey: "test-key",
    sampleRate: 16000,
    ...options,
  });
  fake?.install(service);
  return service;
}

function _audio(): InputAudioRawFrame {
  return new InputAudioRawFrame({
    audio: new Uint8Array(640),
    sampleRate: 16000,
    numChannels: 1,
  });
}

function _update(settings: Dict): STTUpdateSettingsFrame {
  return new STTUpdateSettingsFrame({ delta: new CartesiaTurnsSTTService.Settings(settings) });
}

/** The query of the URL the service connects to with these settings. */
async function _query(settings: Dict): Promise<Record<string, string[]>> {
  const fake = new _FakeCartesia();

  await runTest(_service({ settings: new CartesiaTurnsSTTService.Settings(settings) }, fake), {
    framesToSend: [],
  });

  return (fake.connections[0] as _FakeWebsocket).query;
}

/** The frames the service pushes for the server events sent after the first audio. */
async function _serverEvents(
  events: Dict[],
  options: Partial<CartesiaTurnsSTTServiceOptions> = {},
): Promise<Frame[]> {
  const fake = new _FakeCartesia({ replies: events });

  const [down] = await runTest(_service(options, fake), {
    framesToSend: [
      _audio(),
      new WaitUntilFrame({
        condition: () =>
          fake.connections.length > 0 && (fake.connections[0] as _FakeWebsocket).answered,
      }),
    ],
  });

  return down;
}

function errorsOf(up: Frame[]): string[] {
  return up.filter((f): f is ErrorFrame => f instanceof ErrorFrame).map((f) => f.error);
}

test("test_cartesia_turns_websocket_url_includes_keyterm", async () => {
  const fake = new _FakeCartesia();
  const service = _service(
    { settings: new CartesiaTurnsSTTService.Settings({ keyterm: ["Cartesia", "Ink 2"] }) },
    fake,
  );

  await runTest(service, { framesToSend: [] });

  const url = (fake.connections[0] as _FakeWebsocket).url;
  const parsed = new URL(url);
  const query = parseQs(url);
  expect(parsed.protocol).toEqual("wss:");
  expect(parsed.host).toEqual("api.cartesia.ai");
  expect(parsed.pathname).toEqual("/stt/turns/websocket");
  expect(query.model).toEqual(["ink-2"]);
  expect(query.sample_rate).toEqual(["16000"]);
  expect(query.keyterm).toEqual(["Cartesia", "Ink 2"]);
});

test("test_cartesia_turns_websocket_url_encodes_keyterm_spaces_as_percent_20", async () => {
  const fake = new _FakeCartesia();
  const service = _service(
    { settings: new CartesiaTurnsSTTService.Settings({ keyterm: ["Ink 2"] }) },
    fake,
  );

  await runTest(service, { framesToSend: [] });

  expect((fake.connections[0] as _FakeWebsocket).url).toContain("keyterm=Ink%202");
});

test("test_cartesia_turns_websocket_url_omits_keyterm_when_not_set", async () => {
  const query = await _query({});

  expect("keyterm" in query).toBe(false);
});

test("test_cartesia_turns_websocket_url_includes_turn_detection_thresholds", async () => {
  const query = await _query({
    turnStartThreshold: 0.7,
    turnEagerEndThreshold: 0.5,
    turnEndThreshold: 0.4,
    turnEndTimeoutMs: 4500,
  });

  expect(query.turn_start_threshold).toEqual(["0.7"]);
  expect(query.turn_eager_end_threshold).toEqual(["0.5"]);
  expect(query.turn_end_threshold).toEqual(["0.4"]);
  expect(query.turn_end_timeout_ms).toEqual(["4500"]);
});

test("test_cartesia_turns_websocket_url_omits_unset_turn_detection_thresholds", async () => {
  const query = await _query({ turnEndTimeoutMs: 8000 });

  expect(query.turn_end_timeout_ms).toEqual(["8000"]);
  expect("turn_start_threshold" in query).toBe(false);
  expect("turn_eager_end_threshold" in query).toBe(false);
  expect("turn_end_threshold" in query).toBe(false);
});

test("test_cartesia_turns_websocket_url_clamps_keyterms_to_limits", async () => {
  const query = await _query({ keyterm: Array.from({ length: 150 }, (_, i) => `term${i}`) });

  expect(query.keyterm).toEqual(Array.from({ length: 100 }, (_, i) => `term${i}`));
});

test("test_cartesia_turns_websocket_url_includes_language_hints_as_base_codes", async () => {
  const query = await _query({
    languageHints: [
      Language.HI,
      Language.EN_US,
      Language.EN,
      Language.PT_BR,
      Language.ES,
      Language.FR,
      Language.DE,
    ],
  });

  expect(query.language_hint).toEqual(["hi", "en", "pt", "es", "fr", "de"]);
});

test("test_cartesia_turns_rejects_more_than_six_distinct_language_hints", () => {
  const hints = [
    Language.EN,
    Language.ES,
    Language.PT,
    Language.FR,
    Language.DE,
    Language.HI,
    Language.JA,
  ];

  expect(() =>
    _service({ settings: new CartesiaTurnsSTTService.Settings({ languageHints: hints }) }),
  ).toThrow(/language_hints accepts at most 6 distinct base codes/);
});

for (const [id, languageHints] of [
  ["None", null],
  ["language_hints1", []],
] as const) {
  test(`test_cartesia_turns_websocket_url_omits_language_hints_when_not_set[${id}]`, async () => {
    const query = await _query({ languageHints: languageHints as Language[] | null });

    expect("language_hint" in query).toBe(false);
  });
}

for (const [id, languageHints, sent] of [
  ["language_hints0-sent0", [Language.ES, Language.EN_GB], ["es", "en"]],
  ["language_hints1-sent1", [], []],
  ["None-sent2", null, []],
] as const) {
  test(`test_cartesia_turns_update_language_hints_sends_config[${id}]`, async () => {
    const fake = new _FakeCartesia();
    const service = _service(
      { settings: new CartesiaTurnsSTTService.Settings({ languageHints: [Language.HI] }) },
      fake,
    );

    await runTest(service, {
      framesToSend: [_update({ languageHints: languageHints as Language[] | null })],
    });

    expect(fake.connections.length).toBe(1);
    expect((fake.connections[0] as _FakeWebsocket).configs).toEqual([
      { type: "config", language_hints: sent },
    ]);
  });
}

test("test_cartesia_turns_rejects_an_oversized_language_hint_update", async () => {
  const fake = new _FakeCartesia();
  const service = _service(
    { settings: new CartesiaTurnsSTTService.Settings({ languageHints: [Language.HI] }) },
    fake,
  );
  const hints = [
    Language.EN,
    Language.ES,
    Language.PT,
    Language.FR,
    Language.DE,
    Language.HI,
    Language.JA,
  ];

  const [, up] = await runTest(service, {
    framesToSend: [_update({ keyterm: ["Cartesia"], languageHints: hints })],
  });

  const errors = errorsOf(up);
  expect(
    errors.some((e) => e.includes("language_hints accepts at most 6 distinct base codes")),
  ).toBe(true);
  expect(fake.connections.length).toBe(1);
  expect((fake.connections[0] as _FakeWebsocket).configs).toEqual([]);
  expect((service.settings as Dict).languageHints).toEqual([Language.HI]);
  expect((service.settings as Dict).keyterm).toBeNull();
});

test("test_cartesia_turns_update_language_hints_without_a_connection_waits_for_the_url", async () => {
  // The first connect and the first reconnect fail; the next reconnect comes
  // after a backoff, by which time the update has been applied.
  const fake = new _FakeCartesia({ failures: 2 });
  const service = _service({ reconnectBackoffMinWait: 0.5, reconnectBackoffMaxWait: 0.5 }, fake);

  const [, up] = await runTest(service, {
    framesToSend: [
      _update({ languageHints: [Language.JA] }),
      new WaitUntilFrame({ condition: () => fake.connections.length > 0 }),
    ],
  });

  const errors = errorsOf(up);
  expect(errors.some((error) => error.includes("language hints"))).toBe(false);
  expect(fake.connections.length).toBe(1);
  expect((fake.connections[0] as _FakeWebsocket).query.language_hint).toEqual(["ja"]);
  expect((fake.connections[0] as _FakeWebsocket).configs).toEqual([]);
});

test("test_cartesia_turns_update_with_a_reconnect_carries_language_hints_in_the_url", async () => {
  const fake = new _FakeCartesia();

  await runTest(_service({}, fake), {
    framesToSend: [_update({ keyterm: ["Cartesia"], languageHints: [Language.FR] })],
  });

  expect(fake.connections.length).toBe(2);
  expect(fake.connections.map((websocket) => websocket.configs)).toEqual([[], []]);
  expect((fake.connections[1] as _FakeWebsocket).query.language_hint).toEqual(["fr"]);
  expect((fake.connections[1] as _FakeWebsocket).query.keyterm).toEqual(["Cartesia"]);
});

for (const [id, languages, expected] of [
  [
    "strongest",
    [
      { language: "es", confidence: 0.8 },
      { language: "en", confidence: 0.2 },
    ],
    Language.ES,
  ],
  ["three-letter-code", [{ language: "yue", confidence: 0.9 }], Language.YUE],
  ["empty", [], null],
  ["null", null, null],
  ["unknown", [{ language: "not-a-language", confidence: 0.9 }], null],
] as const) {
  test(`test_cartesia_turns_labels_transcripts_with_the_detected_language[${id}]`, async () => {
    const down = await _serverEvents([{ type: "turn.end", transcript: "hola", languages }], {
      settings: new CartesiaTurnsSTTService.Settings({ languageHints: [Language.HI] }),
    });

    const transcription = down.find((f) => f instanceof TranscriptionFrame) as TranscriptionFrame;
    expect(transcription.language).toEqual(expected);
  });
}

test("test_cartesia_turns_uses_each_events_language_detection", async () => {
  const down = await _serverEvents(
    [
      {
        type: "turn.eager_end",
        transcript: "bonjour",
        languages: [{ language: "fr", confidence: 0.9 }],
      },
      { type: "turn.resume" },
      { type: "turn.update", transcript: "bonjour à tous" },
      { type: "turn.end", transcript: "bonjour à tous" },
    ],
    { enableEagerEndOfTurn: true },
  );

  const transcriptions = down
    .filter(
      (frame): frame is EagerTranscriptionFrame | InterimTranscriptionFrame | TranscriptionFrame =>
        frame instanceof EagerTranscriptionFrame ||
        frame instanceof InterimTranscriptionFrame ||
        frame instanceof TranscriptionFrame,
    )
    .map((frame) => [frame.constructor, frame.language]);
  expect(transcriptions).toEqual([
    [EagerTranscriptionFrame, Language.FR],
    [InterimTranscriptionFrame, null],
    [TranscriptionFrame, null],
  ]);
});

test("test_cartesia_turns_update_keyterm_reconnects", async () => {
  const fake = new _FakeCartesia();
  const service = _service(
    { settings: new CartesiaTurnsSTTService.Settings({ keyterm: ["Cartesia"] }) },
    fake,
  );

  await runTest(service, { framesToSend: [_update({ keyterm: ["Ink 2"] })] });

  expect((service.settings as Dict).keyterm).toEqual(["Ink 2"]);
  expect(fake.connections.map((websocket) => websocket.query.keyterm)).toEqual([
    ["Cartesia"],
    ["Ink 2"],
  ]);
});

test("test_cartesia_turns_update_model_does_not_reconnect", async () => {
  const fake = new _FakeCartesia();

  await runTest(_service({}, fake), { framesToSend: [_update({ model: "ink-3" })] });

  expect(fake.connections.length).toBe(1);
});

test("test_cartesia_turns_recommends_external_strategies_by_default", () => {
  const strategies = _service().serviceMetadataFrame().userTurnStrategies;

  expect(strategies).toBeInstanceOf(ExternalUserTurnStrategies);
  expect(strategies).not.toBeInstanceOf(EagerUserTurnStrategies);
});

test("test_cartesia_turns_recommends_eager_strategies_when_asked", () => {
  const strategies = _service({ enableEagerEndOfTurn: true }).serviceMetadataFrame();

  expect(strategies.userTurnStrategies).toBeInstanceOf(EagerUserTurnStrategies);
});

for (const [enabled, expected] of [
  [false, 0],
  [true, 1],
] as const) {
  test(`test_cartesia_turns_reports_an_eager_end_of_turn_only_when_enabled[${enabled}-${expected}]`, async () => {
    const down = await _serverEvents([{ type: "turn.eager_end", transcript: "book a flight" }], {
      enableEagerEndOfTurn: enabled,
    });

    expect(down.filter((f) => f instanceof EagerTranscriptionFrame).length).toBe(expected);
  });
}
