// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/google/interactions/vertex/llm.py

/**
 * Google Gemini LLM service using the Interactions API on Vertex AI.
 *
 * Porting notes:
 * - Upstream loads the credentials with `_vertex_credentials` from
 *   `services/google/utils.py`. Pipedog's `GoogleVertexLLMService._getCredentials`
 *   is the same logic, and is reused here. DIVERGENCE: as there, the key file
 *   and Application Default Credentials are loaded, and the access token
 *   refreshed, by google-auth-library on the first request rather than in the
 *   constructor, so a missing ADC does not raise "No valid credentials
 *   provided." at construction.
 * - The parent constructor calls `createClient()` before this class has stored
 *   its Vertex options (JS cannot set fields before `super()`), so the
 *   override skips that call and the constructor creates the client once they
 *   are stored.
 * - Authentication goes through google-auth-library, which only the SDK's Node
 *   build supports: this service runs on Bun, Node and Deno, not on Workers.
 */

import { GoogleGenAI, type HttpOptions } from "@google/genai";
import { GeminiInteractionsVertexLLMAdapter } from "../../gemini_interactions_adapter.ts";
import { type GoogleAuthOptions, GoogleVertexLLMService } from "../../vertex/llm.ts";
import {
  GoogleInteractionsLLMService,
  type GoogleInteractionsLLMServiceOptions,
  GoogleInteractionsLLMSettings,
  type GoogleInteractionsLLMSettingsOptions,
} from "../llm.ts";

export interface GoogleInteractionsVertexLLMSettingsOptions
  extends GoogleInteractionsLLMSettingsOptions {}

/** Settings for GoogleInteractionsVertexLLMService. */
export class GoogleInteractionsVertexLLMSettings extends GoogleInteractionsLLMSettings {
  constructor(options: GoogleInteractionsVertexLLMSettingsOptions = {}) {
    super(options);
    this._assignOptions(options);
  }
}

export interface GoogleInteractionsVertexLLMServiceOptions
  extends Omit<GoogleInteractionsLLMServiceOptions, "apiKey" | "settings"> {
  /** Google Cloud project ID. */
  projectId: string;
  /** JSON string of service account credentials. */
  credentials?: string | null;
  /**
   * Path to the service account JSON file. Without either, the application
   * default credentials are used.
   */
  credentialsPath?: string | null;
  /** Location of the Vertex AI endpoint: "global" (the default), "us" or "eu". */
  location?: string;
  /** Runtime-updatable settings for this service. */
  settings?: GoogleInteractionsVertexLLMSettings | null;
}

/**
 * Google Gemini LLM service using the Interactions API on Vertex AI.
 *
 * The same service as GoogleInteractionsLLMService, authenticated with Google
 * Cloud credentials and sent to a Vertex AI project. Vertex serves the
 * Interactions API from the `global`, `us` and `eu` locations, for Gemini 3
 * models and later.
 *
 * @example
 * ```ts
 * const llm = new GoogleInteractionsVertexLLMService({
 *   credentialsPath: process.env.GOOGLE_APPLICATION_CREDENTIALS,
 *   projectId: process.env.GOOGLE_PROJECT_ID!,
 *   settings: new GoogleInteractionsVertexLLMService.Settings({
 *     systemInstruction: "You are a helpful assistant.",
 *   }),
 * });
 * ```
 */
export class GoogleInteractionsVertexLLMService extends GoogleInteractionsLLMService {
  static override Settings = GoogleInteractionsVertexLLMSettings;
  declare protected _settings: GoogleInteractionsVertexLLMSettings;

  static override adapterClass = GeminiInteractionsVertexLLMAdapter;

  protected _credentials: GoogleAuthOptions;
  protected _projectId: string;
  protected _location: string;

  /**
   * Initialize the service.
   *
   * @param options.projectId Google Cloud project ID.
   * @param options.credentials JSON string of service account credentials.
   * @param options.credentialsPath Path to the service account JSON file.
   *   Without either, the application default credentials are used.
   * @param options.location Location of the Vertex AI endpoint: "global" (the
   *   default), "us" or "eu".
   * @param options.settings Runtime-updatable settings for this service.
   * @param options.tools Tools to offer the model when the context has none,
   *   in Gemini's `generateContent` format or the Interactions API's.
   * @param options.toolConfig Configuration for tool usage, in Gemini's
   *   `generateContent` format (`function_calling_config`).
   * @param options.httpOptions HTTP options for the client.
   *   Other options are passed to GoogleInteractionsLLMService, such as the
   *   stream timeouts.
   * @throws Error If `apiKey` is passed.
   */
  constructor(options: GoogleInteractionsVertexLLMServiceOptions) {
    if ("apiKey" in options) {
      throw new Error(
        "GoogleInteractionsVertexLLMService does not accept 'api_key'. " +
          "Use 'credentials' or 'credentialsPath' for Vertex AI authentication.",
      );
    }

    const { credentials, credentialsPath, location, projectId, settings, ...rest } = options;

    const resolvedCredentials = GoogleVertexLLMService._getCredentials(
      credentials ?? null,
      credentialsPath ?? null,
    );

    const defaultSettings = new GoogleInteractionsVertexLLMSettings({ model: "gemini-3.8-flash" });
    if (settings !== undefined && settings !== null) {
      defaultSettings.applyUpdate(settings);
    }

    super({ ...rest, apiKey: "", settings: defaultSettings });

    this._credentials = resolvedCredentials;
    this._projectId = projectId;
    this._location = location ?? "global";
    this.createClient();
  }

  /** Create the Gemini client instance configured for Vertex AI. */
  override createClient(): void {
    // Called once by the parent constructor, before the Vertex options are
    // stored; the constructor calls it again once they are.
    if (this._location === undefined) {
      return;
    }
    this._client = new GoogleGenAI({
      vertexai: true,
      googleAuthOptions: this._credentials,
      project: this._projectId,
      location: this._location,
      httpOptions: this._httpOptions as HttpOptions,
    });
  }
}
