// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/moondream/vision.py

/**
 * Moondream vision service implementation.
 *
 * This module provides integration with the Moondream vision-language model
 * for image analysis and description generation.
 *
 * Porting notes: upstream runs the model in-process with PyTorch and
 * Hugging Face `transformers`, which have no edge-compatible JS equivalent.
 * `detectDevice` and `loadModel` are therefore stubs that throw "not ported
 * yet"; pass `modelLoader` to `MoondreamService` to supply a model (anything
 * with `encodeImage` and `query`).
 */

import {
  ErrorFrame,
  type Frame,
  type UserImageRawFrame,
  VisionFullResponseEndFrame,
  VisionFullResponseStartFrame,
  VisionTextFrame,
} from "@pipedog/core/frames/frames";
import { VisionSettings, type VisionSettingsOptions } from "@pipedog/core/services/settings";
import { VisionService, type VisionServiceOptions } from "@pipedog/core/services/vision_service";
import { logger } from "@pipedog/core/utils/logger";
import { assertGiven } from "@pipedog/core/utils/types";

/** A compute device, as `torch.device` is upstream. */
export type Device = "xpu" | "cuda" | "mps" | "cpu";

/** A weight data type, as `torch.dtype` is upstream. */
export type DType = "float32" | "float16";

/** A raw decoded image handed to the model (upstream: a PIL `Image`). */
export interface MoondreamImage {
  /** Raw pixel bytes. */
  data: Uint8Array;
  /** Image size as (width, height). */
  size: [number, number];
  /** Pixel format (e.g. "RGB"). */
  format: string;
}

/** The part of the remote Moondream model class that the service uses. */
export interface MoondreamModel {
  /** Encode an image into embeddings. */
  encodeImage(image: MoondreamImage): unknown | Promise<unknown>;
  /** Answer a query about the encoded image. */
  query(
    imageEmbeds: unknown,
    text: string | null,
  ): { answer: string } | Promise<{ answer: string }>;
}

/**
 * Detect the appropriate device to run on.
 *
 * Detects available hardware acceleration and selects the best device
 * and data type for optimal performance.
 *
 * @returns A tuple containing (device, dtype), where dtype is the recommended
 *   data type for that device.
 */
export function detectDevice(): [Device, DType] {
  // PORTING STUB: needs PyTorch (xpu / cuda / mps availability checks).
  throw new Error("not ported yet: Moondream device detection requires PyTorch");
}

/**
 * Load a Moondream model from the Hugging Face Hub.
 *
 * Upstream subclasses the remote model class to call `post_init()` from the
 * constructor and recompute non-persistent buffers (attention mask, rotary
 * embeddings) in `_init_weights()`, then loads it in evaluation mode.
 *
 * @param modelPath Hugging Face model identifier or local path.
 * @param revision Specific model revision to use.
 * @param device Device to load the model on.
 * @param dtype Data type to load the model weights as.
 * @returns The loaded model, in evaluation mode.
 */
export function loadModel(
  _modelPath: string,
  _revision: string | null,
  _device: Device,
  _dtype: DType,
): MoondreamModel {
  // PORTING STUB: needs PyTorch + transformers (trust_remote_code models).
  throw new Error("not ported yet: loading Moondream requires PyTorch and transformers");
}

export interface MoondreamSettingsOptions extends VisionSettingsOptions {}

/**
 * Settings for the Moondream vision service.
 *
 * - `model`: Moondream model identifier.
 */
export class MoondreamSettings extends VisionSettings {
  constructor(options: MoondreamSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface MoondreamServiceOptions extends VisionServiceOptions {
  /** Specific model revision to use. Defaults to "2025-06-21". */
  revision?: string | null;
  /** Whether to force CPU usage instead of hardware acceleration. */
  useCpu?: boolean;
  /** Runtime-updatable settings. */
  settings?: MoondreamSettings | null;
  /**
   * Model loader (pipedog only), in place of `loadModel`, which is not ported
   * yet.
   */
  modelLoader?: typeof loadModel;
  /** Device detector (pipedog only), in place of `detectDevice`. */
  deviceDetector?: typeof detectDevice;
}

/**
 * Moondream vision-language model service.
 *
 * Provides image analysis and description generation using the Moondream
 * vision-language model. Supports various hardware acceleration options
 * including CUDA, MPS, and Intel XPU.
 */
export class MoondreamService extends VisionService {
  static Settings: typeof MoondreamSettings = MoondreamSettings;
  declare protected _settings: MoondreamSettings;

  #model: MoondreamModel | null;

  /**
   * Initialize the Moondream service.
   *
   * @param options.revision Specific model revision to use.
   * @param options.useCpu Whether to force CPU usage instead of hardware acceleration.
   * @param options.settings Runtime-updatable settings.
   *   Other options are passed to the parent VisionService.
   */
  constructor(options: MoondreamServiceOptions = {}) {
    const Settings = (new.target as typeof MoondreamService).Settings;
    // 1. Initialize defaultSettings with hardcoded defaults
    const defaultSettings = new Settings({ model: "vikhyatk/moondream2" });

    // 4. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({ ...options, settings: defaultSettings });

    const revision = options.revision === undefined ? "2025-06-21" : options.revision;

    let device: Device;
    let dtype: DType;
    if (!(options.useCpu ?? false)) {
      [device, dtype] = (options.deviceDetector ?? detectDevice)();
    } else {
      device = "cpu";
      dtype = "float32";
    }

    logger.debug("Loading Moondream model...");

    const modelPath = assertGiven(this._settings.model);
    if (modelPath === null || modelPath === undefined) {
      throw new Error("Moondream model must be specified");
    }
    this.#model = (options.modelLoader ?? loadModel)(modelPath, revision, device, dtype);

    logger.debug("Loaded Moondream model");
  }

  /**
   * Analyze an image and generate a description.
   *
   * @param frame The image frame to process.
   */
  override async *runVision(frame: UserImageRawFrame): AsyncGenerator<Frame | null, void> {
    const model = this.#model;
    if (!model) {
      yield new ErrorFrame({ error: "Moondream model not available" });
      return;
    }

    logger.debug(`Analyzing image (bytes length: ${frame.image.length})`);

    const getImageDescription = async (imageBytes: Uint8Array, text: string | null) => {
      if (frame.format === null || frame.format === undefined) {
        throw new Error("Cannot decode image bytes without a format");
      }
      const image: MoondreamImage = {
        data: imageBytes,
        size: frame.size as [number, number],
        format: frame.format,
      };
      const imageEmbeds = await model.encodeImage(image);
      const result = await model.query(imageEmbeds, text);
      return result.answer;
    };

    const description = await getImageDescription(frame.image, frame.text);

    yield new VisionFullResponseStartFrame();
    yield new VisionTextFrame({ text: description });
    yield new VisionFullResponseEndFrame();
  }
}
