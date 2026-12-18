// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/observers/aic_tyto_observer.py

/**
 * Audio quality analysis for Pipecat backed by the ai-coustics Tyto model.
 *
 * Classes:
 *   AICAudioQualityScores: Audio quality scores for one window of user audio.
 *   AICAudioQualitySummary: Summary of the audio quality windows of one call.
 *   AICTytoObserver: Scores the user's audio during a call and summarizes the
 *     scores when the call ends.
 *
 * PORTING NOTES:
 * - DIVERGENCE: the `aic_sdk` Python package is native and has no edge-compatible JS
 *   equivalent. The part of it that this observer uses beyond the model (`Analyzer`,
 *   `Collector`, `analyzer_pair`) is declared as `TytoSdk`; the default (`notPortedTytoSdk`)
 *   is a stub that throws "not ported yet". Pass a binding with `AICTytoObserverOptions.sdk`.
 *   Models come from `AICModelManager` (`@pipedog/audio-aic-filter`).
 * - Upstream runs `analyze_buffered` and `terminate_session` on a one-worker thread pool
 *   (the SDK requires serialized calls on one analyzer). Here they are awaited inline, chained
 *   on one promise so a call never overlaps the previous one (a cancelled analysis task leaves
 *   its in-flight call running, as the thread pool does); the binding may be sync or async.
 * - Paths are plain strings.
 */

import { monotonic, rethrowIfCancelled, type Task } from "@pipedog/asyncio";
import {
  type AICFilter,
  AICModelManager,
  type AicModel,
} from "@pipedog/audio-aic-filter/aic_filter";
import { CancelFrame, EndFrame, InputAudioRawFrame } from "@pipedog/core/frames/frames";
import {
  BaseObserver,
  type BaseObserverOptions,
  type FramePushed,
} from "@pipedog/core/observers/base_observer";
import type { BaseTaskManager } from "@pipedog/core/utils/asyncio/task_manager";
import { logger } from "@pipedog/core/utils/logger";

// Telemetry identifier registered with the AIC SDK (same value as aic_filter's).
const _AIC_SDK_PIPECAT_ID = 6;

export const DEFAULT_TYTO_MODEL_ID = "tyto-1.2-l-16khz";

// Tyto analyzes a fixed 5 s window and fills a shorter window with silence.
// The observer analyzes once per window, so the windows do not overlap.
const _TYTO_WINDOW_SECS = 5.0;

const _INT16_SCALE = 32768.0;

/** Result of one analysis (`aic_sdk.AnalysisResult`). */
export interface AnalysisResult {
  riskScore: number;
  noise: number;
  speakerReverb: number;
  speakerLoudness: number;
  interferingSpeech: number;
  packetLoss: number;
  codecDegradation: number;
}

/** Collects audio blocks for an analyzer (`aic_sdk.Collector`). */
export interface TytoCollector {
  /** `Collector.initialize(ProcessorConfig(sample_rate, num_frames))`. */
  initialize(config: { sampleRate: number; numFrames: number }): void;
  /**
   * Buffer one block of float32 samples in -1..1. The AICFilter tap reuses the
   * block's buffer, so the binding must copy the samples that it keeps.
   */
  buffer(block: Float32Array): void;
}

/** Analyzes the audio of a collector (`aic_sdk.Analyzer`). */
export interface TytoAnalyzer {
  analyzeBuffered(): AnalysisResult | Promise<AnalysisResult>;
  terminateSession(): void | Promise<void>;
}

/** The surface of the `aic_sdk` Python module that the observer uses besides the model. */
export interface TytoSdk {
  setSdkId(id: number): void;
  /** `analyzer_pair(model, license_key)`. */
  analyzerPair(model: AicModel, licenseKey: string): [TytoCollector, TytoAnalyzer];
}

/** STUB: the aic-sdk has no JS port yet. Every call throws. */
export const notPortedTytoSdk: TytoSdk = {
  setSdkId() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
  analyzerPair() {
    throw new Error("aic-sdk: not ported yet (pass a binding via the `sdk` option)");
  },
};

export interface AICAudioQualityScoresOptions {
  riskScore: number;
  noise: number;
  speakerReverb: number;
  speakerLoudness: number;
  interferingSpeech: number;
  packetLoss: number;
  codecDegradation: number;
}

