// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_utils_yaml.py

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addImplicitResolver,
  addIncludeConstructor,
  ConstructorError,
  includeLoader,
  load,
  SafeLoader,
  type ScalarNode,
} from "../src/utils/yaml.ts";

// Core has no filesystem access: included files are read with an injected reader.
const readFile = (path: string) => readFileSync(path, "utf8");

function _tmpdir(): string {
  return mkdtempSync(join(tmpdir(), "pipecat-test-"));
}

describe("TestIncludeLoader", () => {
  test("test_include_resolves_relative_to_base_dir", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "fragment.yaml"), "a: 1\nb: two\n", "utf8");

    const data = load("top: !include fragment.yaml\n", includeLoader(d, { readFile }));
    expect(data).toEqual({ top: { a: 1, b: "two" } });
  });

  test("test_nested_include_resolves_against_including_file", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "leaf.yaml"), "leaf: top\n", "utf8");
    writeFileSync(join(d, "sub", "leaf.yaml"), "leaf: sub\n", "utf8");
    writeFileSync(join(d, "sub", "middle.yaml"), "inner: !include leaf.yaml\n", "utf8");

    const data = load("outer: !include sub/middle.yaml\n", includeLoader(d, { readFile }));
    expect(data).toEqual({ outer: { inner: { leaf: "sub" } } });
  });

  test("test_nested_includes_chain_across_directories", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "scenarios"));
    mkdirSync(join(d, "shared", "judges"), { recursive: true });
    writeFileSync(join(d, "shared", "rubric.yaml"), "criterion: polite\n", "utf8");
    writeFileSync(
      join(d, "shared", "judges", "text.yaml"),
      "rubric: !include ../rubric.yaml\n",
      "utf8",
    );
    writeFileSync(join(d, "shared", "judge.yaml"), "text: !include judges/text.yaml\n", "utf8");

    const data = load(
      "judge: !include ../shared/judge.yaml\n",
      includeLoader(join(d, "scenarios"), { readFile }),
    );
    expect(data).toEqual({ judge: { text: { rubric: { criterion: "polite" } } } });
  });

  test("test_fragment_resolves_the_same_from_any_includer", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "a", "deep"), { recursive: true });
    mkdirSync(join(d, "shared"));
    writeFileSync(join(d, "shared", "leaf.yaml"), "leaf: shared\n", "utf8");
    writeFileSync(join(d, "shared", "fragment.yaml"), "x: !include leaf.yaml\n", "utf8");

    const top = load("f: !include shared/fragment.yaml\n", includeLoader(d, { readFile }));
    const deep = load(
      "f: !include ../../shared/fragment.yaml\n",
      includeLoader(join(d, "a", "deep"), { readFile }),
    );
    expect(top).toEqual({ f: { x: { leaf: "shared" } } });
    expect(deep).toEqual(top);
  });

  test("test_include_scalar_document", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "prompt.yaml"), "Say hello, then ask for the order.\n", "utf8");

    const data = load("content: !include prompt.yaml\n", includeLoader(d, { readFile }));
    expect(data).toEqual({ content: "Say hello, then ask for the order." });
  });

  test("test_missing_file_raises", () => {
    const d = _tmpdir();
    // Python's FileNotFoundError is the reader's ENOENT error here.
    let error: unknown;
    try {
      load("x: !include nope.yaml\n", includeLoader(d, { readFile }));
    } catch (e) {
      error = e;
    }
    expect((error as { code?: string } | undefined)?.code).toEqual("ENOENT");
  });

  test("test_include_cycle_raises", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "a.yaml"), "b: !include b.yaml\n", "utf8");
    writeFileSync(join(d, "b.yaml"), "a: !include a.yaml\n", "utf8");
    let error: unknown;
    try {
      load("top: !include a.yaml\n", includeLoader(d, { readFile }));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConstructorError);
    expect(String(error)).toContain("!include cycle");
    expect(String(error)).toContain("a.yaml");
    expect(String(error)).toContain("b.yaml");
  });

  test("test_file_that_includes_itself_raises", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "self.yaml"), "me: !include self.yaml\n", "utf8");
    let error: unknown;
    try {
      load("top: !include self.yaml\n", includeLoader(d, { readFile }));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConstructorError);
    expect(String(error)).toContain("!include cycle");
  });

  test("test_a_file_may_be_included_more_than_once", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "leaf.yaml"), "x: 1\n", "utf8");
    writeFileSync(join(d, "middle.yaml"), "leaf: !include leaf.yaml\n", "utf8");
    const data = load(
      "a: !include leaf.yaml\nb: !include leaf.yaml\nc: !include middle.yaml\n",
      includeLoader(d, { readFile }),
    );
    expect(data).toEqual({ a: { x: 1 }, b: { x: 1 }, c: { leaf: { x: 1 } } });
  });

  test("test_non_scalar_node_raises", () => {
    const d = _tmpdir();
    expect(() => load("x: !include [a, b]\n", includeLoader(d, { readFile }))).toThrow(
      ConstructorError,
    );
    expect(() => load("x: !include [a, b]\n", includeLoader(d, { readFile }))).toThrow(
      "expects a file path",
    );
  });

  test("test_base_loader_is_not_mutated", () => {
    const d = _tmpdir();
    includeLoader(d, { readFile });
    expect(() => load("x: !include fragment.yaml\n", SafeLoader)).toThrow(ConstructorError);
  });

  test("test_custom_base_loader_keeps_its_resolvers", () => {
    const d = _tmpdir();
    writeFileSync(join(d, "digits.yaml"), "dtmf: 012\n", "utf8");

    const data = load(
      "t: !include digits.yaml\n",
      includeLoader(d, { base: _decimalOnly(), readFile }),
    );
    expect(data).toEqual({ t: { dtmf: "012" } });
  });

  test("test_nested_include_keeps_custom_base_resolvers", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "sub", "digits.yaml"), "dtmf: 012\n", "utf8");
    writeFileSync(join(d, "sub", "middle.yaml"), "inner: !include digits.yaml\n", "utf8");

    const base = _decimalOnly();
    const data = load("outer: !include sub/middle.yaml\n", includeLoader(d, { base, readFile }));
    expect(data).toEqual({ outer: { inner: { dtmf: "012" } } });
    expect(base.yamlConstructors.has("!include")).toBe(false);
  });

  test("test_nested_include_keeps_constructors_of_a_loader_subclass", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "sub", "leaf.yaml"), "v: !upper deep\n", "utf8");
    writeFileSync(
      join(d, "sub", "middle.yaml"),
      "v: !upper mid\ninner: !include leaf.yaml\n",
      "utf8",
    );

    const _Upper = class _Upper extends (includeLoader(d, { readFile }) as typeof SafeLoader) {};

    _Upper.addConstructor("!upper", (_loader, node) => (node as ScalarNode).value.toUpperCase());

    const data = load("outer: !include sub/middle.yaml\n", _Upper);
    expect(data).toEqual({ outer: { v: "MID", inner: { v: "DEEP" } } });
  });

  test("test_add_include_constructor_on_explicit_subclass", () => {
    const d = _tmpdir();
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "fragment.yaml"), "k: v\n", "utf8");
    writeFileSync(join(d, "sub", "leaf.yaml"), "leaf: sub\n", "utf8");
    writeFileSync(join(d, "sub", "middle.yaml"), "inner: !include leaf.yaml\n", "utf8");

    class _Loader extends SafeLoader {}

    addIncludeConstructor(_Loader, d, { readFile });
    expect(load("x: !include fragment.yaml\n", _Loader)).toEqual({ x: { k: "v" } });
    expect(load("x: !include sub/middle.yaml\n", _Loader)).toEqual({
      x: { inner: { leaf: "sub" } },
    });
    // A nested load leaves the caller's loader resolving against its own base_dir.
    expect(load("x: !include fragment.yaml\n", _Loader)).toEqual({ x: { k: "v" } });
  });
});

/** A loader that keeps leading-zero tokens as strings, like the evals scenario loader. */
function _decimalOnly(): typeof SafeLoader {
  class _DecimalOnly extends SafeLoader {}

  _DecimalOnly.yamlImplicitResolvers = new Map(
    [...SafeLoader.yamlImplicitResolvers].map(([ch, resolvers]) => [
      ch,
      resolvers.filter(([tag]) => tag !== "tag:yaml.org,2002:int"),
    ]),
  );
  addImplicitResolver("tag:yaml.org,2002:int", /^[-+]?(?:0|[1-9][0-9_]*)$/, [..."-+0123456789"], {
    Loader: _DecimalOnly,
  });
  return _DecimalOnly;
}
