// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/fal/image.py

/**
 * Fal's image generation service implementation.
 *
 * This module provides integration with Fal's image generation API
 * for creating images from text prompts using various AI models.
 *
 * Porting notes:
 * - DIVERGENCE: upstream takes a required `aiohttp_session`. Here the HTTP
 *   calls use `fetch` (the global one by default, or the `fetch` option).
 * - Upstream decodes the downloaded image with Pillow. Here PNGs are decoded
 *   with `fast-png` (pure JS); `decodeImage` can be passed to decode other
 *   formats. Palette PNGs are expanded to RGB/RGBA (Pillow keeps mode "P").
 * - Deprecated APIs are not ported: `FalImageGenService.InputParams` and the
 *   `params` and `model` constructor options.
 */

import { abortable, currentSignal } from "@pipedog/asyncio";
import { ErrorFrame, type Frame, URLImageRawFrame } from "@pipedog/core/frames/frames";
import { ImageGenService, type ImageGenServiceOptions } from "@pipedog/core/services/image_service";
import { ImageGenSettings, type ImageGenSettingsOptions } from "@pipedog/core/services/settings";
import { getEnv } from "@pipedog/core/utils/env";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { assertGiven, NOT_GIVEN, type NotGiven } from "@pipedog/core/utils/types";
import { convertIndexedToRgb, decode as decodePng } from "fast-png";

export interface FalImageGenSettingsOptions extends ImageGenSettingsOptions {
  /** Random seed for reproducible generation. `null` uses a random seed. */
  seed?: number | null | NotGiven;
  /** Number of inference steps for generation. */
  numInferenceSteps?: number | NotGiven;
  /** Number of images to generate. */
  numImages?: number | NotGiven;
  /** Image dimensions as a string preset or dict with width/height. */
  imageSize?: string | Record<string, number> | NotGiven;
  /** Whether to automatically expand/enhance the prompt. */
  expandPrompt?: boolean | NotGiven;
  /** Whether to enable content safety filtering. */
  enableSafetyChecker?: boolean | NotGiven;
  /** Output image format. */
  format?: string | NotGiven;
  /** Details to keep out of the generated image. `null` omits it from the request. */
  negativePrompt?: string | null | NotGiven;
  /**
   * CFG scale, how closely generation follows the prompt. `null` leaves the
   * model's own default in place.
   */
  guidanceScale?: number | null | NotGiven;
}

/**
 * Settings for the Fal image generation service.
 *
 * - `model`: Fal.ai model identifier.
 * - `seed`: random seed for reproducible generation. `null` uses a random seed.
 * - `numInferenceSteps`: number of inference steps for generation.
 * - `numImages`: number of images to generate.
 * - `imageSize`: image dimensions as a string preset or dict with width/height.
 * - `expandPrompt`: whether to automatically expand/enhance the prompt.
 * - `enableSafetyChecker`: whether to enable content safety filtering.
 * - `format`: output image format.
 * - `negativePrompt`: details to keep out of the generated image. `null` omits
 *   it from the request.
 * - `guidanceScale`: CFG scale, how closely generation follows the prompt.
 *   `null` leaves the model's own default in place.
 */
export class FalImageGenSettings extends ImageGenSettings {
  seed: number | null | NotGiven = NOT_GIVEN;
  numInferenceSteps: number | NotGiven = NOT_GIVEN;
  numImages: number | NotGiven = NOT_GIVEN;
  imageSize: string | Record<string, number> | NotGiven = NOT_GIVEN;
  expandPrompt: boolean | NotGiven = NOT_GIVEN;
  enableSafetyChecker: boolean | NotGiven = NOT_GIVEN;
  format: string | NotGiven = NOT_GIVEN;
  negativePrompt: string | null | NotGiven = NOT_GIVEN;
  guidanceScale: number | null | NotGiven = NOT_GIVEN;

  constructor(options: FalImageGenSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }

  /**
   * Build the Fal API arguments dict from settings, excluding null values.
   *
   * @returns The arguments, with the Fal API's snake_case keys.
   */
  toApiArguments(): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    const seed = assertGiven(this.seed);
    if (seed !== null) {
      args.seed = seed;
    }
    args.num_inference_steps = assertGiven(this.numInferenceSteps);
    args.num_images = assertGiven(this.numImages);
    args.image_size = assertGiven(this.imageSize);
    args.expand_prompt = assertGiven(this.expandPrompt);
    args.enable_safety_checker = assertGiven(this.enableSafetyChecker);
    args.format = assertGiven(this.format);
    const negativePrompt = assertGiven(this.negativePrompt);
    if (negativePrompt !== null) {
      args.negative_prompt = negativePrompt;
    }
    const guidanceScale = assertGiven(this.guidanceScale);
    if (guidanceScale !== null) {
      args.guidance_scale = guidanceScale;
    }
    return args;
  }
}

/** A decoded image as raw pixels. */
export interface DecodedImage {
  /** The pixels, interleaved. */
  image: Uint8Array;
  /** Width and height. */
  size: [number, number];
  /** Pixel mode, e.g. "RGB", "RGBA", "L" or "LA". */
  format: string;
}

/** Decodes encoded image bytes into raw pixels (Pillow's `Image.open(...).tobytes()`). */
export type ImageDecoder = (bytes: Uint8Array) => Promise<DecodedImage> | DecodedImage;

/** Python truthiness of a decoded JSON value (`{}`, `[]`, `""`, `0` are falsy). */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

