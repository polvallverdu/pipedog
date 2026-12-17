// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: src/pipecat/flows/flow.py

/**
 * A flow config joined to the application's handlers.
 *
 * A `Flow` is a `FlowConfig` joined to the code it names: the config's nodes
 * turned into runnable `NodeConfig` objects, with every tool reference resolved
 * to a Flows direct function, every `transition_only` function built from the
 * config alone, and every transition wired to the node the config names.
 *
 * Constructing a flow validates the references the config could not: each
 * tool exists and has a valid direct-function signature, each `function`
 * action names a callable. Tool return values are checked at call time against
 * the configured-flow contract: a tool returns `[result, TRANSITION_IN_YAML]`
 * and the config decides the next node. `{{ key }}` placeholders in prompts are
 * left in place and each node is built with `renderPlaceholders` set, so
 * `FlowManager` fills them from its state when it enters the node.
 *
 * A config's subflows are flattened before anything is built: a subflow's
 * nodes are copied in once for each node that runs it, under the name
 * `<node>.<subflow node>`, with every transition pointing at the node it
 * leads to.
 *
 * Porting notes: DIVERGENCE: upstream logs a warning when a tool's return
 * annotation names `NodeConfig`. JavaScript has no runtime annotations, so
 * there is no such warning. An action's `append_text_to_context` key becomes
 * the `ActionConfig`'s `appendTextToContext`; other extra keys pass through
 * unchanged.
 */

import { rethrowIfCancelled } from "@pipedog/asyncio";
import { logger } from "@pipedog/core/utils/logger";
import {
  caseKey,
  type FlowConfig,
  type FlowConfigAction,
  FlowConfigBranch,
  type FlowConfigFunction,
  type FlowConfigNode,
  RETURN,
} from "./config.ts";
import { FlowError, FlowProblem, FlowReferenceError } from "./exceptions.ts";
import type { FlowManager } from "./manager.ts";
import {
  type ActionConfig,
  type ConsolidatedFunctionResult,
  ContextStrategyConfig,
  type FlowActionHandler,
  type FlowArgs,
  type FlowFunctionHandler,
  type FlowsDirectFunction,
  FlowsDirectFunctionWrapper,
  FlowsFunctionSchema,
  NO_RESPONSE,
  type NodeConfig,
  TRANSITION_IN_YAML,
} from "./types.ts";

/**
 * A namespace of handlers: an object (or `Map`) of names to callables,
 * typically a module namespace (`import * as handlers from "./handlers.ts"`).
 */
export type FlowHandlers = Record<string, unknown> | ReadonlyMap<string, unknown>;

export interface FlowOptions {
  /**
   * The code behind the config: the direct functions that implement its tools
   * and the callables that implement its actions. A namespace of names to
   * callables, typically a module. A list of those lets tools and action
   * handlers live in separate modules; a name that resolves to different
   * callables in more than one of them is an error rather than a silent
   * choice. Only the names the config references are looked up.
   */
  handlers: FlowHandlers | readonly FlowHandlers[];
}

/**
 * A `FlowConfig` joined to handlers.
 *
 * The flow hands ready-made node configs to `FlowManager`:
 *
 * @example
 * const config = FlowConfig.fromFile("flow.yaml", { readFile: (p) => readFileSync(p, "utf8") });
 * const flow = new Flow(config, { handlers });
 * const flowManager = new FlowManager({ ..., globalFunctions: flow.globalFunctions });
 * await flowManager.initialize(flow.initialNode);
 */
export class Flow {
  protected _config: FlowConfig;
  protected _handlers: FlowHandlers[];
  protected _problems: FlowProblem[] = [];
  protected _nodes: Record<string, NodeConfig>;
  protected _globalFunctions: FlowsFunctionSchema[];
  protected _entries: Record<string, string>;

  /**
   * Join a config to the handlers it refers to.
   *
   * @param config The flow config.
   * @param options.handlers The code behind the config.
   * @throws FlowReferenceError If a referenced tool or handler is missing or
   *   ambiguous, or a tool is not a valid direct function. Every such problem
   *   is collected and reported together.
   */
  constructor(config: FlowConfig, options: FlowOptions) {
    this._config = config;
    this._handlers = Array.isArray(options.handlers)
      ? [...(options.handlers as readonly FlowHandlers[])]
      : [options.handlers as FlowHandlers];

    const [nodes, globalFunctions, entries, parents] = flatten(config);
    this._entries = entries;
    this._nodes = {};
    for (const [name, node] of Object.entries(nodes)) {
      this._nodes[name] = this._buildNode(name, node);
    }
    for (const [name, parent] of Object.entries(parents)) {
      (this._nodes[name] as NodeConfig).parent = parent;
    }
    this._globalFunctions = [];
    for (const ref of globalFunctions) {
      const schema = this._buildFunction(ref, "global_functions", null);
      if (schema) this._globalFunctions.push(schema);
    }
    // Building continues past each problem so all of them are found; the
    // partially built state never escapes because this throw comes last.
    if (this._problems.length > 0) {
      throw new FlowReferenceError(this._problems);
    }
  }

