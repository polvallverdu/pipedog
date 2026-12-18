// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_flows_config.py

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConstructorError } from "@pipedog/core/utils/yaml";
import { ContextStrategy, FlowConfig, ValidationError } from "@pipedog/flows";

const FOOD_ORDERING = `
initial_node: initial

nodes:
  initial:
    role_message: You are an order-taking assistant for {{ restaurant_name }}.
    task_messages:
      - role: developer
        content: Greet the caller and ask whether they want pizza or sushi.
    pre_actions:
      - type: function
        handler: check_kitchen_status
    functions:
      - name: choose_pizza
        transition_to: choose_pizza
      - name: choose_sushi
        transition_to: choose_sushi

  choose_pizza:
    task_messages:
      - role: developer
        content: Take a pizza order.
    functions:
      - name: select_pizza_order
        transition_to:
          field: status
          cases:
            ok: confirm
            unavailable: choose_pizza
          default: confirm

  choose_sushi:
    task_messages:
      - role: developer
        content: Take a sushi order.
    context_strategy: reset
    respond_immediately: false
    functions:
      - name: select_sushi_order
        transition_to: confirm

  confirm:
    task_messages:
      - role: developer
        content: Read the order back.
    functions:
      - name: complete_order
        transition_to: end
      - name: revise_order
        transition_to: initial

  end:
    task_messages:
      - role: developer
        content: Thank the caller.
    post_actions:
      - type: tts_say
        text: Goodbye!
      - type: end_conversation

global_functions:
  - name: get_delivery_estimate
`;

const readFile = (path: string) => readFileSync(path, "utf8");

function minimal(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    initial_node: "a",
    nodes: { a: { task_messages: [{ role: "developer", content: "hi" }] } },
    ...overrides,
  };
}

function node(...functions: Record<string, unknown>[]): Record<string, any> {
  const n: Record<string, any> = { task_messages: [{ role: "developer", content: "hi" }] };
  if (functions.length > 0) n.functions = [...functions];
  return n;
}

function go(name: string, target: string): Record<string, unknown> {
  return { name, transition_only: true, description: "Go.", transition_to: target };
}

/** A flow whose `verify` node runs a verification subflow and comes back to `book`. */
function composed(): Record<string, any> {
  return {
    initial_node: "start",
    flows: {
      verification: {
        initial_node: "ask",
        nodes: {
          ask: node({ name: "check", transition_to: "confirm" }),
          confirm: node(go("verified", "return")),
        },
      },
    },
    nodes: {
      start: node(go("begin", "verify")),
      verify: { flow: "verification", return_to: "book" },
      book: node(),
    },
  };
}

