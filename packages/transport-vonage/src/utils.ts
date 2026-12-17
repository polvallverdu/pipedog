// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/vonage/utils.py

/** Vonage Video Connector utils. */

import type { BaseAudioResampler } from "@pipedog/core/audio/resamplers/base_audio_resampler";

/**
 * Audio properties for normalization.
 *
 * - `sampleRate`: The sample rate of the audio.
 * - `isStereo`: Whether the audio is stereo (true) or mono (false).
 */
export class AudioProps {
  sampleRate: number;
  isStereo: boolean;

  constructor(options: { sampleRate: number; isStereo: boolean }) {
    this.sampleRate = options.sampleRate;
    this.isStereo = options.isStereo;
  }

  /** Dataclass equality. */
  equals(other: AudioProps): boolean {
    return this.sampleRate === other.sampleRate && this.isStereo === other.isStereo;
  }
}

/** Enum for image formats. */
export const ImageFormat = {
  PLANAR_YUV420: "PLANAR_YUV420",
  PACKED_YUV444: "PACKED_YUV444",
  RGB: "RGB",
  RGBA: "RGBA",
  BGR: "BGR",
  BGRA: "BGRA",
} as const;
export type ImageFormat = (typeof ImageFormat)[keyof typeof ImageFormat];

/**
 * Check the audio sample width based on buffer size, number of frames and channels.
 *
 * A typed array other than `Uint8Array` plays the part of a Python
 * `memoryview` and reports its item size; raw bytes are divided up.
 */
export function checkAudioData(
  buffer: Uint8Array | Int16Array,
  numberOfFrames: number,
  numberOfChannels: number,
): void {
  if (numberOfChannels !== 1 && numberOfChannels !== 2) {
    throw new Error(`We only accept mono or stereo audio, got ${numberOfChannels}`);
  }

  let bytesPerSample: number;
  if (!(buffer instanceof Uint8Array)) {
    bytesPerSample = buffer.BYTES_PER_ELEMENT;
  } else {
    const divisor = numberOfFrames * numberOfChannels;
    if (divisor === 0) {
      throw new Error("integer division or modulo by zero");
    }
    bytesPerSample = Math.floor(buffer.length / divisor);
  }

  if (bytesPerSample !== 2) {
    throw new Error(`We only accept 16 bit PCM audio, got ${bytesPerSample * 8} bit`);
  }
}

/** Normalize audio channels to the target properties. */
export function processAudioChannels(
  audio: Int16Array,
  current: AudioProps,
  target: AudioProps,
): Int16Array {
  if (current.isStereo !== target.isStereo) {
    if (target.isStereo) {
      // np.repeat(audio, 2): every sample twice in a row.
      const out = new Int16Array(audio.length * 2);
      for (let i = 0; i < audio.length; i++) {
        out[2 * i] = audio[i] as number;
        out[2 * i + 1] = audio[i] as number;
      }
      audio = out;
    } else {
      // audio.reshape(-1, 2).mean(axis=1).astype(np.int16)
      if (audio.length % 2 !== 0) {
        throw new Error(`cannot reshape array of size ${audio.length} into shape (2)`);
      }
      const out = new Int16Array(audio.length / 2);
      for (let i = 0; i < out.length; i++) {
        out[i] = Math.trunc(((audio[2 * i] as number) + (audio[2 * i + 1] as number)) / 2);
      }
      audio = out;
    }
  }

  return audio;
}

/** Copy the bytes of a resampler's output into an aligned Int16Array (np.frombuffer). */
function bytesToInt16(bytes: Uint8Array): Int16Array {
  const copy = bytes.slice(0, bytes.length - (bytes.length % 2));
  return new Int16Array(copy.buffer, copy.byteOffset, copy.length / 2);
}

/** Normalize audio to the target properties. */
export async function processAudio(
  resampler: BaseAudioResampler,
  audio: Int16Array,
  current: AudioProps,
  target: AudioProps,
): Promise<Int16Array> {
  let resAudio = audio;
  if (current.sampleRate !== target.sampleRate) {
    // first normalize channels to mono if needed, then resample, then normalize channels to target
    resAudio = processAudioChannels(
      resAudio,
      current,
      new AudioProps({ sampleRate: current.sampleRate, isStereo: false }),
    );
    current = new AudioProps({ sampleRate: current.sampleRate, isStereo: false });
    const resAudioBytes = await resampler.resample(
      new Uint8Array(resAudio.buffer, resAudio.byteOffset, resAudio.byteLength),
      current.sampleRate,
      target.sampleRate,
    );
    resAudio = bytesToInt16(resAudioBytes);
  }

  resAudio = processAudioChannels(resAudio, current, target);

  return resAudio;
}

