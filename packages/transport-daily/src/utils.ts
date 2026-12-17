// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/daily/utils.py

/**
 * Daily REST Helpers.
 *
 * Methods that wrap the Daily API to create rooms, check room URLs, get meeting
 * tokens, and manage SIP clients.
 *
 * DIVERGENCES from upstream:
 *
 * - Upstream's pydantic models become classes with an options constructor, camelCase
 *   members, `modelDump()` (the wire dict: snake_case keys, `None`/`null` fields left out,
 *   as `model_dump(exclude_none=True)`) and a static `fromJSON()` that validates a response
 *   (throwing like pydantic's `ValidationError`).
 * - `aiohttp_session` is replaced by an optional `fetch` function (default: the global
 *   `fetch`), so the helper runs on every runtime and tests can inject a fake.
 */

import { abortable, currentSignal, rethrowIfCancelled, time } from "@pipedog/asyncio";
import { pyJsonDumps } from "@pipedog/core/utils/py_json";

type Json = Record<string, unknown>;

/** Recording settings accepted by Daily rooms and meeting tokens. */
export type DailyRecordingType = "cloud" | "cloud-audio-only" | "local" | "raw-tracks";

const RECORDING_TYPES: readonly string[] = ["cloud", "cloud-audio-only", "local", "raw-tracks"];

/** Raised (as an `Error`) when an API response does not match a model, like pydantic's ValidationError. */
class ValidationError extends Error {
  constructor(model: string, field: string, expected: string) {
    super(`${model}.${field}: expected ${expected}`);
    this.name = "ValidationError";
  }
}

type Check = "string" | "number" | "boolean" | "object" | "array" | "recording" | "privacy";

function _isCheck(v: unknown, check: Check): boolean {
  switch (check) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number";
    case "boolean":
      return typeof v === "boolean";
    case "object":
      return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array":
      return Array.isArray(v);
    case "recording":
      return typeof v === "string" && RECORDING_TYPES.includes(v);
    case "privacy":
      return v === "private" || v === "public";
  }
}

/** Require `data[key]` to be present and of the given type. */
function _required(model: string, data: Json, key: string, check: Check): unknown {
  const v = data[key];
  if (!_isCheck(v, check)) throw new ValidationError(model, key, check);
  return v;
}

/** Return `data[key]`, or null when absent/null; throw if present with the wrong type. */
function _optional(model: string, data: Json, key: string, check: Check): unknown {
  const v = data[key];
  if (v === undefined || v === null) return null;
  if (!_isCheck(v, check)) throw new ValidationError(model, key, check);
  return v;
}

/** Return `data[key]` when present, else `fallback` (a field with a non-None default). */
function _withDefault(model: string, data: Json, key: string, check: Check, fallback: unknown) {
  const v = data[key];
  if (v === undefined) return fallback;
  if (!_isCheck(v, check)) throw new ValidationError(model, key, check);
  return v;
}

function _asRecord(model: string, value: unknown): Json {
  if (!_isCheck(value, "object")) throw new ValidationError(model, "<root>", "object");
  return value as Json;
}

