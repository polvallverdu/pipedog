// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/g711.py

/**
 * G.711 μ-law and A-law conversion for 16-bit PCM audio.
 *
 * Telephony providers carry audio as G.711, one byte per sample. These
 * functions convert it to and from the 16-bit signed PCM that pipelines
 * carry, at the same sample rate, producing the same bytes as the standard
 * library's `audioop`. Each conversion is a lookup in a table built when the
 * module is imported.
 */

// The largest magnitude in each of G.711's eight segments, for the 14-bit
// magnitudes μ-law encodes and the 13-bit magnitudes A-law encodes.
const ULAW_SEGMENT_ENDS = [0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff];
const ALAW_SEGMENT_ENDS = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];

/** `np.searchsorted(ends, value)` (left side). */
function searchSorted(ends: number[], value: number): number {
  let i = 0;
  while (i < ends.length && (ends[i] as number) < value) i++;
  return i;
}

/** The signed 16-bit sample whose unsigned bit pattern is `index`. */
function sampleAt(index: number): number {
  return (index << 16) >> 16;
}

function ulawToPcmTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const code = ~i & 0xff;
    const segment = (code >> 4) & 0x07;
    const magnitude = ((((code & 0x0f) << 3) + 0x84) << segment) - 0x84;
    table[i] = code & 0x80 ? -magnitude : magnitude;
  }
  return table;
}

function alawToPcmTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const code = i ^ 0x55;
    const segment = (code >> 4) & 0x07;
    let magnitude = ((code & 0x0f) << 4) + (segment === 0 ? 0x08 : 0x108);
    magnitude <<= Math.max(segment - 1, 0);
    table[i] = code & 0x80 ? magnitude : -magnitude;
  }
  return table;
}

function pcmToUlawTable(): Uint8Array {
  const table = new Uint8Array(1 << 16);
  for (let i = 0; i < 1 << 16; i++) {
    const sample = sampleAt(i) >> 2;
    const magnitude = Math.abs(sample) + 0x21;
    const segment = searchSorted(ULAW_SEGMENT_ENDS, magnitude);
    const code = segment > 7 ? 0x7f : (segment << 4) | ((magnitude >> (segment + 1)) & 0x0f);
    table[i] = code ^ (sample < 0 ? 0x7f : 0xff);
  }
  return table;
}

function pcmToAlawTable(): Uint8Array {
  const table = new Uint8Array(1 << 16);
  for (let i = 0; i < 1 << 16; i++) {
    const sample = sampleAt(i) >> 3;
    const magnitude = sample < 0 ? -sample - 1 : sample;
    const segment = searchSorted(ALAW_SEGMENT_ENDS, magnitude);
    const code = (segment << 4) | ((magnitude >> Math.max(segment, 1)) & 0x0f);
    table[i] = code ^ (sample < 0 ? 0x55 : 0xd5);
  }
  return table;
}

const ULAW_TO_PCM = ulawToPcmTable();
const ALAW_TO_PCM = alawToPcmTable();
const PCM_TO_ULAW = pcmToUlawTable();
const PCM_TO_ALAW = pcmToAlawTable();

function decode(encoded: Uint8Array, table: Int16Array): Uint8Array {
  const out = new Int16Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) out[i] = table[encoded[i] as number] as number;
  return new Uint8Array(out.buffer);
}

function encode(pcm: Uint8Array, table: Uint8Array): Uint8Array {
  if (pcm.length % 2 !== 0) {
    // numpy: np.frombuffer(..., dtype=np.uint16) on an odd number of bytes.
    throw new Error("buffer size must be a multiple of element size");
  }
  const out = new Uint8Array(pcm.length / 2);
  for (let i = 0; i < out.length; i++) {
    // Little-endian unsigned 16-bit pattern of each sample.
    out[i] = table[(pcm[2 * i] as number) | ((pcm[2 * i + 1] as number) << 8)] as number;
  }
  return out;
}

/**
 * Convert μ-law audio to 16-bit PCM.
 *
 * @param ulaw μ-law audio, one byte per sample.
 * @returns 16-bit signed PCM audio at the same sample rate.
 */
export function ulawToPcm(ulaw: Uint8Array): Uint8Array {
  return decode(ulaw, ULAW_TO_PCM);
}

/**
 * Convert 16-bit PCM audio to μ-law.
 *
 * @param pcm 16-bit signed PCM audio.
 * @returns μ-law audio at the same sample rate, one byte per sample.
 * @throws Error If `pcm` has an odd number of bytes.
 */
export function pcmToUlaw(pcm: Uint8Array): Uint8Array {
  return encode(pcm, PCM_TO_ULAW);
}

/**
 * Convert A-law audio to 16-bit PCM.
 *
 * @param alaw A-law audio, one byte per sample.
 * @returns 16-bit signed PCM audio at the same sample rate.
 */
export function alawToPcm(alaw: Uint8Array): Uint8Array {
  return decode(alaw, ALAW_TO_PCM);
}

/**
 * Convert 16-bit PCM audio to A-law.
 *
 * @param pcm 16-bit signed PCM audio.
 * @returns A-law audio at the same sample rate, one byte per sample.
 * @throws Error If `pcm` has an odd number of bytes.
 */
export function pcmToAlaw(pcm: Uint8Array): Uint8Array {
  return encode(pcm, PCM_TO_ALAW);
}
