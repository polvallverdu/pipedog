// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_utils_startup.py

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSetupHook } from "../src/utils/startup.ts";

const restores: (() => void)[] = [];

afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
});

test("test_setup_files_are_split_by_the_platform_path_separator", async () => {
  const tmpPath = mkdtempSync(join(tmpdir(), "pipecat-startup-"));
  restores.push(() => rmSync(tmpPath, { recursive: true, force: true }));

  // Setup files are ES modules in the TS port (Python modules upstream).
  const paths: string[] = [];
  for (const name of ["first", "second"]) {
    const path = join(tmpPath, `${name}.mjs`);
    writeFileSync(
      path,
      `export async function hook(target) {\n  target.push(${JSON.stringify(name)});\n}\n`,
    );
    paths.push(path);
  }

  // monkeypatch.setattr(startup.os, "pathsep", ";"): the TS port derives the
  // separator from the platform, so pretend to be on Windows.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  restores.push(() => Object.defineProperty(process, "platform", platform));

  const previous = process.env.PIPECAT_SETUP_FILES;
  process.env.PIPECAT_SETUP_FILES = paths.join(";");
  restores.push(() => {
    if (previous === undefined) delete process.env.PIPECAT_SETUP_FILES;
    else process.env.PIPECAT_SETUP_FILES = previous;
  });

  const ran: string[] = [];
  await runSetupHook({ target: ran, functionName: "hook" });

  expect(ran).toEqual(["first", "second"]);
});
