// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/fal/stt.py

/**
 * Fal speech-to-text service implementation.
 *
 * This module provides integration with Fal's Wizper API for speech-to-text
 * transcription using segmented audio processing.
 *
 * Porting notes:
 * - DIVERGENCE: upstream's optional `aiohttp_session` becomes an optional
 *   `fetch`; there is no session to own, so nothing is closed at cleanup.
 * - Deprecated APIs are not ported: `FalSTTService.InputParams` and the
 *   `params` constructor option. Use `settings` and the `task`, `chunkLevel`
 *   and `version` options.
 */

import { abortable, currentSignal, rethrowIfCancelled } from "@pipedog/asyncio";
import { ErrorFrame, type Frame, TranscriptionFrame } from "@pipedog/core/frames/frames";
import { STTSettings, type STTSettingsOptions } from "@pipedog/core/services/settings";
import { FAL_TTFS_P99 } from "@pipedog/core/services/stt_latency";
import {
  SegmentedSTTService,
  type SegmentedSTTServiceOptions,
} from "@pipedog/core/services/stt_service";
import { isLanguage, Language, resolveLanguage } from "@pipedog/core/transcriptions/language";
import { bytesToBase64 } from "@pipedog/core/utils/base64";
import { getEnv } from "@pipedog/core/utils/env";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import { timeNowIso8601 } from "@pipedog/core/utils/time";
import { installTracedStt } from "@pipedog/core/utils/tracing/service_decorators";
import { assertGiven } from "@pipedog/core/utils/types";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Convert a Language enum to Fal's Wizper language code.
 *
 * @param language The Language enum value to convert.
 * @returns The corresponding service language code. If `language` is not in
 *   the verified mapping, falls back to the base language code (e.g., `en`
 *   from `en-US`) and logs a warning.
 */
export function languageToFalLanguage(language: Language): string {
  const LANGUAGE_MAP: Partial<Record<Language, string>> = {
    [Language.AF]: "af",
    [Language.AM]: "am",
    [Language.AR]: "ar",
    [Language.AS]: "as",
    [Language.AZ]: "az",
    [Language.BA]: "ba",
    [Language.BE]: "be",
    [Language.BG]: "bg",
    [Language.BN]: "bn",
    [Language.BO]: "bo",
    [Language.BR]: "br",
    [Language.BS]: "bs",
    [Language.CA]: "ca",
    [Language.CS]: "cs",
    [Language.CY]: "cy",
    [Language.DA]: "da",
    [Language.DE]: "de",
    [Language.EL]: "el",
    [Language.EN]: "en",
    [Language.ES]: "es",
    [Language.ET]: "et",
    [Language.EU]: "eu",
    [Language.FA]: "fa",
    [Language.FI]: "fi",
    [Language.FO]: "fo",
    [Language.FR]: "fr",
    [Language.GL]: "gl",
    [Language.GU]: "gu",
    [Language.HA]: "ha",
    [Language.HE]: "he",
    [Language.HI]: "hi",
    [Language.HR]: "hr",
    [Language.HT]: "ht",
    [Language.HU]: "hu",
    [Language.HY]: "hy",
    [Language.ID]: "id",
    [Language.IS]: "is",
    [Language.IT]: "it",
    [Language.JA]: "ja",
    [Language.JW]: "jw",
    [Language.KA]: "ka",
    [Language.KK]: "kk",
    [Language.KM]: "km",
    [Language.KN]: "kn",
    [Language.KO]: "ko",
    [Language.LA]: "la",
    [Language.LB]: "lb",
    [Language.LN]: "ln",
    [Language.LO]: "lo",
    [Language.LT]: "lt",
    [Language.LV]: "lv",
    [Language.MG]: "mg",
    [Language.MI]: "mi",
    [Language.MK]: "mk",
    [Language.ML]: "ml",
    [Language.MN]: "mn",
    [Language.MR]: "mr",
    [Language.MS]: "ms",
    [Language.MT]: "mt",
    [Language.MY]: "my",
    [Language.NE]: "ne",
    [Language.NL]: "nl",
    [Language.NN]: "nn",
    [Language.NO]: "no",
    [Language.OC]: "oc",
    [Language.PA]: "pa",
    [Language.PL]: "pl",
    [Language.PS]: "ps",
    [Language.PT]: "pt",
    [Language.RO]: "ro",
    [Language.RU]: "ru",
    [Language.SA]: "sa",
    [Language.SD]: "sd",
    [Language.SI]: "si",
    [Language.SK]: "sk",
    [Language.SL]: "sl",
    [Language.SN]: "sn",
    [Language.SO]: "so",
    [Language.SQ]: "sq",
    [Language.SR]: "sr",
    [Language.SU]: "su",
    [Language.SV]: "sv",
    [Language.SW]: "sw",
    [Language.TA]: "ta",
    [Language.TE]: "te",
    [Language.TG]: "tg",
    [Language.TH]: "th",
    [Language.TK]: "tk",
    [Language.TL]: "tl",
    [Language.TR]: "tr",
    [Language.TT]: "tt",
    [Language.UK]: "uk",
    [Language.UR]: "ur",
    [Language.UZ]: "uz",
    [Language.VI]: "vi",
    [Language.YI]: "yi",
    [Language.YO]: "yo",
    [Language.ZH]: "zh",
  };

  return resolveLanguage(language, LANGUAGE_MAP, true);
}

