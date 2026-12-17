// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_tts_context_resampling.py

/**
 * Tests for resampling TTS audio to the service's sample rate as it plays.
 *
 * Each audio context has its own resampler, so a context's audio comes out as if
 * its whole clip had been resampled in one go, however the provider spaced its
 * chunks, and an interruption drops whatever the resampler still holds.
 */

import { expect, test } from "bun:test";
import { sleep } from "@pipedog/asyncio";
import { createStreamResampler, pcmToWav } from "../src/audio/utils.ts";
import {
  type Frame,
  InterruptionFrame,
  TTSAudioRawFrame,
  TTSSpeakFrame,
  TTSStoppedFrame,
} from "../src/frames/frames.ts";
import { TTSService } from "../src/services/tts_service.ts";
import { runTest, SleepFrame } from "../src/tests/utils.ts";
import { type LogRecord, logger } from "../src/utils/logger.ts";

const _SERVICE_RATE = 24000;

function _tone(rate: number, samples: number): Uint8Array {
  const data = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    // numpy's astype(np.int16) truncates toward zero.
    data[i] = Math.trunc(Math.sin(2 * Math.PI * 220 * (i / rate)) * 8000);
  }
  return new Uint8Array(data.buffer);
}

function _split(data: Uint8Array, parts: number): Uint8Array[] {
  const size = Math.floor(Math.floor(data.length / parts) / 2) * 2;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += size) {
    chunks.push(data.slice(i, i + size));
  }
  return chunks;
}

