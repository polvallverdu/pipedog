// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_base_classifier.py

import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import {
  BaseClassifier,
  ClassifierAudio,
  ClassifierError,
  ClassifierFile,
  ClassifierImage,
  type ClassifierInput,
  type ClassifierQuestion,
  type ClassifierResult,
  type ClassifierValue,
  YesNoQuestion,
  YesNoResult,
} from "../src/classifiers/base_classifier.ts";
import type { FileRawFrame, ImageRawFrame } from "../src/frames/frames.ts";
import type { LLMTokenUsage } from "../src/metrics/metrics.ts";
import { bytesToBase64 } from "../src/utils/base64.ts";
import { jpegInfo } from "./jpeg_info.ts";

const QUESTION = { answer: new YesNoQuestion({ instructions: "is this red?" }) };
const PDF = new ClassifierFile({
  contentType: "application/pdf",
  data: new TextEncoder().encode("%PDF-1.4"),
});

/** A classifier that takes no inputs. */
class _TextClassifier extends BaseClassifier {
  calls = 0;

  protected async _ask(
    _state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    _inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.calls += 1;
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability: 0.5 });
    }
    return [results, null];
  }
}

/** A classifier that sees images and records what it was given. */
class _ImageClassifier extends BaseClassifier {
  images: (readonly ClassifierInput[])[] = [];

  override get supportsImages(): boolean {
    return true;
  }

  protected async _ask(
    _state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.images.push(inputs);
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability: 0.9 });
    }
    return [results, null];
  }
}

/** A classifier that sees images, hears clips and reads PDFs, and records its inputs. */
class _AnyInputClassifier extends BaseClassifier {
  inputs: (readonly ClassifierInput[])[] = [];

  override get supportsImages(): boolean {
    return true;
  }

  override get supportsAudio(): boolean {
    return true;
  }

  override get fileTypes(): ReadonlySet<string> {
    return new Set(["application/pdf"]);
  }

  protected async _ask(
    _state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.inputs.push(inputs);
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability: 0.6 });
    }
    return [results, null];
  }
}

/** A classifier that hears clips of 1 to 3 seconds and records what it was given. */
class _AudioClassifier extends BaseClassifier {
  #sampleRate: number | null;
  clips: (ClassifierAudio | null)[] = [];
  states: ClassifierValue[] = [];

  constructor(options: { sampleRate?: number | null } = {}) {
    super();
    this.#sampleRate = options.sampleRate ?? null;
  }

  override get supportsAudio(): boolean {
    return true;
  }

  override get minAudioSecs(): number {
    return 1.0;
  }

  override get maxAudioSecs(): number | null {
    return 3.0;
  }

  override get audioSampleRate(): number | null {
    return this.#sampleRate;
  }

  protected async _ask(
    state: ClassifierValue,
    questions: Readonly<Record<string, ClassifierQuestion>>,
    inputs: readonly ClassifierInput[] = [],
  ): Promise<[Record<string, ClassifierResult>, LLMTokenUsage | null]> {
    this.clips.push((inputs[0] as ClassifierAudio | undefined) ?? null);
    this.states.push(state);
    const results: Record<string, ClassifierResult> = {};
    for (const name of Object.keys(questions)) {
      results[name] = new YesNoResult({ probability: 0.7 });
    }
    return [results, null];
  }
}

