// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/processors/frameworks/strands_agents.py

/**
 * Strands Agent integration for Pipecat.
 *
 * This module provides integration with Strands Agents for handling conversational AI
 * interactions. It supports both single agent and multi-agent graphs.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import {
  type Frame,
  LLMContextFrame,
  LLMFullResponseEndFrame,
  LLMFullResponseStartFrame,
  LLMTextFrame,
} from "@pipedog/core/frames/frames";
import { LLMTokenUsage } from "@pipedog/core/metrics/metrics";
import { LLMSpecificMessage } from "@pipedog/core/processors/aggregators/llm_context";
import { type FrameDirection, FrameProcessor } from "@pipedog/core/processors/frame_processor";
import { logger } from "@pipedog/core/utils/logger";

// DIVERGENCE: upstream imports `Agent` and `Graph` from the Python `strands` SDK. No Strands
// dependency is bundled here; these structural interfaces describe the parts of the Strands
// Agent / Graph objects the processor uses, so any compatible object (for example one from
// `@strands-agents/sdk`) can be passed.

/** Token usage as reported by Strands (`inputTokens`, `outputTokens`, `totalTokens`). */
export type StrandsUsage = Record<string, number | undefined>;

/** The result of a single Strands agent run (as found in a graph node result). */
export interface StrandsAgentResult {
  message?: unknown;
  metrics: { accumulatedUsage?: StrandsUsage; accumulated_usage?: StrandsUsage };
}

/** The result of one node of a Strands graph. */
export interface StrandsNodeResult {
  getAgentResults(): Iterable<StrandsAgentResult>;
}

/** The result of a Strands graph run. */
export interface StrandsGraphResult {
  results: Record<string, StrandsNodeResult> | Map<string, StrandsNodeResult>;
}

/** A Strands Agent: streams events for an input text. */
export interface StrandsAgent {
  streamAsync(text: string): AsyncIterable<unknown>;
}

/** A Strands multi-agent Graph. */
export interface StrandsGraph {
  invokeAsync(text: string): Promise<StrandsGraphResult>;
}

/** Options for StrandsAgentsProcessor. */
export interface StrandsAgentsProcessorOptions {
  /** The Strands Agent to use for single-agent processing. */
  agent?: StrandsAgent | null;
  /** The Strands multi-agent Graph to use for graph-based processing. */
  graph?: StrandsGraph | null;
  /** The exit node name when using graph-based processing. */
  graphExitNode?: string | null;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** `str(e)` for an exception, as upstream's f-strings print it. */
function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Processor that integrates Strands Agents with Pipecat's frame pipeline.
 *
 * This processor takes LLM message frames, extracts the latest user message,
 * and processes it through either a single Strands Agent or a multi-agent Graph.
 * The response is streamed back as text frames with appropriate response markers.
 *
 * Supports both single agent streaming and graph-based multi-agent workflows.
 */
export class StrandsAgentsProcessor extends FrameProcessor {
  agent: StrandsAgent | null;
  graph: StrandsGraph | null;
  graphExitNode: string | null;

  /**
   * Initialize the Strands Agents processor.
   *
   * @param options.agent The Strands Agent to use for single-agent processing.
   * @param options.graph The Strands multi-agent Graph to use for graph-based processing.
   * @param options.graphExitNode The exit node name when using graph-based processing.
   * @throws Error If neither agent nor graph is provided, or if graph is
   *   provided without a graphExitNode.
   */
  constructor(options: StrandsAgentsProcessorOptions = {}) {
    super();
    this.agent = options.agent ?? null;
    this.graph = options.graph ?? null;
    this.graphExitNode = options.graphExitNode ?? null;

    if (!this.agent && !this.graph) {
      throw new Error("Either agent or graph must be provided");
    }

    if (this.graph && !this.graphExitNode) {
      throw new Error("graph_exit_node must be provided if graph is provided");
    }
  }

  /**
   * Process incoming frames and handle LLM message frames.
   *
   * @param frame The incoming frame to process.
   * @param direction The direction of frame flow in the pipeline.
   */
  override async processFrame(frame: Frame, direction: FrameDirection): Promise<void> {
    await super.processFrame(frame, direction);
    if (frame instanceof LLMContextFrame) {
      const messages = frame.context.getMessages();
      // Historically this processor has only handled plain-text user
      // messages; the guards below make that contract explicit for the
      // type checker. TODO: handle other message shapes (provider-
      // specific messages, multi-modal content lists, etc.).
      const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
      if (isRecord(lastMessage) && !(lastMessage instanceof LLMSpecificMessage)) {
        const content = (lastMessage as Record<string, unknown>).content;
        if (typeof content === "string") {
          await this._ainvoke(content.trim());
        }
      }
    } else {
      await this.pushFrame(frame, direction);
    }
  }