/** Drop null/undefined values (`model_dump(exclude_none=True)` for one level). */
function _compact(entries: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(entries)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

/** Options for {@link DailyRoomSipParams}. */
export interface DailyRoomSipParamsOptions {
  displayName?: string;
  video?: boolean;
  sipMode?: string;
  numEndpoints?: number;
  codecs?: Record<string, string[]> | null;
  provider?: string | null;
}

/**
 * SIP configuration parameters for Daily rooms.
 *
 * Parameters:
 * - displayName: Name shown for the SIP endpoint.
 * - video: Whether video is enabled for SIP.
 * - sipMode: SIP connection mode, typically 'dial-in'.
 * - numEndpoints: Number of allowed SIP endpoints.
 * - codecs: Codecs to support for audio and video. If null, uses Daily defaults.
 *   Example: {"audio": ["OPUS"], "video": ["H264"]}
 * - provider: Optional SIP provider name (defaults to null). Example: "daily"
 */
export class DailyRoomSipParams {
  displayName: string;
  video: boolean;
  sipMode: string;
  numEndpoints: number;
  codecs: Record<string, string[]> | null;
  provider: string | null;

  constructor(options: DailyRoomSipParamsOptions = {}) {
    this.displayName = options.displayName ?? "sw-sip-dialin";
    this.video = options.video ?? false;
    this.sipMode = options.sipMode ?? "dial-in";
    this.numEndpoints = options.numEndpoints ?? 1;
    this.codecs = options.codecs ?? null;
    this.provider = options.provider ?? null;
  }

  static fromJSON(value: unknown): DailyRoomSipParams {
    const m = "DailyRoomSipParams";
    const d = _asRecord(m, value);
    return new DailyRoomSipParams({
      displayName: _withDefault(m, d, "display_name", "string", undefined) as string | undefined,
      video: _withDefault(m, d, "video", "boolean", undefined) as boolean | undefined,
      sipMode: _withDefault(m, d, "sip_mode", "string", undefined) as string | undefined,
      numEndpoints: _withDefault(m, d, "num_endpoints", "number", undefined) as number | undefined,
      codecs: _optional(m, d, "codecs", "object") as Record<string, string[]> | null,
      provider: _optional(m, d, "provider", "string") as string | null,
    });
  }

  /** The wire dict (snake_case keys, null fields left out). */
  modelDump(): Json {
    return _compact({
      display_name: this.displayName,
      video: this.video,
      sip_mode: this.sipMode,
      num_endpoints: this.numEndpoints,
      codecs: this.codecs,
      provider: this.provider,
    });
  }
}

/** Options for {@link RecordingsBucketConfig} and {@link TranscriptionBucketConfig}. */
export interface BucketConfigOptions {
  bucketName: string;
  bucketRegion: string;
  assumeRoleArn: string;
  allowApiAccess?: boolean;
}

/**
 * Configuration for storing Daily recordings in a custom S3 bucket.
 *
 * Refer to the Daily API documentation for more information:
 * https://docs.daily.co/guides/products/live-streaming-recording/storing-recordings-in-a-custom-s3-bucket
 *
 * Parameters:
 * - bucketName: Name of the S3 bucket for storing recordings.
 * - bucketRegion: AWS region where the S3 bucket is located.
 * - assumeRoleArn: ARN of the IAM role to assume for S3 access.
 * - allowApiAccess: Whether to allow API access to the recordings.
 */
export class RecordingsBucketConfig {
  bucketName: string;
  bucketRegion: string;
  assumeRoleArn: string;
  allowApiAccess: boolean;

  constructor(options: BucketConfigOptions) {
    this.bucketName = options.bucketName;
    this.bucketRegion = options.bucketRegion;
    this.assumeRoleArn = options.assumeRoleArn;
    this.allowApiAccess = options.allowApiAccess ?? false;
  }

  static fromJSON(value: unknown): RecordingsBucketConfig {
    return new RecordingsBucketConfig(_bucketOptions("RecordingsBucketConfig", value));
  }

  /** The wire dict (snake_case keys). */
  modelDump(): Json {
    return _bucketDump(this);
  }
}

/**
 * Configuration for storing Daily transcription in a custom S3 bucket.
 *
 * Refer to the Daily API documentation for more information:
 * https://docs.daily.co/guides/products/live-streaming-recording/storing-recordings-in-a-custom-s3-bucket
 *
 * Parameters:
 * - bucketName: Name of the S3 bucket for storing transcription.
 * - bucketRegion: AWS region where the S3 bucket is located.
 * - assumeRoleArn: ARN of the IAM role to assume for S3 access.
 * - allowApiAccess: Whether to allow API access to the transcription.
 */
export class TranscriptionBucketConfig {
  bucketName: string;
  bucketRegion: string;
  assumeRoleArn: string;
  allowApiAccess: boolean;

  constructor(options: BucketConfigOptions) {
    this.bucketName = options.bucketName;
    this.bucketRegion = options.bucketRegion;
    this.assumeRoleArn = options.assumeRoleArn;
    this.allowApiAccess = options.allowApiAccess ?? false;
  }

  static fromJSON(value: unknown): TranscriptionBucketConfig {
    return new TranscriptionBucketConfig(_bucketOptions("TranscriptionBucketConfig", value));
  }

  /** The wire dict (snake_case keys). */
  modelDump(): Json {
    return _bucketDump(this);
  }
}

function _bucketOptions(model: string, value: unknown): BucketConfigOptions {
  const d = _asRecord(model, value);
  return {
    bucketName: _required(model, d, "bucket_name", "string") as string,
    bucketRegion: _required(model, d, "bucket_region", "string") as string,
    assumeRoleArn: _required(model, d, "assume_role_arn", "string") as string,
    allowApiAccess: _withDefault(model, d, "allow_api_access", "boolean", undefined) as
      | boolean
      | undefined,
  };
}

function _bucketDump(c: BucketConfigOptions): Json {
  return {
    bucket_name: c.bucketName,
    bucket_region: c.bucketRegion,
    assume_role_arn: c.assumeRoleArn,
    allow_api_access: c.allowApiAccess ?? false,
  };
}

/** Options for {@link DailyRoomProperties}. */
export interface DailyRoomPropertiesOptions {
  exp?: number | null;
  enableChat?: boolean;
  enablePrejoinUi?: boolean;
  enableEmojiReactions?: boolean;
  ejectAtRoomExp?: boolean;
  enableDialout?: boolean | null;
  enableRecording?: DailyRecordingType | null;
  enableTranscriptionStorage?: boolean | null;
  geo?: string | null;
  maxParticipants?: number | null;
  recordingsBucket?: RecordingsBucketConfig | null;
  transcriptionBucket?: TranscriptionBucketConfig | null;
  sip?: DailyRoomSipParams | null;
  sipUri?: Record<string, unknown> | null;
  startVideoOff?: boolean;
  /** Extra properties passed through to the API as-is (pydantic `extra="allow"`), by wire name. */
  extra?: Record<string, unknown>;
}

/**
 * Properties for configuring a Daily room.
 *
 * Reference: https://docs.daily.co/reference/rest-api/rooms/create-room#properties
 *
 * Parameters:
 * - exp: Optional Unix epoch timestamp for room expiration (e.g., time() + 300 for 5 minutes).
 * - enableChat: Whether chat is enabled in the room.
 * - enablePrejoinUi: Whether the pre-join UI is enabled.
 * - enableEmojiReactions: Whether emoji reactions are enabled.
 * - ejectAtRoomExp: Whether to remove participants when room expires.
 * - enableDialout: Whether SIP dial-out is enabled.
 * - enableRecording: Recording settings ('cloud', 'cloud-audio-only', 'local', 'raw-tracks').
 * - enableTranscriptionStorage: Whether transcription storage is enabled.
 * - geo: Geographic region for room.
 * - maxParticipants: Maximum number of participants allowed in the room.
 * - recordingsBucket: Configuration for custom S3 bucket recordings.
 * - transcriptionBucket: Configuration for custom S3 bucket transcription.
 * - sip: SIP configuration parameters.
 * - sipUri: SIP URI information returned by Daily.
 * - startVideoOff: Whether video is off by default.
 */
export class DailyRoomProperties {
  exp: number | null;
  enableChat: boolean;
  enablePrejoinUi: boolean;
  enableEmojiReactions: boolean;
  ejectAtRoomExp: boolean;
  enableDialout: boolean | null;
  enableRecording: DailyRecordingType | null;
  enableTranscriptionStorage: boolean | null;
  geo: string | null;
  maxParticipants: number | null;
  recordingsBucket: RecordingsBucketConfig | null;
  transcriptionBucket: TranscriptionBucketConfig | null;
  sip: DailyRoomSipParams | null;
  sipUri: Record<string, unknown> | null;
  startVideoOff: boolean;
  /** Extra properties (pydantic `extra="allow"`), keyed by wire name. */
  extra: Record<string, unknown>;

  constructor(options: DailyRoomPropertiesOptions = {}) {
    this.exp = options.exp ?? null;
    this.enableChat = options.enableChat ?? false;
    this.enablePrejoinUi = options.enablePrejoinUi ?? false;
    this.enableEmojiReactions = options.enableEmojiReactions ?? false;
    this.ejectAtRoomExp = options.ejectAtRoomExp ?? false;
    this.enableDialout = options.enableDialout ?? null;
    this.enableRecording = options.enableRecording ?? null;
    this.enableTranscriptionStorage = options.enableTranscriptionStorage ?? null;
    this.geo = options.geo ?? null;
    this.maxParticipants = options.maxParticipants ?? null;
    this.recordingsBucket = options.recordingsBucket ?? null;
    this.transcriptionBucket = options.transcriptionBucket ?? null;
    this.sip = options.sip ?? null;
    this.sipUri = options.sipUri ?? null;
    this.startVideoOff = options.startVideoOff ?? false;
    this.extra = options.extra ?? {};
  }

  /**
   * Get the SIP endpoint URI if available.
   *
   * @returns SIP endpoint URI or empty string if not available.
   */
  get sipEndpoint(): string {
    if (!this.sipUri || Object.keys(this.sipUri).length === 0) {
      return "";
    }
    return `sip:${this.sipUri.endpoint}`;
  }

  static fromJSON(value: unknown): DailyRoomProperties {
    const m = "DailyRoomProperties";
    const d = _asRecord(m, value);
    const known = new Set([
      "exp",
      "enable_chat",
      "enable_prejoin_ui",
      "enable_emoji_reactions",
      "eject_at_room_exp",
      "enable_dialout",
      "enable_recording",
      "enable_transcription_storage",
      "geo",
      "max_participants",
      "recordings_bucket",
      "transcription_bucket",
      "sip",
      "sip_uri",
      "start_video_off",
    ]);
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) {
      if (!known.has(k)) extra[k] = v;
    }
    const recordings = _optional(m, d, "recordings_bucket", "object");
    const transcription = _optional(m, d, "transcription_bucket", "object");
    const sip = _optional(m, d, "sip", "object");
    return new DailyRoomProperties({
      exp: _optional(m, d, "exp", "number") as number | null,
      enableChat: _withDefault(m, d, "enable_chat", "boolean", undefined) as boolean | undefined,
      enablePrejoinUi: _withDefault(m, d, "enable_prejoin_ui", "boolean", undefined) as
        | boolean
        | undefined,
      enableEmojiReactions: _withDefault(m, d, "enable_emoji_reactions", "boolean", undefined) as
        | boolean
        | undefined,
      ejectAtRoomExp: _withDefault(m, d, "eject_at_room_exp", "boolean", undefined) as
        | boolean
        | undefined,
      enableDialout: _optional(m, d, "enable_dialout", "boolean") as boolean | null,
      enableRecording: _optional(
        m,
        d,
        "enable_recording",
        "recording",
      ) as DailyRecordingType | null,
      enableTranscriptionStorage: _optional(m, d, "enable_transcription_storage", "boolean") as
        | boolean
        | null,
      geo: _optional(m, d, "geo", "string") as string | null,
      maxParticipants: _optional(m, d, "max_participants", "number") as number | null,
      recordingsBucket: recordings ? RecordingsBucketConfig.fromJSON(recordings) : null,
      transcriptionBucket: transcription ? TranscriptionBucketConfig.fromJSON(transcription) : null,
      sip: sip ? DailyRoomSipParams.fromJSON(sip) : null,
      sipUri: _optional(m, d, "sip_uri", "object") as Record<string, unknown> | null,
      startVideoOff: _withDefault(m, d, "start_video_off", "boolean", undefined) as
        | boolean
        | undefined,
      extra,
    });
  }

  /** The wire dict (snake_case keys, null fields left out, extras included). */
  modelDump(): Json {
    return {
      ..._compact({
        exp: this.exp,
        enable_chat: this.enableChat,
        enable_prejoin_ui: this.enablePrejoinUi,
        enable_emoji_reactions: this.enableEmojiReactions,
        eject_at_room_exp: this.ejectAtRoomExp,
        enable_dialout: this.enableDialout,
        enable_recording: this.enableRecording,
        enable_transcription_storage: this.enableTranscriptionStorage,
        geo: this.geo,
        max_participants: this.maxParticipants,
        recordings_bucket: this.recordingsBucket?.modelDump(),
        transcription_bucket: this.transcriptionBucket?.modelDump(),
        sip: this.sip?.modelDump(),
        sip_uri: this.sipUri,
        start_video_off: this.startVideoOff,
      }),
      ..._compact(this.extra),
    };
  }
}

