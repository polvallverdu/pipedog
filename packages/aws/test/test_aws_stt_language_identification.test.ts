// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aws_stt_language_identification.py

/** Tests for AWS Transcribe automatic language identification. */

import { afterEach, expect, spyOn, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import {
  ErrorFrame,
  InputAudioRawFrame,
  InterimTranscriptionFrame,
  STTUpdateSettingsFrame,
  TranscriptionFrame,
} from "@pipedog/core/frames/frames";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { Language } from "@pipedog/core/transcriptions/language";
import { ErrorCategory } from "@pipedog/core/utils/errors";
import { encodeEventStreamMessage } from "../src/event_stream.ts";
import { AWSTranscribeSTTService } from "../src/stt.ts";
import * as awsUtils from "../src/utils.ts";

// Captured before it is spied on.
const getPresignedUrl = awsUtils.getPresignedUrl;

type Any = any;
type Dict = Record<string, unknown>;

const Settings = AWSTranscribeSTTService.Settings;

const CREDENTIALS = { access_key: "key-id", secret_key: "secret", session_token: null };

const LANGUAGE_PARAMS = new Set([
  "languageCode",
  "identifyLanguage",
  "identifyMultipleLanguages",
  "languageOptions",
  "preferredLanguage",
]);

/** An AWS Transcribe connection that answers the first audio with `replies`. */
class FakeWebsocket {
  state: State = State.OPEN;
  replies: Uint8Array[];
  incoming = new Queue<Uint8Array | null>();
  waiting = false;

  constructor(replies: Iterable<Uint8Array>) {
    this.replies = [...replies];
  }

  /** Whether the service has handled every reply and waits for the next message. */
  get answered(): boolean {
    return this.replies.length === 0 && this.incoming.empty() && this.waiting;
  }

  async send(message: string | Uint8Array): Promise<void> {
    if (message instanceof Uint8Array) {
      for (const reply of this.replies) this.incoming.putNowait(reply);
      this.replies = [];
    }
  }

  async close(): Promise<void> {
    this.state = State.CLOSED;
    this.incoming.putNowait(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    while (true) {
      this.waiting = true;
      const message = await this.incoming.get();
      this.waiting = false;
      if (message === null) return;
      yield message;
    }
  }
}

/** Encode a Transcribe event the way the service's decoder reads it. */
function event(payload: Dict): Uint8Array {
  return encodeEventStreamMessage({
    headers: {
      ":message-type": "event",
      ":event-type": "TranscriptEvent",
      ":content-type": "application/json",
    },
    body: new TextEncoder().encode(JSON.stringify(payload)),
  });
}

const spies: { mockRestore(): void }[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** Records the language parameters of every connection AWS Transcribe receives. */
class FakeAWS {
  replies: Uint8Array[];
  connections: Dict[] = [];
  websockets: FakeWebsocket[] = [];

  constructor(replies: Uint8Array[] = []) {
    this.replies = replies;
    spies.push(
      spyOn(awsUtils, "getPresignedUrl").mockImplementation(
        async (options: awsUtils.GetPresignedUrlOptions) => {
          const params: Dict = {};
          for (const [k, v] of Object.entries(options)) {
            if (LANGUAGE_PARAMS.has(k)) params[k] = v;
          }
          this.connections.push(params);
          return getPresignedUrl(options);
        },
      ),
      spyOn(AWSTranscribeSTTService.prototype as Any, "_websocketConnect").mockImplementation(
        async () => {
          this.websockets.push(new FakeWebsocket(this.replies));
          return this.websockets[this.websockets.length - 1];
        },
      ),
    );
  }
}

function service(settings: Dict = {}): AWSTranscribeSTTService {
  return new AWSTranscribeSTTService({
    apiKey: "secret",
    awsAccessKeyId: "key-id",
    region: "us-east-1",
    settings: new Settings(settings),
  });
}

/** The language parameters the service connects with. */
async function languageParams(settings: Dict = {}): Promise<Dict> {
  const aws = new FakeAWS();
  await runTest(service(settings), { framesToSend: [] });
  return aws.connections[0] as Dict;
}

function query(url: string): [string, string][] {
  return [...new URL(url).searchParams.entries()];
}

test("test_presigned_url_identifies_language_among_options", async () => {
  const url = await getPresignedUrl({
    region: "us-east-1",
    credentials: CREDENTIALS,
    identifyLanguage: true,
    languageOptions: ["en-US", "es-US"],
    preferredLanguage: "es-US",
  });

  const params = Object.fromEntries(query(url));
  expect(params["identify-language"]).toEqual("true");
  expect(params["language-options"]).toEqual("en-US,es-US");
  expect(params["preferred-language"]).toEqual("es-US");
  expect("language-code" in params).toBe(false);
  expect("identify-multiple-languages" in params).toBe(false);
});

test("test_presigned_url_keeps_signed_parameters_in_name_order", async () => {
  const url = await getPresignedUrl({
    region: "us-east-1",
    credentials: CREDENTIALS,
    identifyMultipleLanguages: true,
    languageOptions: ["en-US", "es-US"],
    preferredLanguage: "en-US",
    showSpeakerLabel: true,
  });

  // SigV4 signs the query with its parameters sorted; the signature comes last.
  const names = query(url)
    .map(([name]) => name)
    .slice(0, -1);
  expect(names).toEqual([...names].sort());
});

test("test_configured_language_is_sent_without_language_options", async () => {
  expect(await languageParams({ language: Language.ES })).toEqual({ languageCode: "es-ES" });
});

const LANGUAGE_OPTIONS_CASES: [string, Dict, Dict][] = [
  [
    "0",
    { languageOptions: [Language.EN, Language.ES] },
    {
      identifyLanguage: true,
      identifyMultipleLanguages: false,
      languageOptions: ["en-US", "es-ES"],
      preferredLanguage: null,
    },
  ],
  [
    "1",
    {
      languageOptions: [Language.EN, Language.ES_US],
      identifyMultipleLanguages: true,
      preferredLanguage: Language.ES_US,
    },
    {
      identifyLanguage: false,
      identifyMultipleLanguages: true,
      languageOptions: ["en-US", "es-US"],
      preferredLanguage: "es-US",
    },
  ],
  [
    // Language.EN and Language.EN_US both resolve to en-US.
    "2",
    { languageOptions: [Language.EN, Language.EN_US, Language.FR] },
    {
      identifyLanguage: true,
      identifyMultipleLanguages: false,
      languageOptions: ["en-US", "fr-FR"],
      preferredLanguage: null,
    },
  ],
];

for (const [id, settings, expected] of LANGUAGE_OPTIONS_CASES) {
  test(`test_language_options_replace_the_configured_language[${id}]`, async () => {
    expect(await languageParams({ language: Language.DE, ...settings })).toEqual(expected);
  });
}

const CONFLICT_CASES: [string, Dict, string][] = [
  ["0", { identifyMultipleLanguages: true }, "identify_multiple_languages requires"],
  ["1", { preferredLanguage: Language.EN }, "preferred_language requires"],
  ["2", { languageOptions: [Language.EN] }, "at least two"],
  ["3", { languageOptions: [Language.EN, Language.EN_US] }, "at least two"],
  [
    "4",
    { languageOptions: [Language.EN, Language.ES], preferredLanguage: Language.FR },
    "must be one of language_options",
  ],
];

for (const [id, settings, match] of CONFLICT_CASES) {
  test(`test_conflicting_settings_fail_at_construction[${id}]`, () => {
    expect(() => service(settings)).toThrow(new RegExp(match));
  });
}

test("test_preferred_language_matches_options_by_aws_code", async () => {
  // The listed Language.EN and the preferred Language.EN_US are both en-US to AWS.
  const params = await languageParams({
    languageOptions: [Language.EN, Language.ES],
    preferredLanguage: Language.EN_US,
  });

  expect(params.preferredLanguage).toEqual("en-US");
});

test("test_runtime_update_turns_language_identification_on_and_reconnects", async () => {
  const aws = new FakeAWS();
  const svc = service();

  await runTest(svc, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new Settings({
          languageOptions: [Language.EN, Language.ES],
          preferredLanguage: Language.ES,
        }),
      }),
    ],
  });

  expect(aws.connections.length).toEqual(2);
  expect(aws.connections[1]?.languageOptions).toEqual(["en-US", "es-ES"]);
  expect(aws.connections[1]?.preferredLanguage).toEqual("es-ES");
});