describe("TestFlowConfigLoading", () => {
  test("test_loads_food_ordering_yaml", () => {
    const config = FlowConfig.fromYaml(FOOD_ORDERING);

    expect(config.initialNode).toBe("initial");
    expect(new Set(Object.keys(config.nodes))).toEqual(
      new Set(["initial", "choose_pizza", "choose_sushi", "confirm", "end"]),
    );

    const initial = config.nodes.initial!;
    expect(initial.roleMessage).toContain("{{ restaurant_name }}");
    expect(initial.functions.map((f) => f.name)).toEqual(["choose_pizza", "choose_sushi"]);
    expect(initial.functions[0]!.transitionTo).toBe("choose_pizza");
    expect(initial.preActions[0]!.type).toBe("function");
    expect(initial.preActions[0]!.handler).toBe("check_kitchen_status");

    const pizza = config.nodes.choose_pizza!.functions[0]!;
    expect(pizza.transitionTo).toBeInstanceOf(FlowConfig.Branch);
    const branch = pizza.transitionTo as InstanceType<typeof FlowConfig.Branch>;
    expect(branch.field).toBe("status");
    expect(branch.cases).toEqual({ ok: "confirm", unavailable: "choose_pizza" });
    expect(branch.default).toBe("confirm");

    const sushi = config.nodes.choose_sushi!;
    expect(sushi.contextStrategy).toBe("reset");
    expect(sushi.contextStrategyEnum()).toBe(ContextStrategy.RESET);
    expect(sushi.respondImmediately).toBe(false);

    const end = config.nodes.end!;
    expect(end.postActions[0]!.type).toBe("tts_say");
    expect(end.postActions[0]!.extras()).toEqual({ text: "Goodbye!" });
    expect(end.postActions[1]!.type).toBe("end_conversation");

    expect(config.globalFunctions.map((f) => f.name)).toEqual(["get_delivery_estimate"]);
    expect(config.globalFunctions[0]!.transitionTo).toBeNull();
  });

  test("test_defaults", () => {
    const config = FlowConfig.modelValidate(minimal());
    const node = config.nodes.a!;
    expect(node.roleMessage).toBeNull();
    expect(config.globalFunctions).toEqual([]);
    expect(node.functions).toEqual([]);
    expect(node.preActions).toEqual([]);
    expect(node.postActions).toEqual([]);
    expect(node.contextStrategy).toBeNull();
    expect(node.contextStrategyEnum()).toBeNull();
    expect(node.respondImmediately).toBe(true);
  });

  test("test_json_round_trip_matches_yaml", () => {
    const fromYaml = FlowConfig.fromYaml(FOOD_ORDERING);
    const fromJson = FlowConfig.fromJson(JSON.stringify(fromYaml.modelDump()));
    expect(fromJson.modelDump()).toEqual(fromYaml.modelDump());
    expect(fromJson).toEqual(fromYaml);
  });

  test("test_from_file_yaml_with_include", () => {
    const d = mkdtempSync(join(tmpdir(), "flows-"));
    writeFileSync(join(d, "greeting.yaml"), "- role: developer\n  content: Greet the caller.\n");
    writeFileSync(
      join(d, "flow.yaml"),
      "initial_node: a\nnodes:\n  a:\n    task_messages: !include greeting.yaml\n",
    );

    const config = FlowConfig.fromFile(join(d, "flow.yaml"), { readFile });
    expect(config.nodes.a!.taskMessages[0]!.content).toBe("Greet the caller.");
  });

  test("test_from_file_json", () => {
    const d = mkdtempSync(join(tmpdir(), "flows-"));
    writeFileSync(join(d, "flow.json"), JSON.stringify(minimal()));
    const config = FlowConfig.fromFile(join(d, "flow.json"), { readFile });
    expect(config.initialNode).toBe("a");
  });

  test("test_from_json_requires_a_mapping", () => {
    expect(() => FlowConfig.fromJson('["just", "a", "list"]')).toThrow(Error);
  });

  test("test_from_yaml_without_base_dir_rejects_include", () => {
    expect(() => FlowConfig.fromYaml("initial_node: a\nnodes: !include nodes.yaml\n")).toThrow(
      ConstructorError,
    );
  });

  test("test_top_level_must_be_mapping", () => {
    expect(() => FlowConfig.fromYaml("- just\n- a list\n")).toThrow("top level must be a mapping");
  });

  test("test_json_schema_is_exportable", () => {
    const schema = FlowConfig.modelJsonSchema() as any;
    expect(schema.required).toEqual(["initial_node", "nodes"]);
    expect(Object.keys(schema.$defs)).toContain("Branch");
  });

  test("test_json_schema_has_optional_metadata", () => {
    const schema = FlowConfig.modelJsonSchema() as any;
    expect(schema.required).toEqual(["initial_node", "nodes"]);
    for (const model of ["Node", "Function"]) {
      expect(Object.keys(schema.$defs[model].properties)).toContain("metadata");
      expect(schema.$defs[model].required ?? []).not.toContain("metadata");
    }
  });

  test("test_json_schema_has_optional_subflows", () => {
    const schema = FlowConfig.modelJsonSchema() as any;
    // The root stays an inline object schema, not a reference.
    expect(schema).not.toHaveProperty("$ref");
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["initial_node", "nodes"]);
    expect(Object.keys(schema.properties)).toContain("flows");
    expect(schema.$defs.Subflow.required).toEqual(["initial_node", "nodes"]);
    const n = schema.$defs.Node;
    expect(Object.keys(n.properties)).toContain("flow");
    expect(Object.keys(n.properties)).toContain("return_to");
    // A node needs task_messages unless it runs a flow.
    expect(n).not.toHaveProperty("required");
    expect(n.else.required).toEqual(["task_messages"]);
  });

  test("test_shipped_schema_file_is_current", () => {
    // The package ships the schema for editors and other tools to vendor; it
    // is upstream's flow_config.schema.json.
    const path = new URL("../src/flow_config.schema.json", import.meta.url);
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...FlowConfig.modelJsonSchema(),
    };
    const expected = `${JSON.stringify(schema, null, 2)}\n`;
    expect(readFileSync(path, "utf8")).toBe(expected);
  });
});

