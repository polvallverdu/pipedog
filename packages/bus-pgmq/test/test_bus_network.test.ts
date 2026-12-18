// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_bus_network.py

/** Tests for the `pipecat.bus.network` lazy imports. */

import { describe, test } from "bun:test";

// The Python package re-exports `PgmqBus` and `RedisBus` lazily through a
// module `__getattr__`. In pipedog each bus lives in its own package
// (`@pipedog/bus-pgmq/pgmq`, `@pipedog/bus-redis/redis`) and
// `@pipedog/core/bus/network` exports nothing, so there is no lazy attribute
// resolution to test.

describe("TestNetworkPackageLazyImports", () => {
  // DIVERGENCE: no lazy re-export exists in the TS port (see above); PgmqBus is
  // only importable from @pipedog/bus-pgmq/pgmq.
  test.skip("test_pgmq_bus_lazy_import", () => {});

  // DIVERGENCE: no lazy re-export exists in the TS port (see above); RedisBus is
  // only importable from @pipedog/bus-redis/redis.
  test.skip("test_redis_bus_lazy_import", () => {});

  // DIVERGENCE: ES module namespaces return undefined for unknown names instead
  // of raising AttributeError, so there is no equivalent behavior.
  test.skip("test_unknown_attribute_raises", () => {});
});
