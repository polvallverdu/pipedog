// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/filters/krisp_viva_availability.py

/**
 * Optional Krisp noise reduction: use it when it's installed and configured.
 *
 * This module imports without the Krisp SDK, so a bot can ask whether Krisp is
 * usable, or build a `KrispVivaFilter` only when it is, and run without one
 * otherwise.
 *
 * @example
 * ```ts
 * import { krispVivaFilterIfAvailable } from "@pipedog/audio-krisp-viva-availability/krisp_viva_availability";
 *
 * const params = {
 *   audioInEnabled: true,
 *   audioOutEnabled: true,
 *   audioInFilter: await krispVivaFilterIfAvailable(),
 * };
 * ```
 *
 * PORTING NOTES:
 * - Deprecated upstream API not ported: the `KRISP_VIVA_MODEL_PATH` environment
 *   variable fallback (deprecated since 0.0.99), matching `KrispVivaFilter`.
 * - DIVERGENCE: the model file check honors the filter's `fileExists` option.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import type { KrispVivaFilterOptions } from "@pipedog/audio-krisp-viva-filter/krisp_viva_filter";
import type { BaseAudioFilter } from "@pipedog/core/audio/filters/base_audio_filter";
import { krispSdkUsesNanobindBindings } from "@pipedog/core/audio/krisp_instance";
import { getEnv } from "@pipedog/core/utils/env";
import { logger } from "@pipedog/core/utils/logger";

// `krisp_audio` has no import-time probe in JS: it counts as installed when an
// SDK binding was installed with `setKrispAudioSdk` (the placeholder SDK throws).
function krispAudioInstalled(): boolean {
  try {
    krispSdkUsesNanobindBindings();
    return true;
  } catch (e) {
    rethrowIfCancelled(e);
    return false;
  }
}

function isFile(path: string): boolean {
  // Python's `os.path.isfile`; `process.getBuiltinModule` exists on Node, Bun and Deno.
  const proc = (
    globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown };
    }
  ).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | {
        statSync(
          path: string,
          options: { throwIfNoEntry: false },
        ): { isFile(): boolean } | undefined;
      }
    | undefined;
  if (!fs) return false;
  try {
    return fs.statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch (e) {
    rethrowIfCancelled(e);
    return false;
  }
}

/** Why a Krisp filter can't be built, or `null` when it can. */
function krispVivaFilterUnavailableReason(
  modelPath?: string | null,
  fileExists: (path: string) => boolean = isFile,
): string | null {
  if (!krispAudioInstalled()) {
    return "krisp_audio is not installed";
  }
  const path = modelPath || getEnv("KRISP_VIVA_FILTER_MODEL_PATH");
  if (!path) {
    return "KRISP_VIVA_FILTER_MODEL_PATH is not set";
  }
  if (!path.endsWith(".kef") || !fileExists(path)) {
    return `no .kef model file at ${path}`;
  }
  return null;
}

/**
 * Whether a Krisp noise reduction filter can be built.
 *
 * True when the Krisp SDK is installed and a `.kef` model file exists at
 * `modelPath`, or at the path in `KRISP_VIVA_FILTER_MODEL_PATH` when no path is
 * given. The license is checked by the Krisp SDK when the filter starts, and a
 * licensing error is logged then.
 *
 * @param modelPath - Path to the Krisp noise reduction model file. When
 *   omitted, the environment variable is used.
 * @returns Whether `krispVivaFilterIfAvailable` will return a filter.
 */
export function isKrispVivaFilterAvailable(modelPath?: string | null): boolean {
  return krispVivaFilterUnavailableReason(modelPath) === null;
}

/**
 * Build a Krisp noise reduction filter, or return `null` when Krisp isn't usable.
 *
 * When Krisp isn't installed or has no model file, this logs the reason at info
 * level and returns `null`, so the bot runs without noise reduction. A model or
 * configuration Krisp rejects is logged as a warning and also returns `null`.
 *
 * @param options - Arguments for `KrispVivaFilter` (`modelPath` among them).
 * @returns A `KrispVivaFilter`, or `null`.
 */
export async function krispVivaFilterIfAvailable(
  options: KrispVivaFilterOptions = {},
): Promise<BaseAudioFilter | null> {
  const reason = krispVivaFilterUnavailableReason(options.modelPath, options.fileExists);
  if (reason) {
    logger.info(`Krisp noise reduction off: ${reason}.`);
    return null;
  }
  try {
    const { KrispVivaFilter } = (await import(
      "@pipedog/audio-krisp-viva-filter/krisp_viva_filter"
    )) as typeof import("@pipedog/audio-krisp-viva-filter/krisp_viva_filter");
    return new KrispVivaFilter(options);
  } catch (e) {
    rethrowIfCancelled(e);
    logger.warning(
      `Krisp noise reduction off: the filter could not be created: ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}