  /**
   * Invoke the Strands agent with the provided text and stream results as Pipecat frames.
   *
   * @param text The user input text to process through the agent or graph.
   */
  protected async _ainvoke(text: string): Promise<void> {
    logger.debug(`Invoking Strands agent with: ${text}`);
    let ttfbTracking = true;
    try {
      await this.pushFrame(new LLMFullResponseStartFrame());
      await this.startProcessingMetrics();
      await this.startTtfbMetrics();

      if (this.graph) {
        // The constructor throws unless `graphExitNode` is set whenever `graph`
        // is, so this can't be null here.
        const exitNode = this.graphExitNode as string;
        // Graph does not stream; await full result then emit assistant text
        const graphResult = await this.graph.invokeAsync(text);
        if (ttfbTracking) {
          await this.stopTtfbMetrics();
          ttfbTracking = false;
        }
        try {
          const results = graphResult.results;
          const nodeResult =
            results instanceof Map
              ? results.get(exitNode)
              : (results as Record<string, StrandsNodeResult>)[exitNode];
          if (nodeResult === undefined) {
            // Python raises KeyError here, which the except below logs.
            throw new Error(`'${exitNode}'`);
          }
          logger.debug(`Node result: ${nodeResult}`);
          for (const agentResult of nodeResult.getAgentResults()) {
            // Push to TTS service
            const message = agentResult.message;
            if (isRecord(message) && "content" in message) {
              for (const block of message.content as Iterable<unknown>) {
                if (isRecord(block) && "text" in block) {
                  await this.pushFrame(new LLMTextFrame({ text: String(block.text) }));
                }
              }
            }
            // Update usage metrics
            const usage =
              agentResult.metrics.accumulatedUsage ?? agentResult.metrics.accumulated_usage ?? {};
            await this._reportUsageMetrics(
              usage.inputTokens ?? 0,
              usage.outputTokens ?? 0,
              usage.totalTokens ?? 0,
            );
          }
        } catch (parseErr) {
          rethrowIfCancelled(parseErr);
          logger.warning(`Failed to extract messages from GraphResult: ${errorMessage(parseErr)}`);
        }
      } else {
        // The constructor guarantees at least one of `agent`/`graph` is set,
        // and we're in the `!this.graph` branch.
        const agent = this.agent as StrandsAgent;
        // Agent supports streaming events via async iterator
        for await (const event of agent.streamAsync(text)) {
          // Push to TTS service
          if (isRecord(event) && "data" in event) {
            await this.pushFrame(new LLMTextFrame({ text: String(event.data) }));
            if (ttfbTracking) {
              await this.stopTtfbMetrics();
              ttfbTracking = false;
            }
          }

          // Update usage metrics
          if (isRecord(event) && isRecord(event.event) && "metadata" in event.event) {
            const metadata = event.event.metadata as Record<string, unknown>;
            if ("usage" in metadata) {
              const usage = metadata.usage as StrandsUsage;
              await this._reportUsageMetrics(
                usage.inputTokens ?? 0,
                usage.outputTokens ?? 0,
                usage.totalTokens ?? 0,
              );
            }
          }
        }
      }
    } catch (e) {
      rethrowIfCancelled(e);
      await this.pushError(`Unknown error occurred: ${errorMessage(e)}`, { exception: e });
    } finally {
      if (ttfbTracking) {
        await this.stopTtfbMetrics();
        ttfbTracking = false;
      }
      await this.stopProcessingMetrics();
      await this.pushFrame(new LLMFullResponseEndFrame());
    }
  }

  /**
   * Check if this service can generate performance metrics.
   *
   * @returns True as this service supports metrics generation.
   */
  override canGenerateMetrics(): boolean {
    return true;
  }

  protected async _reportUsageMetrics(
    promptTokens: number,
    completionTokens: number,
    totalTokens: number,
  ): Promise<void> {
    const tokens = new LLMTokenUsage({ promptTokens, completionTokens, totalTokens });
    await this.startLlmUsageMetrics(tokens);
  }
}
