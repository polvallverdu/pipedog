// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_kokoro_tts_download.py

/**
 * Tests for the Kokoro model file download.
 *
 * `fetch` is replaced with a stand-in so nothing is downloaded, and the model
 * is a mock.
 *
 * Porting notes:
 * - `patch("...requests.get")` → the service's `fetch` option.
 * - `patch("...Kokoro")` → `spyOn(Kokoro, "load")`.
 * - DIVERGENCE: the download happens in `_loadKokoro()` (what `start()` runs),
 *   not in the constructor, so `_build` awaits it.
 * - DIVERGENCE: the download is written to `<dest>.part` and renamed on
 *   success, so a leftover `.part` file is also checked for.
 */

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kokoro } from "../src/kokoro_onnx.ts";
import { KokoroTTSService } from "../src/tts.ts";

spyOn(Kokoro, "load").mockImplementation(
  async () => ({ voices: new Map([["af_heart", {}]]) }) as unknown as Kokoro,
);

let tmpPath: string;

beforeEach(() => {
  tmpPath = mkdtempSync(join(tmpdir(), "kokoro-dl-"));
});

afterEach(() => {
  rmSync(tmpPath, { recursive: true, force: true });
});

afterAll(() => {
  mock.restore();
});

function _response(chunks: Iterable<Uint8Array>): () => Promise<Response> {
  return async () => {
    const it = chunks[Symbol.iterator]();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const r = it.next();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
    });
    return new Response(body, { status: 200 });
  };
}

function* _interruptedChunks(): Generator<Uint8Array> {
  yield new TextEncoder().encode("first chunk");
  throw new Error("connection dropped");
}

const b = (s: string) => new TextEncoder().encode(s);

async function _build(model: string, voices: string, get: () => Promise<Response>) {
  const tts = new KokoroTTSService({
    modelPath: model,
    voicesPath: voices,
    settings: new KokoroTTSService.Settings({ voice: "af_heart" }),
    fetch: get as unknown as typeof fetch,
  });
  await tts._loadKokoro();
  return tts;
}

test("test_a_complete_download_is_written_to_the_destination", async () => {
  const model = join(tmpPath, "kokoro-v1.0.onnx");
  const voices = join(tmpPath, "voices-v1.0.bin");
  writeFileSync(voices, "voices");

  await _build(model, voices, _response([b("a"), b("b")]));

  expect(readFileSync(model).toString()).toBe("ab");
  expect(readdirSync(tmpPath).sort()).toEqual(["kokoro-v1.0.onnx", "voices-v1.0.bin"]);
});

test("test_an_interrupted_download_leaves_no_file_behind", async () => {
  const model = join(tmpPath, "kokoro-v1.0.onnx");
  const voices = join(tmpPath, "voices-v1.0.bin");
  writeFileSync(voices, "voices");

  await expect(_build(model, voices, _response(_interruptedChunks()))).rejects.toThrow(
    "connection dropped",
  );

  expect(readdirSync(tmpPath)).toEqual(["voices-v1.0.bin"]);
});

test("test_the_next_run_downloads_again_after_an_interrupted_download", async () => {
  const model = join(tmpPath, "kokoro-v1.0.onnx");
  const voices = join(tmpPath, "voices-v1.0.bin");
  writeFileSync(voices, "voices");

  await expect(_build(model, voices, _response(_interruptedChunks()))).rejects.toThrow(
    "connection dropped",
  );

  const get = mock(_response([b("model")]));
  await _build(model, voices, get);

  expect(get).toHaveBeenCalledTimes(1);
  expect(readFileSync(model).toString()).toBe("model");
});