/**
 * Audio quality scores for one window of user audio.
 *
 * All scores are in the range 0.0 to 1.0. A higher value means more
 * problematic audio.
 *
 * - `riskScore`: Likelihood that downstream models (STT, VAD, turn-taking,
 *   speech-to-speech) fail on this audio.
 * - `noise`: Ambient or environmental noise.
 * - `speakerReverb`: Speaker distance and reverberation.
 * - `speakerLoudness`: Level of the main speaker. A neutral level, not a
 *   degradation.
 * - `interferingSpeech`: Speech from other speakers, live or from a device.
 * - `packetLoss`: Dropouts or discontinuities in the stream.
 * - `codecDegradation`: Artifacts from lossy speech codecs.
 */
export class AICAudioQualityScores {
  riskScore: number;
  noise: number;
  speakerReverb: number;
  speakerLoudness: number;
  interferingSpeech: number;
  packetLoss: number;
  codecDegradation: number;

  constructor(options: AICAudioQualityScoresOptions) {
    this.riskScore = options.riskScore;
    this.noise = options.noise;
    this.speakerReverb = options.speakerReverb;
    this.speakerLoudness = options.speakerLoudness;
    this.interferingSpeech = options.interferingSpeech;
    this.packetLoss = options.packetLoss;
    this.codecDegradation = options.codecDegradation;
  }
}

export interface AICAudioQualitySummaryOptions {
  windows: number;
  mean: AICAudioQualityScores;
  p95: AICAudioQualityScores;
  max: AICAudioQualityScores;
  degradedThreshold: number;
  degradedFraction: number;
  dominantDimension: string;
}

/**
 * Summary of the audio quality windows of one call.
 *
 * - `windows`: Number of analyzed windows.
 * - `mean`: Mean of each score over all windows.
 * - `p95`: 95th percentile of each score over all windows.
 * - `max`: Maximum of each score over all windows.
 * - `degradedThreshold`: `riskScore` value at or above which a window
 *   counts as degraded.
 * - `degradedFraction`: Fraction of windows that are degraded.
 * - `dominantDimension`: Name of the score with the highest mean, without
 *   `riskScore` and `speakerLoudness`. It shows the largest
 *   degradation, not the cause of the risk score.
 */
export class AICAudioQualitySummary {
  windows: number;
  mean: AICAudioQualityScores;
  p95: AICAudioQualityScores;
  max: AICAudioQualityScores;
  degradedThreshold: number;
  degradedFraction: number;
  dominantDimension: string;

  constructor(options: AICAudioQualitySummaryOptions) {
    this.windows = options.windows;
    this.mean = options.mean;
    this.p95 = options.p95;
    this.max = options.max;
    this.degradedThreshold = options.degradedThreshold;
    this.degradedFraction = options.degradedFraction;
    this.dominantDimension = options.dominantDimension;
  }
}

const _SCORE_FIELDS = [
  "riskScore",
  "noise",
  "speakerReverb",
  "speakerLoudness",
  "interferingSpeech",
  "packetLoss",
  "codecDegradation",
] as const satisfies readonly (keyof AICAudioQualityScoresOptions)[];
type ScoreField = (typeof _SCORE_FIELDS)[number];
// riskScore combines the other scores. speakerLoudness is a level, not a degradation.
const _DEGRADATION_FIELDS: ScoreField[] = _SCORE_FIELDS.filter(
  (f) => f !== "riskScore" && f !== "speakerLoudness",
);

