// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_google_utils.py

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import * as core from "@pipedog/core";

const MOCKED_VERSION = "0.0.0-test";

// Upstream patches `pipecat.services.google.utils.pipecat_version`.
mock.module("@pipedog/core", () => ({ ...core, version: () => MOCKED_VERSION }));

const { geminiApiHttpOptions, updateGoogleClientHttpOptions } = await import("../src/utils.ts");

describe("TestGoogleUtils", () => {
  test("test_update_google_client_http_options_none", () => {
    const options = updateGoogleClientHttpOptions(null);
    expect(options).toEqual({ headers: { "x-goog-api-client": `pipecat/${MOCKED_VERSION}` } });
  });

  test("test_update_google_client_http_options_dict_empty", () => {
    const options = updateGoogleClientHttpOptions({});
    expect(options).toEqual({ headers: { "x-goog-api-client": `pipecat/${MOCKED_VERSION}` } });
  });

  test("test_update_google_client_http_options_dict_existing_headers", () => {
    const initialOptions = { headers: { Authorization: "Bearer token" } };
    const options = updateGoogleClientHttpOptions(initialOptions) as {
      headers: Record<string, string>;
    };
    expect(options.headers.Authorization).toEqual("Bearer token");
    expect(options.headers["x-goog-api-client"]).toEqual(`pipecat/${MOCKED_VERSION}`);
  });

  test("test_update_google_client_http_options_object", () => {
    class HttpOptions {
      headers: Record<string, string> | null = null;
    }

    const httpOptions = new HttpOptions();
    const updatedOptions = updateGoogleClientHttpOptions(httpOptions) as HttpOptions;
    expect(updatedOptions.headers).toEqual({ "x-goog-api-client": `pipecat/${MOCKED_VERSION}` });
  });

  test("test_update_google_client_http_options_object_existing_headers", () => {
    class HttpOptions {
      headers: Record<string, string> | null = { Authorization: "Bearer token" };
    }

    const httpOptions = new HttpOptions();
    const updatedOptions = updateGoogleClientHttpOptions(httpOptions) as HttpOptions;
    expect(updatedOptions.headers!.Authorization).toEqual("Bearer token");
    expect(updatedOptions.headers!["x-goog-api-client"]).toEqual(`pipecat/${MOCKED_VERSION}`);
  });
});

describe("TestGeminiApiHttpOptions", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {
      GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
      GOOGLE_GENAI_USE_ENTERPRISE: process.env.GOOGLE_GENAI_USE_ENTERPRISE,
    };
    delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
    delete process.env.GOOGLE_GENAI_USE_ENTERPRISE;
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("test_none_asks_v1beta", () => {
    expect(geminiApiHttpOptions(null)).toEqual({ apiVersion: "v1beta" });
  });

  test("test_a_dict_without_a_version_asks_v1beta_and_keeps_the_rest", () => {
    const options = geminiApiHttpOptions({ headers: { x: "1" } });
    expect(options).toEqual({ headers: { x: "1" }, apiVersion: "v1beta" });
  });

  test("test_a_dict_with_a_version_keeps_it", () => {
    expect(geminiApiHttpOptions({ apiVersion: "v1" })).toEqual({ apiVersion: "v1" });
  });

  test("test_http_options_without_a_version_ask_v1beta", () => {
    // google-genai's HttpOptions is an interface in JS: a plain object.
    const options = geminiApiHttpOptions({ timeout: 1000 }) as Record<string, unknown>;
    expect([options.apiVersion, options.timeout]).toEqual(["v1beta", 1000]);
  });

  test("test_http_options_with_a_version_keep_it", () => {
    const options = geminiApiHttpOptions({ apiVersion: "v1alpha" }) as Record<string, unknown>;
    expect(options.apiVersion).toEqual("v1alpha");
  });

  test("test_vertex_env_keeps_the_options_as_given", () => {
    process.env.GOOGLE_GENAI_USE_VERTEXAI = "True";
    expect(geminiApiHttpOptions({ timeout: 5 })).toEqual({ timeout: 5 });
  });

  test("test_enterprise_env_takes_precedence", () => {
    process.env.GOOGLE_GENAI_USE_VERTEXAI = "true";
    process.env.GOOGLE_GENAI_USE_ENTERPRISE = "false";
    expect(geminiApiHttpOptions(null)).toEqual({ apiVersion: "v1beta" });
  });
});

describe("TestVertexCredentials", () => {
  // DIVERGENCE: upstream loads the credentials, scopes them and refreshes the
  // token in the constructor (patched google-auth). google-auth-library does
  // that on the first request, so the constructor neither calls a credentials
  // loader nor refreshes; see the porting notes in src/vertex/llm.ts.
  test.skip("test_service_account_json", () => {});

  // DIVERGENCE: ADC are resolved by the client on first use, so the constructor
  // does not raise "No valid credentials provided."; see src/vertex/llm.ts.
  test.skip("test_no_credentials", () => {});
});