  /** The config this flow was constructed from. */
  get config(): FlowConfig {
    return this._config;
  }

  /** The node config the flow starts in. */
  get initialNode(): NodeConfig {
    return this._nodes[this._entries[this._config.initialNode] as string] as NodeConfig;
  }

  /**
   * Tools available at every node, for `new FlowManager({ globalFunctions })`.
   *
   * A fresh list each time, so the caller may extend it.
   */
  get globalFunctions(): (FlowsFunctionSchema | FlowsDirectFunction)[] {
    return [...this._globalFunctions];
  }

  /**
   * The node config for `name`.
   *
   * @param name A node name from the config, or `<node>.<subflow node>` for a
   *   node of a subflow. For a node that runs a subflow, this is the subflow's
   *   first node.
   * @throws FlowError If the config has no such node.
   */
  node(name: string): NodeConfig {
    const built = Object.hasOwn(this._entries, name) ? (this._entries[name] as string) : name;
    if (!Object.hasOwn(this._nodes, built)) {
      throw new FlowError(`flow has no node '${name}'`);
    }
    return this._nodes[built] as NodeConfig;
  }

  // Building

  protected _buildNode(name: string, node: FlowConfigNode): NodeConfig {
    const where = `node '${name}'`;
    const config: NodeConfig = {
      name,
      taskMessages: node.taskMessages.map((m) => ({ role: m.role, content: m.content })),
      respondImmediately: node.respondImmediately,
      renderPlaceholders: true,
    };
    if (node.roleMessage !== null) {
      config.roleMessage = node.roleMessage;
    }
    if (node.functions.length > 0) {
      config.functions = [];
      for (const ref of node.functions) {
        const schema = this._buildFunction(ref, where, name);
        if (schema) config.functions.push(schema);
      }
    }
    if (node.preActions.length > 0) {
      config.preActions = node.preActions.map((a) =>
        this._buildAction(a, `${where} pre_actions`, name),
      );
    }
    if (node.postActions.length > 0) {
      config.postActions = node.postActions.map((a) =>
        this._buildAction(a, `${where} post_actions`, name),
      );
    }
    const strategy = node.contextStrategyEnum();
    if (strategy !== null) {
      config.contextStrategy = new ContextStrategyConfig({ strategy });
    }
    if (node.metadata !== null) {
      config.metadata = node.metadata;
    }
    return config;
  }

  /** Build the schema for one function entry, or record why it cannot be built. */
  protected _buildFunction(
    ref: FlowConfigFunction,
    where: string,
    node: string | null,
  ): FlowsFunctionSchema | null {
    if (ref.transitionOnly) {
      return new FlowsFunctionSchema({
        name: ref.name,
        description: ref.description ?? "",
        properties: {},
        required: [],
        handler: this._makeTransitionHandler(ref),
        metadata: ref.metadata,
      });
    }
    const fn = this._lookup(ref.name, "tool", where, node);
    if (fn === null) {
      return null;
    }
    let wrapper: FlowsDirectFunctionWrapper;
    try {
      wrapper = new FlowsDirectFunctionWrapper(fn as FlowsDirectFunction);
    } catch (e) {
      rethrowIfCancelled(e);
      this._problem(
        "invalid_tool",
        `${where} tool '${ref.name}' is not a valid direct function: ${e instanceof Error ? e.message : String(e)}`,
        { node, function: ref.name },
      );
      return null;
    }

    // The config's name is the tool's identity: it is what the LLM sees, what
    // the config's other entries and the evals refer to, and it may map
    // several names to one callable.
    const schema = wrapper.toFunctionSchema();
    return new FlowsFunctionSchema({
      name: ref.name,
      description: schema.description,
      properties: schema.properties,
      required: schema.required,
      handler: this._makeHandler(ref, wrapper, where),
      cancelOnInterruption: wrapper.cancelOnInterruption,
      timeoutSecs: wrapper.timeoutSecs,
      metadata: ref.metadata,
    });
  }

