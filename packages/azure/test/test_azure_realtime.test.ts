// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_azure_realtime.py

/**
 * Porting notes:
 * - Upstream's `FakeRealtimeServer` patches the service module's
 *   `websocket_connect`. The service here connects through core's
 *   `websocketConnect()`, so the fake server is a real local `Bun.serve`
 *   websocket server that records the headers of each upgrade request.
 * - `frame_processor_setup` (tests/frame_processor_helpers.py) is ported
 *   locally.
 */

import { expect, test } from "bun:test";
import { SystemClock } from "@pipedog/core/clocks/system_clock";
import {
  FrameProcessorSetup,
  type FrameProcessorSetupOptions,
} from "@pipedog/core/processors/frame_processor";
import { type BaseTaskManager, TaskManager } from "@pipedog/core/utils/asyncio/task_manager";

import { AzureRealtimeLLMService } from "../src/realtime/llm.ts";

// BASE_URL is the realtime endpoint upstream uses; the fake server supplies its own.
const BASE_URL = "wss://my-resource.openai.azure.com/openai/v1/realtime";
void BASE_URL;

/** Local port of upstream tests/frame_processor_helpers.py `frame_processor_setup`. */
function frameProcessorSetup(
  taskManager: BaseTaskManager,
  options: Partial<FrameProcessorSetupOptions> = {},
): FrameProcessorSetup {
  return new FrameProcessorSetup({
    clock: new SystemClock(),
    pipelineWorker: null,
    ...options,
    taskManager,
  });
}

/** Connect the service to a fake server and return the headers it connected with. */
async function connectionHeaders(
  makeService: (baseUrl: string) => AzureRealtimeLLMService,
): Promise<Record<string, string>> {
  const connections: Record<string, string>[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        if (key === "api-key" || key === "authorization") headers[key] = value;
      });
      connections.push(headers);
      if (srv.upgrade(req)) return undefined;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: { message() {} },
  });
  try {
    const service = makeService(`ws://localhost:${server.port}/openai/v1/realtime`);
    await service.setup(frameProcessorSetup(new TaskManager()));
    await service.cleanup();
  } finally {
    await server.stop(true);
  }
  expect(connections.length).toBe(1);
  return connections[0]!;
}

test("test_auth_headers_use_api_key", async () => {
  const headers = await connectionHeaders(
    (baseUrl) => new AzureRealtimeLLMService({ baseUrl, apiKey: "test-key" }),
  );

  expect(headers).toEqual({ "api-key": "test-key" });
});

test("test_auth_headers_prefer_token_provider", async () => {
  const tokenProvider = async () => "entra-token";

  const headers = await connectionHeaders(
    (baseUrl) => new AzureRealtimeLLMService({ baseUrl, tokenProvider }),
  );

  expect(headers).toEqual({ authorization: "Bearer entra-token" });
});