/** numpy.percentile with linear interpolation. */
function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = ((sorted.length - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return (sorted[lo] as number) + ((sorted[hi] as number) - (sorted[lo] as number)) * frac;
}

export interface AICTytoObserverOptions extends BaseObserverOptions {
  /** ai-coustics SDK license key. */
  licenseKey: string;
  /**
   * Tyto model identifier. Defaults to `"tyto-1.2-l-16khz"`. Ignored if
   * `modelPath` is set. Pass `null` to require `modelPath`.
   */
  modelId?: string | null;
  /** Optional path to a local `.aicmodel` file. */
  modelPath?: string | null;
  /** Directory for downloaded models. Defaults to `~/.cache/pipecat/aic-models`. */
  modelDownloadDir?: string | null;
  /**
   * `riskScore` value at or above which the summary counts a window as
   * degraded. Calibrate it against the failures that you see in your
   * application. Defaults to 0.3.
   */
  degradedThreshold?: number;
  /**
   * The transport's AICFilter. If set, the filter feeds the analysis with the
   * audio before enhancement.
   */
  audioFilter?: AICFilter | null;
  /** The aic-sdk binding for the analyzer. Defaults to a stub that throws. */
  sdk?: TytoSdk;
}

/**
 * Scores the quality of the user's audio with the ai-coustics Tyto model.
 *
 * The observer buffers the user's audio and analyzes the latest 5 s window
 * in the background after every 5 s of received audio. Each result goes
 * to the `on_analysis_result` event. When the call ends, the observer
 * combines the results into one summary and gives it to the
 * `on_call_summary` event.
 *
 * Tyto must score the audio before enhancement. When AICFilter is the
 * transport's `audioInFilter`, give the same filter as `audioFilter`.
 * The filter then feeds each block to the analysis before it enhances the
 * block. Without a filter, the observer analyzes the `InputAudioRawFrame`
 * audio that the input transport pushes.
 *
 * Event handlers available:
 *
 * - on_analysis_result: Called with an AICAudioQualityScores and the
 *   seconds of user audio received when the window was analyzed.
 * - on_call_summary: Called with an AICAudioQualitySummary when the
 *   call ends. Not called when no window was analyzed.
 *
 * @example
 * ```ts
 * const aicFilter = new AICFilter({ licenseKey: key, modelId: "quail-vf-2.3-l-16khz" });
 * const tyto = new AICTytoObserver({ licenseKey: key, audioFilter: aicFilter });
 *
 * tyto.addEventHandler("on_call_summary", async (observer, summary) => {
 *   logger.info(`Mean risk score: ${summary.mean.riskScore}`);
 * });
 *
 * const worker = new PipelineWorker(pipeline, { observers: [tyto] });
 * ```
 */
export class AICTytoObserver extends BaseObserver {
  #licenseKey: string;
  #modelId: string | null;
  #modelPath: string | null;
  #modelDownloadDir: string;
  #degradedThreshold: number;
  #audioFilter: AICFilter | null;
  #sdk: TytoSdk;

  #model: AicModel | null = null;
  #modelCacheKey: string | null = null;
  #collector: TytoCollector | null = null;
  #analyzer: TytoAnalyzer | null = null;
  #analysisTask: Task<unknown> | null = null;
  // The SDK requires serialized calls on one analyzer (upstream: a one-worker executor).
  #analyzerCalls: Promise<unknown> = Promise.resolve();

  #framesPerBlock = 0;
  #audioBuffer = new Uint8Array(0);
  #audioSecs = 0.0;
  #nextAnalysisSecs = _TYTO_WINDOW_SECS;
  protected _windows: AICAudioQualityScores[] = [];
  #finished = false;

  /**
   * Initialize the Tyto observer.
   *
   * @throws Error if neither `modelId` nor `modelPath` is set, or if
   *   `degradedThreshold` is not between 0.0 and 1.0.
   */
  constructor(options: AICTytoObserverOptions) {
    const modelId = options.modelId === undefined ? DEFAULT_TYTO_MODEL_ID : options.modelId;
    const modelPath = options.modelPath ?? null;
    const degradedThreshold = options.degradedThreshold ?? 0.3;

    if (modelId === null && modelPath === null) {
      throw new Error(
        "Either 'modelId' or 'modelPath' must be provided. " +
          "See https://artifacts.ai-coustics.io/ for available models.",
      );
    }

    if (!(degradedThreshold >= 0.0 && degradedThreshold <= 1.0)) {
      throw new Error("'degradedThreshold' must be between 0.0 and 1.0.");
    }

    // Each audio frame is buffered once, on its push from the input transport.
    super({ ...options, observeEveryPush: false });

    this.#sdk = options.sdk ?? notPortedTytoSdk;
    this.#sdk.setSdkId(_AIC_SDK_PIPECAT_ID);

    this.#licenseKey = options.licenseKey;
    this.#modelId = modelId;
    this.#modelPath = modelPath;
    this.#modelDownloadDir = options.modelDownloadDir ?? defaultModelDownloadDir();
    this.#degradedThreshold = degradedThreshold;
    this.#audioFilter = options.audioFilter ?? null;

    this.#resetSession();

    this._registerEventHandler("on_analysis_result");
    this._registerEventHandler("on_call_summary");
  }

  /**
   * Load the Tyto model and start a new analysis session.
   *
   * A failure to load the model is logged, and the call goes on without
   * analysis.
   *
   * @param taskManager The task manager that runs the analysis tasks.
   */
  override async setup(taskManager: BaseTaskManager | unknown): Promise<void> {
    await super.setup(taskManager);

    this.#resetSession();

    try {
      [this.#model, this.#modelCacheKey] = await AICModelManager.acquire({
        modelPath: this.#modelPath,
        modelId: this.#modelId,
        modelDownloadDir: this.#modelDownloadDir,
      });
      [this.#collector, this.#analyzer] = this.#sdk.analyzerPair(this.#model, this.#licenseKey);
    } catch (e) {
      rethrowIfCancelled(e);
      logger.error(`${this}: Tyto setup failed, no audio quality analysis: ${errorMessage(e)}`);
      this.#releaseModel();
      return;
    }

    if (this.#audioFilter !== null) {
      this.#audioFilter.setPreProcessTap(this._onFilterBlock);
    }
  }

  /** Send the summary, end the analysis session and release the model. */
  override async cleanup(): Promise<void> {
    // The worker stops the observer's frame queue at shutdown, so an
    // EndFrame or CancelFrame still in the queue never reaches
    // onPushFrame.
    await this._finish();

    if (this.#audioFilter !== null) {
      this.#audioFilter.setPreProcessTap(null);
    }

    if (this.#analyzer !== null) {
      try {
        const analyzer = this.#analyzer;
        await this.#runSerialized(() => analyzer.terminateSession());
      } catch (e) {
        // teardown is best-effort
        rethrowIfCancelled(e);
        logger.debug(`${this}: Tyto session termination failed: ${errorMessage(e)}`);
      }
    }

    this.#collector = null;
    this.#analyzer = null;
    this.#releaseModel();

    await super.cleanup();
  }

  /**
   * Buffer the user's audio and send the summary when the call ends.
   *
   * @param data The event data containing details about the frame transfer.
   */
  override async onPushFrame(data: FramePushed): Promise<void> {
    const frame = data.frame;
    if (frame instanceof EndFrame || frame instanceof CancelFrame) {
      await this._finish();
    } else if (frame instanceof InputAudioRawFrame && this.#audioFilter === null) {
      this.#handleAudio(frame);
    }
  }

  #resetSession(): void {
    // Zero until the first block of the session initializes the collector.
    this.#framesPerBlock = 0;
    this.#audioBuffer = new Uint8Array(0);

    this.#audioSecs = 0.0;
    // Scores of a window that is part silence padding do not describe the
    // call, so the first analysis waits for a full window.
    this.#nextAnalysisSecs = _TYTO_WINDOW_SECS;
    this._windows = [];
    this.#finished = false;
  }

  #runSerialized<T>(fn: () => T | Promise<T>): Promise<T> {
    const call = this.#analyzerCalls.then(fn);
    this.#analyzerCalls = call.catch(() => undefined);
    return call;
  }

  #releaseModel(): void {
    this.#model = null;
    if (this.#modelCacheKey !== null) {
      AICModelManager.release(this.#modelCacheKey);
      this.#modelCacheKey = null;
    }
  }

  #startAnalysis(): void {
    if (this.#finished) {
      return;
    }
    if (this.#analysisTask !== null && !this.#analysisTask.done()) {
      return;
    }
    if (this.#audioSecs < this.#nextAnalysisSecs) {
      return;
    }
    this.#nextAnalysisSecs = this.#audioSecs + _TYTO_WINDOW_SECS;
    const audioSecs = this.#audioSecs;
    this.#analysisTask = this.createTask(() => this.#analyze(audioSecs), "tyto_analysis");
  }

  async #stopAnalysis(): Promise<void> {
    if (this.#analysisTask !== null) {
      await this.cancelTask(this.#analysisTask);
      this.#analysisTask = null;
    }
  }

  // Used without AICFilter. Buffers and counts the frame audio.
  #handleAudio(frame: InputAudioRawFrame): void {
    // null when setup failed.
    if (this.#collector === null || this.#model === null) {
      return;
    }

    this.#audioSecs += frame.numFrames / frame.sampleRate;

    // The transport can override the pipeline's input sample rate, so the
    // first frame sets the collector configuration.
    if (this.#framesPerBlock === 0) {
      this.#framesPerBlock = this.#model.getOptimalBlockSize(frame.sampleRate);
      this.#collector.initialize({
        sampleRate: frame.sampleRate,
        numFrames: this.#framesPerBlock,
      });
    }

    const merged = new Uint8Array(this.#audioBuffer.length + frame.audio.length);
    merged.set(this.#audioBuffer, 0);
    merged.set(frame.audio, this.#audioBuffer.length);
    this.#audioBuffer = merged;

    const blockBytes = this.#framesPerBlock * 2;
    const numBlocks = Math.floor(this.#audioBuffer.length / blockBytes);
    if (numBlocks > 0) {
      const totalBytes = numBlocks * blockBytes;
      // Copy so the Int16Array is aligned.
      const samples = new Int16Array(this.#audioBuffer.slice(0, totalBytes).buffer);
      this.#audioBuffer = this.#audioBuffer.slice(totalBytes);

      for (let b = 0; b < numBlocks; b++) {
        const block = new Float32Array(this.#framesPerBlock);
        const offset = b * this.#framesPerBlock;
        for (let i = 0; i < this.#framesPerBlock; i++) {
          block[i] = (samples[offset + i] as number) / _INT16_SCALE;
        }
        this.#collector.buffer(block);
      }
    }

    this.#startAnalysis();
  }

  // Used with AICFilter. The filter calls this tap with each block before
  // enhancement. Buffers and counts the block. The filter does not call the
  // tap when it fails to initialize or after it fails while processing, so
  // the observer then analyzes nothing more.
  // An arrow property: a stable reference, like a bound method, so the filter's tap can be compared.
  protected _onFilterBlock = (block: Float32Array, sampleRate: number): void => {
    // null after cleanup.
    if (this.#collector === null) {
      return;
    }

    if (this.#framesPerBlock === 0) {
      this.#framesPerBlock = block.length;
      this.#collector.initialize({ sampleRate, numFrames: this.#framesPerBlock });
    }

    this.#collector.buffer(block);
    this.#audioSecs += block.length / sampleRate;
    this.#startAnalysis();
  };

  async #analyze(audioSecs: number): Promise<void> {
    if (this.#analyzer === null) {
      throw new Error("analyzer is not set");
    }
    const started = monotonic();
    let result: AnalysisResult;
    try {
      const analyzer = this.#analyzer;
      result = await this.#runSerialized(() => analyzer.analyzeBuffered());
    } catch (e) {
      rethrowIfCancelled(e);
      this.#nextAnalysisSecs = Number.POSITIVE_INFINITY;
      logger.error(`${this}: Tyto analysis failed, analysis stopped: ${errorMessage(e)}`);
      return;
    }

    const elapsed = monotonic() - started;
    if (elapsed > _TYTO_WINDOW_SECS) {
      logger.warning(
        `${this}: Tyto analysis took ${elapsed.toFixed(2)}s, longer than its ` +
          `${_TYTO_WINDOW_SECS.toFixed(1)}s interval. Reduce the CPU load.`,
      );
    }

    await this.#handleResult(result, audioSecs);
  }

  async #handleResult(result: AnalysisResult, audioSecs: number): Promise<void> {
    const scores = new AICAudioQualityScores({
      riskScore: result.riskScore,
      noise: result.noise,
      speakerReverb: result.speakerReverb,
      speakerLoudness: result.speakerLoudness,
      interferingSpeech: result.interferingSpeech,
      packetLoss: result.packetLoss,
      codecDegradation: result.codecDegradation,
    });
    this._windows.push(scores);
    await this._callEventHandler("on_analysis_result", scores, audioSecs);
  }

  protected async _finish(): Promise<void> {
    if (this.#finished) {
      return;
    }
    this.#finished = true;

    await this.#stopAnalysis();

    if (this._windows.length === 0) {
      logger.debug(`${this}: no audio quality window analyzed, no summary`);
      return;
    }

    await this._callEventHandler("on_call_summary", this._summarize());
  }

  protected _summarize(): AICAudioQualitySummary {
    const n = this._windows.length;
    const column = (f: ScoreField): number[] => this._windows.map((w) => w[f]);
    const toScores = (fn: (values: number[]) => number): AICAudioQualityScores => {
      const o = {} as AICAudioQualityScoresOptions;
      for (const f of _SCORE_FIELDS) {
        o[f] = fn(column(f));
      }
      return new AICAudioQualityScores(o);
    };

    const mean = toScores((v) => v.reduce((a, b) => a + b, 0) / n);
    const risk = column("riskScore");

    let dominant: ScoreField = _DEGRADATION_FIELDS[0] as ScoreField;
    for (const f of _DEGRADATION_FIELDS) {
      if (mean[f] > mean[dominant]) {
        dominant = f;
      }
    }

    return new AICAudioQualitySummary({
      windows: n,
      mean,
      p95: toScores((v) => percentile(v, 95)),
      max: toScores((v) => Math.max(...v)),
      degradedThreshold: this.#degradedThreshold,
      degradedFraction: risk.filter((r) => r >= this.#degradedThreshold).length / n,
      dominantDimension: dominant,
    });
  }
}

function defaultModelDownloadDir(): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const home = env?.HOME ?? env?.USERPROFILE ?? ".";
  return `${home}/.cache/pipecat/aic-models`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
