// Copyright (c) 2024-2026, Daily
// Copyright (c) 2026, pipedog contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Ported from pipecat: tests/test_evals_suite.py

// Tests for the eval suite's manifest parsing, per-run log capture, and run updates.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Future, monotonic, sleep } from "@pipedog/asyncio";
import { logger } from "@pipedog/core/utils/logger";
import { pyJsonDumps, pyJsonLoads } from "@pipedog/core/utils/py_json";
import {
  EvalExpectationResult,
  EvalScriptResult,
  EvalScriptTurnResult,
  EvalSimulationMetricScore,
  EvalSimulationResult,
  EvalSimulationTurnVerdict,
} from "../src/results.ts";
import { EvalKind } from "../src/scenario.ts";
import {
  _Process,
  type _ProcessSpawnOptions,
  _resultToDict,
  capturePipelineLogs,
  contextualize,
  DEFAULT_CONCURRENCY,
  DEFAULT_SPAWN,
  EvalManifest,
  EvalRun,
  EvalSuite,
} from "../src/suite.ts";

const MANIFEST = `
bots_dir: bots
scenarios_dir: my-scenarios
concurrency: 2
runs_dir: out
record: true
suite:
  - bot: voice/voice-a.py
    scenarios: [simple_math, multi_turn]
  - bot: vision/vision-b.py
    runner_body:
      path: bodies/cat.yaml
    scenarios: [other/special.yaml]
`;

/** A fresh temporary directory, symlinks resolved (`Path(tmp).resolve()`). */
function tempDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evals-suite-")));
}

function manifestOf(runs: EvalRun[], concurrency: number, extra: Partial<EvalManifest> = {}) {
  return new EvalManifest({
    runs,
    spawn: DEFAULT_SPAWN,
    python: process.execPath,
    concurrency,
    repeat: 1,
    basePort: 7900,
    runsDir: null,
    record: false,
    cacheDir: null,

    ...extra,
  });
}

type Dict = Record<string, unknown>;

/** A spawned bot that runs until the suite stops it. */
class FakeBot {
  returncode: number | null = null;
  readonly #stopped = new Future<void>();

  terminate(): void {
    this.#stop(-15);
  }

  kill(): void {
    this.#stop(-9);
  }

  async wait(): Promise<number | null> {
    await this.#stopped;
    return this.returncode;
  }

  #stop(returncode: number): void {
    if (this.returncode === null) this.returncode = returncode;
    if (!this.#stopped.done()) this.#stopped.setResult(undefined);
  }
}

/** A harness worker that writes back its run's result after a while. */
class FakeWorker {
  returncode: number | null = null;
  readonly #config: Dict;
  readonly #processes: SuiteProcesses;

  constructor(config: Dict, processes: SuiteProcesses) {
    this.#config = config;
    this.#processes = processes;
  }

  kill(): void {
    this.returncode = -9;
  }

  async wait(): Promise<number | null> {
    if (this.returncode === null) {
      await this.#processes.beforeResult();
      const name = this.#config.scenario_name as string;
      const result =
        this.#processes.results[name] ??
        workerJson(new EvalScriptResult({ scenarioName: name, passed: true }));
      fs.writeFileSync(this.#config.result_path as string, JSON.stringify(result), "utf8");
      this.returncode = 0;
    }
    return this.returncode;
  }
}

/**
 * Stands in for the processes an `EvalSuite` spawns while `patched`.
 *
 * Each harness worker waits `hold` seconds, then writes back the result given
 * for its scenario, or a passing one. A bot is a stand-in that runs until the
 * suite stops it, or with `realBots` the manifest's own spawn command, whose
 * exit the workers wait for when `waitForBots` is set.
 */
class SuiteProcesses {
  readonly hold: number;
  readonly results: Record<string, Dict>;
  readonly realBots: boolean;
  readonly waitForBots: boolean;
  readonly bots: (FakeBot | _Process)[] = [];

  constructor(
    options: {
      hold?: number;
      results?: Record<string, Dict>;
      realBots?: boolean;
      waitForBots?: boolean;
    } = {},
  ) {
    this.hold = options.hold ?? 0;
    this.results = options.results ?? {};
    this.realBots = options.realBots ?? false;
    this.waitForBots = options.waitForBots ?? false;
  }

  async patched(body: () => Promise<void>): Promise<void> {
    const original = _Process.spawn;
    const spawn = async (argv: string[], options: _ProcessSpawnOptions = {}) => {
      // The harness worker runs the session subprocess module; a bot runs from its file.
      if (argv.some((arg) => /_session_subprocess\.[jt]s$/.test(arg))) {
        const config = JSON.parse(fs.readFileSync(argv[argv.length - 1]!, "utf8")) as Dict;
        return new FakeWorker(config, this) as unknown as _Process;
      }
      const bot = this.realBots ? await original.call(_Process, argv, options) : new FakeBot();
      this.bots.push(bot);
      return bot as _Process;
    };
    (_Process as any).spawn = spawn;
    try {
      await body();
    } finally {
      (_Process as any).spawn = original;
    }
  }