/** Options for {@link DailyRoomParams}. */
export interface DailyRoomParamsOptions {
  name?: string | null;
  privacy?: "private" | "public";
  properties?: DailyRoomProperties;
}

/**
 * Parameters for creating a Daily room.
 *
 * Parameters:
 * - name: Optional custom name for the room.
 * - privacy: Room privacy setting ('private' or 'public').
 * - properties: Room configuration properties.
 */
export class DailyRoomParams {
  name: string | null;
  privacy: "private" | "public";
  properties: DailyRoomProperties;

  constructor(options: DailyRoomParamsOptions = {}) {
    this.name = options.name ?? null;
    this.privacy = options.privacy ?? "public";
    this.properties = options.properties ?? new DailyRoomProperties();
  }

  /** The wire dict (snake_case keys, null fields left out). */
  modelDump(): Json {
    return _compact({
      name: this.name,
      privacy: this.privacy,
      properties: this.properties.modelDump(),
    });
  }
}

/** Options for {@link DailyRoomObject}. */
export interface DailyRoomObjectOptions {
  id: string;
  name: string;
  apiCreated: boolean;
  privacy: string;
  url: string;
  createdAt: string;
  config: DailyRoomProperties;
}

/**
 * Represents a Daily room returned by the API.
 *
 * Parameters:
 * - id: Unique room identifier.
 * - name: Room name.
 * - apiCreated: Whether room was created via API.
 * - privacy: Room privacy setting ('private' or 'public').
 * - url: Full URL for joining the room.
 * - createdAt: Timestamp of room creation in ISO 8601 format (e.g., "2019-01-26T09:01:22.000Z").
 * - config: Room configuration properties.
 */
