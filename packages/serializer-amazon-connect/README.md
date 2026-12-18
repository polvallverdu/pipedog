# @pipedog/serializer-amazon-connect

`ConnectA2ASerializer` for pipedog: lets a pipeline act as an external AI agent that Amazon Connect
hands a contact to, over Connect's agent-to-agent (A2A) JSON-RPC protocol on a WebSocket. It
supports voice contacts (caller audio in, spoken response out as audio artifacts) and chat
contacts (a new connection per customer message, with the history re-sent in `INIT_SESSION`), and
the `DELEGATE` interaction mode where the agent works for Connect's own AI agent.

It negotiates the audio format in `INIT_SESSION` (16-bit mono PCM at 8, 16 or 24 kHz) and resamples
to and from the pipeline, drops output until Connect sends `CHANNEL_STATE: READY`, closes
interrupted and completed responses, and emits the tracing span Connect requires for each response.
Helpers: `finishMessage()` (`COMPLETE` or `ESCALATE`), `errorMessage()`, `isInitSession()` and
`historyToMessages()`. Event handlers: `on_init_session`, `on_ready`, `on_text`,
`on_interruption`, `on_error`.

A port of Pipecat's `pipecat.serializers.amazon_connect`. The subpath mirrors upstream:
`@pipedog/serializer-amazon-connect/amazon_connect`. Protocol reference:
[A2A developer guide](https://docs.aws.amazon.com/connect/latest/devguide/a2a-developer-guide.html).

## Install

```sh
bun add @pipedog/core @pipedog/asyncio @pipedog/serializer-amazon-connect
```

## Usage

Run a WebSocket server, reject the upgrade unless Connect's bearer token matches your API key, and
echo the `A2A-Extensions` header on accept. Feed the first frame to the serializer, then build a
voice or chat pipeline from `isAudioSession` and give the serializer to a WebSocket transport:

```ts
import {
  ConnectA2ASerializer,
  finishMessage,
} from "@pipedog/serializer-amazon-connect/amazon_connect";

const serializer = new ConnectA2ASerializer({
  params: new ConnectA2ASerializer.InputParams({ agentName: "support-bot" }),
});
const replies = await serializer.deserialize(firstFrameText); // INIT_SESSION
await socket.send(ConnectA2ASerializer.takeRawReply(replies)!);

serializer.addEventHandler("on_ready", async () => {
  // start the conversation here, e.g. the greeting
});
const pipeline = serializer.isAudioSession ? buildVoicePipeline() : buildChatPipeline();
// To end: push finishMessage("COMPLETE") downstream to the transport output.
```

Output is dropped until `on_ready`, so start the greeting from that handler. To fail the task push
`errorMessage(code, reason, category)`. Close the socket with code 1012 when restarting your server
so Connect reconnects a voice session once, and never close it mid-session to end a conversation.

## Runtimes

Pure TypeScript: the package imports only `@pipedog/core` and `@pipedog/asyncio`, with no `node:*`
APIs or native code. It is not yet listed in a runtime compatibility suite, so which runtimes it
runs on is down to your WebSocket server and transport.

## Links

- [pipedog README](https://github.com/polvallverdu/pipedog#readme)
- License: BSD 2-Clause, a port of Pipecat (Copyright (c) 2024–2026 Daily). See
  [LICENSE](https://github.com/polvallverdu/pipedog/blob/main/LICENSE).
