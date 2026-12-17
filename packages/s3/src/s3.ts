// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/audio/recording/s3.py

/**
 * Store recordings as WAV files in an S3 bucket.
 *
 * Porting notes:
 * - DIVERGENCE: there is no aiobotocore. `S3RecordingStorage` talks to the S3
 *   REST API with SigV4-signed `fetch` (path-style URLs, so it also works with
 *   S3-compatible services through `endpointUrl`), and runs on Bun, Node, Deno
 *   and Cloudflare Workers. There is no botocore default credential chain:
 *   keys come from the options, the `AWS_*` environment variables, or the
 *   `credentialsProvider` option (called for every request).
 * - The client the storage uses is the small `S3Client` interface below.
 *   `_createClient()` builds it; override it to inject another one. The
 *   checksum settings upstream passes to botocore have no counterpart: this
 *   client sends no checksums.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  type AWSClientOptions,
  AWSServiceError,
  AWSSession,
  awsErrorFromResponse,
  type FetchLike,
} from "@pipedog/aws/aws_session";
import { sha256Hex, signRequest, uriEscape, uriEscapePath } from "@pipedog/aws/sigv4";
import {
  BaseRecordingStorage,
  type BaseRecordingStorageOptions,
  wavHeader,
} from "@pipedog/core/audio/recording/base_recording_storage";
import { logger } from "@pipedog/core/utils/logger";

const _WAV_HEADER_SIZE = 44;

/** An uploaded part of a multipart upload. */
export interface S3Part {
  PartNumber: number;
  ETag: string;
}

/** The S3 operations `S3RecordingStorage` uses. Names follow the S3 API. */
export interface S3Client {
  putObject(options: {
    bucket: string;
    key: string;
    body: Uint8Array;
    contentType: string;
  }): Promise<unknown>;
  createMultipartUpload(options: {
    bucket: string;
    key: string;
    contentType: string;
  }): Promise<{ uploadId: string }>;
  uploadPart(options: {
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    body: Uint8Array;
  }): Promise<{ etag: string }>;
  completeMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
    parts: S3Part[];
  }): Promise<unknown>;
  abortMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
  }): Promise<unknown>;
  /** Release the client's resources. */
  close?(): Promise<void> | void;
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** `str.format` with named fields: `{{` and `}}` are literal braces, an unknown field throws. */
function formatKey(template: string, fields: Record<string, string>): string {
  return template.replace(/\{\{|\}\}|\{([^{}]*)\}/g, (match, name: string | undefined) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    const value = name !== undefined && Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (value === undefined) throw new Error(`Unknown field in S3 key template: ${match}`);
    return value;
  });
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** An S3 client on SigV4-signed `fetch`, with path-style URLs. */
class FetchS3Client implements S3Client {
  #session: AWSSession;
  #endpoint: string;
  #fetch: FetchLike;

  constructor(session: AWSSession, endpointUrl: string | null, fetchFn: FetchLike | null) {
    this.#session = session;
    this.#endpoint = (endpointUrl ?? `https://s3.${session.region}.amazonaws.com`).replace(
      /\/+$/,
      "",
    );
    this.#fetch = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  async #send(
    method: string,
    bucket: string,
    key: string,
    query: string,
    body: Uint8Array | string | null,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const url = `${this.#endpoint}${uriEscapePath(`/${bucket}/${key}`)}${query ? `?${query}` : ""}`;
    const credentials = await this.#session.getCredentials();
    const signed = await signRequest({
      method,
      url,
      headers,
      body,
      service: "s3",
      region: this.#session.region,
      credentials,
      // S3 signs the path as sent, escaped once.
      doubleEscapePath: false,
      // S3 requires the payload hash header.
      payloadHash: await sha256Hex(body ?? ""),
    });
    delete signed.host;
    const response = await this.#fetch(url, {
      method,
      headers: signed,
      body: (body ?? undefined) as BodyInit | undefined,
    });
    if (!response.ok) throw await awsErrorFromResponse(response);
    return response;
  }

  async putObject(options: {
    bucket: string;
    key: string;
    body: Uint8Array;
    contentType: string;
  }): Promise<unknown> {
    const response = await this.#send("PUT", options.bucket, options.key, "", options.body, {
      "content-type": options.contentType,
    });
    await response.arrayBuffer();
    return {};
  }

  async createMultipartUpload(options: {
    bucket: string;
    key: string;
    contentType: string;
  }): Promise<{ uploadId: string }> {
    const response = await this.#send("POST", options.bucket, options.key, "uploads=", null, {
      "content-type": options.contentType,
    });
    const text = await response.text();
    const match = /<UploadId>([^<]*)<\/UploadId>/.exec(text);
    if (!match) throw new Error(`S3 CreateMultipartUpload returned no UploadId: ${text}`);
    return { uploadId: match[1] as string };
  }

  async uploadPart(options: {
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    body: Uint8Array;
  }): Promise<{ etag: string }> {
    const response = await this.#send(
      "PUT",
      options.bucket,
      options.key,
      `partNumber=${options.partNumber}&uploadId=${uriEscape(options.uploadId)}`,
      options.body,
    );
    await response.arrayBuffer();
    const etag = response.headers.get("etag");
    if (!etag) throw new Error("S3 UploadPart returned no ETag");
    return { etag };
  }

  async completeMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
    parts: S3Part[];
  }): Promise<unknown> {
    const body =
      "<CompleteMultipartUpload>" +
      options.parts
        .map(
          (p) =>
            `<Part><PartNumber>${p.PartNumber}</PartNumber><ETag>${xmlEscape(p.ETag)}</ETag></Part>`,
        )
        .join("") +
      "</CompleteMultipartUpload>";
    const response = await this.#send(
      "POST",
      options.bucket,
      options.key,
      `uploadId=${uriEscape(options.uploadId)}`,
      body,
      { "content-type": "application/xml" },
    );
    // S3 can answer 200 and still report a failure in the body.
    const text = await response.text();
    if (/<Error>/.test(text)) {
      throw new AWSServiceError({
        status: response.status,
        code: /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? null,
        message: `CompleteMultipartUpload failed: ${text}`,
        body: text,
      });
    }
    return {};
  }

  async abortMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
  }): Promise<unknown> {
    const response = await this.#send(
      "DELETE",
      options.bucket,
      options.key,
      `uploadId=${uriEscape(options.uploadId)}`,
      null,
    );
    await response.arrayBuffer();
    return {};
  }
}

