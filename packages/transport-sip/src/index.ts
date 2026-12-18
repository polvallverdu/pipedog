// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause

/** SIP transport for pipedog: registration, inbound and outbound calls, DTMF, hold and transfer over a SIP stack. The baresip binding is not ported yet. Subpaths mirror upstream: `/baresip`, `/connection`, `/media_encryption`, `/transport`. */

export * from "./baresip.ts";
export * from "./connection.ts";
export * from "./media_encryption.ts";
export * from "./transport.ts";
