// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/**
 * Polyphase windowed-sinc resampling for 16-bit mono PCM.
 *
 * Stands in for upstream's `pipecat_resampler` C extension (its `Resampler`
 * and `StreamResampler`), which `SincAudioResampler`,
 * `SincStreamAudioResampler` and `LocalSmartTurnAnalyzerV3` use. It follows
 * the same contract:
 *
 * - The filter keeps the lower rate's band flat up to 90% of its Nyquist
 *   frequency and attenuates aliasing and images by about 90 dB (a Kaiser
 *   windowed sinc, cut off halfway through the 90%..100% transition band).
 * - `Resampler.resample()` resamples a whole clip, taken to be silent before
 *   and after it. The output lines up with the input and holds the clip's
 *   length at the output rate, rounded to the nearest sample.
 * - `StreamResampler.process()` returns exactly the audio its input amounts
 *   to at the output rate (carrying the fraction of a sample into the next
 *   call), so equal input chunks come out as equal output chunks. The filter
 *   delays the audio by half its length instead of holding output back;
 *   `flush()` emits that delay. The output does not depend on how the input
 *   is split into chunks.
 *
 * DIVERGENCE: this is pure TypeScript, written from that contract. Lengths
 * and alignment match upstream; the samples are not bit-identical to the C
 * extension's because the filter designs differ.
 */

/** Stopband attenuation, in dB. */
const ATTENUATION_DB = 90;
/** Passband edge, as a fraction of the lower rate's Nyquist frequency. */
const PASSBAND = 0.9;
/** Kaiser window beta for `ATTENUATION_DB`. */
const KAISER_BETA = 0.1102 * (ATTENUATION_DB - 8.7);
/**
 * Half the filter length, in samples at the lower rate (Kaiser's estimate
 * for the attenuation and a transition from `PASSBAND` to Nyquist).
 */
const HALF_LENGTH_LOW = (ATTENUATION_DB - 7.95) / (14.36 * ((1 - PASSBAND) / 2)) / 2;
/** Above this many coefficients the polyphase table is computed per output. */
const MAX_TABLE_SIZE = 1 << 21;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Zeroth-order modified Bessel function of the first kind. */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 200; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

/** Round half to even (numpy's `rint`) and clip to the int16 range. */
function toInt16(v: number): number {
  let r = Math.round(v);
  if (r - v === 0.5 && r % 2 !== 0) r -= 1;
  return r < -32768 ? -32768 : r > 32767 ? 32767 : r;
}

function asSamples(audio: Uint8Array | Int16Array): Int16Array {
  if (audio instanceof Int16Array) return audio;
  const length = audio.length >> 1;
  if (audio.byteOffset % 2 !== 0) {
    return new Int16Array(audio.slice(0, length * 2).buffer);
  }
  return new Int16Array(audio.buffer, audio.byteOffset, length);
}

function toBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** The polyphase filter for one pair of rates. */
class PolyphaseFilter {
  /** Output samples per `down` input samples (the reduced ratio). */
  readonly up: number;
  readonly down: number;
  /** Taps on each side of an output sample, in input samples. */
  readonly halfTaps: number;
  readonly #cutoff: number;
  readonly #halfLength: number;
  readonly #i0Beta: number;
  readonly #table: Float64Array | null;

  constructor(inRate: number, outRate: number) {
    const g = gcd(inRate, outRate);
    this.up = outRate / g;
    this.down = inRate / g;
    const low = Math.min(inRate, outRate);
    // Cutoff in cycles per input sample, halfway through the transition band.
    this.#cutoff = (((1 + PASSBAND) / 2) * 0.5 * low) / inRate;
    this.#halfLength = (HALF_LENGTH_LOW * inRate) / low;
    this.halfTaps = Math.ceil(this.#halfLength);
    this.#i0Beta = besselI0(KAISER_BETA);

    const taps = 2 * this.halfTaps;
    if (this.up * taps <= MAX_TABLE_SIZE) {
      const table = new Float64Array(this.up * taps);
      for (let phase = 0; phase < this.up; phase++) {
        table.set(this.#phaseRow(phase), phase * taps);
      }
      this.#table = table;
    } else {
      this.#table = null;
    }
  }

  #kernel(x: number): number {
    const u = x / this.#halfLength;
    if (u <= -1 || u >= 1) return 0;
    const w = besselI0(KAISER_BETA * Math.sqrt(1 - u * u)) / this.#i0Beta;
    const a = 2 * this.#cutoff * x;
    const sinc = a === 0 ? 1 : Math.sin(Math.PI * a) / (Math.PI * a);
    return 2 * this.#cutoff * sinc * w;
  }

  /**
   * Coefficients for an output at `phase / up` input samples after an input
   * sample `b`, applied to inputs `b - halfTaps + 1 .. b + halfTaps`.
   * Normalized to unity gain at DC.
   */
  #phaseRow(phase: number): Float64Array {
    const taps = 2 * this.halfTaps;
    const row = new Float64Array(taps);
    const frac = phase / this.up;
    let sum = 0;
    for (let t = 0; t < taps; t++) {
      const m = t - this.halfTaps + 1;
      const v = this.#kernel(frac - m);
      row[t] = v;
      sum += v;
    }
    for (let t = 0; t < taps; t++) row[t] = (row[t] as number) / sum;
    return row;
  }