  protected _buildAction(action: FlowConfigAction, where: string, node: string): ActionConfig {
    const config: ActionConfig = { type: action.type };
    if (action.handler !== null) {
      const handler = this._lookup(action.handler, "action handler", where, node);
      if (handler !== null) {
        config.handler = handler as FlowActionHandler;
      }
    }
    for (const [key, value] of Object.entries(action.extras())) {
      config[key === "append_text_to_context" ? "appendTextToContext" : key] = value;
    }
    return config;
  }

  /** Resolve `name` in the handlers, or record why it cannot be resolved. */
  protected _lookup(
    name: string,
    kind: string,
    where: string,
    node: string | null,
  ): ((...args: any[]) => unknown) | null {
    const isTool = kind === "tool";
    // The same callable reachable through two namespaces is one tool, not a
    // conflict.
    const matches = new Map<unknown, number>();
    this._handlers.forEach((namespace, index) => {
      const target = getHandler(namespace, name);
      if (target !== null && target !== undefined && !matches.has(target)) {
        matches.set(target, index);
      }
    });
    if (matches.size > 1) {
      const found = [...matches.values()].map((i) => `handlers[${i}]`).join(", ");
      this._problem(
        isTool ? "ambiguous_tool" : "ambiguous_handler",
        `${where} ${kind} '${name}' is defined in more than one of the handlers (${found})`,
        { node, function: isTool ? name : null },
      );
      return null;
    }
    const target = matches.size > 0 ? [...matches.keys()][0] : null;
    if (target === null || target === undefined) {
      this._problem(
        isTool ? "missing_tool" : "missing_handler",
        `${where} references ${kind} '${name}', which is not in the handlers`,
        { node, function: isTool ? name : null },
      );
      return null;
    }
    if (typeof target !== "function") {
      this._problem(
        isTool ? "invalid_tool" : "missing_handler",
        `${where} ${kind} '${name}' is not callable`,
        { node, function: isTool ? name : null },
      );
      return null;
    }
    return target as (...args: any[]) => unknown;
  }

  protected _problem(
    code: string,
    message: string,
    options: { node?: string | null; function?: string | null } = {},
  ): void {
    this._problems.push(new FlowProblem(code, message, options));
  }

  // Calling

  protected _makeHandler(
    ref: FlowConfigFunction,
    wrapper: FlowsDirectFunctionWrapper,
    where: string,
  ): FlowFunctionHandler {
    return async (
      args: FlowArgs,
      flowManager: FlowManager,
    ): Promise<ConsolidatedFunctionResult> => {
      const response = await wrapper.invoke(args, flowManager);
      const [result, nextNode] = checkContract(response, ref.name, where);
      if (nextNode === NO_RESPONSE) {
        return [result, NO_RESPONSE];
      }
      return [result, this._destination(ref, result, where)];
    };
  }

  protected _makeTransitionHandler(ref: FlowConfigFunction): FlowFunctionHandler {
    return async (): Promise<ConsolidatedFunctionResult> => {
      return [null, this._nodes[ref.transitionTo as string] as NodeConfig];
    };
  }

  protected _destination(
    ref: FlowConfigFunction,
    result: unknown,
    where: string,
  ): NodeConfig | null {
    const target = ref.transitionTo;
    if (target === null) {
      return null;
    }
    if (typeof target === "string") {
      return this._nodes[target] as NodeConfig;
    }

    if (
      !(target instanceof FlowConfigBranch) ||
      result === null ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      !Object.hasOwn(result, target.field)
    ) {
      throw new FlowError(
        `${where} tool '${ref.name}' branches on result field '${(target as FlowConfigBranch).field}', ` +
          "but its result has no such field",
      );
    }
    const value = (result as Record<string, unknown>)[target.field];
    const key = caseKey(value);
    const nodeName = Object.hasOwn(target.cases, key) ? target.cases[key] : target.default;
    if (nodeName === null || nodeName === undefined) {
      logger.debug(`${where} tool '${ref.name}': no branch case matched, staying`);
      return null;
    }
    return this._nodes[nodeName] as NodeConfig;
  }
}

/**
 * Copy each subflow in under the node that runs it.
 *
 * @returns The nodes to build, keyed by the name each is built under; the
 *   global functions; for every node name in the config, the name of the built
 *   node it leads to; and, for every node copied from a subflow, the name of
 *   the node that runs the subflow. Every transition in the nodes and
 *   functions returned names a built node.
 */
