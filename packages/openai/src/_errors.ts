// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/openai/_errors.py

/** Internal error classification for OpenAI service integrations. */

import { ErrorCategory } from "@pipedog/core/utils/errors";
import { BadRequestError } from "openai";

/**
 * Classify an OpenAI SDK exception whose status code alone would mislead.
 *
 * A content filter (Azure OpenAI's, or an OpenAI-compatible moderation
 * proxy's) rejects a request with an HTTP 400 whose `code` is
 * `content_filter`, which is `ErrorCategory.CONTENT_FILTERED` rather than
 * the permanent `INVALID_REQUEST` the status code maps to.
 *
 * @param exception The exception to classify.
 * @returns The category, or null to fall back to the status code.
 */
export function classifyOpenaiError(exception: unknown): ErrorCategory | null {
  if (exception instanceof BadRequestError && exception.code === "content_filter") {
    return ErrorCategory.CONTENT_FILTERED;
  }
  return null;
}
