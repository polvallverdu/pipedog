// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/classifiers/tone/model.py
// Ported from pipecat: src/pipecat/classifiers/voice/model.py

/**
 * Pipecat Tone's reader model and Pipecat Voice Reader's model, on the CPU.
 *
 * The manifest assigns both upstream modules (`classifiers/tone/model.py` and
 * `classifiers/voice/model.py`) to this one file, so it holds both models.
 *
 * Runs on `@pipedog/onnx` (onnxruntime-node or onnxruntime-web) with
 * `@huggingface/tokenizers` (pure JS) in place of Python's `onnxruntime` and
 * `tokenizers`; `huggingface_hub`'s `snapshot_download` / `hf_hub_download`
 * become downloads of the model's files from Hugging Face into
 * `modelCacheDir("tone")` / `modelCacheDir("voice-reader")`.
 *
 * DIVERGENCE: upstream loads a model in its constructor. Loading is async
 * here, so use `Model.load(modelDir, options)` (or `Model.download(options)`),
 * and `tag()` / `read()` return a Promise.
 */

import { Tokenizer } from "@huggingface/tokenizers";
import { computeWhisperLogMelFeatures } from "@pipedog/core/audio/turn/smart_turn/_whisper_features";
import {
  createOnnxBackend,
  downloadModelFile,
  float32Tensor,
  int64Tensor,
  loadModelBytes,
  modelCacheDir,
  type OnnxBackend,
  type OnnxSession,
  type OnnxSessionOptions,
  type OnnxTensor,
} from "@pipedog/onnx";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Options for downloading a model's files. */
interface ModelDownloadOptions {
  /**
   * Where downloaded files are kept. Default: `modelCacheDir(...)`, i.e.
   * `~/.cache/pipedog/<name>`.
   */
  downloadRoot?: string | null;
  /** Hugging Face endpoint (default: `$HF_ENDPOINT` or `https://huggingface.co`). */
  endpoint?: string | null;
  /** `fetch` for downloads (default: the global `fetch`). */
  fetch?: typeof fetch;
}

// Parsed JSON is genuinely dynamic (a Python dict upstream).
type Config = Record<string, any>;

function _env(name: string): string | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[name];
  return value ? value : undefined;
}

function _join(dir: string | URL, name: string): string {
  return `${String(dir).replace(/[\\/]+$/, "")}/${name}`;
}

async function _readJson(source: string): Promise<Config> {
  const bytes = await loadModelBytes(source);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function _endpoint(options: ModelDownloadOptions): string {
  return (options.endpoint ?? _env("HF_ENDPOINT") ?? "https://huggingface.co").replace(/\/+$/, "");
}

function _hfUrl(endpoint: string, repo: string, revision: string, path: string): string {
  return `${endpoint}/${repo}/resolve/${encodeURIComponent(revision)}/${path}`;
}

/** `result[0]`: the first row of a batched output, as numbers. */
function _firstRow(tensor: OnnxTensor): number[] {
  const rowLength = tensor.dims.slice(1).reduce((a, b) => a * b, 1);
  const out: number[] = new Array(rowLength);
  for (let i = 0; i < rowLength; i++) out[i] = Number(tensor.data[i]);
  return out;
}

/** numpy's `argmax`: the index of the first largest value. */
function _argmax(values: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) {
    if ((values[i] as number) > (values[best] as number)) best = i;
  }
  return best;
}

/**
 * Python's `round(x, digits)`: correctly rounded from the double's exact
 * value, with exact ties to even. (`toFixed` rounds exact ties up.)
 */
function _round(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const scale = 10 ** digits;
  const scaled = x * scale;
  const floor = Math.floor(scaled);
  if (scaled - floor === 0.5 && (floor + 0.5) / scale === x && _isExactTie(x, digits)) {
    return (floor % 2 === 0 ? floor : floor + 1) / scale;
  }
  return Number(x.toFixed(digits));
}

/** Whether `x` is exactly `(k + 0.5) / 10^digits` for an integer `k`. */
function _isExactTie(x: number, digits: number): boolean {
  // x * 2^(digits+1) is exact, and is an odd integer only for an exact tie.
  const y = x * 2 ** (digits + 1);
  return Number.isInteger(y) && Math.abs(y % 2) === 1;
}