export interface S3RecordingStorageOptions extends BaseRecordingStorageOptions, AWSClientOptions {
  /** Name of the bucket to store recordings in. */
  bucket: string;
  /**
   * Object key of each recording. `{recording_id}` is replaced with an ID
   * unique to the recording and `{start_time}` with the UTC time it started,
   * as `YYYYMMDDTHHMMSSZ`. Defaults to `"recordings/{start_time}-{recording_id}.wav"`.
   */
  key?: string;
  /** AWS region of the bucket. Defaults to `AWS_REGION`, then `us-east-1`. */
  region?: string | null;
  /** AWS access key ID. */
  awsAccessKeyId?: string | null;
  /** AWS secret access key. */
  awsSecretAccessKey?: string | null;
  /** AWS session token for temporary credentials. */
  awsSessionToken?: string | null;
  /** Endpoint of an S3-compatible service. */
  endpointUrl?: string | null;
}

/**
 * Stores each recording as a WAV file in an S3 bucket, uploaded in parts.
 *
 * Audio is uploaded in 5 MiB parts as the call runs, using an S3 multipart
 * upload, so the process holds at most about 10 MiB of a recording. The
 * first part, which starts with the WAV header, is uploaded last, once the
 * recording's size is known. A recording smaller than that is uploaded in a
 * single request when it finishes.
 *
 * Works with S3-compatible storage through `endpointUrl`.
 *
 * Credentials come from the options, then the `AWS_*` environment variables,
 * then the `credentialsProvider` option. They need `s3:PutObject` and
 * `s3:AbortMultipartUpload` on the bucket.
 *
 * If the process stops before a recording finishes, its uploaded parts stay
 * in the bucket without forming a file. Add a lifecycle rule to the bucket
 * that aborts incomplete multipart uploads to remove them.
 *
 * A WAV file holds at most 4 GiB of audio, about 9 hours at 16 kHz stereo;
 * a longer recording fails when it finishes.
 *
 * Give each AudioBufferProcessor its own instance.
 */
export class S3RecordingStorage extends BaseRecordingStorage {
  /** Size of each uploaded part. S3's minimum for every part but the last. */
  PART_SIZE = 5 * 1024 * 1024;

  #bucket: string;
  #keyTemplate: string;
  #endpointUrl: string | null;
  #session: AWSSession;
  #fetch: FetchLike | null;

  #key: string | null = null;
  #sampleRate = 0;
  #numChannels = 0;
  #client: S3Client | null = null;

  #firstPart: Uint8Array = new Uint8Array(0);
  #pending: Uint8Array = new Uint8Array(0);
  #dataSize = 0;
  #uploadId: string | null = null;
  #parts: S3Part[] = [];

