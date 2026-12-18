// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_version_banner.py

/**
 * The import-time version banner is suppressed for the pipecat/pc CLI.
 *
 * Python's `sys.argv[0]` is the script; in JS `process.argv[0]` is the
 * runtime and `process.argv[1]` is the script, so the program goes in slot 1.
 */

import { expect, test } from "bun:test";
import * as pipecat from "../src/index.ts";

const INDEX_URL = new URL("../src/index.ts", import.meta.url).href;

/** Whether importing pipedog, in a program run as `program`, logs the banner. */
function bannerShown(program: string): boolean {
  const code = `process.argv[1] = ${JSON.stringify(program)}; await import(${JSON.stringify(INDEX_URL)});`;
  const result = Bun.spawnSync([process.execPath, "-e", code], {
    stdout: "pipe",
    stderr: "pipe",
  });
  // Upstream runs with `check=True`.
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  // Upstream's loguru logs to stderr; pipedog's console sink logs INFO to stdout, so look in both.
  const output = result.stdout.toString() + result.stderr.toString();
  return output.includes(`pipedog ${pipecat.version()}`);
}

test("test_banner_suppressed_for_cli_programs", () => {
  for (const prog of ["pipecat", "pc", "/usr/local/bin/pipecat", "pipecat.exe"]) {
    expect(bannerShown(prog), prog).toBe(false);
  }
});

test("test_banner_shown_for_bots_and_library_use", () => {
  for (const prog of ["bot.py", "python", "-c", "pytest", "/path/to/myapp"]) {
    expect(bannerShown(prog), prog).toBe(true);
  }
});