function flatten(
  config: FlowConfig,
): [
  Record<string, FlowConfigNode>,
  FlowConfigFunction[],
  Record<string, string>,
  Record<string, string>,
] {
  const entry = (name: string): string => {
    const flow = (config.nodes[name] as FlowConfigNode).flow;
    return flow === null
      ? name
      : `${name}.${(config.flows[flow] as { initialNode: string }).initialNode}`;
  };

  const nodes: Record<string, FlowConfigNode> = {};
  const parents: Record<string, string> = {};
  for (const [name, node] of Object.entries(config.nodes)) {
    if (node.flow === null) {
      nodes[name] = retargetNode(node, entry);
      continue;
    }
    const returnTo = node.returnTo;
    const inside = (target: string): string => {
      if (target === RETURN) {
        return entry(returnTo as string);
      }
      return `${name}.${target}`;
    };
    for (const [innerName, inner] of Object.entries(
      (config.flows[node.flow] as { nodes: Record<string, FlowConfigNode> }).nodes,
    )) {
      nodes[`${name}.${innerName}`] = retargetNode(inner, inside);
      parents[`${name}.${innerName}`] = name;
    }
  }

  const globalFunctions = config.globalFunctions.map((func) => retarget(func, entry));
  const entries: Record<string, string> = {};
  for (const name of Object.keys(config.nodes)) {
    entries[name] = entry(name);
  }
  return [nodes, globalFunctions, entries, parents];
}

/** Copy an object, replacing some fields (pydantic's `model_copy(update=...)`). */
function modelCopy<T extends object>(value: T, update: Partial<T>): T {
  const copy = Object.create(Object.getPrototypeOf(value)) as T;
  return Object.assign(copy, value, update);
}

/** A copy of `node` with each function's transition targets passed through `resolve`. */
function retargetNode(node: FlowConfigNode, resolve: (name: string) => string): FlowConfigNode {
  const functions = node.functions.map((func) => retarget(func, resolve));
  return modelCopy(node, { functions });
}

function retarget(func: FlowConfigFunction, resolve: (name: string) => string): FlowConfigFunction {
  const target = func.transitionTo;
  if (target === null) {
    return func;
  }
  if (typeof target === "string") {
    return modelCopy(func, { transitionTo: resolve(target) });
  }
  const branch = new FlowConfigBranch({
    field: target.field,
    cases: Object.fromEntries(Object.entries(target.cases).map(([k, v]) => [k, resolve(v)])),
    default: target.default ? resolve(target.default) : null,
  });
  return modelCopy(func, { transitionTo: branch });
}

/** Look up `name` in one handlers namespace. */
function getHandler(namespace: FlowHandlers, name: string): unknown {
  if (namespace instanceof Map) {
    return namespace.get(name);
  }
  // A module namespace or plain object: own or inherited properties, but not
  // Object.prototype's (`toString` is not a handler).
  if (name in Object.prototype && !Object.hasOwn(namespace, name)) {
    return undefined;
  }
  return (namespace as Record<string, unknown>)[name];
}

/** A short name for a value's type (Python: `type(x).__name__`). */
function typeName(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return value.constructor?.name ?? "object";
  return typeof value;
}

/**
 * Check a tool's return value against the configured-flow contract.
 *
 * A tool returns `[result, TRANSITION_IN_YAML]`, or `[result, NO_RESPONSE]` to
 * stay on the node without a bot turn.
 */
function checkContract(response: unknown, name: string, where: string): [unknown, unknown] {
  if (!Array.isArray(response) || response.length !== 2) {
    throw new FlowError(
      `${where} tool '${name}' must return a (result, next) tuple; got ${typeName(response)}`,
    );
  }
  const [result, nextNode] = response;
  if (nextNode === NO_RESPONSE || nextNode === TRANSITION_IN_YAML) {
    return [result, nextNode];
  }
  if (typeof nextNode === "string") {
    throw new FlowError(
      `${where} tool '${name}' returned node name '${nextNode}', but the flow config ` +
        `decides its transition; return (result, ${TRANSITION_IN_YAML})`,
    );
  }
  if (nextNode === null || nextNode === undefined) {
    throw new FlowError(
      `${where} tool '${name}' returned null as the next node; in a configured flow ` +
        `return (result, ${TRANSITION_IN_YAML}) to let the config decide`,
    );
  }
  throw new FlowError(
    `${where} tool '${name}' returned a next node; in a configured flow the config ` +
      `owns transitions, so return (result, ${TRANSITION_IN_YAML})`,
  );
}
