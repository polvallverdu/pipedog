// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_adapters_llm_shims.py

import { describe, test } from "bun:test";

// The deprecated `pipecat.adapters` paths still export what moved to `pipecat.adapters.llm`.

describe("TestAdaptersLLMShims", () => {
  // Skipped: only exercises the deprecated `pipecat.adapters.*` shim modules (deprecated since
  // 1.14.0, removed in 2.0.0), which re-export `pipecat.adapters.llm.*`. Deprecated upstream APIs
  // are not ported, so there are no shim modules to check.
  test.skip("test_every_moved_module_has_a_shim", () => {});
});
