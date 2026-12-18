// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_aws_stt_diarization.py

/** Tests for AWS Transcribe speaker diarization. */

import { afterEach, expect, spyOn, test } from "bun:test";
import { Queue } from "@pipedog/asyncio";
import {
  STTUpdateSettingsFrame,
  TranscriptionFrame,
  TranscriptionSpeaker,
  UserAudioRawFrame,
} from "@pipedog/core/frames/frames";
import { State } from "@pipedog/core/services/websocket_service";
import { runTest, WaitUntilFrame } from "@pipedog/core/tests/utils";
import { encodeEventStreamMessage } from "../src/event_stream.ts";
import { AWSTranscribeSTTService } from "../src/stt.ts";

type Any = any;
type Dict = Record<string, unknown>;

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

/** Connect the service to fake connections, returning the ones opened. */
function fakeAws(replies: Uint8Array[] = []): FakeWebsocket[] {
  const connections: FakeWebsocket[] = [];

  spies.push(
    spyOn(AWSTranscribeSTTService.prototype as Any, "_websocketConnect").mockImplementation(
      async () => {
        connections.push(new FakeWebsocket(replies));
        return connections[connections.length - 1];
      },
    ),
  );
  return connections;
}

function service(settings: Dict = {}): AWSTranscribeSTTService {
  return new AWSTranscribeSTTService({
    apiKey: "secret",
    awsAccessKeyId: "key-id",
    region: "us-east-1",
    settings: new AWSTranscribeSTTService.Settings(settings),
  });
}

function finalResult(transcript: string, items: Dict[]): Dict {
  return {
    Transcript: {
      Results: [
        {
          IsPartial: false,
          Alternatives: [{ Transcript: transcript, Items: items }],
        },
      ],
    },
  };
}

function word(content: string, speaker: string): Dict {
  return { Type: "pronunciation", Content: content, Speaker: speaker };
}

function punctuation(content: string): Dict {
  return { Type: "punctuation", Content: content };
}

async function finalFrames(
  svc: AWSTranscribeSTTService,
  payload: Dict,
): Promise<TranscriptionFrame[]> {
  const connections = fakeAws([event(payload)]);
  const audio = new UserAudioRawFrame({
    audio: new Uint8Array(320),
    sampleRate: 16000,
    numChannels: 1,
    userId: "session-user",
  });

  const [down] = await runTest(svc, {
    framesToSend: [
      audio,
      new WaitUntilFrame({ condition: () => connections.length > 0 && connections[0]?.answered }),
    ],
  });

  return down.filter((frame): frame is TranscriptionFrame => frame instanceof TranscriptionFrame);
}

test("test_diarized_final_result_emits_one_frame_per_speaker_run", async () => {
  const svc = service({ showSpeakerLabel: true, speakerFormat: "{speaker}: {text}" });
  const payload = finalResult("Hi there. Hello.", [
    word("Hi", "0"),
    word("there", "0"),
    punctuation("."),
    word("Hello", "1"),
    punctuation("."),
  ]);

  const frames = await finalFrames(svc, payload);

  expect(frames.map((f) => [f.speaker, f.text])).toEqual([
    [new TranscriptionSpeaker({ label: "0", number: 1 }), "0: Hi there."],
    [new TranscriptionSpeaker({ label: "1", number: 2 }), "1: Hello."],
  ]);
  expect(frames.every((f) => f.userId === "session-user")).toBe(true);
});

test("test_final_result_is_not_split_without_speaker_labels", async () => {
  const svc = service();
  const payload = finalResult("Hi. Hello.", [word("Hi", "0"), word("Hello", "1")]);

  const frames = await finalFrames(svc, payload);

  expect(frames.map((f) => [f.speaker ?? null, f.text])).toEqual([[null, "Hi. Hello."]]);
});

test("test_speaker_format_update_does_not_reconnect", async () => {
  const connections = fakeAws();
  const svc = service();

  await runTest(svc, {
    framesToSend: [
      new STTUpdateSettingsFrame({
        delta: new AWSTranscribeSTTService.Settings({ speakerFormat: "{speaker}: {text}" }),
      }),
    ],
  });

  expect(svc.settings.speakerFormat).toEqual("{speaker}: {text}");
  expect(connections.length).toEqual(1);
});