  /**
   * Initialize the S3 recording storage.
   *
   * @param options The bucket, key template, credentials and region, an
   *   optional `endpointUrl`, plus the `BaseRecordingStorage` options.
   */
  constructor(options: S3RecordingStorageOptions) {
    super(options);
    this.#bucket = options.bucket;
    this.#keyTemplate = options.key ?? "recordings/{start_time}-{recording_id}.wav";
    this.#endpointUrl = options.endpointUrl ?? null;
    this.#fetch = options.fetch ?? null;
    this.#session = AWSSession.fromOptions({
      awsAccessKeyId: options.awsAccessKeyId,
      awsSecretAccessKey: options.awsSecretAccessKey,
      awsSessionToken: options.awsSessionToken,
      region: options.region,
      credentialsProvider: options.credentialsProvider,
      fetch: options.fetch,
    });
    this.#reset();
  }

  /**
   * Begin a new recording.
   *
   * @param sampleRate Sample rate in Hz of the audio `_write()` will receive.
   * @param numChannels Number of channels in that audio, interleaved.
   */
  protected override async _start(sampleRate: number, numChannels: number): Promise<void> {
    this.#reset();
    this.#sampleRate = sampleRate;
    this.#numChannels = numChannels;
    const startTime = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    this.#key = formatKey(this.#keyTemplate, {
      recording_id: crypto.randomUUID().replaceAll("-", ""),
      start_time: startTime,
    });
  }

  /**
   * Add audio to the recording, uploading each part as it fills.
   *
   * @param audio PCM audio in the recording's format.
   */
  protected override async _write(audio: Uint8Array): Promise<void> {
    this.#dataSize += audio.length;

    const room = this.PART_SIZE - _WAV_HEADER_SIZE - this.#firstPart.length;
    if (room > 0) {
      this.#firstPart = concat(this.#firstPart, audio.subarray(0, room));
      audio = audio.subarray(room);
    }
    this.#pending = concat(this.#pending, audio);

    while (this.#pending.length >= this.PART_SIZE) {
      await this.#uploadPart(this.#pending.slice(0, this.PART_SIZE));
      this.#pending = this.#pending.slice(this.PART_SIZE);
    }
  }

  /**
   * Upload what remains and complete the recording's file.
   *
   * @returns The recording's location, as `s3://<bucket>/<key>`.
   */
  protected override async _finish(): Promise<string> {
    const header = wavHeader(this.#sampleRate, this.#numChannels, this.#dataSize);
    const client = this.#getClient();
    const key = this.#key as string;

    if (this.#uploadId === null) {
      await client.putObject({
        bucket: this.#bucket,
        key,
        body: concat(header, this.#firstPart, this.#pending),
        contentType: "audio/wav",
      });
    } else {
      if (this.#pending.length > 0) {
        await this.#uploadPart(this.#pending);
      }
      const response = await client.uploadPart({
        bucket: this.#bucket,
        key,
        uploadId: this.#uploadId,
        partNumber: 1,
        body: concat(header, this.#firstPart),
      });
      const parts = [{ PartNumber: 1, ETag: response.etag }, ...this.#parts];
      await client.completeMultipartUpload({
        bucket: this.#bucket,
        key,
        uploadId: this.#uploadId,
        parts,
      });
    }

    const location = `s3://${this.#bucket}/${key}`;
    logger.debug(`${this}: recording stored at ${location}`);
    await this.#closeClient();
    this.#reset();
    return location;
  }

  /** Abort the recording's upload, removing any parts already uploaded. */
  protected override async _abort(): Promise<void> {
    if (this.#uploadId !== null && this.#client !== null) {
      try {
        await this.#client.abortMultipartUpload({
          bucket: this.#bucket,
          key: this.#key as string,
          uploadId: this.#uploadId,
        });
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(
          `${this}: unable to abort upload of s3://${this.#bucket}/${this.#key}: ${e}`,
        );
      }
    }
    await this.#closeClient();
    this.#reset();
  }

  #reset(): void {
    this.#firstPart = new Uint8Array(0);
    this.#pending = new Uint8Array(0);
    this.#dataSize = 0;
    this.#uploadId = null;
    this.#parts = [];
  }

  async #uploadPart(body: Uint8Array): Promise<void> {
    const client = this.#getClient();
    const key = this.#key as string;
    if (this.#uploadId === null) {
      const response = await client.createMultipartUpload({
        bucket: this.#bucket,
        key,
        contentType: "audio/wav",
      });
      this.#uploadId = response.uploadId;
    }

    // Part 1 is uploaded by _finish(), so these start at 2.
    const partNumber = this.#parts.length + 2;
    const response = await client.uploadPart({
      bucket: this.#bucket,
      key,
      uploadId: this.#uploadId,
      partNumber,
      body,
    });
    this.#parts.push({ PartNumber: partNumber, ETag: response.etag });
  }

  #getClient(): S3Client {
    if (this.#client === null) {
      this.#client = this._createClient();
    }
    return this.#client;
  }

  /**
   * Create the S3 client. Override to inject another one.
   *
   * @returns A client for the bucket's region or endpoint.
   */
  protected _createClient(): S3Client {
    return new FetchS3Client(this.#session, this.#endpointUrl, this.#fetch);
  }

  async #closeClient(): Promise<void> {
    if (this.#client !== null) {
      try {
        await this.#client.close?.();
      } catch (e) {
        rethrowIfCancelled(e);
        logger.warning(`${this}: error closing S3 client: ${e}`);
      }
    }
    this.#client = null;
  }
}
