// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/zoom_ai/realtime/events.py

/**
 * Session configuration models for the Zoom Voice Agent API.
 *
 * The Voice Agent's events follow the OpenAI Realtime protocol, so server events
 * are parsed with `@pipedog/openai/realtime/events`. Its session
 * configuration is Zoom's own, grouped by stage of the voice loop:
 *
 * - `Listen`: the caller's audio, its format and transcription.
 * - `Think`: the model, its instructions and tools.
 * - `Speak`: the agent's audio, its format and voice.
 *
 * Only the fields a caller sets are sent; anything left unset takes the server's
 * default. Turn detection, noise reduction, barge-in and history trimming are
 * built in and not configurable.
 *
 * See https://developers.zoom.us/docs/ai-services/voice-agent/live-mode/
 *
 * Porting notes:
 * - Upstream models are pydantic `BaseModel`s whose `model_dump(exclude_unset=True)`
 *   sends only the fields a caller set. Here each model extends the small `ZoomModel`
 *   below: fields are camelCase and the constructor takes one options object (a field
 *   is "set" when its option is given, `null` included, and not `undefined`), while
 *   `modelValidate()` reads and `modelDump()` writes the upstream snake_case wire keys.
 * - DIVERGENCE: pydantic marks a field as set when it is assigned; here assign
 *   through `update({ ... })`, which assigns and marks the fields as set.
 * - Validation is reduced to what the service relies on: required fields and the
 *   `type` literals raise `ValidationError`; value types are not checked.
 * - `model_copy()` is `modelCopy()`; `model_fields_set` is `fieldsSet`.
 */

type Dict = Record<string, any>;

/** Raised when data does not match a model, like pydantic's `ValidationError`. */
export class ValidationError extends Error {
  override name = "ValidationError";
}

/** Options for `ZoomModel.modelDump()`. */
export interface ModelDumpOptions {
  /** Leave out fields that were not set (pydantic's `exclude_unset`). */
  excludeUnset?: boolean;
  /** Leave out fields whose value is `null` (pydantic's `exclude_none`). */
  excludeNone?: boolean;
  /** Field names to leave out (pydantic's `exclude`). */
  exclude?: Iterable<string>;
}