/** Python's `round(x)`: to the nearest integer, ties to even. */
function _roundInt(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

// ---------------------------------------------------------------------------
// classifiers/tone/model.py
// ---------------------------------------------------------------------------

export const TONE_REPO = "pipecat-ai/tone-models";
export const TONE_REVISION = "reader-rc2";

const _FOLDER = "reader";

const _TONE_MODEL_FILES = { fp16: "model_fp16.onnx", fp32: "model.opt.onnx" } as const;

/** The weights' precision. */
export type PipecatToneReaderPrecision = keyof typeof _TONE_MODEL_FILES;

/** The emotion the model reads in a turn. */
export interface PipecatToneReaderEmotionTag {
  label: string;
  intensity: string;
  confidence: number;
  probabilities: Record<string, number>;
}

/** The move a turn makes. */
export interface PipecatToneReaderMoveTag {
  label: string;
  confidence: number;
  probabilities: Record<string, number>;
}

/** Whether a turn is sarcastic. */
export interface PipecatToneReaderSarcasmTag {
  sarcastic: boolean;
  probability: number;
}

/** Whether a turn is only a listening sound. */
export interface PipecatToneReaderBackchannelTag {
  is_backchannel: boolean;
  probability: number;
}

/** The model's tags for one turn, in its own form (upstream's dict, keys unchanged). */
export interface PipecatToneReaderTags {
  emotion: PipecatToneReaderEmotionTag;
  move: PipecatToneReaderMoveTag;
  sarcasm: PipecatToneReaderSarcasmTag;
  backchannel: PipecatToneReaderBackchannelTag;
}

/** A Platt curve: `sigmoid(a * logit(p) + b)`. */
interface PlattCurve {
  a: number;
  b: number;
}

export interface PipecatToneReaderModelOptions {
  /**
   * `"fp16"` for the weights in 16 bits, which give the same tags at half the
   * size, or `"fp32"`. Default `"fp16"`.
   */
  precision?: PipecatToneReaderPrecision;
  /** The CPU threads for one read. Default 4. */
  threads?: number;
  /** The ONNX backend (default: `createOnnxBackend()`). */
  backend?: OnnxBackend | Promise<OnnxBackend>;
}

export interface PipecatToneReaderModelDownloadOptions
  extends PipecatToneReaderModelOptions,
    ModelDownloadOptions {
  /** The model's revision. Default `TONE_REVISION`. */
  revision?: string;
}

/** Pipecat Tone's reader model, on the CPU. */
export class PipecatToneReaderModel {
  readonly config: Config;
  readonly _tokenizer: Tokenizer;
  readonly _session: OnnxSession;
  readonly _emotionTemperature: number;
  readonly _moveTemperature: number;
  readonly _sarcasmCurve: PlattCurve | null;
  readonly _sarcasmThreshold: number;

  /**
   * Use a loaded model. Prefer `PipecatToneReaderModel.load()` or
   * `PipecatToneReaderModel.download()`.
   *
   * @param config The model's `config.json`.
   * @param tokenizer The model's tokenizer.
   * @param session The model's inference session.
   */
  constructor(config: Config, tokenizer: Tokenizer, session: OnnxSession) {
    this.config = config;
    this._tokenizer = tokenizer;
    this._session = session;
    const calibration = this.config.calibration || {};
    this._emotionTemperature = Number(calibration.emotion_temperature ?? 1.0);
    this._moveTemperature = Number(calibration.move_temperature ?? 1.0);
    this._sarcasmCurve = calibration.sarcasm ?? null;
    this._sarcasmThreshold = Number(this.config.sarcasm_tau_raw ?? 0.5);
  }

  /**
   * Load the model from a folder.
   *
   * @param modelDir A folder (a path or an `http(s):`/`file:` URL) with the
   *   model's `config.json`, `tokenizer.json` and ONNX file.
   * @param options `precision` (`"fp16"` for the weights in 16 bits, which give
   *   the same tags at half the size, or `"fp32"`), `threads` (the CPU threads
   *   for one read) and the ONNX `backend`.
   * @returns The model.
   */
  static async load(
    modelDir: string | URL,
    options: PipecatToneReaderModelOptions = {},
  ): Promise<PipecatToneReaderModel> {
    const precision = options.precision ?? "fp16";
    const threads = options.threads ?? 4;
    const file = (name: string) => _join(modelDir, name);
    const config = await _readJson(file("config.json"));
    // Truncation (`enable_truncation(max_len)`) is applied in `_encode`, and
    // tokenizers.js never pads (`no_padding()`).
    const tokenizer = new Tokenizer(await _readJson(file("tokenizer.json")), {});
    const sessionOptions: OnnxSessionOptions = {
      forceCpu: true,
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
    };
    const backend = await (options.backend ?? createOnnxBackend());
    const session = await backend.createSession(file(_TONE_MODEL_FILES[precision]), sessionOptions);
    return new PipecatToneReaderModel(config, tokenizer, session);
  }

  /**
   * Load the model from Hugging Face, downloading its files the first time.
   *
   * @param options `revision` (the model's revision), `precision` (`"fp16"` or
   *   `"fp32"`), `threads` (the CPU threads for one read), and where and how to
   *   download.
   * @returns The model.
   */
  static async download(
    options: PipecatToneReaderModelDownloadOptions = {},
  ): Promise<PipecatToneReaderModel> {
    const revision = options.revision ?? TONE_REVISION;
    const precision = options.precision ?? "fp16";
    const files = ["config.json", "tokenizer.json", _TONE_MODEL_FILES[precision]];
    const root = options.downloadRoot ?? (await modelCacheDir("tone"));
    const local = `${root}/${TONE_REPO.replace("/", "--")}@${revision}`;
    const endpoint = _endpoint(options);
    for (const name of files) {
      const path = `${_FOLDER}/${name}`;
      await downloadModelFile(_hfUrl(endpoint, TONE_REPO, revision, path), `${local}/${path}`, {
        fetch: options.fetch,
      });
    }
    return PipecatToneReaderModel.load(`${local}/${_FOLDER}`, options);
  }

  /** The emotions the model reads. */
  get emotions(): string[] {
    return this.config.emotions;
  }

  /** The moves the model reads, such as `asks` or `hedges`. */
  get moves(): string[] {
    return this.config.moves;
  }

  /**
   * Read one turn.
   *
   * @param text The turn.
   * @param previous The turn before it, if there is one.
   * @returns The model's tags, in its own form: `emotion`, `move`, `sarcasm`
   *   and `backchannel`.
   */
  async tag(text: string, previous: string | null = null): Promise<PipecatToneReaderTags> {
    let rendered = `"${_strip(text)}"`;
    if (previous && _strip(previous)) {
      rendered += ` Before: "${_strip(previous)}"`;
    }
    const ids = this._encode(rendered);
    const inputs: Record<string, OnnxTensor> = {
      input_ids: int64Tensor(
        BigInt64Array.from(ids, (id) => BigInt(id)),
        [1, ids.length],
      ),
      attention_mask: int64Tensor(new BigInt64Array(ids.length).fill(1n), [1, ids.length]),
    };
    const results = await this._session.run(inputs);
    // Upstream zips config["outputs"] with the session's outputs, in the model's order.
    const outputs: Record<string, number[]> = {};
    const names: string[] = this.config.outputs;
    names.forEach((name, i) => {
      const outputName = this._session.outputNames[i];
      const result = outputName !== undefined ? results[outputName] : undefined;
      if (result) outputs[name] = _firstRow(result);
    });

    const emotions = _softmax(outputs.emotion as number[], this._emotionTemperature);
    const moves = _softmax(outputs.move as number[], this._moveTemperature);
    const emotion: string = this.config.emotions[_argmax(emotions)];
    const intensity: string =
      this.config.intensities[_argmax(_softmax(outputs.emotion_intensity as number[]))];
    const rawSarcasm = _softmax(outputs.sarcasm as number[])[1] as number;
    const backchannel = _softmax(outputs.backchannel as number[])[1] as number;
    return {
      emotion: {
        label: emotion,
        intensity: emotion === "neutral" ? "low" : intensity,
        confidence: _round(Math.max(...emotions), 4),
        probabilities: _probabilities(this.config.emotions, emotions),
      },
      move: {
        label: this.config.moves[_argmax(moves)],
        confidence: _round(Math.max(...moves), 4),
        probabilities: _probabilities(this.config.moves, moves),
      },
      sarcasm: {
        sarcastic: rawSarcasm >= this._sarcasmThreshold,
        probability: _round(_platt(rawSarcasm, this._sarcasmCurve), 4),
      },
      backchannel: {
        is_backchannel: backchannel >= 0.5,
        probability: _round(backchannel, 4),
      },
    };
  }

  /**
   * Token ids for `text`, truncated to `config.max_len` as Python's
   * `tokenizer.enable_truncation(max_len)` does: the text's tokens are cut on
   * the right so that, with the special tokens added, they fit.
   */
  _encode(text: string): number[] {
    const maxLen: number = this.config.max_len;
    const full = this._tokenizer.encode(text);
    if (maxLen === undefined || maxLen === null || full.ids.length <= maxLen) return full.ids;
    const plain = this._tokenizer.encode(text, { add_special_tokens: false });
    const specials = full.ids.length - plain.ids.length;
    const kept = plain.tokens.slice(0, Math.max(0, maxLen - specials));
    // tokenizers.js has no truncation: re-run its post-processor on the kept tokens.
    // `post_processor` and `model.unk_token_id` exist at runtime but are not in
    // @huggingface/tokenizers' public types, hence the casts.
    const postProcessor = (
      this._tokenizer as unknown as {
        post_processor:
          | ((tokens: string[], pair: string[] | null, addSpecial: boolean) => { tokens: string[] })
          | null;
      }
    ).post_processor;
    const tokens = postProcessor ? postProcessor(kept, null, true).tokens : kept;
    const unk = (this._tokenizer.model as unknown as { unk_token_id?: number } | null)
      ?.unk_token_id;
    return tokens.map((t) => this._tokenizer.token_to_id(t) ?? unk ?? 0);
  }
}

/** Python's `str.strip()`: Unicode whitespace on both ends. */
function _strip(s: string): string {
  return s.replace(_PY_STRIP, "");
}

// Python's `str.isspace()` characters: JS `\s` plus U+001C-U+001F and U+0085,
// minus U+FEFF (which JS counts as whitespace and Python does not).
const _PY_WS =
  "\\t\\n\\v\\f\\r \\u001c-\\u001f\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const _PY_STRIP = new RegExp(`^[${_PY_WS}]+|[${_PY_WS}]+$`, "gu");

function _softmax(logits: readonly number[], temperature = 1.0): number[] {
  const z = logits.map((x) => x / temperature);
  const max = Math.max(...z);
  const e = z.map((x) => Math.exp(x - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

function _probabilities(
  labels: readonly string[],
  probabilities: readonly number[],
): Record<string, number> {
  const out: Record<string, number> = {};
  const n = Math.min(labels.length, probabilities.length);
  for (let i = 0; i < n; i++) out[labels[i] as string] = _round(probabilities[i] as number, 4);
  return out;
}

/** The calibrated chance, `sigmoid(a * logit(p) + b)`, or `p` without a curve. */
function _platt(p: number, curve: PlattCurve | null): number {
  if (!curve || Object.keys(curve).length === 0) return p;
  p = Math.min(Math.max(p, 1e-6), 1 - 1e-6);
  const z = curve.a * Math.log(p / (1 - p)) + curve.b;
  return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
}

// ---------------------------------------------------------------------------
// classifiers/voice/model.py
// ---------------------------------------------------------------------------

export const VOICE_REPO = "pipecat-ai/voice-reader";
export const VOICE_REVISION = "rc6";

/**
 * The audio the model hears: 16-bit mono PCM at this rate, and the last of it
 * up to this long.
 */
export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_WINDOW_SECS = 8.0;

const _VOICE_MODEL_FILES = { int8: "model.int8.onnx", fp32: "model.onnx" } as const;

/** Samples of audio in one frame of the model's features, and frames a second. */
const _HOP = 160;
const _FRAMES_PER_SEC = Math.floor(VOICE_SAMPLE_RATE / _HOP);

/** The weights' precision. */
export type PipecatVoiceReaderPrecision = keyof typeof _VOICE_MODEL_FILES;

/** The model's size. */
export type PipecatVoiceReaderVariant = "base" | "tiny";

export interface PipecatVoiceReaderModelOptions {
  /**
   * `"int8"` for the quantized weights, which read the same at a quarter of
   * the size, or `"fp32"`. Default `"int8"`.
   */
  precision?: PipecatVoiceReaderPrecision;
  /** The CPU threads for one read. Default 2. */
  threads?: number;
  /** The ONNX backend (default: `createOnnxBackend()`). */
  backend?: OnnxBackend | Promise<OnnxBackend>;
}

export interface PipecatVoiceReaderModelDownloadOptions
  extends PipecatVoiceReaderModelOptions,
    ModelDownloadOptions {
  /** The model's release on Hugging Face, or `"main"` for the latest. Default `VOICE_REVISION`. */
  revision?: string;
  /** The model's size, `"base"` or `"tiny"`. Default `"base"`. */
  variant?: PipecatVoiceReaderVariant;
}

/** What `PipecatVoiceReaderModel.read` gives: `tone` as the probability of each tone, and a number per other output. */
export type PipecatVoiceReaderValues = { tone: Record<string, number> } & Record<
  string,
  number | Record<string, number>
>;

/**
 * Pipecat Voice Reader's model, on the CPU.
 *
 * The model hears a clip of speech and gives one value for each of its
 * outputs, which its `config.json` names. Each value leaves the model
 * final, with its calibration applied.
 */
export class PipecatVoiceReaderModel {
  readonly config: Config;
  readonly _session: OnnxSession;
  readonly _outputs: string[];
  readonly _tones: string[];
  readonly _sarcasmThreshold: number;
  readonly _readFrames: number[];

  /**
   * Use a loaded model. Prefer `PipecatVoiceReaderModel.load()` or
   * `PipecatVoiceReaderModel.download()`.
   *
   * @param config The model's `config.json`.
   * @param session The model's inference session.
   * @param modelDir Where the model is from, for error messages.
   * @throws Error If the folder holds a model this class doesn't read.
   */
  constructor(config: Config, session: OnnxSession, modelDir = "") {
    this.config = config;
    this._session = session;
    _checkVoiceConfig(config, modelDir);
    this._outputs = Object.keys(config.outputs);
    this._tones = [...config.tones];
    this._sarcasmThreshold = Number(config.outputs.sarcasm?.threshold ?? 0.5);
    // The lengths the model reads, in frames of its features.
    const readSecs: number[] =
      config.read_secs && config.read_secs.length ? config.read_secs : [VOICE_WINDOW_SECS];
    this._readFrames = readSecs
      .map((secs) => _roundInt(Number(secs) * _FRAMES_PER_SEC))
      .sort((a, b) => a - b);
  }

  /**
   * Load the model from a folder.
   *
   * @param modelDir A folder (a path or an `http(s):`/`file:` URL) with the
   *   model's `config.json` and ONNX file.
   * @param options `precision` (`"int8"` for the quantized weights, which read
   *   the same at a quarter of the size, or `"fp32"`), `threads` (the CPU
   *   threads for one read) and the ONNX `backend`.
   * @returns The model.
   * @throws Error If the folder holds a model this class doesn't read.
   */
  static async load(
    modelDir: string | URL,
    options: PipecatVoiceReaderModelOptions = {},
  ): Promise<PipecatVoiceReaderModel> {
    const precision = options.precision ?? "int8";
    const threads = options.threads ?? 2;
    const file = (name: string) => _join(modelDir, name);
    const config = await _readJson(file("config.json"));
    // Upstream validates the config before it creates the (large) session;
    // the constructor checks again.
    _checkVoiceConfig(config, String(modelDir));
    const sessionOptions: OnnxSessionOptions = {
      forceCpu: true,
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
    };
    const backend = await (options.backend ?? createOnnxBackend());
    const session = await backend.createSession(
      file(_VOICE_MODEL_FILES[precision]),
      sessionOptions,
    );
    return new PipecatVoiceReaderModel(config, session, String(modelDir));
  }

  /**
   * Load the model from Hugging Face, downloading its files the first time.
   *
   * @param options `revision` (the model's release on Hugging Face, or
   *   `"main"` for the latest), `variant` (`"base"` or `"tiny"`), `precision`
   *   (`"int8"` or `"fp32"`), `threads` (the CPU threads for one read), and
   *   where and how to download.
   * @returns The model.
   * @throws Error If the release has no such variant.
   */
  static async download(
    options: PipecatVoiceReaderModelDownloadOptions = {},
  ): Promise<PipecatVoiceReaderModel> {
    const revision = options.revision ?? VOICE_REVISION;
    const variant = options.variant ?? "base";
    const precision = options.precision ?? "int8";
    const root = options.downloadRoot ?? (await modelCacheDir("voice-reader"));
    const local = `${root}/${VOICE_REPO.replace("/", "--")}@${revision}`;
    const endpoint = _endpoint(options);
    // The release's index names each variant's folder. Hugging Face counts
    // a download for each request of this file, so every load asks for it.
    const indexPath = await downloadModelFile(
      _hfUrl(endpoint, VOICE_REPO, revision, "config.json"),
      `${local}/config.json`,
      { fetch: options.fetch, force: true },
    );
    const index = await _readJson(indexPath);
    const variants: Record<string, { folder: string }> = index.variants;
    if (!Object.hasOwn(variants, variant)) {
      throw new Error(
        `${VOICE_REPO}@${revision} has no '${variant}' variant: one of ${Object.keys(variants).join(", ")}`,
      );
    }
    const folder = (variants[variant] as { folder: string }).folder;
    const files = ["config.json", _VOICE_MODEL_FILES[precision]];
    for (const name of files) {
      const path = `${folder}/${name}`;
      await downloadModelFile(_hfUrl(endpoint, VOICE_REPO, revision, path), `${local}/${path}`, {
        fetch: options.fetch,
      });
    }
    return PipecatVoiceReaderModel.load(`${local}/${folder}`, options);
  }

  /** The tones of voice the model tells apart. */
  get tones(): string[] {
    return [...this._tones];
  }

  /** The names of the values the model gives for a clip. */
  get outputs(): string[] {
    return [...this._outputs];
  }

  /** The `sarcasm` value from which the model's release counts a turn as sarcastic. */
  get sarcasmThreshold(): number {
    return this._sarcasmThreshold;
  }

  /**
   * Read one clip of speech.
   *
   * @param audio The clip, as 16-bit mono PCM at 16 kHz. Only its last 8
   *   seconds are read.
   * @returns One value per output: `tone` as the probability of each tone,
   *   and every other output as a number.
   */
  async read(audio: Uint8Array): Promise<PipecatVoiceReaderValues> {
    const pcm = audio.byteOffset % 2 === 0 ? audio : audio.slice();
    const int16 = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
    const windowLen = Math.floor(VOICE_WINDOW_SECS * VOICE_SAMPLE_RATE);
    const start = Math.max(int16.length - windowLen, 0);
    const n = int16.length - start;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = (int16[start + i] as number) / 32768.0;
    const window = new Float32Array(windowLen);
    if (n) {
      // The model was trained on speech followed by silence, so the clip
      // goes first. It goes without its own mean, so a microphone's DC
      // offset doesn't lift the silence after it off zero.
      let sum = 0;
      for (let i = 0; i < n; i++) sum += samples[i] as number;
      const mean = Math.fround(sum / n);
      for (let i = 0; i < n; i++) window[i] = (samples[i] as number) - mean;
    }
    // Row-major (80, 800).
    const features = computeWhisperLogMelFeatures(window, { doNormalize: true });
    const totalFrames = features.length / _N_MELS;
    // The model reads the shortest of its lengths that holds the clip, so a
    // short clip costs a short read.
    const clipFrames = Math.max(Math.ceil(n / _HOP), 1);
    const frames = Math.min(
      this._readFrames.find((f) => clipFrames <= f) ?? (this._readFrames.at(-1) as number),
      totalFrames,
    );
    const input = new Float32Array(_N_MELS * frames);
    for (let m = 0; m < _N_MELS; m++) {
      input.set(features.subarray(m * totalFrames, m * totalFrames + frames), m * frames);
    }
    const results = await this._session.run({
      input_features: float32Tensor(input, [1, _N_MELS, frames]),
    });
    const values: Record<string, number[]> = {};
    this._outputs.forEach((name, i) => {
      const outputName = this._session.outputNames[i];
      const result = outputName !== undefined ? results[outputName] : undefined;
      if (result) values[name] = _firstRow(result);
    });
    const toneValues = values.tone as number[];
    delete values.tone;
    const tone: Record<string, number> = {};
    const count = Math.min(this._tones.length, toneValues.length);
    for (let i = 0; i < count; i++) tone[this._tones[i] as string] = toneValues[i] as number;
    const out: PipecatVoiceReaderValues = { tone };
    for (const [name, value] of Object.entries(values)) out[name] = value[0] as number;
    return out;
  }
}

/** Throws if `config` is from a model `PipecatVoiceReaderModel` doesn't read. */
function _checkVoiceConfig(config: Config, modelDir: string): void {
  if (
    config.outputs === null ||
    typeof config.outputs !== "object" ||
    Array.isArray(config.outputs)
  ) {
    throw new Error(`${modelDir}: a release before rc4, whose values need calibrating`);
  }
  const windowSecs = Number(config.window_secs ?? VOICE_WINDOW_SECS);
  if (windowSecs !== VOICE_WINDOW_SECS) {
    throw new Error(
      `${modelDir}: the model reads ${windowSecs}s windows, ` +
        `and its features are computed over ${VOICE_WINDOW_SECS}s`,
    );
  }
}

/** The mel bins of the model's features. */
const _N_MELS = 80;