test("test_runtime_update_is_checked_against_the_settings_it_joins", async () => {
  const aws = new FakeAWS();
  const svc = service({ languageOptions: [Language.EN, Language.ES] });

  await runTest(svc, {
    framesToSend: [
      new STTUpdateSettingsFrame({ delta: new Settings({ preferredLanguage: Language.ES }) }),
    ],
  });

  expect(svc.settings.preferredLanguage).toEqual(Language.ES);
  expect(aws.connections[aws.connections.length - 1]?.preferredLanguage).toEqual("es-ES");
});

test("test_conflicting_runtime_update_is_rejected_whole", async () => {
  const aws = new FakeAWS();
  const svc = service({
    languageOptions: [Language.EN, Language.ES],
    preferredLanguage: Language.ES,
  });

  // Dropping the options while the preferred language is still set conflicts,
  // so the stability change in the same delta is not applied either.
  const [, up] = await runTest(svc, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new Settings({ languageOptions: null, partialResultsStability: "low" }),
      }),
    ],
  });

  expect(aws.connections.length).toEqual(1);
  const errors = up.filter((frame): frame is ErrorFrame => frame instanceof ErrorFrame);
  expect(errors.length).toEqual(1);
  expect(errors[0]?.error).toContain("preferred_language requires");
  expect(errors[0]?.category).toBe(ErrorCategory.APPLICATION);
  expect(svc.settings.languageOptions).toEqual([Language.EN, Language.ES]);
  expect(svc.settings.partialResultsStability).toEqual("high");
});