export class DailyRoomObject {
  id: string;
  name: string;
  apiCreated: boolean;
  privacy: string;
  url: string;
  createdAt: string;
  config: DailyRoomProperties;

  constructor(options: DailyRoomObjectOptions) {
    this.id = options.id;
    this.name = options.name;
    this.apiCreated = options.apiCreated;
    this.privacy = options.privacy;
    this.url = options.url;
    this.createdAt = options.createdAt;
    this.config = options.config;
  }

  /** Build from an API response (wire keys), validating it. */
  static fromJSON(value: unknown): DailyRoomObject {
    const m = "DailyRoomObject";
    const d = _asRecord(m, value);
    return new DailyRoomObject({
      id: _required(m, d, "id", "string") as string,
      name: _required(m, d, "name", "string") as string,
      apiCreated: _required(m, d, "api_created", "boolean") as boolean,
      privacy: _required(m, d, "privacy", "string") as string,
      url: _required(m, d, "url", "string") as string,
      createdAt: _required(m, d, "created_at", "string") as string,
      config: DailyRoomProperties.fromJSON(_required(m, d, "config", "object")),
    });
  }
}

/** Options for {@link DailyMeetingTokenProperties}. */
export interface DailyMeetingTokenPropertiesOptions {
  roomName?: string | null;
  ejectAtTokenExp?: boolean | null;
  ejectAfterElapsed?: number | null;
  nbf?: number | null;
  exp?: number | null;
  isOwner?: boolean | null;
  userName?: string | null;
  userId?: string | null;
  enableScreenshare?: boolean | null;
  startVideoOff?: boolean | null;
  startAudioOff?: boolean | null;
  enableRecording?: DailyRecordingType | null;
  enablePrejoinUi?: boolean | null;
  startCloudRecording?: boolean | null;
  permissions?: Record<string, unknown> | null;
}

