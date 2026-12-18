// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/transports/sip/media_encryption.py

/**
 * Media encryption settings for the SIP transport.
 *
 * Kept apart from `connection.ts` so the runner can name the setting without
 * importing the SIP stack, which is an optional extra.
 */

/**
 * Whether a SIP account's call audio and video are encrypted.
 *
 * Passed as `new SIPConnection({ mediaEncryption })`; the runner reads it from
 * `SIP_MEDIA_ENCRYPTION`.
 *
 * - `NONE`: Calls placed are unencrypted. Calls received follow the caller:
 *   unencrypted, or SRTP when the caller offers it.
 * - `SRTP`: Every call is encrypted with SRTP, its keys exchanged in the call
 *   setup (SDES). A received call that offers no SRTP is refused with 488 before
 *   the application sees it. The keys are only as private as the signalling that
 *   carries them, so pair it with `transport: "tls"`.
 */
export const SIPMediaEncryption = {
  NONE: "none",
  SRTP: "srtp",

  /**
   * Return the member for `value`, a member or its name in any case.
   *
   * @throws Error `value` is not a string, or names no member.
   */
  parse(value: SIPMediaEncryption | string): SIPMediaEncryption {
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (lowered === "none" || lowered === "srtp") return lowered;
    }
    const allowed = SIPMediaEncryption.values()
      .map((member) => `'${member}'`)
      .join(", ");
    throw new Error(`media encryption must be one of ${allowed}, got ${reprValue(value)}`);
  },

  /** All members, in declaration order. */
  values(): SIPMediaEncryption[] {
    return ["none", "srtp"];
  },
} as const;
export type SIPMediaEncryption = "none" | "srtp";

/** Python's `repr` for the values `parse` can be handed. */
function reprValue(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (value === null || value === undefined) return "None";
  return String(value);
}
