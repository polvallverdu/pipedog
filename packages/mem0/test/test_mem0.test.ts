// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_mem0.py

/**
 * Unit tests for Mem0MemoryService context enhancement.
 *
 * Porting note: upstream builds the service with `__new__` and assigns the
 * attributes by hand to skip `__init__`. Private (`#`) members cannot be
 * bypassed that way, so the service is constructed normally with an injected
 * fake client (`memoryClient`), which does not touch the network.
 */

import { describe, expect, test } from "bun:test";
import { LLMContext } from "@pipedog/core/processors/aggregators/llm_context";
import { type Mem0Client, Mem0MemoryService } from "../src/memory.ts";

/** Stand-in for a Mem0 client that returns the 2.x {"results": [...]} shape. */
class FakeClient implements Mem0Client {
  readonly isLocal = false;
  #results: Record<string, any>[];

  constructor(results: Record<string, any>[]) {
    this.#results = results;
  }

  async add(): Promise<unknown> {
    return {};
  }

  async search(): Promise<unknown> {
    return { results: this.#results };
  }

  async getAll(): Promise<unknown> {
    return { results: this.#results };
  }
}

/** Build a Mem0MemoryService around a fake client. */
function makeService(results: Record<string, any>[]): any {
  return new Mem0MemoryService({
    memoryClient: new FakeClient(results),
    userId: "u1",
  });
}

describe("TestMem0EnhanceContext", () => {
  test("test_no_memories_injects_nothing", async () => {
    // With no relevant memories, no recall message is injected (see mem0 bug).
    const svc = makeService([]);
    const ctx = new LLMContext({ messages: [{ role: "user", content: "hello" }] });

    await svc._enhanceContextWithMemories(ctx, "hello");

    expect(ctx.getMessages()).toEqual([{ role: "user", content: "hello" }]);
  });

  test("test_memories_are_injected", async () => {
    // Relevant memories are formatted and inserted into the context.
    const svc = makeService([{ memory: "User likes coffee" }, { memory: "User is in Lisbon" }]);
    const ctx = new LLMContext({ messages: [{ role: "user", content: "hello" }] });

    await svc._enhanceContextWithMemories(ctx, "hello");

    const injected = ctx
      .getMessages()
      .filter((m: any) => String(m.content ?? "").includes("I recall")) as any[];
    expect(injected.length).toBe(1);
    expect(injected[0].role).toBe("developer");
    expect(injected[0].content).toContain("User likes coffee");
    expect(injected[0].content).toContain("User is in Lisbon");
  });
});