function _concat(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/** Resample a whole clip in one go, the audio a context should come out as. */
async function _resampled(clip: Uint8Array, inRate: number): Promise<Uint8Array> {
  const resampler = createStreamResampler({ clearAfterSecs: null });
  const head = await resampler.resample(clip, inRate, _SERVICE_RATE);
  return _concat(head, await resampler.flush());
}

/** HTTP-style TTS service that yields each utterance as the given chunks. */
class MockTTSService extends TTSService {
  _chunks: Array<[Uint8Array, number]>;
  _delayS: number;

  constructor(chunks: Array<[Uint8Array, number]>, delayS = 0) {
    super({ pushTextFrames: false, pushStopFrames: true, sampleRate: _SERVICE_RATE });
    this._chunks = chunks;
    this._delayS = delayS;
  }

  async *runTts(_text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    for (const [audio, rate] of this._chunks) {
      yield new TTSAudioRawFrame({ audio, sampleRate: rate, numChannels: 1, contextId });
      if (this._delayS) {
        await sleep(this._delayS);
      }
    }
  }
}

/** TTS service that streams raw PCM through the iterator helper. */
class IteratorTTSService extends TTSService {
  _chunks: Uint8Array[];
  _inSampleRate: number | null;
  _delayS: number;
  _stripWavHeader: boolean;

  constructor(
    chunks: Uint8Array[],
    options: { inSampleRate: number | null; delayS?: number; stripWavHeader?: boolean },
  ) {
    super({ pushTextFrames: false, pushStopFrames: true, sampleRate: _SERVICE_RATE });
    this._chunks = chunks;
    this._inSampleRate = options.inSampleRate;
    this._delayS = options.delayS ?? 0;
    this._stripWavHeader = options.stripWavHeader ?? false;
  }

  async *_iterate(): AsyncGenerator<Uint8Array, void> {
    for (const chunk of this._chunks) {
      yield chunk;
      if (this._delayS) {
        await sleep(this._delayS);
      }
    }
  }

  async *runTts(_text: string, contextId: string): AsyncGenerator<Frame | null, void> {
    yield* this._streamAudioFramesFromIterator(this._iterate(), {
      inSampleRate: this._inSampleRate,
      stripWavHeader: this._stripWavHeader,
      contextId,
    });
  }
}

async function _run(service: TTSService, ...frames: Frame[]): Promise<Frame[]> {
  const [downFrames] = await runTest(service, {
    framesToSend: [new TTSSpeakFrame({ text: "Hello." }), ...frames],
  });
  return downFrames;
}

function _audio(frames: Frame[]): TTSAudioRawFrame[] {
  return frames.filter((f): f is TTSAudioRawFrame => f instanceof TTSAudioRawFrame);
}

function _joined(frames: TTSAudioRawFrame[]): Uint8Array {
  return _concat(...frames.map((f) => f.audio));
}

test("test_audio_at_another_rate_comes_out_resampled_in_one_go", async () => {
  const clip = _tone(16000, 4000);
  const service = new MockTTSService(_split(clip, 4).map((chunk) => [chunk, 16000]));

  const audio = _audio(await _run(service));

  expect(audio.every((f) => f.sampleRate === _SERVICE_RATE)).toBe(true);
  expect(_joined(audio)).toEqual(await _resampled(clip, 16000));
});

test("test_a_pause_in_the_middle_of_a_reply_leaves_no_gap", async () => {
  const clip = _tone(16000, 4000);
  const service = new IteratorTTSService(_split(clip, 2), { inSampleRate: 16000, delayS: 0.3 });

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(await _resampled(clip, 16000));
});

test("test_the_held_audio_comes_out_before_the_stopped_frame", async () => {
  const service = new MockTTSService([[_tone(16000, 4000), 16000]]);

  const frames = await _run(service);

  const stopped = frames.findIndex((f) => f instanceof TTSStoppedFrame);
  expect(stopped).toBeGreaterThanOrEqual(0);
  let lastAudio = -1;
  frames.forEach((f, i) => {
    if (f instanceof TTSAudioRawFrame) lastAudio = i;
  });
  expect(lastAudio).toBeGreaterThanOrEqual(0);
  expect(lastAudio).toBeLessThan(stopped);
  expect(_audio(frames).length).toBe(2);
});

test("test_an_interruption_drops_the_audio_the_resampler_holds", async () => {
  const clip = _tone(16000, 4000);
  const service = new MockTTSService(
    _split(clip, 4).map((chunk) => [chunk, 16000]),
    0.05,
  );

  const frames = await _run(
    service,
    new SleepFrame({ sleep: 0.07 }),
    new InterruptionFrame(),
    new SleepFrame({ sleep: 0.2 }),
    new TTSSpeakFrame({ text: "Again." }),
  );

  const audio = _audio(frames);
  const lastContext = audio[audio.length - 1]?.contextId;
  expect(audio[0]?.contextId).not.toBe(lastContext);
  const reply = _joined(audio.filter((f) => f.contextId === lastContext));
  expect(reply).toEqual(await _resampled(clip, 16000));
});

test("test_a_rate_change_flushes_the_audio_at_the_previous_rate", async () => {
  const first = _tone(16000, 2000);
  const second = _tone(22050, 2000);
  const service = new MockTTSService([
    [first, 16000],
    [second, 22050],
  ]);

  const audio = _audio(await _run(service));

  const expected = _concat(await _resampled(first, 16000), await _resampled(second, 22050));
  expect(_joined(audio)).toEqual(expected);
});

test("test_audio_at_the_service_rate_passes_through_untouched", async () => {
  const clip = _tone(_SERVICE_RATE, 4000);
  const service = new MockTTSService(_split(clip, 4).map((chunk) => [chunk, _SERVICE_RATE]));

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(clip);
});

test("test_the_iterator_helper_streams_audio_at_the_source_rate", async () => {
  const clip = _tone(22050, 4410);
  const service = new IteratorTTSService(_split(clip, 3), { inSampleRate: 22050 });

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(await _resampled(clip, 22050));
});

test("test_the_iterator_helper_takes_the_rate_from_a_wav_header", async () => {
  const clip = _tone(16000, 1600);
  const wav = pcmToWav(clip, 16000, 1);
  const service = new IteratorTTSService([wav], { inSampleRate: null, stripWavHeader: true });

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(await _resampled(clip, 16000));
});

test("test_chunks_cut_mid_sample_play_whole_at_another_rate", async () => {
  const clip = _tone(16000, 4000);
  const chunks = [
    clip.slice(0, 1001),
    clip.slice(1001, 4000),
    clip.slice(4000, 6999),
    clip.slice(6999),
  ];
  const service = new MockTTSService(chunks.map((chunk) => [chunk, 16000]));

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(await _resampled(clip, 16000));
});

test("test_audio_back_at_the_service_rate_follows_the_held_audio", async () => {
  const first = _tone(16000, 2000);
  const second = _tone(_SERVICE_RATE, 3000);
  const service = new MockTTSService([
    [first, 16000],
    [second, _SERVICE_RATE],
  ]);

  const audio = _audio(await _run(service));

  expect(_joined(audio)).toEqual(_concat(await _resampled(first, 16000), second));
});

test("test_each_context_logs_its_resampling_once", async () => {
  const service = new MockTTSService([
    [_tone(16000, 2000), 16000],
    [_tone(16000, 2000), 16000],
    [_tone(_SERVICE_RATE, 2000), _SERVICE_RATE],
  ]);
  const lines: string[] = [];
  const removeSink = logger.addSink((record: LogRecord) => {
    lines.push(record.message);
  });
  try {
    await _run(service, new TTSSpeakFrame({ text: "Again." }));
  } finally {
    removeSink();
  }

  const output = lines.join("\n");
  const count = (needle: string) => output.split(needle).length - 1;
  expect(output).toContain(`TTS sample rate ${_SERVICE_RATE} Hz (from service)`);
  expect(count(`resampling TTS audio from 16000 Hz to ${_SERVICE_RATE} Hz`)).toBe(2);
  expect(output).not.toContain(`resampling TTS audio from ${_SERVICE_RATE} Hz`);
});
