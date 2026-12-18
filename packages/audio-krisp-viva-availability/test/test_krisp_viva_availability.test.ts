// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_krisp_viva_availability.py

/** Tests for building a Krisp filter only when Krisp is usable. */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isKrispVivaFilterAvailable,
  krispVivaFilterIfAvailable,
} from "@pipedog/audio-krisp-viva-availability/krisp_viva_availability";
import { type KrispAudioSdk, setKrispAudioSdk } from "@pipedog/core/audio/krisp_instance";

const notInstalled = (): never => {
  throw new Error("krisp_audio is not ported yet");
};

function fakeSdk(getVersion: () => { major: number; minor: number; patch: number }): KrispAudioSdk {
  return {
    SamplingRate: {},
    FrameDuration: {},
    LogLevel: { Off: "Off" },
    getVersion,
    globalInit: () => {},
  };
}

// `patch("importlib.util.find_spec", return_value=object())`: Krisp counts as installed.
const installKrisp = () => setKrispAudioSdk(fakeSdk(() => ({ major: 1, minor: 14, patch: 0 })));

function tempModel(): { name: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "krisp-"));
  const name = join(dir, "model.kef");
  writeFileSync(name, "");
  return { name, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("TestKrispAvailability", () => {
  const saved: Record<string, string | undefined> = {};
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    // `patch.dict(os.environ, ...)` restores the environment.
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete saved[k];
    }
    for (const c of cleanups.splice(0)) c();
    setKrispAudioSdk(fakeSdk(notInstalled));
  });

  test("test_unavailable_without_krisp_audio", async () => {
    setKrispAudioSdk(fakeSdk(notInstalled));
    expect(isKrispVivaFilterAvailable()).toBe(false);
    expect(await krispVivaFilterIfAvailable()).toBeNull();
  });

  test("test_unavailable_without_model_path", async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("KRISP_VIVA")) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
    }
    installKrisp();
    expect(isKrispVivaFilterAvailable()).toBe(false);
    expect(await krispVivaFilterIfAvailable()).toBeNull();
  });

  test("test_unavailable_with_missing_model_file", () => {
    installKrisp();
    expect(isKrispVivaFilterAvailable("/nonexistent/model.kef")).toBe(false);
  });

  test("test_available_with_package_and_model", () => {
    const model = tempModel();
    cleanups.push(model.cleanup);
    installKrisp();
    expect(isKrispVivaFilterAvailable(model.name)).toBe(true);
  });

  test("test_filter_creation_error_returns_none", async () => {
    const model = tempModel();
    cleanups.push(model.cleanup);
    // Python blocks the `krisp_viva_filter` import; here the filter's constructor fails
    // after the availability check passed (the SDK stops answering).
    let calls = 0;
    setKrispAudioSdk(
      fakeSdk(() => {
        if (calls++ === 0) return { major: 1, minor: 14, patch: 0 };
        throw new Error("filter creation failed");
      }),
    );
    expect(await krispVivaFilterIfAvailable({ modelPath: model.name })).toBeNull();
  });
});