describe("TestFlowConfigValidation", () => {
  function assertInvalid(data: Record<string, unknown>, message: string): void {
    let error: unknown;
    try {
      FlowConfig.modelValidate(data);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(String((error as Error).message)).toContain(message);
  }

  test("test_initial_node_must_exist", () => {
    assertInvalid(minimal({ initial_node: "missing" }), "initial_node 'missing'");
  });

  test("test_unknown_top_level_key", () => {
    assertInvalid(minimal({ extra_key: 1 }), "extra_key");
  });

  test("test_nodes_required_and_non_empty", () => {
    assertInvalid({ initial_node: "a", nodes: {} }, "nodes");
  });

  test("test_task_messages_required", () => {
    assertInvalid({ initial_node: "a", nodes: { a: {} } }, "task_messages");
  });

  test("test_transition_to_unknown_node", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "go", transition_to: "nowhere" }];
    assertInvalid(data, "node 'a' function 'go' transitions to unknown node 'nowhere'");
  });

  test("test_branch_case_to_unknown_node", () => {
    const data = minimal();
    data.nodes.a.functions = [
      { name: "go", transition_to: { field: "s", cases: { x: "nowhere" } } },
    ];
    assertInvalid(data, "unknown node 'nowhere'");
  });

  test("test_branch_default_to_unknown_node", () => {
    const data = minimal();
    data.nodes.a.functions = [
      { name: "go", transition_to: { field: "s", cases: { x: "a" }, default: "zz" } },
    ];
    assertInvalid(data, "unknown node 'zz'");
  });

  test("test_branch_keys_are_canonical_strings", () => {
    const data = minimal();
    // JavaScript object keys are strings: `true` and `3` arrive as "true" and "3".
    data.nodes.a.functions = [
      { name: "go", transition_to: { field: "s", cases: { True: "a", 3: "a", x: "a" } } },
    ];
    const branch = FlowConfig.modelValidate(data).nodes.a!.functions[0]!.transitionTo as any;
    expect(branch.cases).toEqual({ true: "a", 3: "a", x: "a" });
  });

  test("test_yaml_boolean_and_number_keys", () => {
    const config = FlowConfig.fromYaml(
      "initial_node: a\nnodes:\n  a:\n    task_messages: [{role: developer, content: a}]\n" +
        "    functions:\n      - name: go\n        transition_to:\n          field: ok\n" +
        "          cases:\n            true: a\n            0: a\n",
    );
    expect((config.nodes.a!.functions[0]!.transitionTo as any).cases).toEqual({
      true: "a",
      0: "a",
    });
  });

  test("test_branch_requires_cases", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "go", transition_to: { field: "s", cases: {} } }];
    assertInvalid(data, "cases");
  });

  test("test_global_function_transition_to_unknown_node", () => {
    const data = minimal({ global_functions: [{ name: "go", transition_to: "nowhere" }] });
    assertInvalid(data, "global_functions function 'go' transitions to unknown node");
  });

  test("test_duplicate_function_in_node", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f" }, { name: "f" }];
    assertInvalid(data, "duplicate function 'f' in node");
  });

  test("test_duplicate_global_function", () => {
    const data = minimal({ global_functions: [{ name: "f" }, { name: "f" }] });
    assertInvalid(data, "duplicate function 'f' in global_functions");
  });

  test("test_node_function_collides_with_global", () => {
    const data = minimal({ global_functions: [{ name: "f" }] });
    data.nodes.a.functions = [{ name: "f" }];
    assertInvalid(data, "node 'a' function 'f' is also a global function");
  });

  test("test_function_rejects_unknown_keys", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f", parameters: {} }];
    assertInvalid(data, "parameters");
  });

  test("test_description_only_on_transition_only_function", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f", description: "d", transition_to: "a" }];
    assertInvalid(data, "only a transition_only function takes");
  });

  test("test_transition_only_function_needs_description", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f", transition_only: true, transition_to: "a" }];
    assertInvalid(data, "needs a description");
  });

  test("test_transition_only_function_needs_a_node_name", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f", transition_only: true, description: "d" }];
    assertInvalid(data, "must name the node it transitions to");
    data.nodes.a.functions = [
      {
        name: "f",
        transition_only: true,
        description: "d",
        transition_to: { field: "x", cases: { y: "a" } },
      },
    ];
    assertInvalid(data, "must name the node it transitions to");
  });

  test("test_metadata_on_node_and_function", () => {
    const data = minimal();
    const n = data.nodes.a;
    n.metadata = { graph_node: "n1", position: { x: 1, y: 2.5 }, tags: ["a"] };
    n.functions = [{ name: "f", metadata: { exit: "chosen" } }];
    const cfg = FlowConfig.modelValidate(data);
    expect(cfg.nodes.a!.metadata).toEqual(n.metadata);
    expect(cfg.nodes.a!.functions[0]!.metadata).toEqual({ exit: "chosen" });

    expect(FlowConfig.fromJson(JSON.stringify(cfg.modelDump()))).toEqual(cfg);
  });

  test("test_metadata_defaults_to_none", () => {
    const data = minimal();
    data.nodes.a.functions = [{ name: "f" }];
    const cfg = FlowConfig.modelValidate(data);
    expect(cfg.nodes.a!.metadata).toBeNull();
    expect(cfg.nodes.a!.functions[0]!.metadata).toBeNull();
  });

  test("test_metadata_must_be_json", () => {
    // A function is the TypeScript counterpart of Python's `object()`: not JSON.
    let data = minimal();
    data.nodes.a.metadata = { handle: () => {} };
    assertInvalid(data, "metadata");

    data = minimal();
    data.nodes.a.functions = [{ name: "f", metadata: { handle: () => {} } }];
    assertInvalid(data, "metadata");

    data = minimal();
    data.nodes.a.metadata = ["not", "a", "mapping"];
    assertInvalid(data, "metadata");
  });

  test("test_transition_only_function", () => {
    const data = minimal();
    data.nodes.a.functions = [
      { name: "f", transition_only: true, description: "d", transition_to: "a" },
    ];
    const cfg = FlowConfig.modelValidate(data);
    const func = cfg.nodes.a!.functions[0]!;
    expect(func.transitionOnly).toBe(true);
    expect(func.targets()).toEqual(["a"]);
  });

  test("test_function_action_requires_handler", () => {
    const data = minimal();
    data.nodes.a.pre_actions = [{ type: "function" }];
    assertInvalid(data, "a 'function' action requires a 'handler' name");
  });

  test("test_built_in_actions_reject_handler", () => {
    for (const builtIn of ["tts_say", "end_conversation"]) {
      const data = minimal();
      data.nodes.a.post_actions = [{ type: builtIn, handler: "x" }];
      assertInvalid(data, `the built-in '${builtIn}' action does not take a 'handler'`);
    }
  });

  test("test_custom_action_may_name_a_handler", () => {
    const data = minimal();
    data.nodes.a.post_actions = [
      { type: "notify", handler: "notify_slack", channel: "#x" },
      { type: "audit" },
    ];
    const actions = FlowConfig.modelValidate(data).nodes.a!.postActions;
    expect(actions[0]!.handler).toBe("notify_slack");
    expect(actions[0]!.registeredInCode).toBe(false);
    expect(actions[1]!.registeredInCode).toBe(true);
    expect(actions[0]!.extras()).toEqual({ channel: "#x" });
  });

  test("test_context_strategy_values", () => {
    const data = minimal();
    data.nodes.a.context_strategy = "reset_with_summary";
    assertInvalid(data, "context_strategy");
  });
});