/**
 * Properties for configuring a Daily meeting token.
 *
 * Refer to the Daily API documentation for more information:
 * https://docs.daily.co/reference/rest-api/meeting-tokens/create-meeting-token#properties
 *
 * Parameters:
 * - roomName: The room for which this token is valid. If not set, the token is valid for all rooms in your domain.
 * - ejectAtTokenExp: If true, the user will be ejected from the room when the token expires.
 * - ejectAfterElapsed: The number of seconds after which the user will be ejected from the room.
 * - nbf: Not before timestamp - users cannot join with this token before this time.
 * - exp: Expiration time (unix timestamp in seconds). Strongly recommended for security.
 * - isOwner: If true, the token will grant owner privileges in the room.
 * - userName: The name of the user. This will be added to the token payload.
 * - userId: A unique identifier for the user. This will be added to the token payload.
 * - enableScreenshare: If true, the user will be able to share their screen.
 * - startVideoOff: If true, the user's video will be turned off when they join the room.
 * - startAudioOff: If true, the user's audio will be turned off when they join the room.
 * - enableRecording: Recording settings for the token. Must be one of 'cloud', 'cloud-audio-only', 'local' or 'raw-tracks'.
 * - enablePrejoinUi: If true, the user will see the prejoin UI before joining the room.
 * - startCloudRecording: Start cloud recording when the user joins the room.
 * - permissions: Specifies the initial default permissions for a non-meeting-owner participant.
 */
export class DailyMeetingTokenProperties {
  roomName: string | null;
  ejectAtTokenExp: boolean | null;
  ejectAfterElapsed: number | null;
  nbf: number | null;
  exp: number | null;
  isOwner: boolean | null;
  userName: string | null;
  userId: string | null;
  enableScreenshare: boolean | null;
  startVideoOff: boolean | null;
  startAudioOff: boolean | null;
  enableRecording: DailyRecordingType | null;
  enablePrejoinUi: boolean | null;
  startCloudRecording: boolean | null;
  permissions: Record<string, unknown> | null;

  constructor(options: DailyMeetingTokenPropertiesOptions = {}) {
    this.roomName = options.roomName ?? null;
    this.ejectAtTokenExp = options.ejectAtTokenExp ?? null;
    this.ejectAfterElapsed = options.ejectAfterElapsed ?? null;
    this.nbf = options.nbf ?? null;
    this.exp = options.exp ?? null;
    this.isOwner = options.isOwner ?? null;
    this.userName = options.userName ?? null;
    this.userId = options.userId ?? null;
    this.enableScreenshare = options.enableScreenshare ?? null;
    this.startVideoOff = options.startVideoOff ?? null;
    this.startAudioOff = options.startAudioOff ?? null;
    this.enableRecording = options.enableRecording ?? null;
    this.enablePrejoinUi = options.enablePrejoinUi ?? null;
    this.startCloudRecording = options.startCloudRecording ?? null;
    this.permissions = options.permissions ?? null;
  }

  /** A deep copy (`model_copy(deep=True)`). */
  clone(): DailyMeetingTokenProperties {
    return new DailyMeetingTokenProperties({
      ...this,
      permissions: this.permissions === null ? null : structuredClone(this.permissions),
    });
  }

  /** The wire dict (snake_case keys, null fields left out). */
  modelDump(): Json {
    return _compact({
      room_name: this.roomName,
      eject_at_token_exp: this.ejectAtTokenExp,
      eject_after_elapsed: this.ejectAfterElapsed,
      nbf: this.nbf,
      exp: this.exp,
      is_owner: this.isOwner,
      user_name: this.userName,
      user_id: this.userId,
      enable_screenshare: this.enableScreenshare,
      start_video_off: this.startVideoOff,
      start_audio_off: this.startAudioOff,
      enable_recording: this.enableRecording,
      enable_prejoin_ui: this.enablePrejoinUi,
      start_cloud_recording: this.startCloudRecording,
      permissions: this.permissions,
    });
  }
}

/** Options for {@link DailyMeetingTokenParams}. */
export interface DailyMeetingTokenParamsOptions {
  properties?: DailyMeetingTokenProperties;
}

/**
 * Parameters for creating a Daily meeting token.
 *
 * Refer to the Daily API documentation for more information:
 * https://docs.daily.co/reference/rest-api/meeting-tokens/create-meeting-token#body-params
 *
 * Parameters:
 * - properties: Meeting token configuration properties.
 */
export class DailyMeetingTokenParams {
  properties: DailyMeetingTokenProperties;

  constructor(options: DailyMeetingTokenParamsOptions = {}) {
    this.properties = options.properties ?? new DailyMeetingTokenProperties();
  }

  /** A deep copy (`model_copy(deep=True)`). */
  clone(): DailyMeetingTokenParams {
    return new DailyMeetingTokenParams({ properties: this.properties.clone() });
  }

  /** The wire dict (snake_case keys, null fields left out). */
  modelDump(): Json {
    return { properties: this.properties.modelDump() };
  }
}

/** Options for {@link DailySIPClientParams}. */
export interface DailySIPClientParamsOptions {
  username: string;
  password?: string | null;
  expiresInSeconds?: number | null;
}