// PORTING NOTE: upstream builds its fixture images with Pillow. There is no
// image library here, so PNGs are encoded by hand below and the other formats
// are small pre-encoded images.

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An RGB PNG of one solid color. */
function png(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const stride = 1 + width * 3;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw.set(rgb, y * stride + 1 + x * 3);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// An 8x8 red JPEG.
const RED_JPEG = fromBase64(
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgACAAIAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z",
);
// A 1x1 lossless WebP.
const WEBP = fromBase64("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");
// A 1x1 GIF.
const GIF = fromBase64("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==");

function _jpeg(): ClassifierImage {
  return new ClassifierImage({ data: RED_JPEG, contentType: "image/jpeg" });
}

function _clip(secs: number, sampleRate = 16000): ClassifierAudio {
  return new ClassifierAudio({
    audio: new Uint8Array(Math.trunc(secs * sampleRate) * 2),
    sampleRate,
  });
}

function imageFrame(image: Uint8Array, size: [number, number], format: string): ImageRawFrame {
  return { image, size, format };
}

describe("TestImages", () => {
  test("test_a_classifier_that_cannot_see_images_refuses_them", async () => {
    const classifier = new _TextClassifier();

    expect(classifier.supportsImages).toBe(false);
    const promise = classifier.yesNo("a frame", QUESTION, { inputs: [_jpeg()] });
    await expect(promise).rejects.toBeInstanceOf(ClassifierError);
    await expect(promise).rejects.toThrow(/cannot see images/);
    expect(classifier.calls).toBe(0);
  });

  test("test_a_classifier_that_cannot_see_images_still_answers_text", async () => {
    const classifier = new _TextClassifier();

    const results = await classifier.yesNo("hello", QUESTION);

    expect(results.answer?.probability).toBe(0.5);
  });

  test("test_images_reach_a_classifier_that_sees_them", async () => {
    const classifier = new _ImageClassifier();
    const image = _jpeg();

    await classifier.yesNo("a frame", QUESTION, { inputs: [image] });
    await classifier.ask("a frame", QUESTION, { inputs: [image, image] });
    await classifier.yesNo("no frame", QUESTION);

    expect(classifier.images).toEqual([[image], [image, image], []]);
  });

  // Deprecated upstream (`images` since 1.16.0); deprecated APIs are not ported.
  test.skip("test_images_given_the_deprecated_way_still_reach_it_with_a_warning", () => {});

  test("test_the_image_bytes_stay_out_of_the_repr", () => {
    expect(String(_jpeg())).not.toContain("data");
  });
});

describe("TestFiles", () => {
  test("test_a_classifier_that_takes_no_files_refuses_them", async () => {
    const classifier = new _TextClassifier();

    expect(classifier.fileTypes).toEqual(new Set());
    const promise = classifier.yesNo("an invoice", QUESTION, { inputs: [PDF] });
    await expect(promise).rejects.toBeInstanceOf(ClassifierError);
    await expect(promise).rejects.toThrow(/doesn't take application\/pdf files/);
    expect(classifier.calls).toBe(0);
  });

  test("test_a_file_of_a_type_the_classifier_doesnt_take_is_refused", async () => {
    const classifier = new _AnyInputClassifier();
    const video = new ClassifierFile({
      contentType: "video/mp4",
      url: "https://example.com/clip.mp4",
    });

    const promise = classifier.yesNo("a clip", QUESTION, { inputs: [video] });
    await expect(promise).rejects.toBeInstanceOf(ClassifierError);
    await expect(promise).rejects.toThrow(/doesn't take video\/mp4 files/);
    expect(classifier.inputs).toEqual([]);
  });

  test("test_a_file_of_a_type_the_classifier_takes_reaches_it", async () => {
    const classifier = new _AnyInputClassifier();

    await classifier.yesNo("an invoice", QUESTION, { inputs: [PDF] });

    expect(classifier.inputs).toEqual([[PDF]]);
  });

  test("test_a_file_has_data_or_a_url_but_not_both", () => {
    expect(() => new ClassifierFile({ contentType: "application/pdf" })).toThrow();
    expect(
      () =>
        new ClassifierFile({
          contentType: "application/pdf",
          data: new TextEncoder().encode("x"),
          url: "https://example.com",
        }),
    ).toThrow();
  });

  test("test_a_file_from_a_frame_of_bytes_decodes_its_data_url", () => {
    const frame: FileRawFrame = {
      file: `data:application/pdf;base64,${bytesToBase64(new TextEncoder().encode("%PDF-1.4"))}`,
      type: "bytes",
      filename: "invoice.pdf",
      format: "application/pdf",
    };

    const file = ClassifierFile.fromFrame(frame);

    expect([file.contentType, file.data, file.url]).toEqual([
      "application/pdf",
      new TextEncoder().encode("%PDF-1.4"),
      null,
    ]);
  });

  test("test_a_file_from_a_frame_of_a_url_keeps_the_url", () => {
    const frame: FileRawFrame = {
      file: "https://example.com/invoice.pdf",
      type: "url",
      filename: null,
      format: "application/pdf",
    };

    const file = ClassifierFile.fromFrame(frame);

    expect([file.url, file.data]).toEqual(["https://example.com/invoice.pdf", null]);
  });

  test("test_the_file_bytes_stay_out_of_the_repr", () => {
    expect(String(PDF)).not.toContain("PDF-1.4");
  });
});

describe("TestInputs", () => {
  test("test_inputs_of_every_kind_reach_the_classifier_in_order", async () => {
    const classifier = new _AnyInputClassifier();
    const [image, clip] = [_jpeg(), _clip(1)];

    await classifier.ask("a ticket", QUESTION, { inputs: [clip, PDF, image] });

    expect(classifier.inputs).toEqual([[clip, PDF, image]]);
  });

  test("test_a_classifier_with_no_inputs_gets_an_empty_list", async () => {
    const classifier = new _AnyInputClassifier();

    await classifier.ask("a ticket", QUESTION);

    expect(classifier.inputs).toEqual([[]]);
  });
});

describe("TestAudio", () => {
  test("test_a_classifier_that_cannot_hear_refuses_a_clip", async () => {
    const classifier = new _TextClassifier();

    expect(classifier.supportsAudio).toBe(false);
    const promise = classifier.yesNo("a caller", QUESTION, { inputs: [_clip(2)] });
    await expect(promise).rejects.toBeInstanceOf(ClassifierError);
    await expect(promise).rejects.toThrow(/cannot hear audio/);
    expect(classifier.calls).toBe(0);
  });

  test("test_a_clip_reaches_a_classifier_that_hears_with_its_state", async () => {
    const classifier = new _AudioClassifier();
    const clip = _clip(2);

    const results = await classifier.yesNo("a caller", QUESTION, { inputs: [clip] });

    expect(results).toEqual({ answer: new YesNoResult({ probability: 0.7 }) });
    expect(classifier.clips).toEqual([clip]);
    expect(classifier.states).toEqual(["a caller"]);
  });

  test("test_a_classifier_that_hears_still_answers_without_a_clip", async () => {
    const classifier = new _AudioClassifier();

    await classifier.ask("a caller", QUESTION);

    expect(classifier.clips).toEqual([null]);
  });

  for (const secs of [0.5, 3.5]) {
    test(`test_a_clip_of_a_length_the_classifier_doesnt_accept_is_refused[${secs}]`, async () => {
      const classifier = new _AudioClassifier();

      const promise = classifier.ask("a caller", QUESTION, { inputs: [_clip(secs)] });
      await expect(promise).rejects.toBeInstanceOf(ClassifierError);
      await expect(promise).rejects.toThrow(/of audio/);
      expect(classifier.clips).toEqual([]);
    });
  }

  test("test_a_clip_is_resampled_to_the_classifiers_sample_rate", async () => {
    const classifier = new _AudioClassifier({ sampleRate: 16000 });

    await classifier.ask("a caller", QUESTION, { inputs: [_clip(2, 8000)] });

    const [clip] = classifier.clips;
    expect(classifier.clips).toHaveLength(1);
    expect(clip?.sampleRate).toBe(16000);
    expect(Math.abs((clip?.durationSecs ?? Number.NaN) - 2)).toBeLessThanOrEqual(0.05);
  });

  test("test_a_clip_keeps_its_own_rate_when_the_classifier_takes_any", async () => {
    const classifier = new _AudioClassifier();
    const clip = _clip(2, 8000);

    await classifier.ask("a caller", QUESTION, { inputs: [clip] });

    expect(classifier.clips).toEqual([clip]);
  });

  test("test_a_classifier_answers_best_with_its_shortest_clip_by_default", () => {
    expect(new _AudioClassifier().preferredAudioSecs).toBe(1.0);
  });

  test("test_a_clip_knows_how_long_it_is", () => {
    expect(_clip(2.5).durationSecs).toBe(2.5);
  });

  test("test_the_audio_bytes_stay_out_of_the_repr", () => {
    expect(String(_clip(1))).not.toContain("audio=");
  });
});

describe("TestImageType", () => {
  const cases: [string, Uint8Array, string][] = [
    ["PNG", png(4, 4, [255, 0, 0]), "image/png"],
    ["JPEG", RED_JPEG, "image/jpeg"],
    ["WEBP", WEBP, "image/webp"],
  ];
  for (const [pillowFormat, data, contentType] of cases) {
    test(`test_the_type_is_read_from_the_bytes[${pillowFormat}-${contentType}]`, () => {
      expect(new ClassifierImage({ data }).contentType).toBe(contentType);
    });
  }

  test("test_a_given_type_is_kept", () => {
    expect(
      new ClassifierImage({
        data: new TextEncoder().encode("png bytes"),
        contentType: "image/png",
      }).contentType,
    ).toBe("image/png");
  });

  test("test_another_image_type_is_an_error", () => {
    expect(() => new ClassifierImage({ data: GIF })).toThrow("PNG, JPEG or WebP, got image/gif");
  });

  test("test_bytes_that_are_not_an_image_are_an_error", () => {
    expect(() => new ClassifierImage({ data: new TextEncoder().encode("not an image") })).toThrow(
      "not an image",
    );
  });
});

describe("TestImageFromFrame", () => {
  test("test_raw_pixels_are_encoded_as_a_jpeg", async () => {
    // Image.new("RGB", (16, 9), "red").tobytes()
    const pixels = new Uint8Array(16 * 9 * 3);
    for (let i = 0; i < pixels.length; i += 3) pixels[i] = 255;
    const frame = imageFrame(pixels, [16, 9], "RGB");

    const image = await ClassifierImage.fromFrame(frame);

    expect(image.contentType).toEqual("image/jpeg");
    const decoded = jpegInfo(image.data);
    expect([decoded.format, decoded.size]).toEqual(["JPEG", [16, 9]]);
  });

  test("test_pixels_with_alpha_are_encoded_without_it", async () => {
    // Image.new("RGBA", (4, 4), (255, 0, 0, 128)).tobytes()
    const pixels = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([255, 0, 0, 128], i);
    const frame = imageFrame(pixels, [4, 4], "RGBA");

    const image = await ClassifierImage.fromFrame(frame);

    expect(jpegInfo(image.data).mode).toEqual("RGB");
  });

  test("test_an_encoded_frame_keeps_its_bytes", async () => {
    const encoded = png(4, 4, [0, 0, 255]);
    const frame = imageFrame(encoded, [4, 4], "image/png");

    const image = await ClassifierImage.fromFrame(frame);

    expect([image.contentType, image.data]).toEqual(["image/png", encoded]);
  });

  test("test_an_encoded_frame_of_another_type_is_an_error", async () => {
    const frame = imageFrame(new TextEncoder().encode("gif bytes"), [4, 4], "image/gif");

    await expect(ClassifierImage.fromFrame(frame)).rejects.toThrow();
  });
});
