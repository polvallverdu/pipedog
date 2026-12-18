# @pipedog/bus-redis

Redis pub/sub worker bus for distributed pipedog workers: `RedisBus`. It publishes serialized bus
messages to a Redis channel and delivers the ones it reads to local subscribers. `BusLocalMessage`s
bypass Redis and go straight to local subscribers.

A port of Pipecat's `pipecat.bus.network.redis`. Subpaths mirror upstream: `@pipedog/bus-redis/redis`.

## Bring your own client

No single Redis client works everywhere, so the bus is written against two small interfaces,
`Redis` (`pubsub()`, `publish(channel, data)`) and `RedisPubSub` (`subscribe`, `unsubscribe`, `close`,
`listen()`), which a thin wrapper over ioredis, node-redis or Upstash satisfies. No Redis package is a
dependency.

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/bus-redis
```

## Usage

```ts
import { RedisBus } from "@pipedog/bus-redis/redis";

const bus = new RedisBus({
  redis: myRedisAdapter, // implements the Redis interface
  channel: "my-session", // default "pipecat:bus"
});
```

`serializer` defaults to `JSONMessageSerializer`. Give every worker that should talk to each other the
same channel.

## Runtimes

Bun, Node.js, Deno and Cloudflare Workers: the package has no runtime dependencies, so it runs
wherever your Redis client does.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
