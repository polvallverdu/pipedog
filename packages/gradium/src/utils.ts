// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/services/gradium/utils.py

/** Helpers shared by the Gradium services. */

import { type LogLevel, logger } from "@pipedog/core/utils/logger";

/** Lowest level of the server's log messages a session can ask for. */
export type GradiumLogLevel = "debug" | "info" | "warning" | "error";

/**
 * Log a Gradium `{"type": "log"}` message at the level the server gave it.
 *
 * The server sends these, for example a warning about an unknown or
 * deprecated `json_config` key, to a session whose setup message asks for
 * them with `log_level`. A level this function does not know is logged as
 * a warning.
 *
 * @param msg The decoded server message.
 */
export function logServerMessage(msg: Record<string, unknown>): void {
  let level = String(msg.level ?? "").toUpperCase();
  if (!["DEBUG", "INFO", "WARNING", "ERROR"].includes(level)) {
    level = "WARNING";
  }
  logger.log(level as LogLevel, `Gradium ${level.toLowerCase()}: ${msg.message}`);
}