  /**
   * One output sample at input position `base + phase / up`.
   *
   * @param read Input sample at an absolute index (0 outside the signal).
   */
  sample(base: number, phase: number, read: (index: number) => number): number {
    const taps = 2 * this.halfTaps;
    const first = base - this.halfTaps + 1;
    let acc = 0;
    if (this.#table) {
      const offset = phase * taps;
      for (let t = 0; t < taps; t++) {
        acc += read(first + t) * (this.#table[offset + t] as number);
      }
    } else {
      const row = this.#phaseRow(phase);
      for (let t = 0; t < taps; t++) acc += read(first + t) * (row[t] as number);
    }
    return acc;
  }
}

const filters = new Map<string, PolyphaseFilter>();

function filterFor(inRate: number, outRate: number): PolyphaseFilter {
  if (!Number.isInteger(inRate) || !Number.isInteger(outRate) || inRate <= 0 || outRate <= 0) {
    throw new Error(`sample rates must be positive integers, got ${inRate} and ${outRate}`);
  }
  const key = `${inRate}:${outRate}`;
  let filter = filters.get(key);
  if (!filter) {
    filter = new PolyphaseFilter(inRate, outRate);
    filters.set(key, filter);
  }
  return filter;
}

/** One-shot resampler for whole clips (`pipecat_resampler.Resampler`). */
export class Resampler {
  readonly inRate: number;
  readonly outRate: number;
  readonly #filter: PolyphaseFilter;

  constructor(inRate: number, outRate: number) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.#filter = filterFor(inRate, outRate);
  }

  /**
   * Resample a whole clip of 16-bit mono PCM.
   *
   * @param audio The clip, as bytes or samples.
   * @returns The resampled clip as bytes, `round(n * outRate / inRate)` samples long.
   */
  resample(audio: Uint8Array | Int16Array): Uint8Array {
    const input = asSamples(audio);
    const { up, down } = this.#filter;
    const n = input.length;
    const outLength = Math.floor((2 * n * up + down) / (2 * down));
    const out = new Int16Array(outLength);
    const read = (i: number) => (i >= 0 && i < n ? (input[i] as number) : 0);
    for (let j = 0; j < outLength; j++) {
      const position = j * down;
      const base = Math.floor(position / up);
      out[j] = toInt16(this.#filter.sample(base, position - base * up, read));
    }
    return toBytes(out);
  }
}

/** Streaming resampler (`pipecat_resampler.StreamResampler`). */
export class StreamResampler {
  readonly inRate: number;
  readonly outRate: number;
  readonly #filter: PolyphaseFilter;
  /** Input history; `#history[0]` is the input sample at `#historyStart`. */
  #history = new Int16Array(0);
  #historyLength = 0;
  #historyStart = 0;
  /** Input samples received since the stream (re)started. */
  #received = 0;
  /** Output samples emitted since the stream (re)started. */
  #emitted = 0;

  constructor(inRate: number, outRate: number) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.#filter = filterFor(inRate, outRate);
  }

  /**
   * Resample one chunk of 16-bit mono PCM.
   *
   * @param audio The chunk, as bytes or samples.
   * @returns Exactly the output the input received so far amounts to.
   */
  process(audio: Uint8Array | Int16Array): Uint8Array {
    this.#append(asSamples(audio));
    const { up, down } = this.#filter;
    return this.#emitUpTo(Math.floor((this.#received * up) / down));
  }

  /**
   * Emit the audio the filter is delaying and reset for the next stream.
   *
   * @returns The remaining output, empty if nothing was received since the
   *   last flush or reset.
   */
  flush(): Uint8Array {
    if (this.#received === 0) {
      this.reset();
      return new Uint8Array(0);
    }
    const { up, down, halfTaps } = this.#filter;
    const tail = this.#emitUpTo(Math.floor(((this.#received + halfTaps) * up) / down));
    this.reset();
    return tail;
  }

  /** Discard the audio held in the filter and start over. */
  reset(): void {
    this.#history = new Int16Array(0);
    this.#historyLength = 0;
    this.#historyStart = 0;
    this.#received = 0;
    this.#emitted = 0;
  }

  #append(samples: Int16Array): void {
    if (samples.length === 0) return;
    const needed = this.#historyLength + samples.length;
    if (needed > this.#history.length) {
      const grown = new Int16Array(Math.max(needed, 2 * this.#history.length, 1024));
      grown.set(this.#history.subarray(0, this.#historyLength));
      this.#history = grown;
    }
    this.#history.set(samples, this.#historyLength);
    this.#historyLength = needed;
    this.#received += samples.length;
  }

  #emitUpTo(target: number): Uint8Array {
    const { up, down, halfTaps } = this.#filter;
    const count = Math.max(0, target - this.#emitted);
    const out = new Int16Array(count);
    const history = this.#history;
    const start = this.#historyStart;
    const end = start + this.#historyLength;
    const read = (i: number) => (i >= start && i < end ? (history[i - start] as number) : 0);
    for (let k = 0; k < count; k++) {
      const j = this.#emitted + k;
      const position = j * down;
      const floor = Math.floor(position / up);
      // Delayed by `halfTaps` input samples, so no tap reaches past the input.
      out[k] = toInt16(this.#filter.sample(floor - halfTaps, position - floor * up, read));
    }
    this.#emitted += count;

    // Drop the input no later output needs.
    const keepFrom = Math.floor((this.#emitted * down) / up) - 2 * halfTaps + 1;
    const drop = Math.min(Math.max(0, keepFrom - start), this.#historyLength);
    if (drop > 0) {
      this.#history.copyWithin(0, drop, this.#historyLength);
      this.#historyLength -= drop;
      this.#historyStart += drop;
    }
    return toBytes(out);
  }
}
