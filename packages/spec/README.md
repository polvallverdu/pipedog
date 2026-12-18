# @pipedog/spec

The machine-readable specification of the RTVI protocol for pipedog: a port of Pipecat's
`pipecat.processors.frameworks.rtvi.spec`. `MESSAGES` lists every message a server accepts from an
RTVI client and every message it sends back (direction, payload type, example, what enables it);
`BEHAVIORS` lists the rules the server follows across messages; `GROUPS` groups the message types.
The package also ships each protocol version's AsyncAPI 3.0 document
(`src/rtvi/spec/<version>/rtvi.asyncapi.json`, 2.3.0 and 2.4.0) and `released.json`, so client
SDKs can generate code from a pinned version.

Also exported: `RTVIMessageSpec`, `RTVIMessageGroup`, `RTVIBehaviorSpec`, `buildSpec()`,
`renderSpec()`, `specPath()`, `releasedPath()`, `released()`, `contract()`, `contractSha256()`, and the
schema helpers `describeSchema`, `asSent`, `markdown`, `summary`, `parameters`.

Subpaths mirror upstream: `@pipedog/spec/rtvi/spec/index` (the package root re-exports it).

## Not ported

Upstream builds the JSON Schema of each message's `data` by introspecting pydantic models. The
TypeScript RTVI models are hand-written parser tables with no such annotations, so `buildSpec()`
and `renderSpec()` take a `SchemaProvider` and throw "not ported yet" without one. The committed
`rtvi.asyncapi.json` files are the upstream documents. Helpers that read files (`released()`,
`contractSha256()`) take a reader you inject, as core never imports `node:fs`.

## Install

```sh
bun add @pipedog/core @pipedog/spec
```

## Usage

```ts
import { readFile } from "node:fs/promises";
import { MESSAGES, contractSha256, released, specPath } from "@pipedog/spec";

const read = (url: URL) => readFile(url, "utf-8");

const serverMessages = MESSAGES.filter((m) => m.direction === "server-to-client");
console.log(serverMessages.map((m) => m.type));

const document = JSON.parse(await read(specPath("2.4.0"))); // the AsyncAPI document
const hash = await contractSha256(read, "2.4.0");
console.log(hash === (await released(read))["2.4.0"].contract_sha256);
```

## Runtimes

The code uses only `@pipedog/core` and Web APIs (`crypto.subtle`, `URL`): it runs wherever core
does. Reading the JSON documents from disk is up to you; on Workers, import the JSON files directly.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