  async beforeResult(): Promise<void> {
    await sleep(this.hold);
    if (this.waitForBots) {
      await Promise.all(this.bots.map((bot) => bot.wait()));
    }
  }
}

describe("TestEvalManifestLoad", () => {
  let base: string;
  let manifestPath: string;

  beforeEach(() => {
    base = tempDir();
    manifestPath = path.join(base, "manifest.yaml");
    fs.writeFileSync(manifestPath, MANIFEST);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  test("test_paths_resolve_relative_to_manifest", async () => {
    const m = await EvalManifest.load(manifestPath);
    expect(m.concurrency).toEqual(2);
    expect(m.record).toBe(true);
    expect(m.runsDir).toEqual(path.join(base, "out"));
    expect(m.runs.length).toEqual(3); // 2 + 1 scenarios

    const first = m.runs[0]!;
    expect(first.bot).toEqual("voice/voice-a.py");
    expect(first.botPath).toEqual(path.join(base, "bots", "voice", "voice-a.py"));
    // Bare scenario names resolve under scenarios_dir, with .yaml appended.
    expect(first.scenario).toEqual("simple_math");
    expect(first.scenarioPath).toEqual(path.join(base, "my-scenarios", "simple_math.yaml"));
  });

  test("test_scenario_paths_resolve_relative_to_manifest", async () => {
    const m = await EvalManifest.load(manifestPath);
    const special = m.runs[2]!;
    // A path-like scenario bypasses scenarios_dir and resolves to the manifest.
    expect(special.scenario).toEqual("special");
    expect(special.scenarioPath).toEqual(path.join(base, "other", "special.yaml"));
    expect(special.runnerBodyPath).toEqual(path.join(base, "bodies", "cat.yaml"));
    expect(special.runnerBody).toBeNull();
  });

  test("test_runner_body_given_inline", async () => {
    fs.writeFileSync(
      manifestPath,
      "suite:\n" +
        "  - bot: a.py\n" +
        "    runner_body:\n" +
        "      data: {model: gpt-4o-mini, question: hi}\n" +
        "    scenarios: [x]\n",
    );
    const run = (await EvalManifest.load(manifestPath)).runs[0]!;
    expect(run.runnerBody).toEqual({ model: "gpt-4o-mini", question: "hi" });
    expect(run.runnerBodyPath).toBeNull();
  });

  // Deprecated upstream (`runner_body: <file>`, since 1.11.0, removed in 2.0.0):
  // not ported, so a bare string is rejected like any other bad value.
  test.skip("test_bare_runner_body_path_is_deprecated", () => {});

  test("test_runner_body_must_be_a_path_or_data", async () => {
    for (const bad of [
      "{path: a.yaml, data: {}}",
      "{}",
      "{file: a.yaml}",
      "[a.yaml]",
      "{data: a.yaml}",
    ]) {
      fs.writeFileSync(
        manifestPath,
        `suite:\n  - bot: a.py\n    runner_body: ${bad}\n    scenarios: [x]\n`,
      );
      await expect(EvalManifest.load(manifestPath)).rejects.toThrow("'runner_body:'");
    }
  });

  test("test_defaults", async () => {
    fs.writeFileSync(path.join(base, "minimal.yaml"), "suite: []\n");
    const m = await EvalManifest.load(path.join(base, "minimal.yaml"));
    expect(m.concurrency).toEqual(DEFAULT_CONCURRENCY);
    expect(m.spawn).toEqual(DEFAULT_SPAWN);
    expect(m.record).toBe(false);
    expect(m.runsDir).toBeNull();
    expect(m.runs).toEqual([]);
  });

  test("test_overrides_win", async () => {
    const m = await EvalManifest.load(manifestPath, {
      concurrency: 8,
      record: false,
      spawn: "x {bot}",
    });
    expect(m.concurrency).toEqual(8);
    expect(m.record).toBe(false);
    expect(m.spawn).toEqual("x {bot}");
  });

  test("test_an_entry_caps_its_own_concurrency", async () => {
    fs.writeFileSync(
      manifestPath,
      "suite:\n" +
        "  - bot: a.py\n    concurrency: 2\n    scenarios: [x, y]\n" +
        "  - bot: b.py\n    scenarios: [x]\n" +
        "  - bot: a.py\n    scenarios: [z]\n",
    );
    const m = await EvalManifest.load(manifestPath, { concurrency: 8 });
    expect(m.runs.map((r) => r.concurrency)).toEqual([2, 2, null, null]);
    expect(m.runs.map((r) => r.entry)).toEqual([0, 0, 1, 2]);
    // The command line's cap is the suite's, not the entry's.
    expect(m.concurrency).toEqual(8);
  });

  test("test_entry_concurrency_must_be_a_positive_integer", async () => {
    for (const bad of ["0", "-1", "two", "true", "1.5"]) {
      fs.writeFileSync(
        manifestPath,
        `suite:\n  - bot: a.py\n    concurrency: ${bad}\n    scenarios: [x]\n`,
      );
      await expect(EvalManifest.load(manifestPath)).rejects.toThrow("'concurrency:'");
    }
  });
});

describe("TestCapturePipelineLogs", () => {
  test("test_writes_sections_per_pipeline", async () => {
    const logsDir = tempDir();
    try {
      await capturePipelineLogs(logsDir, "run1", { name: "simple_math", enabled: true }, () => {
        contextualize({ eval_pipeline: "judge" }, () => {
          logger.debug("judge line");
        });
        logger.debug("harness line");
      });

      const content = fs.readFileSync(path.join(logsDir, "run1.debug.log"), "utf8");
      expect(content).toContain("===== judge logs: simple_math =====");
      expect(content).toContain("judge line");
      expect(content).toContain("===== harness logs: simple_math =====");
      expect(content).toContain("harness line");
    } finally {
      fs.rmSync(logsDir, { recursive: true, force: true });
    }
  });

  test("test_disabled_writes_nothing", async () => {
    const logsDir = tempDir();
    try {
      await capturePipelineLogs(logsDir, "run1", { name: "x", enabled: false }, () => {
        logger.debug("dropped");
      });
      expect(fs.readdirSync(logsDir)).toEqual([]);
    } finally {
      fs.rmSync(logsDir, { recursive: true, force: true });
    }
  });

  test("test_concurrent_runs_do_not_mix", async () => {
    const logsDir = tempDir();
    try {
      // Logs emitted under a different eval_run id must not land in run1's file.
      await capturePipelineLogs(logsDir, "run1", { name: "a", enabled: true }, () => {
        logger.debug("mine");
        contextualize({ eval_run: "run2" }, () => {
          logger.debug("theirs");
        });
      });
      const content = fs.readFileSync(path.join(logsDir, "run1.debug.log"), "utf8");
      expect(content).toContain("mine");
      expect(content).not.toContain("theirs");
    } finally {
      fs.rmSync(logsDir, { recursive: true, force: true });
    }
  });
});

// `on_update` handlers see each run enter `running` and reach `done`.
describe("TestSuiteUpdateEvent", () => {
  let logsDir: string;
  let suite: EvalSuite;

  beforeEach(() => {
    logsDir = tempDir();
    // A bot path that doesn't exist: the run errors out before spawning
    // anything, which is enough to drive both status changes.
    const run = new EvalRun({
      bot: "missing.py",
      scenario: "none",
      scenarioPath: path.join(logsDir, "none.yaml"),
      botPath: path.join(logsDir, "missing.py"),
    });
    suite = new EvalSuite(manifestOf([run], 1, { runsDir: logsDir }));
  });

  afterEach(() => {
    fs.rmSync(logsDir, { recursive: true, force: true });
  });

  test("test_event_handler_receives_runs", async () => {
    const seen: [unknown, string][] = [];

    suite.eventHandler("on_update", async (source: unknown, run: EvalRun) => {
      seen.push([source, run.status]);
    });

    await suite.run(logsDir);

    expect(seen.every(([source]) => source === suite)).toBe(true);
    expect(seen.map(([, status]) => status)).toEqual(["running", "done"]);
  });

  // Deprecated upstream (`EvalSuite.run(on_update=...)` and the
  // `use_cache=`/`default_timeout_ms=` knobs, since 1.9.0): not ported.
  test.skip("test_callback_is_deprecated_and_still_called", () => {});
  test.skip("test_deprecated_knobs_still_work", () => {});
  test.skip("test_callback_stays_scoped_to_the_call_it_was_passed_to", () => {});
});

// The suite keeps `concurrency` runs going; an entry's own cap limits its runs in flight.
describe("TestBotConcurrency", () => {
  let logsDir: string;

  beforeEach(() => {
    logsDir = tempDir();
    fs.writeFileSync(path.join(logsDir, "s.yaml"), "name: s\n");
  });

  afterEach(() => {
    fs.rmSync(logsDir, { recursive: true, force: true });
  });

  function makeSuite(runs: EvalRun[], concurrency: number, repeat = 1): EvalSuite {
    for (const run of runs) {
      expect(run.botPath).not.toBeNull();
      fs.writeFileSync(run.botPath!, "");
    }
    return new EvalSuite(manifestOf(runs, concurrency, { repeat }));
  }

  async function runSuite(suite: EvalSuite, hold = 0.05): Promise<void> {
    await new SuiteProcesses({ hold }).patched(async () => {
      await suite.run(logsDir);
    });
  }

  /** Record the most runs going at once per `key` (the bot) and in all. */
  function countOverlap(
    suite: EvalSuite,
    key: (run: EvalRun) => string | number = (run) => run.bot,
  ): Map<string | number, number> {
    const active = new Map<string | number, number>();
    const peak = new Map<string | number, number>([["total", 0]]);

    suite.eventHandler("on_update", async (_suite: unknown, run: EvalRun) => {
      const k = key(run);
      if (run.status === "running") {
        active.set(k, (active.get(k) ?? 0) + 1);
        peak.set(k, Math.max(peak.get(k) ?? 0, active.get(k)!));
        const total = [...active.values()].reduce((a, b) => a + b, 0);
        peak.set("total", Math.max(peak.get("total")!, total));
      } else if (run.status === "done") {
        active.set(k, active.get(k)! - 1);
      }
    });

    return peak;
  }

  /** Record each run as it starts, as `describe` gives it. */
  function recordStarts<T>(suite: EvalSuite, describeRun: (run: EvalRun) => T): T[] {
    const started: T[] = [];

    suite.eventHandler("on_update", async (_suite: unknown, run: EvalRun) => {
      if (run.status === "running") {
        started.push(describeRun(run));
      }
    });

    return started;
  }

  function makeRuns(bots: Record<string, number>, caps: Record<string, number> = {}): EvalRun[] {
    const runs: EvalRun[] = [];
    Object.entries(bots).forEach(([bot, count], entry) => {
      for (let i = 0; i < count; i++) {
        runs.push(
          new EvalRun({
            bot,
            scenario: `s${i}`,
            scenarioPath: path.join(logsDir, "s.yaml"),
            botPath: path.join(logsDir, bot),
            concurrency: caps[bot] ?? null,
            entry,
          }),
        );
      }
    });
    return runs;
  }

  function entryRun(
    label: string,
    scenario: string,
    entry: number,
    attempt = 1,
    concurrency: number | null = null,
  ): EvalRun {
    return new EvalRun({
      bot: "bot.py",
      name: label,
      scenario,
      botPath: path.join(logsDir, "bot.py"),
      scenarioPath: path.join(logsDir, "s.yaml"),
      entry,
      attempt,
      concurrency,
    });
  }

  test("test_one_entry_fills_every_slot", async () => {
    const runs = makeRuns({ "a.py": 10 });
    const suite = makeSuite(runs, 4);
    const peak = countOverlap(suite);

    await runSuite(suite);

    expect(peak.get("a.py")).toEqual(4);
    expect(runs.map((r) => r.status)).toEqual(Array(10).fill("done"));
  });

  test("test_an_entry_cap_limits_its_runs_in_flight", async () => {
    const runs = makeRuns({ "capped.py": 3, "plain.py": 3 }, { "capped.py": 1 });
    const suite = makeSuite(runs, 4);
    const peak = countOverlap(suite);

    await runSuite(suite);

    expect(peak.get("capped.py")).toEqual(1);
    expect(peak.get("total")).toEqual(4);
    expect(runs.map((r) => r.status)).toEqual(Array(6).fill("done"));
  });

  test("test_each_entry_has_its_own_cap_and_none_without_one", async () => {
    const runs: EvalRun[] = [];
    (
      [
        ["a", 3],
        ["b", 2],
        ["c", null],
      ] as const
    ).forEach(([label, cap], entry) => {
      for (let i = 0; i < 5; i++) {
        runs.push(entryRun(label, `s${i}`, entry, 1, cap));
      }
    });
    const suite = makeSuite(runs, 15);
    const peak = countOverlap(suite, (run) => run.entry);

    await runSuite(suite);

    expect([peak.get(0), peak.get(1), peak.get(2)]).toEqual([3, 2, 5]);
  });

  test("test_an_entry_cap_holds_across_attempts", async () => {
    const runs: EvalRun[] = [];
    for (const attempt of [1, 2, 3]) {
      ["capped.py", "plain.py"].forEach((bot, entry) => {
        runs.push(
          new EvalRun({
            bot,
            scenario: "s",
            scenarioPath: path.join(logsDir, "s.yaml"),
            botPath: path.join(logsDir, bot),
            concurrency: bot === "capped.py" ? 1 : null,
            entry,
            attempt,
          }),
        );
      });
    }
    const suite = makeSuite(runs, 2, 3);
    const peak = countOverlap(suite);

    await runSuite(suite);

    expect(peak.get("capped.py")).toEqual(1);
    expect(peak.get("total")).toEqual(2);
    expect(runs.map((r) => r.status)).toEqual(Array(6).fill("done"));
  });

  test("test_an_entry_cap_leaves_another_entry_for_the_same_bot_alone", async () => {
    const runs: EvalRun[] = [];
    for (const entry of [0, 1]) {
      for (let i = 0; i < 3; i++) {
        runs.push(
          new EvalRun({
            bot: "a.py",
            scenario: `s${entry}${i}`,
            scenarioPath: path.join(logsDir, "s.yaml"),
            botPath: path.join(logsDir, "a.py"),
            concurrency: entry === 0 ? 1 : null,
            entry,
          }),
        );
      }
    }
    const suite = makeSuite(runs, 4);
    const peak = countOverlap(suite, (run) => run.entry);

    await runSuite(suite);

    expect(peak.get(0)).toEqual(1);
    expect(peak.get(1)).toEqual(3);
    expect(peak.get("total")).toEqual(4);
    expect(runs.map((r) => r.status)).toEqual(Array(6).fill("done"));
  });

  test("test_runs_are_taken_in_manifest_order", async () => {
    const runs = (
      [
        [0, "a.py", "s1"],
        [0, "a.py", "s2"],
        [0, "a.py", "s3"],
        [1, "b.py", "s1"],
        [2, "c.py", "s1"],
        [2, "c.py", "s2"],
        [3, "a.py", "s4"],
      ] as const
    ).map(
      ([entry, bot, scenario]) =>
        new EvalRun({
          bot,
          scenario,
          scenarioPath: path.join(logsDir, "s.yaml"),
          botPath: path.join(logsDir, bot),
          entry,
        }),
    );
    const suite = makeSuite(runs, 1);
    const started = recordStarts(suite, (run): [string, string] => [run.bot, run.scenario]);

    await runSuite(suite, 0);

    // One at a time, each entry's scenarios run together, in manifest
    // order, and a bot's second entry waits for its place.
    expect(started).toEqual([
      ["a.py", "s1"],
      ["a.py", "s2"],
      ["a.py", "s3"],
      ["b.py", "s1"],
      ["c.py", "s1"],
      ["c.py", "s2"],
      ["a.py", "s4"],
    ]);
  });

  test("test_a_labels_second_entry_keeps_its_manifest_place", async () => {
    const runs = [
      entryRun("a", "s1", 0),
      entryRun("a", "s2", 0),
      entryRun("b", "s1", 1),
      entryRun("a", "s3", 2),
      entryRun("c", "s1", 3),
    ];
    const suite = makeSuite(runs, 1);
    const started = recordStarts(suite, (run): [string, string] => [run.label, run.scenario]);

    await runSuite(suite, 0);

    expect(started).toEqual([
      ["a", "s1"],
      ["a", "s2"],
      ["b", "s1"],
      ["a", "s3"],
      ["c", "s1"],
    ]);
  });

  test("test_attempts_run_attempt_major", async () => {
    const runs = [
      entryRun("a", "s1", 0, 1),
      entryRun("a", "s2", 0, 1),
      entryRun("b", "s1", 1, 1),
      entryRun("a", "s1", 0, 2),
      entryRun("a", "s2", 0, 2),
      entryRun("b", "s1", 1, 2),
    ];
    // Given entry-major, the suite still takes every first attempt first.
    runs.sort((a, b) => a.entry - b.entry);
    const suite = makeSuite(runs, 1, 2);
    const started = recordStarts(suite, (run): [string, string, number] => [
      run.label,
      run.scenario,
      run.attempt,
    ]);

    await runSuite(suite, 0);

    expect(started).toEqual([
      ["a", "s1", 1],
      ["a", "s2", 1],
      ["b", "s1", 1],
      ["a", "s1", 2],
      ["a", "s2", 2],
      ["b", "s1", 2],
    ]);
  });
});

describe("TestRunFiles", () => {
  test("test_prefix_carries_the_bot_and_the_name_when_the_entry_has_one", async () => {
    const base = tempDir();
    try {
      fs.writeFileSync(path.join(base, "bot.py"), "");
      fs.writeFileSync(path.join(base, "s.yaml"), "");

      const run = (options: Partial<ConstructorParameters<typeof EvalRun>[0]>) =>
        new EvalRun({
          bot: "turns/bot.py",
          scenario: "",
          botPath: path.join(base, "bot.py"),
          scenarioPath: path.join(base, "s.yaml"),
          ...options,
        });

      const suite = new EvalSuite(
        manifestOf(
          [
            run({ scenario: "scripted/turn" }),
            run({ name: "groq/llama", scenario: "scripted/turn" }),
            run({ name: "groq/llama", scenario: "turn", attempts: 2, attempt: 2 }),
          ],
          1,
        ),
      );
      await new SuiteProcesses().patched(async () => {
        await suite.run(path.join(base, "logs"), {
          resultsPath: path.join(base, "results.jsonl"),
        });
      });
      const lines = fs
        .readFileSync(path.join(base, "results.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line);
      const logs = new Set(
        lines.map((line) => path.basename((pyJsonLoads(line) as any).artifacts.log)),
      );

      expect(logs).toEqual(
        new Set([
          "turns_bot.py__scripted__turn.log",
          "turns_bot.py__groq_llama__scripted__turn.log",
          "turns_bot.py__groq_llama__turn__002.log",
        ]),
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// An inline body reaches the bot as a file; a body file sets the bot's directory.
describe("TestSpawnWithRunnerBody", () => {
  let base: string;
  let bot: string;

  beforeEach(() => {
    base = tempDir();
    fs.mkdirSync(path.join(base, "bodies"));
    fs.writeFileSync(path.join(base, "x.yaml"), "");
    // The "bot" records its argv and working directory, then exits.
    // DIVERGENCE: a JS bot run by the current runtime, where upstream's is a Python script.
    bot = path.join(base, "bot.js");
    fs.writeFileSync(
      bot,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
    );
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  /** What the bot saw when the suite spawned it for `run`. */
  async function spawn(run: EvalRun): Promise<{ argv: string[]; cwd: string }> {
    const suite = new EvalSuite(
      manifestOf([run], 1, { spawn: "{python} {bot} --port {port}", python: process.execPath }),
    );
    const results = path.join(base, "results.jsonl");
    await new SuiteProcesses({ realBots: true, waitForBots: true }).patched(async () => {
      await suite.run(path.join(base, "logs"), { resultsPath: results });
    });
    const log = (pyJsonLoads(fs.readFileSync(results, "utf8")) as any).artifacts.log as string;
    return JSON.parse(fs.readFileSync(log, "utf8"));
  }

  test("test_inline_body_is_written_for_the_bot", async () => {
    const run = new EvalRun({
      bot: "bot.js",
      scenario: "x",
      scenarioPath: path.join(base, "x.yaml"),
      botPath: bot,
      runnerBody: { model: "gpt-4o-mini" },
    });
    const seen = await spawn(run);
    expect(seen.argv.slice(0, 2)).toEqual(["--port", "7900"]);
    expect(seen.argv[2]).toEqual("--runner-body");
    const bodyPath = seen.argv[3]!;
    expect(path.dirname(bodyPath)).toEqual(path.join(base, "logs"));
    expect(JSON.parse(fs.readFileSync(bodyPath, "utf8"))).toEqual({ model: "gpt-4o-mini" });
    // No body file to anchor it, so the bot runs where the suite does.
    expect(seen.cwd).toEqual(process.cwd());
  });

  test("test_body_file_is_the_bots_directory", async () => {
    const body = path.join(base, "bodies", "cat.yaml");
    fs.writeFileSync(body, "image_path: cat.jpg\n");
    const run = new EvalRun({
      bot: "bot.js",
      scenario: "x",
      scenarioPath: path.join(base, "x.yaml"),
      botPath: bot,
      runnerBodyPath: body,
    });
    const seen = await spawn(run);
    expect(seen.argv.slice(2)).toEqual(["--runner-body", body]);
    expect(fs.realpathSync(seen.cwd)).toEqual(path.dirname(body));
  });
});

// A run's bot is terminated as soon as the run ends: its dev runner outlives the session.
describe("TestStopBot", () => {
  let base: string;

  beforeEach(() => {
    base = tempDir();
    fs.writeFileSync(path.join(base, "x.yaml"), "");
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  /** Run a scenario against a bot running `botCode`; return the bot's process. */
  async function runScenario(botCode: string, waitForBots: boolean): Promise<FakeBot | _Process> {
    // DIVERGENCE: a JS bot run by the current runtime, where upstream's is a Python script.
    const botPath = path.join(base, "bot.js");
    fs.writeFileSync(botPath, botCode);
    const run = new EvalRun({
      bot: "bot.js",
      scenario: "x",
      scenarioPath: path.join(base, "x.yaml"),
      botPath,
    });
    const processes = new SuiteProcesses({ realBots: true, waitForBots });
    await processes.patched(async () => {
      await new EvalSuite(manifestOf([run], 1)).run(path.join(base, "logs"));
    });
    return processes.bots[0]!;
  }

  test("test_running_bot_is_terminated_promptly", async () => {
    const started = monotonic();

    const bot = await runScenario("setTimeout(() => {}, 60000);\n", false);

    expect(bot.returncode).not.toBeNull();
    expect(monotonic() - started).toBeLessThan(5);
  });

  test("test_exited_bot_is_left_alone", async () => {
    const bot = await runScenario("0;\n", true);

    expect(bot.returncode).toEqual(0);
  });
});

// ---------------------------------------------------------------------------
// Simulations in a manifest's scenarios: list, and their results.jsonl records.
// ---------------------------------------------------------------------------

const SIMULATION = (name: string, runs: number) => `
name: ${name}
simulator: {service: openai}
scenarios:
  - name: ${name}
    persona: "A caller."
    goal: "Get it done."
    success: "it got done"
    runs: ${runs}
`;

const SCRIPT = (name: string) => `name: ${name}\nscenarios:\n  - name: ${name}\n    turns: []\n`;

describe("TestManifestSimulations", () => {
  let base: string;

  beforeEach(() => {
    base = tempDir();
    fs.mkdirSync(path.join(base, "scenarios"));
    fs.writeFileSync(path.join(base, "scenarios", "book.yaml"), SIMULATION("book", 3));
    fs.writeFileSync(path.join(base, "scenarios", "once.yaml"), SIMULATION("once", 1));
    fs.writeFileSync(path.join(base, "scenarios", "greet.yaml"), SCRIPT("greet"));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  async function manifest(text: string, overrides: Parameters<typeof EvalManifest.load>[1] = {}) {
    const p = path.join(base, "manifest.yaml");
    fs.writeFileSync(p, text);
    return await EvalManifest.load(p, overrides);
  }

  test("test_the_file_says_which_kind_a_scenario_is_and_how_often_it_runs", async () => {
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [greet, book, once]\n");
    const byName = new Map<string, EvalRun[]>();
    for (const run of m.runs) {
      byName.set(run.scenario, [...(byName.get(run.scenario) ?? []), run]);
    }
    expect(byName.get("book/book")!.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(byName.get("once/once")!.map((r) => r.attempt)).toEqual([1]);
    expect(byName.get("greet/greet")!.map((r) => r.attempt)).toEqual([1]);
    const book = byName.get("book/book")![0]!;
    expect(book.kind).toEqual("simulation");
    expect(book.attempts).toEqual(3);
    expect(book.sweep).toBe(false); // its runs are a requirement
    expect(book.scenarioPath).toEqual(path.join(base, "scenarios", "book.yaml"));
    const greet = byName.get("greet/greet")![0]!;
    expect(greet.kind).toEqual("script");
    expect(greet.attempts).toEqual(1);
    expect(greet.sweep).toBe(false);
    // Attempt-major: every scenario's first attempt precedes any second one.
    expect(m.runs.map((r) => r.attempt)).toEqual([1, 1, 1, 2, 3]);
  });

  test("test_a_rubric_entry_has_no_run", async () => {
    fs.writeFileSync(
      path.join(base, "scenarios", "mixed.yaml"),
      `${SCRIPT("mixed")}  - name: production\n    success: it got done\n`,
    );
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [mixed]\n");
    expect(m.runs.map((r) => r.scenario)).toEqual(["mixed/mixed"]);
  });

  test("test_repeat_overrides_a_simulations_runs", async () => {
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [book]\n", { repeat: 2 });
    expect(m.runs.map((r) => r.attempt)).toEqual([1, 2]);
    expect(m.runs[0]!.attempts).toEqual(2);
    // A repeat makes the suite a measurement.
    expect(m.runs.every((r) => r.sweep)).toBe(true);
  });

  // Set on the command line or in the manifest, 1 means one run, not the file's three.
  test("test_a_repeat_of_one_is_an_override_too", async () => {
    let m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [book]\n", { repeat: 1 });
    expect(m.runs.map((r) => r.attempt)).toEqual([1]);
    m = await manifest("repeat: 1\nsuite:\n  - bot: bot.py\n    scenarios: [book]\n");
    expect(m.runs.map((r) => r.attempt)).toEqual([1]);
  });

  test("test_a_folder_in_a_name_stays_under_the_scenarios_dir", async () => {
    fs.mkdirSync(path.join(base, "scenarios", "scripted"));
    fs.writeFileSync(path.join(base, "scenarios", "scripted", "greet.yaml"), SCRIPT("greet"));
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [scripted/greet]\n");
    const run = m.runs[0]!;
    expect(run.scenario).toEqual("greet/greet");
    expect(run.scenarioPath).toEqual(path.join(base, "scenarios", "scripted", "greet.yaml"));
  });

  test("test_the_suite_filters_by_kind", async () => {
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [greet, book]\n");
    const runs = new EvalSuite(m).filter({ kind: EvalKind.SIMULATION });
    expect(new Set(runs.map((r) => r.scenario))).toEqual(new Set(["book/book"]));
    expect(runs.length).toEqual(3);
  });

  // Its kind can't be read, so it runs once as a scenario and reports the error.
  test("test_a_missing_scenario_still_gets_a_run", async () => {
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [nope]\n");
    expect(m.runs.length).toEqual(1);
    expect(m.runs[0]!.scenario).toEqual("nope");
    expect(m.runs[0]!.kind).toEqual("script");
    expect(m.runs[0]!.attempts).toEqual(1);
  });

  test("test_a_scenario_that_is_not_valid_yaml_still_gets_a_run", async () => {
    fs.writeFileSync(path.join(base, "scenarios", "broken.yaml"), "name: broken\nscenarios: [\n");
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [broken]\n");
    expect(m.runs.map((r) => r.scenario)).toEqual(["broken"]);
  });

  // Each scenario runs under its own name and as its own kind.
  test("test_a_file_contributes_a_run_per_scenario", async () => {
    fs.writeFileSync(
      path.join(base, "scenarios", "mixed.yaml"),
      "name: mixed\n" +
        "scenarios:\n" +
        "  - name: hi\n    turns: []\n" +
        "  - name: call\n    persona: p\n    goal: g\n    success: s\n    runs: 2\n",
    );
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [greet, mixed]\n");
    const first = m.runs.filter((r) => r.attempt === 1);
    expect(first.map((r) => r.scenario)).toEqual(["greet/greet", "mixed/hi", "mixed/call"]);
    expect(first.map((r) => r.kind)).toEqual(["script", "script", "simulation"]);
    expect(first.map((r) => r.attempts)).toEqual([1, 1, 2]);
    expect(first.slice(1).every((r) => path.basename(r.scenarioPath) === "mixed.yaml")).toBe(true);
    // A scenario's name is a file stem without the slash.
    expect(first[1]!.stem).toEqual("mixed__hi");
  });

  test("test_the_suite_filters_by_scenario_name_or_either_half", async () => {
    fs.writeFileSync(
      path.join(base, "scenarios", "mixed.yaml"),
      "name: mixed\nscenarios:\n  - name: hi\n    turns: []\n  - name: bye\n    turns: []\n",
    );
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [greet, mixed]\n");
    const names = (runs: EvalRun[]) => runs.map((r) => r.scenario);
    expect(names(new EvalSuite(m).filter({ scenario: "mixed/hi" }))).toEqual(["mixed/hi"]);
    expect(names(new EvalSuite(m).filter({ scenario: "hi" }))).toEqual(["mixed/hi"]);
    expect(names(new EvalSuite(m).filter({ scenario: "mixed" }))).toEqual([
      "mixed/hi",
      "mixed/bye",
    ]);
    expect(names(new EvalSuite(m).filter({ scenario: "greet" }))).toEqual(["greet/greet"]);
  });

  test("test_a_run_loads_its_own_scenario", async () => {
    fs.writeFileSync(
      path.join(base, "scenarios", "mixed.yaml"),
      "name: mixed\nscenarios:\n  - name: hi\n    turns: []\n  - name: bye\n    turns: []\n",
    );
    const m = await manifest("suite:\n  - bot: bot.py\n    scenarios: [mixed]\n");
    // Built from a loaded file, the runs hold their scenarios already.
    expect(m.runs.every((r) => r.loaded !== null)).toBe(true);
    const loadedNames = [];
    for (const r of m.runs) loadedNames.push((await r.load()).name);
    expect(loadedNames).toEqual(["mixed/hi", "mixed/bye"]);
    // A run that only knows its file and name reads the file.
    const p = m.runs[0]!.scenarioPath;
    expect(
      (await new EvalRun({ bot: "b", scenario: "mixed/bye", scenarioPath: p }).load()).name,
    ).toEqual("mixed/bye");
    await expect(
      new EvalRun({ bot: "b", scenario: "mixed/nope", scenarioPath: p }).load(),
    ).rejects.toThrow("no scenario called 'mixed/nope'");
  });

  test("test_an_entry_name_labels_its_runs", async () => {
    const m = await manifest(
      "suite:\n" +
        "  - bot: bot.py\n    name: openai/gpt-4o-mini\n    scenarios: [greet]\n" +
        "  - bot: bot.py\n    name: groq/llama\n    scenarios: [greet]\n" +
        "  - bot: other.py\n    scenarios: [greet]\n",
    );
    expect(m.runs.map((r) => r.label)).toEqual(["openai/gpt-4o-mini", "groq/llama", "other.py"]);
    expect(m.runs.map((r) => r.name)).toEqual(["openai/gpt-4o-mini", "groq/llama", null]);
    expect(m.runs.map((r) => r.bot)).toEqual(["bot.py", "bot.py", "other.py"]);
    // The pattern filter sees the name and the bot path alike.
    expect(new EvalSuite(m).filter({ pattern: "groq" }).map((r) => r.label)).toEqual([
      "groq/llama",
    ]);
    expect(new EvalSuite(m).filter({ pattern: "bot.py" }).length).toEqual(2);
  });

  test("test_two_entries_may_not_run_a_scenario_under_one_label", async () => {
    await expect(
      manifest(
        "suite:\n  - bot: bot.py\n    scenarios: [greet]\n  - bot: bot.py\n    scenarios: [greet]\n",
      ),
    ).rejects.toThrow("'bot.py' runs 'greet/greet' twice");
    // The same bot on different scenarios is fine, as is a named second entry.
    await manifest(
      "suite:\n  - bot: bot.py\n    scenarios: [greet]\n  - bot: bot.py\n    scenarios: [book]\n",
    );
    await manifest(
      "suite:\n  - bot: bot.py\n    scenarios: [greet]\n" +
        "  - bot: bot.py\n    name: again\n    scenarios: [greet]\n",
    );
  });

  test("test_an_entry_name_must_be_a_non_empty_string", async () => {
    for (const bad of ['""', "3", "[a]"]) {
      await expect(
        manifest(`suite:\n  - bot: bot.py\n    name: ${bad}\n    scenarios: [greet]\n`),
      ).rejects.toThrow("'name:'");
    }
  });

  // Deprecated upstream (a flat scenario file without `scenarios:`, since
  // 1.11.0, removed in 2.0.0): not ported.
  test.skip("test_a_flat_file_still_loads_and_warns", () => {});
});

/** Run `runs` with their workers writing back `results`; return the results.jsonl records. */
async function runWithResults(
  base: string,
  runs: EvalRun[],
  results: Record<string, Dict>,
): Promise<any[]> {
  for (const run of runs) {
    expect(run.botPath).not.toBeNull();
    fs.writeFileSync(run.botPath!, "");
    fs.writeFileSync(run.scenarioPath, "");
  }
  await new SuiteProcesses({ results }).patched(async () => {
    await new EvalSuite(manifestOf(runs, 1)).run(base, {
      resultsPath: path.join(base, "results.jsonl"),
    });
  });
  return fs
    .readFileSync(path.join(base, "results.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line)
    .map((line) => pyJsonLoads(line) as any);
}

/** A result as the harness worker writes it back. */
function workerJson(result: EvalScriptResult | EvalSimulationResult): Dict {
  return pyJsonLoads(pyJsonDumps(_resultToDict(result))) as Dict;
}

describe("TestScenarioRecords", () => {
  function result(): EvalScriptResult {
    return new EvalScriptResult({
      scenarioName: "greet",
      passed: true,
      failures: [],
      turns: [
        new EvalScriptTurnResult({
          turnIndex: 0,
          status: "passed",
          expectations: [
            new EvalExpectationResult({
              expectationIndex: 0,
              eventName: "llm_marker",
              passed: true,
              matched: "◐",
            }),
            new EvalExpectationResult({
              expectationIndex: 1,
              eventName: "llm_response",
              passed: true,
              matched: "Hi",
            }),
          ],
          durationMs: 50,
        }),
      ],
      durationMs: 60,
      botMetrics: [{ at: 1.2, data: { ttfb: [{ processor: "STT#0", value: 0.31 }] } }],
    });
  }

  function makeRun(base: string, options: { name?: string } = {}): EvalRun {
    return new EvalRun({
      bot: "voice/x.py",
      scenario: "greet",
      scenarioPath: path.join(base, "greet.yaml"),
      botPath: path.join(base, "x.py"),
      ...options,
    });
  }

  test("test_result_roundtrips_through_the_worker_json", async () => {
    const r = result();
    const base = tempDir();
    try {
      const run = makeRun(base);
      await runWithResults(base, [run], { greet: workerJson(r) });
      expect(run.result).toEqual(r);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("test_results_jsonl_record_keeps_what_each_expectation_matched", async () => {
    const base = tempDir();
    try {
      const run = makeRun(base, { name: "openai/gpt-4o-mini" });
      const [record] = await runWithResults(base, [run], { greet: workerJson(result()) });
      expect(record.passed).toBe(true);
      expect([record.bot, record.name]).toEqual(["voice/x.py", "openai/gpt-4o-mini"]);
      expect(record.turns[0].expectations).toEqual([
        { expectation_index: 0, event_name: "llm_marker", passed: true, matched: "◐" },
        { expectation_index: 1, event_name: "llm_response", passed: true, matched: "Hi" },
      ]);
      expect(record).not.toHaveProperty("events_seen");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("test_results_jsonl_record_keeps_the_bot_metrics_of_a_passed_run", async () => {
    const base = tempDir();
    try {
      const [record] = await runWithResults(base, [makeRun(base)], {
        greet: workerJson(result()),
      });
      expect(record.passed).toBe(true);
      expect(record.bot_metrics).toEqual([
        { at: 1.2, data: { ttfb: [{ processor: "STT#0", value: 0.31 }] } },
      ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

function simulationRun(
  base: string,
  scenario = "book",
  options: { attempts?: number; attempt?: number } = {},
): EvalRun {
  return new EvalRun({
    bot: "flows/x.py",
    scenario,
    scenarioPath: path.join(base, "book.yaml"),
    botPath: path.join(base, "x.py"),
    kind: EvalKind.SIMULATION,
    ...options,
  });
}

describe("TestSimulationRecords", () => {
  test("test_result_roundtrips_through_the_worker_json", async () => {
    const result = new EvalSimulationResult({
      simulationName: "book",
      succeeded: true,
      reason: "booked",
      metrics: [
        new EvalSimulationMetricScore({
          name: "politeness",
          score: 0.5,
          passed: false,
          reason: "turn 2: curt",
          minScore: 1.0,
          criterion: "stays polite",
          verdicts: [
            new EvalSimulationTurnVerdict({ turn: 1, passed: true, reason: "warm" }),
            new EvalSimulationTurnVerdict({
              turn: 2,
              passed: false,
              reason: "curt",
              verdict: "no",
              confidence: 0.9,
              probabilities: { meets: 0.1, fails: 0.9 },
            }),
          ],
        }),
      ],
      messages: [{ role: "user", content: "hi" }],
      conversation: [
        { role: "user", content: "hi" },
        { role: "tool_call", name: "book", arguments: {}, cancelled: false },
      ],
      turns: 2,
      endedBy: "end_call",
      endCall: { success: true, reason: "done" },
      durationMs: 1234,
      confidence: 0.8,
      probabilities: { yes: 0.8, no: 0.2 },
      success: "the bot booked a table",
      botMetrics: [{ at: 0.5, data: { tokens: [{ prompt_tokens: 12 }] } }],
    });
    const base = tempDir();
    try {
      const run = simulationRun(base);
      await runWithResults(base, [run], { book: workerJson(result) });
      expect(run.result).toEqual(result);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("test_a_failed_runs_kind_is_saved_and_read_back", async () => {
    const result = new EvalSimulationResult({
      simulationName: "book",
      succeeded: false,
      reason: "server rejected WebSocket connection: HTTP 403",
      error: "server rejected WebSocket connection: HTTP 403",
      failureKind: "connect_failed",
    });
    const saved = workerJson(result);
    // A saved result without the field reads back without a kind.
    const withoutKind = Object.fromEntries(
      Object.entries(saved).filter(([k]) => k !== "failure_kind"),
    );
    const base = tempDir();
    try {
      const run = simulationRun(base);
      const oldRun = simulationRun(base, "old");
      const records = await runWithResults(base, [run, oldRun], {
        book: saved,
        old: withoutKind,
      });
      expect(run.result).toBeInstanceOf(EvalSimulationResult);
      expect(oldRun.result).toBeInstanceOf(EvalSimulationResult);
      expect((run.result as EvalSimulationResult).failureKind).toEqual("connect_failed");
      expect((oldRun.result as EvalSimulationResult).failureKind).toBeNull();
      const byScenario = new Map(records.map((record) => [record.scenario, record]));
      expect(byScenario.get("book").failure_kind).toEqual("connect_failed");
      expect(byScenario.get("old").failure_kind).toBeNull();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("test_results_jsonl_record_for_a_simulation_run", async () => {
    const result = new EvalSimulationResult({
      simulationName: "book",
      succeeded: false,
      reason: "no table",
      turns: 3,
      endedBy: "bot",
      eventsSeen: [{ type: "llm_started" }],
      botMetrics: [{ at: 0.5, data: { tokens: [{ prompt_tokens: 12 }] } }],
      success: "the bot booked a table",
      metrics: [
        new EvalSimulationMetricScore({
          name: "politeness",
          score: 1.0,
          criterion: "stays polite",
        }),
      ],
    });
    const base = tempDir();
    try {
      const run = simulationRun(base, "book", { attempts: 3, attempt: 2 });
      const [record] = await runWithResults(base, [run], { book: workerJson(result) });
      expect(record.scenario).toEqual("book");
      expect(record.name).toEqual("flows/x.py");
      expect(record.kind).toEqual("simulation");
      expect(record.attempt).toEqual(2);
      expect(record.passed).toBe(false);
      expect(record.succeeded).toBe(false);
      expect(record.ended_by).toEqual("bot");
      expect(record.reason).toEqual("no table");
      expect(record.success).toEqual("the bot booked a table");
      expect(record.metrics[0].criterion).toEqual("stays polite");
      expect(record.bot_metrics).toEqual([{ at: 0.5, data: { tokens: [{ prompt_tokens: 12 }] } }]);
      expect(record.events_seen).toEqual([{ type: "llm_started" }]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("TestSimulationConversationFile", () => {
  test("test_a_finished_simulation_writes_its_conversation_and_the_record_points_to_it", async () => {
    const conversation = [
      { role: "user", content: "A table at six." },
      { role: "tool_call", name: "book", arguments: { time: "6" }, cancelled: false },
      { role: "assistant", content: "Booked." },
    ];
    const result = new EvalSimulationResult({
      simulationName: "book",
      succeeded: true,
      conversation,
    });
    const base = tempDir();
    try {
      const run = simulationRun(base);
      const [record] = await runWithResults(base, [run], { book: workerJson(result) });
      const conversationPath = record.artifacts.conversation as string;
      expect(path.dirname(conversationPath)).toEqual(base);
      expect(JSON.parse(fs.readFileSync(conversationPath, "utf8"))).toEqual(conversation);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