/**
 * Parameters for creating a Daily SIP client.
 *
 * A SIP client is a set of plain SIP credentials on your Daily domain: any
 * SIP user agent can register with them and then receive calls at its
 * `sip_uri` or place calls through the domain. This is distinct from
 * {@link DailyRoomSipParams}, which configures a room's SIP interconnect.
 *
 * Parameters:
 * - username: SIP username. Same naming rules as room names, with an
 *   optional `.<n>` suffix (e.g. "support.1"); at most 64 characters.
 * - password: Optional password (12-64 characters, at least one letter and
 *   one digit). Auto-generated when omitted.
 * - expiresInSeconds: Optional TTL in seconds (60-2592000). The client is
 *   deleted automatically when it expires; never expires when omitted.
 */
export class DailySIPClientParams {
  username: string;
  password: string | null;
  expiresInSeconds: number | null;

  constructor(options: DailySIPClientParamsOptions) {
    this.username = options.username;
    this.password = options.password ?? null;
    this.expiresInSeconds = options.expiresInSeconds ?? null;
  }

  /** The wire dict (snake_case keys, null fields left out). */
  modelDump(): Json {
    return _compact({
      username: this.username,
      password: this.password,
      expires_in_seconds: this.expiresInSeconds,
    });
  }
}

/** Options for {@link DailySIPClientObject}. */
export interface DailySIPClientObjectOptions {
  username: string;
  domain: string;
  sipUri: string;
  password?: string | null;
  expiresAt?: string | null;
}

/**
 * Represents a Daily SIP client returned by the API.
 *
 * Parameters:
 * - username: SIP username.
 * - domain: SIP domain to register with (e.g. "mydomain.sip-us.daily.co").
 * - sipUri: The client's dialable SIP URI.
 * - password: SIP password. Only present in create and rotate responses —
 *   it cannot be retrieved later, only rotated.
 * - expiresAt: Expiration timestamp in ISO 8601 format, or null if the
 *   client never expires.
 */
export class DailySIPClientObject {
  username: string;
  domain: string;
  sipUri: string;
  password: string | null;
  expiresAt: string | null;

  constructor(options: DailySIPClientObjectOptions) {
    this.username = options.username;
    this.domain = options.domain;
    this.sipUri = options.sipUri;
    this.password = options.password ?? null;
    this.expiresAt = options.expiresAt ?? null;
  }

  /** Build from an API response (wire keys), validating it. */
  static fromJSON(value: unknown): DailySIPClientObject {
    const m = "DailySIPClientObject";
    const d = _asRecord(m, value);
    return new DailySIPClientObject({
      username: _required(m, d, "username", "string") as string,
      domain: _required(m, d, "domain", "string") as string,
      sipUri: _required(m, d, "sip_uri", "string") as string,
      password: _optional(m, d, "password", "string") as string | null,
      expiresAt: _optional(m, d, "expires_at", "string") as string | null,
    });
  }
}