describe("TestSubflows", () => {
  function assertInvalid(data: Record<string, unknown>, ...messages: string[]): void {
    let error: unknown;
    try {
      FlowConfig.modelValidate(data);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    for (const message of messages) {
      expect(String((error as Error).message)).toContain(message);
    }
  }

  test("test_composed_config", () => {
    const cfg = FlowConfig.modelValidate(composed());
    expect(cfg.nodes.verify!.flow).toBe("verification");
    expect(cfg.nodes.verify!.returnTo).toBe("book");
    expect(cfg.nodes.verify!.taskMessages).toEqual([]);
    expect(new Set(Object.keys(cfg.flows.verification!.nodes))).toEqual(
      new Set(["ask", "confirm"]),
    );
    expect(FlowConfig.fromJson(JSON.stringify(cfg.modelDump()))).toEqual(cfg);
    expect(FlowConfig.modelValidate(cfg.modelDump())).toEqual(cfg);
  });

  test("test_defaults_to_no_subflows", () => {
    const cfg = FlowConfig.modelValidate(minimal());
    expect(cfg.flows).toEqual({});
    expect(cfg.nodes.a!.flow).toBeNull();
    expect(cfg.nodes.a!.returnTo).toBeNull();
  });

  test("test_subflow_from_an_included_file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "flows-"));
    const subflow = composed().flows.verification;
    // JSON is YAML.
    writeFileSync(join(tmp, "verification.yaml"), JSON.stringify(subflow));
    const data = composed();
    delete data.flows;
    const text = `${JSON.stringify(data)}\n`.replace(
      /\}\n$/,
      ', "flows": {"verification": !include verification.yaml}}\n',
    );
    writeFileSync(join(tmp, "flow.yaml"), text);
    const cfg = FlowConfig.fromFile(join(tmp, "flow.yaml"), { readFile });
    expect(cfg).toEqual(FlowConfig.modelValidate(composed()));
  });

  // A node prompts the LLM or runs a flow, not both.

  test("test_node_that_runs_a_flow_takes_nothing_else", () => {
    const extras: Record<string, unknown> = {
      task_messages: [{ role: "developer", content: "hi" }],
      role_message: "You are helpful.",
      functions: [go("skip", "book")],
      pre_actions: [{ type: "tts_say", text: "One moment." }],
      post_actions: [{ type: "end_conversation" }],
      context_strategy: "reset",
      respond_immediately: false,
    };
    for (const [key, value] of Object.entries(extras)) {
      const data = composed();
      data.nodes.verify[key] = value;
      assertInvalid(data, "a node that runs flow 'verification' takes only 'flow', 'return_to'");
    }
  });

  test("test_node_that_runs_a_flow_may_have_metadata", () => {
    const data = composed();
    data.nodes.verify.metadata = { graph_node: "n7" };
    const cfg = FlowConfig.modelValidate(data);
    expect(cfg.nodes.verify!.metadata).toEqual({ graph_node: "n7" });
  });

  test("test_return_to_needs_a_flow", () => {
    const data = composed();
    data.nodes.book.return_to = "start";
    assertInvalid(data, "'return_to' applies only to a node that runs a 'flow'");
  });

  test("test_node_needs_task_messages_or_a_flow", () => {
    const data = composed();
    data.nodes.book = {};
    assertInvalid(data, "a node needs 'task_messages', or a 'flow' to run");
  });

  // A node runs a flow the config has.

  test("test_node_runs_unknown_flow", () => {
    const data = composed();
    data.nodes.verify.flow = "nope";
    assertInvalid(data, "node 'verify' runs unknown flow 'nope'");

    const plain = minimal();
    plain.nodes.b = { flow: "verification" };
    assertInvalid(plain, "node 'b' runs unknown flow 'verification'");
  });

  // return_to names a node, and is needed only when the flow returns.

  test("test_return_to_unknown_node", () => {
    const data = composed();
    data.nodes.verify.return_to = "nope";
    assertInvalid(data, "node 'verify' returns to unknown node 'nope'");
  });

  test("test_return_to_a_node_that_runs_a_flow", () => {
    const data = composed();
    data.nodes.verify_again = { flow: "verification", return_to: "book" };
    data.nodes.verify.return_to = "verify_again";
    FlowConfig.modelValidate(data);
  });

  test("test_nodes_may_return_to_each_other", () => {
    const data = composed();
    data.nodes.verify_again = { flow: "verification", return_to: "verify" };
    data.nodes.verify.return_to = "verify_again";
    FlowConfig.modelValidate(data);
  });

  test("test_return_to_is_needed_when_the_flow_returns", () => {
    const data = composed();
    delete data.nodes.verify.return_to;
    assertInvalid(
      data,
      "node 'verify' runs flow 'verification', which returns, and needs a 'return_to'",
    );
  });

  test("test_return_to_may_be_omitted_when_the_flow_never_returns", () => {
    const data = composed();
    data.flows.closing = { initial_node: "bye", nodes: { bye: node(go("again", "bye")) } };
    data.nodes.goodbye = { flow: "closing" };
    const cfg = FlowConfig.modelValidate(data);
    expect(cfg.nodes.goodbye!.returnTo).toBeNull();

    data.nodes.goodbye.return_to = "start";
    FlowConfig.modelValidate(data);
  });

  // A node that runs a flow is a node: a target, or where the flow starts.

  test("test_initial_node_may_run_a_flow", () => {
    const data = composed();
    data.initial_node = "verify";
    expect(FlowConfig.modelValidate(data).initialNode).toBe("verify");
  });

  test("test_initial_node_must_exist", () => {
    const data = composed();
    data.initial_node = "verification";
    assertInvalid(data, "initial_node 'verification' is not a defined node");
  });

  test("test_global_function_may_enter_a_flow", () => {
    const data = composed();
    data.global_functions = [go("reverify", "verify")];
    FlowConfig.modelValidate(data);
  });

  test("test_branch_may_enter_a_flow", () => {
    const data = composed();
    data.nodes.book = node({
      name: "book_slot",
      transition_to: { field: "booked", cases: { true: "verify" }, default: "book" },
    });
    FlowConfig.modelValidate(data);
  });

  test("test_target_cannot_name_a_flow_or_one_of_its_nodes", () => {
    for (const target of ["verification", "ask", "verify.ask"]) {
      const data = composed();
      data.nodes.book = node(go("again", target));
      assertInvalid(data, `transitions to unknown node '${target}'`);
    }
  });

  test("test_return_is_an_ordinary_name_outside_a_subflow", () => {
    const data = composed();
    data.nodes.book = node(go("back", "return"));
    assertInvalid(data, "node 'book' function 'back' transitions to unknown node 'return'");

    data.nodes.return = node();
    FlowConfig.modelValidate(data);

    const plain = minimal();
    plain.nodes.a.functions = [go("back", "return")];
    assertInvalid(plain, "transitions to unknown node 'return'");
    plain.nodes.return = node();
    FlowConfig.modelValidate(plain);
  });

  // A target in a subflow names one of its nodes or is `return`.

  test("test_subflow_target_must_be_its_own_node_or_return", () => {
    for (const target of ["book", "verify", "nope"]) {
      const data = composed();
      data.flows.verification.nodes.confirm = node(go("verified", target));
      assertInvalid(
        data,
        "flows.verification",
        `node 'confirm' function 'verified' transitions to unknown node '${target}'`,
      );
    }
  });

  test("test_subflow_branch_targets", () => {
    const data = composed();
    const branch: Record<string, unknown> = {
      field: "ok",
      cases: { true: "return", false: "ask" },
    };
    data.flows.verification.nodes.confirm = node({ name: "check_again", transition_to: branch });
    FlowConfig.modelValidate(data);

    branch.default = "book";
    assertInvalid(data, "transitions to unknown node 'book'");
  });

  test("test_subflow_cannot_have_a_node_named_return", () => {
    const data = composed();
    data.flows.verification.nodes.return = node();
    assertInvalid(data, "flows.verification", "cannot have a node named 'return'");
  });

  test("test_subflow_initial_node_must_exist", () => {
    const data = composed();
    data.flows.verification.initial_node = "start";
    assertInvalid(data, "flows.verification", "initial_node 'start' is not a defined node");
  });

  test("test_subflows_do_not_nest", () => {
    let data = composed();
    data.flows.verification.nodes.inner = { flow: "verification" };
    assertInvalid(
      data,
      "flows.verification",
      "node 'inner' runs a flow, which a subflow's nodes cannot do",
    );
    for (const [key, value] of [
      ["flows", {}],
      ["global_functions", []],
    ] as const) {
      data = composed();
      data.flows.verification[key] = value;
      assertInvalid(data, `flows.verification.${key}`);
    }
  });

  test("test_subflow_function_cannot_share_a_global_function_name", () => {
    const data = composed();
    data.global_functions = [{ name: "check" }];
    assertInvalid(
      data,
      "flow 'verification' node 'ask' function 'check' is also a global function",
    );
  });

  // Node names have no dots in a config that has subflows.

  test("test_no_dots_in_node_names_with_subflows", () => {
    let data = composed();
    data.nodes["book.slot"] = node();
    assertInvalid(data, "node 'book.slot' has a '.' in its name");

    data = composed();
    data.nodes["verify.caller"] = { flow: "verification", return_to: "book" };
    assertInvalid(data, "node 'verify.caller' has a '.' in its name");

    data = composed();
    data.flows.verification.nodes["ask.again"] = node();
    assertInvalid(data, "node 'ask.again' has a '.' in its name");
  });

  test("test_dots_are_allowed_without_subflows", () => {
    const data = minimal();
    data.nodes["scheduling.find_slot"] = node(go("back", "a"));
    data.nodes.a.functions = [go("find", "scheduling.find_slot")];
    FlowConfig.modelValidate(data);
  });

  // Every subflow is run.

  test("test_unused_flow", () => {
    const data = composed();
    data.flows.closing = { initial_node: "bye", nodes: { bye: node() } };
    assertInvalid(data, "flow 'closing' is not run by any node");

    data.nodes.goodbye = { flow: "closing" };
    FlowConfig.modelValidate(data);
  });

  test("test_one_flow_run_by_two_nodes", () => {
    const data = composed();
    data.nodes.verify_again = { flow: "verification", return_to: "start" };
    FlowConfig.modelValidate(data);
  });
});