function camelToSnake(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function isPlainObject(value: unknown): value is Dict {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// The fields each model instance had set, kept off the instance so they are
// not taken for declared fields.
const fieldsSetOf = new WeakMap<object, Set<string>>();

function dumpValue(value: unknown, options: ModelDumpOptions): unknown {
  if (value instanceof ZoomModel) {
    // `exclude` applies to the top-level model only.
    return value.modelDump({
      excludeUnset: options.excludeUnset,
      excludeNone: options.excludeNone,
    });
  }
  if (Array.isArray(value)) return value.map((v) => dumpValue(v, options));
  return value;
}

/**
 * Base of the models in this module (pydantic's `BaseModel` with `_ZoomModel`'s `type` handling).
 *
 * Fields are the instance's own properties, in declaration order.
 */
export abstract class ZoomModel {
  /** Fields that count as set whatever the caller passes (upstream's `model_post_init`). */
  static _alwaysSet: readonly string[] = [];
  /** Fields left out of `toString()`, as pydantic's `Field(repr=False)`. */
  static _hiddenInRepr: readonly string[] = [];

  constructor(options: object = {}) {
    const set = new Set<string>();
    for (const [name, value] of Object.entries(options)) {
      if (value !== undefined) set.add(name);
    }
    for (const name of (new.target as typeof ZoomModel)._alwaysSet) set.add(name);
    fieldsSetOf.set(this, set);
  }

  /**
   * Validate wire data (snake_case keys) into a model (pydantic's
   * `model_validate`). An instance of the model is returned as is.
   *
   * @param data The wire data.
   * @returns The model.
   * @throws ValidationError If `data` isn't a dict or an instance of the model.
   */
  static modelValidate<T extends ZoomModel>(this: new (options: any) => T, data: unknown): T {
    // biome-ignore lint/complexity/noThisInStatic: polymorphic static, like pydantic's classmethod.
    if (data instanceof this) return data;
    if (!isPlainObject(data)) {
      throw new ValidationError(
        // biome-ignore lint/complexity/noThisInStatic: polymorphic static.
        `1 validation error for ${this.name}\n  Input should be a valid dictionary or instance of ${this.name}`,
      );
    }
    const options: Dict = {};
    for (const [key, value] of Object.entries(data)) {
      options[snakeToCamel(key)] = value;
    }
    return new this(options);
  }

  /** The names of the fields that were set (pydantic's `model_fields_set`). */
  get fieldsSet(): ReadonlySet<string> {
    return fieldsSetOf.get(this) as Set<string>;
  }

  /**
   * Assign fields and mark them as set (what assigning an attribute does in pydantic).
   *
   * @param fields The fields to assign, by camelCase name.
   */
  update(fields: Partial<this>): void {
    const set = fieldsSetOf.get(this) as Set<string>;
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      (this as Dict)[name] = value;
      set.add(name);
    }
  }

  /**
   * Serialize the model to a plain object with the wire (snake_case) keys
   * (pydantic's `model_dump`).
   *
   * @param options.excludeUnset Leave out fields that were not set.
   * @param options.excludeNone Leave out fields whose value is `null`.
   * @param options.exclude Field names to leave out.
   * @returns The wire form.
   */
  modelDump(options: ModelDumpOptions = {}): Dict {
    const exclude = new Set(options.exclude ?? []);
    const set = this.fieldsSet;
    const out: Dict = {};
    for (const [name, value] of Object.entries(this)) {
      if (value === undefined || exclude.has(name)) continue;
      if (options.excludeUnset && !set.has(name)) continue;
      if (options.excludeNone && value === null) continue;
      out[camelToSnake(name)] = dumpValue(value, options);
    }
    return out;
  }

  /** JSON form: the wire dump. */
  toJSON(): Dict {
    return this.modelDump();
  }

  /**
   * Shallow copy of the model, with the same fields set (pydantic's `model_copy`).
   *
   * @returns The copy.
   */
  modelCopy(): this {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    fieldsSetOf.set(copy, new Set(this.fieldsSet));
    return copy;
  }

  /** pydantic's `__repr__`: `Name(field=value, ...)`, without the fields kept out of it. */
  toString(): string {
    const hidden = (this.constructor as typeof ZoomModel)._hiddenInRepr;
    const args: string[] = [];
    for (const [name, value] of Object.entries(this)) {
      if (value === undefined || hidden.includes(name)) continue;
      args.push(`${camelToSnake(name)}=${pyRepr(value)}`);
    }
    return `${this.constructor.name}(${args.join(", ")})`;
  }
}

/** A value as Python's `repr()` prints it. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string")
    return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  if (value instanceof ZoomModel) return value.toString();
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isPlainObject(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

/** Check a `Literal[...]` field. */
function literal<T extends string>(
  value: unknown,
  allowed: readonly T[],
  model: string,
  field: string,
): T {
  if (!allowed.includes(value as T)) {
    throw new ValidationError(
      `1 validation error for ${model}\n${field}\n  Input should be ${allowed
        .map((a) => `'${a}'`)
        .join(", ")}`,
    );
  }
  return value as T;
}

/** A required field. */
function required<T>(value: T | undefined, model: string, field: string): T {
  if (value === undefined) {
    throw new ValidationError(`1 validation error for ${model}\n${field}\n  Field required`);
  }
  return value;
}

/** A nested model field: an instance is kept, wire data is validated into the model. */
function nested<T extends ZoomModel>(
  cls: new (options: any) => T,
  value: T | Dict | null | undefined,
): T | null {
  if (value === null || value === undefined) return null;
  return (cls as unknown as { modelValidate(data: unknown): T }).modelValidate(value);
}

export interface AudioFormatOptions {
  type?: "pcm16";
  rate?: number | null;
}

/**
 * Audio encoding for one direction of the session.
 *
 * - `type`: `"pcm16"`: mono, signed 16-bit little-endian PCM.
 * - `rate`: Sample rate in Hz.
 */
export class AudioFormat extends ZoomModel {
  static override _alwaysSet = ["type"];

  type: "pcm16";
  rate: number | null;

  constructor(options: AudioFormatOptions = {}) {
    super(options);
    this.type = literal(options.type ?? "pcm16", ["pcm16"], "AudioFormat", "type");
    this.rate = options.rate ?? null;
  }
}

export interface VocabularyOptions {
  phrases: string[];
}

/**
 * Words and phrases that customize recognition.
 *
 * - `phrases`: Names and terms to recognize, such as product names.
 */
export class Vocabulary extends ZoomModel {
  phrases: string[];

  constructor(options: VocabularyOptions) {
    super(options);
    this.phrases = required(options.phrases, "Vocabulary", "phrases");
  }
}

export interface TranscriptionOptions {
  language?: string | null;
  vocabulary?: Vocabulary | Dict | null;
}

/**
 * Transcription of the caller's audio.
 *
 * - `language`: Language of the caller, for example `"en"`.
 * - `vocabulary`: Words and phrases that customize recognition.
 */
export class Transcription extends ZoomModel {
  language: string | null;
  vocabulary: Vocabulary | null;

  constructor(options: TranscriptionOptions = {}) {
    super(options);
    this.language = options.language ?? null;
    this.vocabulary = nested(Vocabulary, options.vocabulary);
  }
}

export interface ListenOptions {
  format?: AudioFormat | Dict | null;
  transcription?: Transcription | Dict | null;
}

/**
 * How the agent listens to the caller.
 *
 * - `format`: Input audio encoding. The service sets it from the pipeline's
 *   input sample rate.
 * - `transcription`: Speech recognition settings.
 */
export class Listen extends ZoomModel {
  format: AudioFormat | null;
  transcription: Transcription | null;

  constructor(options: ListenOptions = {}) {
    super(options);
    this.format = nested(AudioFormat, options.format);
    this.transcription = nested(Transcription, options.transcription);
  }
}

export interface ProviderOptions {
  type?: "zoom" | "openai" | "anthropic";
  model?: string | null;
  headers?: Record<string, string> | null;
  metadata?: Dict | null;
}

/**
 * The model behind the agent.
 *
 * - `type`: `"zoom"` for a Zoom-hosted model, or `"openai"` / `"anthropic"`
 *   to use your own key for that provider's model.
 * - `model`: Model ID, for example `"gemma-4"`.
 * - `headers`: Headers for the provider, such as `{ "X-Api-Key": "..." }` with
 *   your own provider key. Required for `"openai"` and `"anthropic"`. Left out
 *   of the model's `toString()`, so the key isn't logged.
 * - `metadata`: The provider model's limits, such as `context_window` and
 *   `max_output_tokens`.
 */
export class Provider extends ZoomModel {
  static override _alwaysSet = ["type"];
  static override _hiddenInRepr = ["headers"];

  type: "zoom" | "openai" | "anthropic";
  model: string | null;
  headers: Record<string, string> | null;
  metadata: Dict | null;

  constructor(options: ProviderOptions = {}) {
    super(options);
    this.type = literal(
      options.type ?? "zoom",
      ["zoom", "openai", "anthropic"],
      "Provider",
      "type",
    );
    this.model = options.model ?? null;
    this.headers = options.headers ?? null;
    this.metadata = options.metadata ?? null;
  }
}

export interface ThinkOptions {
  provider?: Provider | Dict | null;
  instructions?: string | null;
  tools?: Dict[] | null;
  toolChoice?: string | Dict | null;
  responseTokenLimit?: number | "inf" | null;
  reasoning?: Dict | null;
}

/**
 * How the agent decides what to say.
 *
 * - `provider`: The model behind the agent.
 * - `instructions`: System instructions.
 * - `tools`: Function tools the agent may call: `{"type": "function", "name",
 *   "description", "parameters"}`.
 * - `toolChoice`: `"auto"`, `"none"` or `"required"`.
 * - `responseTokenLimit`: Output token cap per response, or `"inf"`.
 * - `reasoning`: Reasoning configuration, for example `{ effort: "low" }`.
 */
export class Think extends ZoomModel {
  provider: Provider | null;
  instructions: string | null;
  tools: Dict[] | null;
  toolChoice: string | Dict | null;
  responseTokenLimit: number | "inf" | null;
  reasoning: Dict | null;

  constructor(options: ThinkOptions = {}) {
    super(options);
    this.provider = nested(Provider, options.provider);
    this.instructions = options.instructions ?? null;
    this.tools = options.tools ?? null;
    this.toolChoice = options.toolChoice ?? null;
    this.responseTokenLimit = options.responseTokenLimit ?? null;
    this.reasoning = options.reasoning ?? null;
  }
}

export interface SpeakOptions {
  format?: AudioFormat | Dict | null;
  voice?: string | null;
}

/**
 * How the agent speaks.
 *
 * - `format`: Output audio encoding. The Voice Agent speaks 16 kHz PCM16.
 * - `voice`: Voice ID, for example `"jenna"` (the default). See the Voice
 *   Agent docs for the list.
 */
export class Speak extends ZoomModel {
  format: AudioFormat | null;
  voice: string | null;

  constructor(options: SpeakOptions = {}) {
    super(options);
    this.format = nested(AudioFormat, options.format);
    this.voice = options.voice ?? null;
  }
}

export interface SessionPropertiesOptions {
  listen?: Listen | Dict | null;
  think?: Think | Dict | null;
  speak?: Speak | Dict | null;
}

/**
 * A Voice Agent session configuration (the `session` of `session.update`).
 *
 * - `listen`: Input audio settings.
 * - `think`: Model settings.
 * - `speak`: Output audio settings, or `null` for text-only replies.
 */
export class SessionProperties extends ZoomModel {
  listen: Listen | null;
  think: Think | null;
  speak: Speak | null;

  constructor(options: SessionPropertiesOptions = {}) {
    super(options);
    this.listen = nested(Listen, options.listen);
    this.think = nested(Think, options.think);
    this.speak = nested(Speak, options.speak);
  }
}

export interface SessionUpdateEventOptions {
  type?: "session.update";
  session: SessionProperties | Dict;
}

/**
 * The `session.update` client event.
 *
 * - `type`: Always `"session.update"`.
 * - `session`: The session configuration to apply.
 */
export class SessionUpdateEvent extends ZoomModel {
  static override _alwaysSet = ["type"];

  type: "session.update";
  session: SessionProperties;

  constructor(options: SessionUpdateEventOptions) {
    super(options);
    this.type = literal(
      options.type ?? "session.update",
      ["session.update"],
      "SessionUpdateEvent",
      "type",
    );
    this.session = SessionProperties.modelValidate(
      required(options.session, "SessionUpdateEvent", "session"),
    );
  }

  /**
   * The event as sent, with unset fields omitted.
   *
   * @returns The wire form.
   */
  toWire(): Dict {
    return this.modelDump({ excludeUnset: true });
  }
}