/** Options for {@link DailySIPClientPage}. */
export interface DailySIPClientPageOptions {
  sipClients: DailySIPClientObject[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * A page of Daily SIP clients returned by the list endpoint.
 *
 * Parameters:
 * - sipClients: SIP clients in this page (passwords never included).
 * - total: Total number of SIP clients on the domain.
 * - limit: Page size used for this response.
 * - offset: Offset used for this response.
 */
export class DailySIPClientPage {
  sipClients: DailySIPClientObject[];
  total: number;
  limit: number;
  offset: number;

  constructor(options: DailySIPClientPageOptions) {
    this.sipClients = options.sipClients;
    this.total = options.total;
    this.limit = options.limit;
    this.offset = options.offset;
  }

  /** Build from an API response (wire keys), validating it. */
  static fromJSON(value: unknown): DailySIPClientPage {
    const m = "DailySIPClientPage";
    const d = _asRecord(m, value);
    const clients = _required(m, d, "sip_clients", "array") as unknown[];
    return new DailySIPClientPage({
      sipClients: clients.map((c) => DailySIPClientObject.fromJSON(c)),
      total: _required(m, d, "total", "number") as number,
      limit: _required(m, d, "limit", "number") as number,
      offset: _required(m, d, "offset", "number") as number,
    });
  }
}

/** Options for {@link DailyRESTHelper}. */
export interface DailyRESTHelperOptions {
  /** Your Daily API key. */
  dailyApiKey: string;
  /** Daily API base URL (e.g. "https://api.daily.co/v1"). */
  dailyApiUrl?: string;
  /**
   * `fetch` implementation used for requests (replaces upstream's `aiohttp_session`).
   * Defaults to the global `fetch`.
   */
  fetch?: typeof fetch;
}

/**
 * Helper class for interacting with Daily's REST API.
 *
 * Provides methods for creating, managing, and accessing Daily rooms.
 */
export class DailyRESTHelper {
  dailyApiKey: string;
  dailyApiUrl: string;
  fetch: typeof fetch;

  /**
   * Initialize the Daily REST helper.
   *
   * @param options.dailyApiKey - Your Daily API key.
   * @param options.dailyApiUrl - Daily API base URL (e.g. "https://api.daily.co/v1").
   * @param options.fetch - `fetch` implementation for making requests.
   */
  constructor(options: DailyRESTHelperOptions) {
    this.dailyApiKey = options.dailyApiKey;
    this.dailyApiUrl = options.dailyApiUrl ?? "https://api.daily.co/v1";
    this.fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
  }

  /**
   * Extract room name from a Daily room URL.
   *
   * @param roomUrl - Full Daily room URL.
   * @returns Room name portion of the URL.
   */
  getNameFromUrl(roomUrl: string): string {
    // urlparse(room_url).path[1:]
    const match = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?(?:\/\/[^/?#]*)?([^?#]*)/.exec(roomUrl);
    let path = match?.[1] ?? "";
    // urlparse splits `;params` off the last path segment.
    const semi = path.indexOf(";", path.lastIndexOf("/"));
    if (semi >= 0) path = path.slice(0, semi);
    return path.slice(1);
  }

  /**
   * Get room details from a Daily room URL.
   *
   * @param roomUrl - Full Daily room URL.
   * @returns DailyRoomObject instance for the room.
   */
  async getRoomFromUrl(roomUrl: string): Promise<DailyRoomObject> {
    const roomName = this.getNameFromUrl(roomUrl);
    return await this._getRoomFromName(roomName);
  }

  /**
   * Create a new Daily room.
   *
   * @param params - Room configuration parameters.
   * @returns DailyRoomObject instance for the created room.
   * @throws Error if room creation fails or response is invalid.
   */
  async createRoom(params: DailyRoomParams): Promise<DailyRoomObject> {
    const r = await this._request("POST", `${this.dailyApiUrl}/rooms`, params.modelDump());
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(`Unable to create room (status: ${r.status}): ${text}`);
    }

    const data = await abortable(r.json());

    try {
      return DailyRoomObject.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /**
   * Generate a meeting token for user to join a Daily room.
   *
   * `room_name` is always taken from `roomUrl`. For `exp` and
   * `is_owner`, a value set in `params` is kept; otherwise
   * `expiryTime` and `owner` are used.
   *
   * @param roomUrl - Daily room URL.
   * @param options.expiryTime - Token validity duration in seconds (default: 1 hour).
   *   Ignored if `params` sets `exp`.
   * @param options.ejectAtTokenExp - Whether to eject the user when the token
   *   expires. If unset, the value in `params` is kept; if that is
   *   unset too, the field is left out so the room's
   *   `eject_at_room_exp` setting applies. Setting it to true or
   *   false overrides the room's ejection settings for this token.
   * @param options.owner - Whether token has owner privileges (default: true).
   *   Ignored if `params` sets `is_owner`.
   * @param options.params - Optional additional token properties.
   * @returns Meeting token.
   * @throws Error if token generation fails or room URL is missing.
   */
  async getToken(
    roomUrl: string,
    options: {
      expiryTime?: number;
      ejectAtTokenExp?: boolean | null;
      owner?: boolean;
      params?: DailyMeetingTokenParams | null;
    } = {},
  ): Promise<string> {
    const expiryTime = options.expiryTime ?? 60 * 60;
    const ejectAtTokenExp = options.ejectAtTokenExp ?? null;
    const owner = options.owner ?? true;
    let params = options.params ?? null;

    if (!roomUrl) {
      throw new Error(
        "No Daily room specified. You must specify a Daily room in order a token to be generated.",
      );
    }

    const roomName = this.getNameFromUrl(roomUrl);

    if (params === null) {
      params = new DailyMeetingTokenParams({ properties: new DailyMeetingTokenProperties() });
    } else {
      // Fill in a copy. Written onto the caller's object, the defaults
      // below would look like the caller's own values on the next call
      // with the same `params`, and win over that call's arguments.
      params = params.clone();
    }

    const properties = params.properties;
    properties.roomName = roomName;

    if (properties.exp === null) {
      properties.exp = Math.trunc(time() + expiryTime);
    }

    if (properties.isOwner === null) {
      properties.isOwner = owner;
    }

    if (ejectAtTokenExp !== null) {
      properties.ejectAtTokenExp = ejectAtTokenExp;
    }

    const r = await this._request("POST", `${this.dailyApiUrl}/meeting-tokens`, params.modelDump());
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(`Failed to create meeting token (status: ${r.status}): ${text}`);
    }

    const data = (await abortable(r.json())) as Json;

    // data["token"] raises KeyError upstream when the key is missing.
    if (data === null || typeof data !== "object" || !("token" in data)) {
      throw new Error("Failed to create meeting token: response has no 'token'");
    }
    return data.token as string;
  }

  /**
   * Delete a room using its URL.
   *
   * @param roomUrl - Daily room URL.
   * @returns true if deletion was successful.
   */
  async deleteRoomByUrl(roomUrl: string): Promise<boolean> {
    const roomName = this.getNameFromUrl(roomUrl);
    return await this.deleteRoomByName(roomName);
  }

  /**
   * Delete a room using its name.
   *
   * @param roomName - Name of the room to delete.
   * @returns true if deletion was successful.
   * @throws Error if deletion fails (excluding 404 Not Found).
   */
  async deleteRoomByName(roomName: string): Promise<boolean> {
    const r = await this._request("DELETE", `${this.dailyApiUrl}/rooms/${roomName}`);
    if (r.status !== 200 && r.status !== 404) {
      const text = await abortable(r.text());
      throw new Error(`Failed to delete room [${roomName}] (status: ${r.status}): ${text}`);
    }

    return true;
  }

  /**
   * Create a SIP client on the Daily domain.
   *
   * The response is the only place the password is returned — store it if
   * you need it again later (it can only be rotated, not retrieved). The
   * credentials plug directly into the SIP transport.
   *
   * @example
   * ```ts
   * const client = await helper.createSipClient(new DailySIPClientParams({ username: "bot" }));
   * const connection = new SIPConnection({
   *   user: client.username,
   *   domain: client.domain,
   *   password: client.password,
   *   transport: "tls",
   * });
   * ```
   *
   * @param params - SIP client configuration parameters.
   * @returns DailySIPClientObject instance including the password.
   * @throws Error if creation fails — including 403 (domain SIP client
   *   limit reached) and 409 (username already exists).
   */
  async createSipClient(params: DailySIPClientParams): Promise<DailySIPClientObject> {
    const r = await this._request("POST", `${this.dailyApiUrl}/sip-clients`, params.modelDump());
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(`Unable to create SIP client (status: ${r.status}): ${text}`);
    }

    const data = await abortable(r.json());

    try {
      return DailySIPClientObject.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /**
   * List the SIP clients on the Daily domain.
   *
   * @param options.limit - Maximum clients per page (1-100, API default 50).
   * @param options.offset - Number of clients to skip (API default 0).
   * @returns DailySIPClientPage with the clients (passwords never included).
   * @throws Error if the request fails or the response is invalid.
   */
  async listSipClients(
    options: { limit?: number | null; offset?: number | null } = {},
  ): Promise<DailySIPClientPage> {
    const query = new URLSearchParams();
    if (options.limit !== undefined && options.limit !== null) {
      query.set("limit", String(options.limit));
    }
    if (options.offset !== undefined && options.offset !== null) {
      query.set("offset", String(options.offset));
    }
    const qs = query.toString();
    const r = await this._request("GET", `${this.dailyApiUrl}/sip-clients${qs ? `?${qs}` : ""}`);
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(`Unable to list SIP clients (status: ${r.status}): ${text}`);
    }

    const data = await abortable(r.json());

    try {
      return DailySIPClientPage.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /**
   * Get a SIP client by username.
   *
   * @param username - SIP username.
   * @returns DailySIPClientObject instance (password never included).
   * @throws Error if the client does not exist or the request fails.
   */
  async getSipClient(username: string): Promise<DailySIPClientObject> {
    const r = await this._request("GET", `${this.dailyApiUrl}/sip-clients/${username}`);
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(`Unable to get SIP client [${username}] (status: ${r.status}): ${text}`);
    }

    const data = await abortable(r.json());

    try {
      return DailySIPClientObject.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /**
   * Delete a SIP client by username.
   *
   * @param username - SIP username.
   * @returns true if deletion was successful.
   * @throws Error if deletion fails (excluding 404 Not Found).
   */
  async deleteSipClient(username: string): Promise<boolean> {
    const r = await this._request("DELETE", `${this.dailyApiUrl}/sip-clients/${username}`);
    if (r.status !== 200 && r.status !== 404) {
      const text = await abortable(r.text());
      throw new Error(`Failed to delete SIP client [${username}] (status: ${r.status}): ${text}`);
    }

    return true;
  }

  /**
   * Rotate a SIP client's password.
   *
   * The client's URI and expiration are unchanged; the response is the
   * only place the new password is returned.
   *
   * @param username - SIP username.
   * @param password - Optional new password (12-64 characters, at least one
   *   letter and one digit). Auto-generated when omitted.
   * @returns DailySIPClientObject instance including the new password.
   * @throws Error if the client does not exist or the request fails.
   */
  async rotateSipClientPassword(
    username: string,
    password: string | null = null,
  ): Promise<DailySIPClientObject> {
    const json = password !== null ? { password } : {};
    const r = await this._request(
      "POST",
      `${this.dailyApiUrl}/sip-clients/${username}/rotate`,
      json,
    );
    if (r.status !== 200) {
      const text = await abortable(r.text());
      throw new Error(
        `Unable to rotate SIP client password [${username}] (status: ${r.status}): ${text}`,
      );
    }

    const data = await abortable(r.json());

    try {
      return DailySIPClientObject.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /** Internal method to get room details by name. */
  async _getRoomFromName(roomName: string): Promise<DailyRoomObject> {
    const r = await this._request("GET", `${this.dailyApiUrl}/rooms/${roomName}`);
    if (r.status !== 200) {
      throw new Error(`Room not found: ${roomName}`);
    }

    const data = await abortable(r.json());

    try {
      return DailyRoomObject.fromJSON(data);
    } catch (e) {
      rethrowIfCancelled(e);
      throw new Error(`Invalid response: ${(e as Error).message}`);
    }
  }

  /** Send an authorized request, with an optional JSON body. */
  private async _request(method: string, url: string, json?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.dailyApiKey}` };
    const init: RequestInit = { method, headers, signal: currentSignal() };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = pyJsonDumps(json);
    }
    return await abortable(this.fetch(url, init));
  }
}