test("test_runtime_update_turns_language_identification_off", async () => {
  const aws = new FakeAWS();
  const svc = service({
    language: Language.FR,
    languageOptions: [Language.EN, Language.ES],
    preferredLanguage: Language.ES,
  });

  await runTest(svc, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new Settings({ languageOptions: null, preferredLanguage: null }),
      }),
    ],
  });

  expect(aws.connections.slice(1)).toEqual([{ languageCode: "fr-FR" }]);
});

function result(transcript: string, isPartial: boolean, languageCode: string | null): Dict {
  const res: Dict = { IsPartial: isPartial, Alternatives: [{ Transcript: transcript }] };
  if (languageCode) res.LanguageCode = languageCode;
  return { Transcript: { Results: [res] } };
}

async function transcriptionFrames(
  svc: AWSTranscribeSTTService,
  payloads: Dict[],
): Promise<(InterimTranscriptionFrame | TranscriptionFrame)[]> {
  const aws = new FakeAWS(payloads.map(event));
  const audio = new InputAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
  });

  const [down] = await runTest(svc, {
    framesToSend: [
      audio,
      new WaitUntilFrame({
        condition: () => aws.websockets.length > 0 && !!aws.websockets[0]?.answered,
      }),
    ],
  });

  return down.filter(
    (frame): frame is InterimTranscriptionFrame | TranscriptionFrame =>
      frame instanceof InterimTranscriptionFrame || frame instanceof TranscriptionFrame,
  );
}

test("test_frames_carry_the_identified_language", async () => {
  const svc = service({ languageOptions: [Language.EN, Language.ES] });

  const frames = await transcriptionFrames(svc, [
    result("Hola", true, "es-US"),
    result("Hola.", false, "es-US"),
  ]);

  expect(frames.map((f) => [f.constructor, f.language])).toEqual([
    [InterimTranscriptionFrame, "es-US"],
    [TranscriptionFrame, "es-US"],
  ]);
});

test("test_frames_carry_the_configured_language_without_identification", async () => {
  const svc = service({ language: Language.FR });

  const frames = await transcriptionFrames(svc, [result("Bonjour.", false, null)]);

  expect(frames.map((f) => f.language)).toEqual(["fr-FR"]);
});
