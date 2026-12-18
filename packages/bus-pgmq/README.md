# @pipedog/bus-pgmq

PGMQ ([Postgres Message Queue](https://github.com/pgmq/pgmq)) worker bus for distributed pipedog
workers: `PgmqBus`. Each bus instance owns a queue, publishes by writing to every peer's queue, and
long-polls its own. `BusLocalMessage`s bypass the network. Two backends:

- `DirectPgmqBackend`: calls a `PGMQueue` client directly and finds peers by queue-name prefix. For
  peers that trust each other.
- `IsolatedPgmqBackend`: calls SECURITY DEFINER wrappers (`public.bus_join`, `bus_publish`,
  `bus_subscribe`, `bus_archive`, `bus_leave`) over a `PgPool`; queue names are opaque and the channel
  name is the capability. The wrapper SQL is yours to deploy.

A port of Pipecat's `pipecat.bus.network.pgmq` and `pgmq_backends`. Subpaths mirror upstream:
`@pipedog/bus-pgmq/pgmq`, `/pgmq_backends`.

## Bring your own client

JavaScript has no PGMQ client, so `PGMQueue` (for the direct backend) and `PgPool`/`PgConnection` (for
the isolated one) are small interfaces that a thin adapter over `pg`, `postgres` or similar
implements. No database package is a dependency.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/bus-pgmq
```

## Usage

```ts
import { IsolatedPgmqBackend, PgmqBus } from "@pipedog/bus-pgmq";

// Direct: pass an initialized PGMQueue.
const bus = new PgmqBus({ pgmq: myPgmqClient, channel: "pipecat_acme" });

// Isolated: pass a backend over your pool.
const isolated = new PgmqBus({
  backend: new IsolatedPgmqBackend(myPool),
  channel: "secret-channel",
});
```

`pgmq` and `backend` are mutually exclusive, and one is required. Other options: `serializer`
(default `JSONMessageSerializer`), `visibilityTimeout` (30 s), `batchSize` (10), `pollIntervalMs`
(100) and `maxPollSeconds` (5). The pool needs at least two concurrent connections, and a
session-mode pooler is preferred.

## Runtimes

Bun, Node.js, Deno and Cloudflare Workers: the package has no runtime dependencies, so it runs
wherever your Postgres client does.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
