// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_check_test_private_access.py

// Tests for scripts/check-test-private-access.py, which keeps tests on the public API.
//
// DIVERGENCE: `scripts/check-test-private-access.py` is Python repository-maintenance
// tooling: it walks the Python AST (`ast.parse`) of the files under upstream's
// `tests/` and flags `_private` attribute reads, `patch()` targets and imports
// under `pipecat`. It is not a library module, so it is not part of the port, and
// its rules (Python leading-underscore privacy, `unittest.mock.patch`, `monkeypatch`)
// have no TypeScript counterpart: pipedog's `#private` members are unreachable from
// tests by the language itself. Every test is skipped, naming the script it covers.
// Names are kept so the suites can be diffed.

import { describe, test } from "bun:test";

const SCRIPT = "scripts/check-test-private-access.py";

function skipped(name: string): void {
  test.skip(`${name} (Python repo tooling: ${SCRIPT})`, () => {});
}

describe("TestPrivateAccesses", () => {
  skipped("test_a_private_attribute_of_another_object_is_flagged");
  skipped("test_a_private_name_given_as_a_string_is_flagged");
  skipped("test_a_private_patch_target_under_pipecat_is_flagged");
  skipped("test_a_private_monkeypatch_target_under_pipecat_is_flagged");
  skipped("test_a_private_import_from_pipecat_is_flagged");
  skipped("test_a_private_pipecat_module_imported_whole_is_flagged");
  skipped("test_members_reached_through_self_cls_or_super_are_not_flagged");
  skipped("test_a_fake_member_read_from_outside_is_flagged");
});