export interface FalSTTSettingsOptions extends STTSettingsOptions {}

/** Settings for FalSTTService. */
export class FalSTTSettings extends STTSettings {
  constructor(options: FalSTTSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface FalSTTServiceOptions extends SegmentedSTTServiceOptions {
  /** Fal API key. If not provided, will check FAL_KEY environment variable. */
  apiKey?: string | null;
  /**
   * `fetch` used for HTTP requests. Defaults to the global `fetch`.
   *
   * DIVERGENCE: replaces upstream's optional `aiohttp_session`.
   */
  fetch?: typeof fetch | null;
  /** Task to perform (`"transcribe"` or `"translate"`). Defaults to `"transcribe"`. */
  task?: string | null;
  /** Level of chunking (`"segment"`). Defaults to `"segment"`. */
  chunkLevel?: string | null;
  /** Version of Wizper model to use. Defaults to `"3"`. */
  version?: string | null;
  /** Runtime-updatable settings. */
  settings?: FalSTTSettings | null;
}

/**
 * Speech-to-text service using Fal's Wizper API.
 *
 * This service uses Fal's Wizper API to perform speech-to-text transcription on audio
 * segments. It inherits from SegmentedSTTService to handle audio buffering and speech detection.
 */
export class FalSTTService extends SegmentedSTTService {
  static Settings: typeof FalSTTSettings = FalSTTSettings;
  declare protected _settings: FalSTTSettings;

  protected _task: string | null;
  protected _chunkLevel: string | null;
  protected _version: string | null;
  protected _apiKey: string;
  protected _fetch: typeof fetch;

  /**
   * Initialize the FalSTTService with API key and parameters.
   *
   * @param options.apiKey Fal API key. If not provided, will check FAL_KEY
   *   environment variable.
   * @param options.fetch Optional `fetch` for HTTP requests.
   * @param options.task Task to perform (`"transcribe"` or `"translate"`).
   *   Defaults to `"transcribe"`.
   * @param options.chunkLevel Level of chunking (`"segment"`). Defaults to
   *   `"segment"`.
   * @param options.version Version of Wizper model to use. Defaults to `"3"`.
   * @param options.sampleRate Audio sample rate in Hz. If not provided, uses
   *   the pipeline's rate.
   * @param options.settings Runtime-updatable settings. When provided, its
   *   values take precedence over the defaults.
   * @param options.ttfsP99Latency P99 latency from speech end to final
   *   transcript in seconds. Override for your deployment. See
   *   https://github.com/pipecat-ai/stt-benchmark
   *   Other options are passed to SegmentedSTTService.
   * @throws Error If no API key is given (upstream: ValueError).
   */
  constructor(options: FalSTTServiceOptions = {}) {
    // 1. Initialize default_settings with hardcoded defaults
    const defaultSettings = new (new.target as typeof FalSTTService).Settings({
      model: null,
      language: Language.EN,
    });

    // 2. (no deprecated direct args for this service)

    // 3. (the deprecated params object is not ported)

    // 4. Apply settings delta (canonical API, always wins)
    if (options.settings !== undefined && options.settings !== null) {
      defaultSettings.applyUpdate(options.settings);
    }

    super({
      ...options,
      ttfsP99Latency: options.ttfsP99Latency === undefined ? FAL_TTFS_P99 : options.ttfsP99Latency,
      settings: defaultSettings,
    });

    this._task = options.task === undefined ? "transcribe" : options.task;
    this._chunkLevel = options.chunkLevel === undefined ? "segment" : options.chunkLevel;
    this._version = options.version === undefined ? "3" : options.version;

    this._apiKey = options.apiKey || getEnv("FAL_KEY") || "";
    if (!this._apiKey) {
      throw new Error(
        "FAL_KEY must be provided either through api_key parameter or environment variable",
      );
    }

    this._fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /**
   * Check if the service can generate processing metrics.
   *
   * @returns True, as Fal STT service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  /**
   * Convert a Language enum to Fal's service-specific language code.
   *
   * @param language The language to convert.
   * @returns The Fal-specific language code, or null if not supported.
   */
  override languageToServiceLanguage(language: Language): string | null {
    return languageToFalLanguage(language);
  }

  /** Handle a transcription result with tracing. */
  protected async _handleTranscription(
    _transcript: string,
    _isFinal: boolean,
    _language: Language | string | null = null,
  ): Promise<void> {
    await this.stopProcessingMetrics();
  }

  static {
    installTracedStt(FalSTTService.prototype, "_handleTranscription");
  }

  /**
   * Transcribes an audio segment using Fal's Wizper API.
   *
   * The audio is already in WAV format from the SegmentedSTTService. Only
   * non-empty transcriptions are yielded.
   *
   * @param audio Raw audio bytes in WAV format (already converted by base class).
   * @yields TranscriptionFrame containing the transcribed text, or ErrorFrame on failure.
   */
  override async *runStt(audio: Uint8Array): AsyncGenerator<Frame | null, void, unknown> {
    try {
      await this.startProcessingMetrics();

      const dataUri = `data:audio/x-wav;base64,${bytesToBase64(audio)}`;
      const payload: Record<string, unknown> = { audio_url: dataUri };
      if (this._settings.language !== null) {
        payload.language = this._settings.language;
      }
      if (this._task !== null) {
        payload.task = this._task;
      }
      if (this._chunkLevel !== null) {
        payload.chunk_level = this._chunkLevel;
      }
      if (this._version !== null) {
        payload.version = this._version;
      }
      const headers = {
        Authorization: `Key ${this._apiKey}`,
        "Content-Type": "application/json",
      };

      const resp = await abortable(
        this._fetch("https://fal.run/fal-ai/wizper", {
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
      const response = pyJsonLoads(await abortable(resp.text())) as Record<string, any> | null;

      if (response && "text" in response) {
        const text = (response.text as string).trim();
        if (text) {
          // Only yield non-empty text
          await this._handleTranscription(text, true, assertGiven(this._settings.language));
          logger.debug(`Transcription: [${text}]`);
          // Python's `Language(value)` raises for a value that is not a Language.
          const language = assertGiven(this._settings.language);
          if (typeof language !== "string" || !isLanguage(language)) {
            throw new Error(
              `${language === null ? "None" : `'${language}'`} is not a valid Language`,
            );
          }
          yield new TranscriptionFrame({
            text,
            userId: this._userId,
            timestamp: timeNowIso8601(),
            language,
            result: response,
          });
        }
      }
    } catch (e) {
      rethrowIfCancelled(e);
      yield new ErrorFrame({ error: `Unknown error occurred: ${errorMessage(e)}` });
    }
  }
}
