// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Wire compatibility with upstream: replays what upstream's
 * ExotelFrameSerializer produced for the same inputs
 * (tools/golden/telephony.py).
 *
 * Exotel streams 16-bit PCM at 8 kHz in base64 `media` events. With the
 * pipeline at 8 kHz no resampling happens.
 * Audio that is not resampled is byte-identical. Where it is
 * resampled, upstream runs its native Sinc resampler (pipecat-resampler) and we
 * run the TypeScript port of it (`@pipedog/core/audio/resamplers/sinc_filter`).
 * They agree to within a least-significant bit per sample and a one-sample
 * difference in where the 20 ms chunks fall, so the resampled audio is
 * compared after alignment, by signal-to-noise ratio (70 dB; it measures
 * 83 dB and above).
 */

import { describe, expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  EndFrame,
  type InputAudioRawFrame,
  InputDTMFFrame,
  InterruptionFrame,
  OutputAudioRawFrame,
  OutputTransportMessageFrame,
  OutputTransportMessageUrgentFrame,
} from "@pipedog/core/frames/frames";
import { FrameProcessorSetup } from "@pipedog/core/processors/frame_processor";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { base64ToBytes } from "@pipedog/core/utils/base64";
import { type LogRecord, logger } from "@pipedog/core/utils/logger";
import { ExotelFrameSerializer } from "../src/exotel.ts";
import golden from "./fixtures/golden.json";

type Any = any;

/** The single payload or frame of a serialize()/deserialize() list, or null when it is empty. */
function one<T>(items: T[]): T | null {
  expect(items.length).toBeLessThanOrEqual(1);
  return items[0] ?? null;
}
const ser = async (s: { serialize(f: Any): Promise<Any[]> }, f: Any): Promise<Any> =>
  one(await s.serialize(f));
const deser = async (s: { deserialize(d: Any): Promise<Any[]> }, d: Any): Promise<Any> =>
  one(await s.deserialize(d));

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const int16 = (bytes: Uint8Array) => new Int16Array(bytes.slice().buffer);

/** SNR (dB) of `ours` against `ref` at the lag that maximizes it. */
function alignedSnr(ref: Int16Array, ours: Int16Array, maxLag = 400): number {
  let best = Number.NEGATIVE_INFINITY;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let signal = 0;
    let noise = 0;
    for (let i = 0; i < ref.length; i++) {
      const j = i + lag;
      if (j < 0 || j >= ours.length) continue;
      const r = ref[i] as number;
      const d = r - (ours[j] as number);
      signal += r * r;
      noise += d * d;
    }
    if (signal === 0) continue;
    best = Math.max(best, 10 * Math.log10(signal / Math.max(noise, 1e-9)));
  }
  return best;
}

async function makeSerializer(rate: number): Promise<ExotelFrameSerializer> {
  const serializer = new ExotelFrameSerializer({
    streamSid: "stream123",
    callSid: "call123",
    // Never reset the resampler on a pause: on a busy machine the gaps between calls
    // can pass its 0.2 s, which would restart it mid-stream and fail the SNR check.
    params: new ExotelFrameSerializer.InputParams({ resamplerClearAfterSecs: null }),
  });
  await serializer.setup(
    new FrameProcessorSetup({
      clock: new SystemClock(),
      pipelineWorker: null,
      taskManager: null as unknown as BaseTaskManager,
      audioInSampleRate: rate,
    }),
  );
  return serializer;
}

const payloadOf = (message: string) => base64ToBytes(JSON.parse(message).media.payload);

describe("exotel golden vectors: audio", () => {
  for (const c of golden.audio as Any[]) {
    const name = `pipeline ${c.rate} Hz`;
    const resampled = c.rate !== 8000;

    test(`${name}: deserialize media events`, async () => {
      const serializer = await makeSerializer(c.rate);
      const chunks: Uint8Array[] = [];
      const ours: (string | null)[] = [];
      for (const message of c.inbound as string[]) {
        const frame = (await deser(serializer, message)) as InputAudioRawFrame | null;
        ours.push(frame ? toHex(frame.audio) : null);
        if (frame) {
          expect(frame.sampleRate).toEqual(c.rate);
          expect(frame.numChannels).toEqual(1);
          chunks.push(frame.audio);
        }
      }
      if (!resampled) {
        expect(ours).toEqual(c.deserialized);
        return;
      }
      const ref = int16(
        concat(
          (c.deserialized as (string | null)[]).filter((x) => x).map((x) => fromHex(x as string)),
        ),
      );
      expect(alignedSnr(ref, int16(concat(chunks)))).toBeGreaterThan(70);
    });

    test(`${name}: serialize pipeline audio`, async () => {
      const serializer = await makeSerializer(c.rate);
      const pcm = fromHex(c.pipelinePcm);
      const step = ((c.rate * 20) / 1000) * 2;
      const ours: (string | null)[] = [];
      for (let i = 0; i < pcm.length; i += step) {
        ours.push(
          (await ser(
            serializer,
            new OutputAudioRawFrame({
              audio: pcm.slice(i, i + step),
              sampleRate: c.rate,
              numChannels: 1,
            }),
          )) as string | null,
        );
      }
      for (const m of ours) {
        if (m !== null)
          expect(Object.keys(JSON.parse(m))).toEqual(["event", "stream_sid", "media"]);
      }
      if (!resampled) {
        expect(ours).toEqual(c.serialized);
        return;
      }
      const decode = (messages: (string | null)[]) =>
        int16(concat(messages.filter((m): m is string => m !== null).map(payloadOf)));
      expect(alignedSnr(decode(c.serialized), decode(ours))).toBeGreaterThan(70);
    });
  }
});

describe("exotel golden vectors: events and messages", () => {
  test("deserialize events, with upstream's log lines", async () => {
    const serializer = await makeSerializer(8000);
    const logs: [string, string][] = [];
    const remove = logger.addSink((r: LogRecord) => logs.push([r.level, r.message]));
    try {
      for (const e of golden.events as Any[]) {
        if (e.error) {
          await expect(deser(serializer, e.input)).rejects.toThrow("object has no attribute 'get'");
          continue;
        }
        const frame = await deser(serializer, e.input);
        if (e.frame === null) {
          expect(frame).toBeNull();
        } else {
          expect(frame).toBeInstanceOf(InputDTMFFrame);
          expect((frame as InputDTMFFrame).button).toEqual(e.frame.button);
        }
      }
    } finally {
      remove();
    }
    expect(logs).toEqual(golden.eventLogs as [string, string][]);
  });

  for (const { input, out } of golden.serializeMisc as Any[]) {
    test(`serialize ${input.kind} ${JSON.stringify(input.message ?? "").slice(0, 40)}`, async () => {
      const serializer = await makeSerializer(8000);
      let frame: Any;
      if (input.kind === "interruption") frame = new InterruptionFrame();
      else if (input.kind === "end") frame = new EndFrame();
      else if (input.kind === "message")
        frame = new OutputTransportMessageFrame({ message: input.message });
      else frame = new OutputTransportMessageUrgentFrame({ message: input.message });
      if (out !== null && typeof out === "object") {
        await expect(ser(serializer, frame)).rejects.toThrow("object has no attribute 'get'");
      } else {
        expect(await ser(serializer, frame)).toEqual(out);
      }
    });
  }
});