/** numpy's reshape error, for an image that does not match its size. */
function shapeError(length: number, shape: string): Error {
  return new Error(`cannot reshape array of size ${length} into shape ${shape}`);
}

/** Convert image colorspace from one format to another. */
export function imageColorspaceConversion(
  image: Uint8Array,
  size: [number, number],
  fromFormat: ImageFormat,
  toFormat: ImageFormat,
): Uint8Array | null {
  if (fromFormat === toFormat) {
    return image;
  }

  const [width, height] = size;

  if (
    (fromFormat === ImageFormat.RGB && toFormat === ImageFormat.BGR) ||
    (fromFormat === ImageFormat.BGR && toFormat === ImageFormat.RGB)
  ) {
    if (image.length !== width * height * 3) {
      throw shapeError(image.length, `(${height},${width},3)`);
    }
    const out = new Uint8Array(image.length);
    for (let i = 0; i < image.length; i += 3) {
      out[i] = image[i + 2] as number;
      out[i + 1] = image[i + 1] as number;
      out[i + 2] = image[i] as number;
    }
    return out;
  }

  if (
    (fromFormat === ImageFormat.RGBA && toFormat === ImageFormat.BGRA) ||
    (fromFormat === ImageFormat.BGRA && toFormat === ImageFormat.RGBA)
  ) {
    if (image.length !== width * height * 4) {
      throw shapeError(image.length, `(${height},${width},4)`);
    }
    const out = new Uint8Array(image.length);
    for (let i = 0; i < image.length; i += 4) {
      out[i] = image[i + 2] as number;
      out[i + 1] = image[i + 1] as number;
      out[i + 2] = image[i] as number;
      out[i + 3] = image[i + 3] as number;
    }
    return out;
  }

  if (fromFormat === ImageFormat.PLANAR_YUV420 && toFormat === ImageFormat.PACKED_YUV444) {
    // YUV420 (I420) has Y plane of size width*height, U and V planes of size (width/2)*(height/2)
    // Packed YUV444 interleaves Y, U, V values for each pixel (YUVYUVYUV...)
    const halfWidth = Math.floor(width / 2);
    const halfHeight = Math.floor(height / 2);
    const ySize = width * height;
    const uvSize = halfWidth * halfHeight;
    if (image.length < ySize + 2 * uvSize) {
      throw shapeError(image.length, `(${halfHeight},${halfWidth})`);
    }
    if (halfWidth * 2 !== width || halfHeight * 2 !== height) {
      throw new Error(
        "all the input array dimensions except for the concatenation axis must match exactly",
      );
    }

    // Upsample U and V planes by repeating each pixel in 2x2 blocks, and
    // interleave Y, U, V values for packed format (YUVYUVYUV...)
    const out = new Uint8Array(ySize * 3);
    for (let y = 0; y < height; y++) {
      const uvRow = (y >> 1) * halfWidth;
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 3;
        const uvIndex = uvRow + (x >> 1);
        out[o] = image[y * width + x] as number;
        out[o + 1] = image[ySize + uvIndex] as number;
        out[o + 2] = image[ySize + uvSize + uvIndex] as number;
      }
    }
    return out;
  }

  if (fromFormat === ImageFormat.PACKED_YUV444 && toFormat === ImageFormat.PLANAR_YUV420) {
    // Packed YUV444 has Y, U, V interleaved (YUVYUVYUV...)
    // YUV420 (I420) has Y plane of size width*height, U and V planes of size (width/2)*(height/2)
    if (image.length !== width * height * 3) {
      throw shapeError(image.length, `(${height},${width},3)`);
    }
    const halfWidth = Math.floor(width / 2);
    const halfHeight = Math.floor(height / 2);
    if (halfWidth * 2 !== width || halfHeight * 2 !== height) {
      throw new Error(`cannot reshape array into shape (${halfHeight},${halfWidth})`);
    }

    // Downsample U and V planes by taking every other pixel, then concatenate Y, U, V planes
    const ySize = width * height;
    const uvSize = halfWidth * halfHeight;
    const out = new Uint8Array(ySize + 2 * uvSize);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[y * width + x] = image[(y * width + x) * 3] as number;
      }
    }
    for (let y = 0; y < halfHeight; y++) {
      for (let x = 0; x < halfWidth; x++) {
        const src = (2 * y * width + 2 * x) * 3;
        out[ySize + y * halfWidth + x] = image[src + 1] as number;
        out[ySize + uvSize + y * halfWidth + x] = image[src + 2] as number;
      }
    }
    return out;
  }

  return null;
}
