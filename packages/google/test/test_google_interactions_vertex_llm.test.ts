// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_interactions_vertex_llm.py

/** Tests for GoogleInteractionsVertexLLMService. */

import { describe, expect, test } from "bun:test";

import {
  GeminiInteractionsLLMAdapter,
  GeminiInteractionsVertexLLMAdapter,
} from "../src/gemini_interactions_adapter.ts";
import {
  GoogleInteractionsVertexLLMService,
  type GoogleInteractionsVertexLLMServiceOptions,
} from "../src/interactions/vertex/llm.ts";
import { SERVICE_ACCOUNT_JSON } from "./google_llm_helpers.ts";

// Access to protected members (`_client`, `_credentials`, `_settings`).
type Internals = any;

/** A service built from fake credentials. */
function makeService(
  options: Partial<GoogleInteractionsVertexLLMServiceOptions> = {},
): GoogleInteractionsVertexLLMService & Internals {
  return new GoogleInteractionsVertexLLMService({
    projectId: "test-project",
    credentials: SERVICE_ACCOUNT_JSON,
    ...options,
  });
}

describe("TestService", () => {
  test("test_vertex_client", () => {
    // Test the client being a Vertex client for the project, at the global location.
    const service = makeService();
    const client = service._client;
    expect(client.vertexai).toBe(true);
    expect(service._credentials).toEqual({
      credentials: JSON.parse(SERVICE_ACCOUNT_JSON),
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    expect(client.project).toBe("test-project");
    expect(client.location).toBe("global");
    expect(client.apiKey).toBeFalsy();
  });

  test("test_location", () => {
    // Test a location other than global reaching the client.
    expect(makeService({ location: "eu" })._client.location).toBe("eu");
  });

  test("test_rejects_api_key", () => {
    // Test an API key being refused, since Vertex authenticates with credentials.
    expect(() => makeService({ apiKey: "key" } as Internals)).toThrow("does not accept 'api_key'");
  });

  test("test_default_model", () => {
    // Test the default model, and a model from the settings replacing it.
    let service = makeService();
    expect(service._settings.model).toBe("gemini-3.8-flash");
    expect(service._settings.maxTokens).toBe(4096);

    service = makeService({
      settings: new GoogleInteractionsVertexLLMService.Settings({ model: "gemini-3.6-flash" }),
    });
    expect(service._settings.model).toBe("gemini-3.6-flash");
  });

  test("test_gs_urls_read_by_vertex", () => {
    // Test gs:// file URLs passing through on Vertex but not on the Gemini API.
    const url = "gs://bucket/cat.jpg";
    expect(new GeminiInteractionsVertexLLMAdapter().supportsFileUrl(url, "image/jpeg")).toBe(true);
    expect(new GeminiInteractionsLLMAdapter().supportsFileUrl(url, "image/jpeg")).toBe(false);
    const service = makeService();
    expect(service.getLlmAdapter()).toBeInstanceOf(GeminiInteractionsVertexLLMAdapter);
  });
});
