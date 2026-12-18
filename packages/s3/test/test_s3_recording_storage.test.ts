// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_s3_recording_storage.py

/**
 * Porting notes:
 * - The storage's protected `_start`, `_write`, `_finish`, `_abort` and
 *   `_createClient` are reached through a loose cast, as Python reaches its
 *   underscore members.
 * - The fake client follows this port's `S3Client` interface (camelCase
 *   options) instead of boto's capitalized keyword arguments.
 * - There is no `wave` module; `_readWav` parses the 44-byte header.
 */

import { describe, expect, test } from "bun:test";
import { type S3Client, type S3Part, S3RecordingStorage } from "../src/s3.ts";

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

class FakeS3Client implements S3Client {
  objects = new Map<string, Uint8Array>();
  uploads = new Map<string, Map<number, Uint8Array>>();
  calls: string[] = [];
  #failAbort: boolean;

  constructor(failAbort = false) {
    this.#failAbort = failAbort;
  }

  async putObject(options: {
    bucket: string;
    key: string;
    body: Uint8Array;
    contentType: string;
  }): Promise<unknown> {
    this.calls.push("put_object");
    this.objects.set(options.key, options.body);
    return {};
  }

  async createMultipartUpload(_options: {
    bucket: string;
    key: string;
    contentType: string;
  }): Promise<{ uploadId: string }> {
    this.calls.push("create_multipart_upload");
    const uploadId = `upload-${this.uploads.size}`;
    this.uploads.set(uploadId, new Map());
    return { uploadId };
  }

  async uploadPart(options: {
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    body: Uint8Array;
  }): Promise<{ etag: string }> {
    this.calls.push(`upload_part:${options.partNumber}`);
    (this.uploads.get(options.uploadId) as Map<number, Uint8Array>).set(
      options.partNumber,
      options.body,
    );
    return { etag: `etag-${options.partNumber}` };
  }

  async completeMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
    parts: S3Part[];
  }): Promise<unknown> {
    this.calls.push("complete_multipart_upload");
    const numbers = options.parts.map((p) => p.PartNumber);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    for (const part of options.parts) {
      expect(part.ETag).toBe(`etag-${part.PartNumber}`);
    }
    const stored = this.uploads.get(options.uploadId) as Map<number, Uint8Array>;
    this.uploads.delete(options.uploadId);
    this.objects.set(options.key, concat(numbers.map((n) => stored.get(n) as Uint8Array)));
    return {};
  }

  async abortMultipartUpload(options: {
    bucket: string;
    key: string;
    uploadId: string;
  }): Promise<unknown> {
    this.calls.push("abort_multipart_upload");
    if (this.#failAbort) {
      throw new Error("network down");
    }
    this.uploads.delete(options.uploadId);
    return {};
  }
}

// biome-ignore lint/suspicious/noExplicitAny: reaches the protected members, as the Python test does.
type LooseStorage = any;

function _makeStorage(
  client: FakeS3Client,
  partSize: number | null = null,
  kwargs: { key?: string } = {},
): LooseStorage {
  const storage: LooseStorage = new S3RecordingStorage({
    bucket: "recordings",
    awsAccessKeyId: "id",
    ...kwargs,
  });
  storage._createClient = () => client;
  if (partSize !== null) {
    storage.PART_SIZE = partSize;
  }
  return storage;
}

function _readWav(data: Uint8Array): [number, number, Uint8Array] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const numChannels = view.getUint16(22, true);
  const frameRate = view.getUint32(24, true);
  return [frameRate, numChannels, data.slice(44)];
}

function _key(location: string): string {
  const prefix = "s3://recordings/";
  expect(location.startsWith(prefix)).toBe(true);
  return location.slice(prefix.length);
}

function _audio(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = i % 251;
  return out;
}

describe("TestS3RecordingStorage", () => {
  test("test_short_recording_is_one_put", async () => {
    const client = new FakeS3Client();
    const storage = _makeStorage(client);
    const audio = _audio(4000);

    await storage._start(16000, 2);
    await storage._write(audio.slice(0, 1000));
    await storage._write(audio.slice(1000));
    const location = await storage._finish();

    expect(client.calls).toEqual(["put_object"]);
    expect(_readWav(client.objects.get(_key(location)) as Uint8Array)).toEqual([16000, 2, audio]);
  });

  test("test_long_recording_uploads_parts_as_it_goes", async () => {
    const client = new FakeS3Client();
    const partSize = 1000;
    const storage = _makeStorage(client, partSize);
    const audio = _audio(4500);

    await storage._start(16000, 2);
    for (let offset = 0; offset < audio.length; offset += 300) {
      await storage._write(audio.slice(offset, offset + 300));
    }

    // Part 1 is held back for the header; full parts after it are already up.
    expect(client.calls).toContain("upload_part:2");
    expect(client.calls).not.toContain("upload_part:1");
    const upload = client.uploads.values().next().value as Map<number, Uint8Array>;
    expect([...upload.values()].every((body) => body.length === partSize)).toBe(true);

    const location = await storage._finish();

    expect(client.calls.slice(-2)).toEqual(["upload_part:1", "complete_multipart_upload"]);
    expect(_readWav(client.objects.get(_key(location)) as Uint8Array)).toEqual([16000, 2, audio]);
  });

  test("test_abort_removes_uploaded_parts", async () => {
    const client = new FakeS3Client();
    const storage = _makeStorage(client, 1000);

    await storage._start(16000, 2);
    await storage._write(_audio(3000));
    await storage._abort();

    expect(client.calls[client.calls.length - 1]).toBe("abort_multipart_upload");
    expect(client.uploads.size).toBe(0);
    expect(client.objects.size).toBe(0);
  });

  test("test_abort_does_not_raise", async () => {
    const client = new FakeS3Client(true);
    const storage = _makeStorage(client, 1000);

    await storage._start(16000, 2);
    await storage._write(_audio(3000));
    await storage._abort();

    expect(client.calls[client.calls.length - 1]).toBe("abort_multipart_upload");
  });

  test("test_each_recording_gets_its_own_key", async () => {
    const client = new FakeS3Client();
    const storage = _makeStorage(client, null, { key: "calls/session-1/{recording_id}.wav" });

    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      await storage._start(16000, 2);
      await storage._write(_audio(100));
      keys.push(_key(await storage._finish()));
    }

    expect(keys[0]).not.toBe(keys[1]);
    for (const key of keys) {
      expect(key.startsWith("calls/session-1/")).toBe(true);
      expect(client.objects.has(key)).toBe(true);
    }
  });

  test("test_start_after_abort_is_allowed", async () => {
    const client = new FakeS3Client();
    const storage = _makeStorage(client, 1000);

    await storage._start(16000, 2);
    await storage._write(_audio(3000));
    await storage._abort();
    await storage._start(16000, 2);
    await storage._write(_audio(100));
    const location = await storage._finish();

    expect(client.objects.has(_key(location))).toBe(true);
  });
});