const PNG_MODES: Record<number, string> = { 1: "L", 2: "LA", 3: "RGB", 4: "RGBA" };

/**
 * Decode a PNG to raw 8-bit pixels, keeping its mode (L, LA, RGB or RGBA).
 *
 * @param bytes The PNG bytes.
 * @returns The pixels, the image size and the mode.
 */
export function decodePngRaw(bytes: Uint8Array): DecodedImage {
  const png = decodePng(bytes);
  const { width, height } = png;
  let data: ArrayLike<number> = png.data;
  let channels = png.channels;
  let shift = 0;
  if (png.palette) {
    data = convertIndexedToRgb(png);
    channels = png.palette[0]?.length ?? 3;
  } else if (png.depth === 16) {
    shift = 8;
  } else if (png.depth !== 8) {
    throw new Error(`Unsupported PNG bit depth: ${png.depth}`);
  }
  const mode = PNG_MODES[channels];
  if (mode === undefined) {
    throw new Error(`Unsupported PNG channel count: ${channels}`);
  }
  const out = new Uint8Array(width * height * channels);
  for (let i = 0; i < out.length; i++) {
    out[i] = data[i]! >> shift;
  }
  return { image: out, size: [width, height], format: mode };
}

export interface FalImageGenServiceOptions extends ImageGenServiceOptions {
  /**
   * Optional API key for Fal.ai. If provided, sets the FAL_KEY environment
   * variable.
   */
  key?: string | null;
  /**
   * `fetch` used for the API call and for downloading generated images.
   * Defaults to the global `fetch`.
   *
   * DIVERGENCE: replaces upstream's required `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /**
   * Decodes the generated image into raw pixels. Defaults to `decodePngRaw`.
   *
   * DIVERGENCE: pipedog-only. Upstream decodes with Pillow.
   */
  decodeImage?: ImageDecoder | null;
  /** Runtime-updatable settings. */
  settings?: FalImageGenSettings | null;
}

/**
 * Fal's image generation service.
 *
 * Provides text-to-image generation using Fal.ai's API with configurable
 * parameters for image quality, safety, and format options.
 */
export class FalImageGenService extends ImageGenService {
  static Settings: typeof FalImageGenSettings = FalImageGenSettings;
  declare protected _settings: FalImageGenSettings;

  protected _fetch: typeof fetch;
  protected _decodeImage: ImageDecoder;
  protected _apiKey: string;

  /**
   * Initialize the FalImageGenService.
   *
   * @param options.key Optional API key for Fal.ai. If provided, sets the
   *   FAL_KEY environment variable.
   * @param options.fetch `fetch` used for the API call and the image download.
   * @param options.settings Runtime-updatable settings. Its given fields
   *   override the defaults (model "fal-ai/fast-sdxl").
   *   Other options are passed to the parent ImageGenService.
   */
  constructor(options: FalImageGenServiceOptions = {}) {
    // 1. Initialize default_settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof FalImageGenService).Settings({
      model: "fal-ai/fast-sdxl",
      seed: null,
      numInferenceSteps: 8,
      numImages: 1,
      imageSize: "square_hd",
      expandPrompt: false,
      enableSafetyChecker: true,
      format: "png",
      negativePrompt: null,
      guidanceScale: null,
    });

    // 2. (deprecated direct-arg and params overrides are not ported)

    // 3. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({ ...options, settings: defaultSettings });
    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this._decodeImage = options.decodeImage ?? decodePngRaw;
    this._apiKey = options.key || getEnv("FAL_KEY") || "";
    if (options.key) {
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
        ?.env;
      if (env) {
        env.FAL_KEY = options.key;
      }
    }
  }

  /**
   * Generate an image from a text prompt.
   *
   * @param prompt The text prompt to generate an image from.
   * @yields URLImageRawFrame containing the generated image data and metadata,
   *   or ErrorFrame if image generation fails.
   */
  override async *runImageGen(prompt: string): AsyncGenerator<Frame, void, unknown> {
    logger.debug(`Generating image from prompt: ${prompt}`);

    const headers = {
      Authorization: `Key ${this._apiKey}`,
      "Content-Type": "application/json",
    };
    const payload = { prompt, ...this._settings.toApiArguments() };

    const resp = await abortable(
      this._fetch(`https://fal.run/${assertGiven(this._settings.model)}`, {
        method: "POST",
        headers,
        body: pyJsonDumps(payload),
        signal: currentSignal(),
      }),
    );
    if (resp.status !== 200) {
      const errorText = await abortable(resp.text());
      yield new ErrorFrame({ error: `Fal API error (${resp.status}): ${errorText}` });
      return;
    }
    const response = pyJsonLoads(await abortable(resp.text())) as {
      images: { url: string }[];
    } | null;

    const imageUrl = pyTruthy(response) ? response!.images[0]!.url : null;

    if (!imageUrl) {
      yield new ErrorFrame({ error: "Image generation failed" });
      return;
    }

    logger.debug(`Image generated at: ${imageUrl}`);

    // Load the image from the url
    logger.debug(`Downloading image ${imageUrl} ...`);
    const download = await abortable(this._fetch(imageUrl, { signal: currentSignal() }));
    logger.debug(`Downloaded image ${imageUrl}`);
    const encodedImage = new Uint8Array(await abortable(download.arrayBuffer()));
    const { image, size, format } = await this._decodeImage(encodedImage);

    yield new URLImageRawFrame({ url: imageUrl, image, size, format });
  }
}
