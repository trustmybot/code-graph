import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PINNED_HONO } from "../../lib/pinned-repo.ts";
import { REPO_ROOT } from "../../lib/paths.ts";
import { platformFiles } from "../../../scripts/build-package.ts";
import { cliBinaryPath, HANDED_OVER_ENV } from "../../../scripts/build-native.ts";
import { jobsFor, needsOf } from "../../../scripts/test-changed.ts";
import { MAY_LACK_SUCCESS, RELEASE_CHECKS } from "../../../scripts/release-rules.ts";
import { archiveName, INSTALL_POWERSHELL_SCRIPT, INSTALL_SCRIPT } from "../../../scripts/release-assets.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

type Step = { id?: string; if?: string; uses?: string; run?: string; "working-directory"?: string; with?: Record<string, unknown>; env?: Record<string, string> };
/** A job runs its own steps, or calls a reusable workflow with `uses` and `with`. */
type Job = {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps: Step[];
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, unknown>;
};
type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string>; jobs: Record<string, Job> };

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");
const text = (name: string): string => readFileSync(path.join(WORKFLOWS, name), "utf8");
/** A workflow, each job given an empty step list when it calls a reusable workflow instead. */
function parse(name: string): Workflow {
  const workflow = Bun.YAML.parse(text(name)) as Workflow;
  for (const job of Object.values(workflow.jobs)) job.steps ??= [];
  return workflow;
}
const runs = (job: Job): string[] => job.steps.map((step) => step.run ?? "").filter((run) => run !== "");

/**
 * What the repo's Actions policy allows, the Human's setting: GitHub-owned actions/* and
 * oven-sh/setup-bun, and the repo's own reusable workflows and composite actions, which a `./` path names.
 */
const ALLOWED_ACTION = /^((actions\/[\w.-]+|oven-sh\/setup-bun)@|\.\/\.github\/workflows\/[\w.-]+\.yml$|\.\/\.github\/actions\/[\w.-]+$)/;

/** The composite action that installs every language tool `bun test` runs. */
const TEST_TOOLS = "./.github/actions/test-tools";

/** The composite action that installs the pinned Rust and restores the dependencies' builds. */
const CARGO_CACHE = "./.github/actions/cargo-cache";

/** The reusable workflow that builds the six platform packages. */
const BUILD_PACKAGES = "./.github/workflows/build-packages.yml";

/** The reusable workflow that tests the Rust core on the machine its caller names. */
const NATIVE_TESTS = "./.github/workflows/native-tests.yml";

/** Every `uses` of a workflow: each step's action and each job's reusable workflow. */
const usesOf = (workflow: Workflow): string[] =>
  Object.values(workflow.jobs).flatMap((job) => [...(job.uses ? [job.uses] : []), ...job.steps.flatMap((step) => (step.uses ? [step.uses] : []))]);

/** The command that installs rust/rust-toolchain.toml's pin with the runner's own rustup. */
const INSTALL_RUST = "rustup show active-toolchain || rustup toolchain install";

/** The command, before a checkout, that keeps git on Windows from writing CRLF line ends. */
const KEEP_LINE_ENDS = "git config --global core.autocrlf false";

/** The index of the job's step that installs the pinned Rust toolchain from rust/, -1 when it has none. */
const rustInstall = (job: Job): number => job.steps.findIndex((step) => step.run === INSTALL_RUST && step["working-directory"] === "rust");

/** The index of the job's first step that runs `command`. */
const stepRunning = (job: Job, command: string): number => job.steps.findIndex((step) => step.run === command);

/** The pinned Bun version of every setup-bun step in a workflow. */
function bunVersions(workflow: Workflow): unknown[] {
  return Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@")).map((step) => step.with?.["bun-version"]),
  );
}

describe("ci.yml", () => {
  const ci = parse("ci.yml");

  test("runs on pull requests and on pushes to dev and main", () => {
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push"]);
    expect(ci.on.push).toEqual({ branches: ["dev", "main"] });
  });

  type CiJob = Job & { "runs-on"?: string; name?: string; outputs?: Record<string, string>; strategy?: { matrix: Record<string, unknown>; "fail-fast"?: boolean } };
  const jobs = ci.jobs as Record<string, CiJob>;
  /** The index of the first step of a job that uses `action`. */
  const using = (job: CiJob, action: string): number => job.steps.findIndex((step) => step.uses?.startsWith(action));
  const inOrder = (order: number[]): void => {
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  };

  test("the job named test, the check the rulesets require, always runs, waits for every other job, and no other takes its name", () => {
    const { test: gate, ...others } = jobs;
    expect(gate!.if).toBe("always()");
    expect(gate!.name).toBeUndefined();
    expect([gate!.needs].flat().sort()).toEqual(Object.keys(others).sort());
    for (const job of Object.values(others)) expect(job.name ?? "").not.toMatch(/^test$/);
    for (const job of Object.values(jobs)) expect(job["runs-on"]).toBe("ubuntu-latest");
  });

  describe("the test job passes only when each job that had something to run succeeded", () => {
    const step = jobs.test!.steps[0]!;
    type Run = { event: string; results: Record<string, string>; picked: Record<string, string> };
    /** Whether the job passes, its own shell step run with the values GitHub would give it. */
    const passes = ({ event, results, picked }: Run): boolean => {
      const values = { "github.event_name": event, ...Object.fromEntries(Object.entries(results).map(([job, result]) => [`needs.${job}.result`, result])), ...Object.fromEntries(["core", "cargo", "tests"].map((name) => [`needs.pick.outputs.${name}`, picked[name] ?? ""])) };
      const env = Object.fromEntries(Object.entries(step.env!).map(([name, value]) => [name, fill(value, values)]));
      const ran = spawnSync("bash", ["-e", "-c", step.run!], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
      expect([0, 1]).toContain(ran.status!);
      return ran.status === 0;
    };
    const ALL: Run = { event: "pull_request", results: { static: "success", pick: "success", core: "success", crates: "success", shard: "success" }, picked: { core: "true", cargo: "true", tests: "true" } };
    const but = (run: Run, results: Record<string, string>, picked: Record<string, string> = {}): Run => ({ ...run, results: { ...run.results, ...results }, picked: { ...run.picked, ...picked } });
    const PUSH: Run = { event: "push", results: { static: "success", pick: "skipped", core: "skipped", crates: "skipped", shard: "skipped" }, picked: {} };

    test("all succeeded", () => {
      expect(passes(ALL)).toBe(true);
    });

    test("a job was skipped because nothing was picked for it", () => {
      expect(passes(but(ALL, { crates: "skipped" }, { cargo: "false" }))).toBe(true);
      expect(passes(but(ALL, { core: "skipped" }, { core: "false" }))).toBe(true);
      expect(passes(but(ALL, { core: "skipped", crates: "skipped", shard: "skipped" }, { core: "false", cargo: "false", tests: "false" }))).toBe(true);
      expect(passes(PUSH)).toBe(true);
    });

    for (const job of Object.keys(ALL.results)) {
      test(`${job} failed, was cancelled, or was skipped although it had something to run`, () => {
        for (const result of ["failure", "cancelled", "skipped"]) expect({ result, passes: passes(but(ALL, { [job]: result })) }).toEqual({ result, passes: false });
      });
    }

    test("the pick failed, so nothing says what the skipped jobs had to run; or it passed without saying", () => {
      const skipped = { core: "skipped", crates: "skipped", shard: "skipped" };
      const unsaid = { core: "", cargo: "", tests: "" };
      expect(passes(but(ALL, { pick: "failure", ...skipped }, unsaid))).toBe(false);
      expect(passes(but(ALL, skipped, unsaid))).toBe(false);
    });

    test("static checks failed on a push, or a job ran that should not have", () => {
      expect(passes(but(PUSH, { static: "failure" }))).toBe(false);
      expect(passes(but(PUSH, { shard: "failure" }))).toBe(false);
    });
  });

  test("a newer push to a pull request cancels its older run, and a push to dev or main cancels none, waiting ones included", () => {
    const { group, "cancel-in-progress": cancel } = (ci as Workflow & { concurrency: Record<string, string> }).concurrency;
    const run = (event: string, id: number, number: number | null) => {
      const values = { "github.event_name": event, "github.run_id": id, "github.event.pull_request.number": number };
      return { group: fill(group!, values), cancels: fill(cancel!, values) };
    };
    expect(run("pull_request", 1, 41)).toEqual({ group: "ci-41", cancels: "true" });
    expect(run("pull_request", 2, 41)).toEqual(run("pull_request", 1, 41));
    expect(run("pull_request", 3, 42).group).not.toBe("ci-41");
    // GitHub drops a waiting run of the same group even when none is cancelled, so each push has its own group.
    expect(run("push", 1000, null)).toEqual({ group: "ci-1000", cancels: "false" });
    expect(run("push", 1001, null).group).toBe("ci-1001");
  });

  test("uses only GitHub-owned actions, oven-sh/setup-bun and the repo's own reusable workflow, the ones the repo's Actions policy allows", () => {
    const actions = usesOf(ci);
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action).toMatch(ALLOWED_ACTION);
  });

  test("rust/rust-toolchain.toml pins Rust 1.100.1 with clippy and rustfmt", () => {
    const pin = Bun.TOML.parse(readFileSync(path.join(REPO_ROOT, "rust", "rust-toolchain.toml"), "utf8")) as {
      toolchain: { channel: string; components: string[] };
    };
    expect(pin.toolchain.channel).toBe("1.100.1");
    expect(pin.toolchain.components).toEqual(expect.arrayContaining(["clippy", "rustfmt"]));
  });

  test("the pick hands every output of the script to the jobs after it", () => {
    const pick = jobs.pick!;
    expect(pick.if).toBe("github.event_name == 'pull_request'");
    expect(pick.steps[stepRunning(pick, 'bun run test:changed "$BASE" --list')]!.id).toBe("pick");
    const nothing = { crates: new Set<string>(), tests: new Map(), untested: [] };
    const written = Object.keys({ ...needsOf(nothing, REPO_ROOT), ...jobsFor(nothing) });
    expect(pick.outputs).toEqual(Object.fromEntries(written.map((name) => [name, `\${{ steps.pick.outputs.${name} }}`])));
  });

  test("each job that reads the change has the base branch, or the merge base is not found", () => {
    const reading = Object.values(jobs).filter((job) => runs(job).some((run) => run.startsWith("bun run test:changed")));
    expect(reading).toHaveLength(3);
    for (const job of reading) {
      expect(job.steps[using(job, "actions/checkout@")]!.with).toEqual({ "fetch-depth": 0 });
      expect(job.steps.find((step) => step.run?.startsWith("bun run test:changed"))!.env!.BASE).toBe("origin/${{ github.base_ref }}");
    }
  });

  test("the crates and the shards get each tool the picked tests can need, and no other", () => {
    const inputs = Object.keys((Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, TEST_TOOLS, "action.yml"), "utf8")) as { inputs: Record<string, unknown> }).inputs);
    for (const job of [jobs.crates!, jobs.shard!]) expect(job.steps[using(job, TEST_TOOLS)]!.with!).toEqual(Object.fromEntries(inputs.map((tool) => [tool, `\${{ needs.pick.outputs.${tool} }}`])));
    expect(Object.keys(needsOf({ crates: new Set(), tests: new Map(), untested: [] }, REPO_ROOT)).sort()).toEqual([...inputs, "hono"].sort());
  });

  test("the shards are the pick's, each told its own name, and one that fails stops no other", () => {
    const shard = jobs.shard!;
    expect(shard.strategy).toEqual({ "fail-fast": false, matrix: { shard: "${{ fromJSON(needs.pick.outputs.shards) }}" } });
    const run = shard.steps[stepRunning(shard, 'bun run test:changed "$BASE" --shard "$SHARD"')]!;
    expect(run.env).toEqual({ BASE: "origin/${{ github.base_ref }}", SHARD: "${{ matrix.shard }}", [HANDED_OVER_ENV]: "1", CODE_GRAPH_PINNED_HONO: "${{ runner.temp }}/pinned/hono", CODE_GRAPH_REQUIRE_JDK: "1" });
  });

  test("one job builds the Rust core and hands it over, and a shard makes it runnable and fresh before its tests, which may build nothing", () => {
    expect(Object.keys(jobs).filter((id) => runs(jobs[id]!).some((run) => /build:(native|cli|package)|cargo build/.test(run)))).toEqual(["core"]);
    const upload = jobs.core!.steps[using(jobs.core!, "actions/upload-artifact@")]!;
    expect(upload.with).toMatchObject({ name: "rust-core", path: "src/native/*.node\nrust/target/release/code-graph\n", "if-no-files-found": "error" });
    // Where the build puts them, and the tests look for them.
    expect(path.relative(REPO_ROOT, cliBinaryPath(undefined, "linux"))).toBe("rust/target/release/code-graph");
    expect(new Bun.Glob("src/native/*.node").match(path.relative(REPO_ROOT, nativeAddonPath("linux", "x64")))).toBe(true);
    const shard = jobs.shard!;
    const fresh = shard.steps.findIndex((step) => step.run === "chmod +x rust/target/release/code-graph\ntouch src/native/*.node rust/target/release/code-graph\n");
    const download = using(shard, "actions/download-artifact@");
    expect(shard.steps[download]!.with).toEqual({ name: "rust-core" });
    inOrder([using(shard, "actions/checkout@"), using(shard, TEST_TOOLS), download, fresh, stepRunning(shard, 'bun run test:changed "$BASE" --shard "$SHARD"')]);
    for (const index of [download, fresh]) expect(shard.steps[index]!.if).toBe("needs.pick.outputs.core == 'true'");
  });

  test("the shards run after the core, and without it only when no picked test needs it", () => {
    const starts = (core: string, picked: string, tests = "true") => evaluate(jobs.shard!.if!, { "needs.pick.outputs.tests": tests, "needs.core.result": core, "needs.pick.outputs.core": picked });
    expect([jobs.shard!.needs].flat()).toEqual(["pick", "core"]);
    expect(starts("success", "true")).toBe(true);
    expect(starts("skipped", "false")).toBe(true);
    for (const result of ["failure", "cancelled", "skipped"]) expect(starts(result, "true")).toBe(false);
    expect(starts("success", "true", "false")).toBe(false);
  });

  test("only the core job of a pull request builds with the quick profile: the packages that ship keep the repo's own", () => {
    const profiled = readdirSync(WORKFLOWS).filter((name) => text(name).includes("CARGO_PROFILE_"));
    expect(profiled).toEqual(["ci.yml"]);
    expect(Object.keys(jobs).filter((id) => Object.keys(jobs[id]!.env ?? {}).some((name) => name.startsWith("CARGO_PROFILE_")))).toEqual(["core"]);
  });

  test("the cache holds the dependencies' builds alone, by image, profile, pinned toolchain and Cargo.lock", () => {
    const action = Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, CARGO_CACHE, "action.yml"), "utf8")) as CompositeAction;
    const cache = action.runs.steps.find((step) => step.uses?.startsWith("actions/cache@"))!;
    const { key, "restore-keys": fallback } = cache.with as Record<string, string>;
    for (const part of ["steps.runner.outputs.image", "inputs.profile", "'rust/rust-toolchain.toml'", "'rust/Cargo.toml'", "'rust/Cargo.lock'"]) {
      expect(key).toContain(part);
      expect(fallback).toContain(part);
    }
    // Every other cache of the workflow is hono's.
    const caching = Object.entries(jobs).filter(([, job]) => using(job, CARGO_CACHE) >= 0);
    expect(caching.map(([id]) => id)).toEqual(["core", "crates"]);
    expect(new Set(caching.map(([, job]) => job.steps[using(job, CARGO_CACHE)]!.with!.profile)).size).toBe(2);
    for (const [id, job] of caching) {
      // The cache is saved when the job ends, so what its last step removes is not in it.
      const last = job.steps.at(-1)!;
      expect(last.run).toMatch(id === "core" ? /^cargo clean --release \$\(/ : /^cargo clean \$\(/);
      expect(last.run).toContain("select(.source == null)");
      expect(last["working-directory"]).toBe("rust");
      expect(last.if).toBeUndefined();
    }
  });

  test("caches hono at the commit the tests pin", () => {
    expect(text("ci.yml")).toContain(`key: pinned-hono-${PINNED_HONO.commit}`);
    expect(text("release.yml")).toContain(`key: pinned-hono-${PINNED_HONO.commit}`);
  });
});

describe("native-tests.yml", () => {
  const workflow = parse("native-tests.yml");

  test("runs one job on the machine its caller names", () => {
    expect(workflow.on).toMatchObject({ workflow_call: { inputs: { os: { type: "string", required: true } } } });
    expect(Object.keys(workflow.jobs)).toEqual(["native"]);
    expect((workflow.jobs.native as Job & { "runs-on"?: string })["runs-on"]).toBe("${{ inputs.os }}");
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  test("installs the pinned toolchain, then checks, builds and tests the Rust addon", () => {
    const native = workflow.jobs.native!;
    const order = [rustInstall(native), ...["bun run test:rust", "bun run build:native", "bun test tests/unit/native"].map((command) => stepRunning(native, command))];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

/** The commands of windows-tests.yml that test, after the one that builds what they run. */
const WINDOWS_TESTS = ["bun scripts/build-package.ts win32-x64-msvc", "bun test tests/unit/native/language-tools.test.ts", "cargo test --locked --no-fail-fast -p code-graph-tools"];

describe("windows-tests.yml", () => {
  const workflow = parse("windows-tests.yml");
  type TimedStep = Step & { "timeout-minutes"?: number };
  const job = workflow.jobs.windows as Omit<Job, "steps"> & { "runs-on": string; "timeout-minutes": number; steps: TimedStep[] };

  test("runs one job on Windows, and only when another workflow calls it: release.yml alone does", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(Object.keys(workflow.jobs)).toEqual(["windows"]);
    expect(job["runs-on"]).toBe("windows-latest");
    expect(workflow.permissions).toEqual({ contents: "read" });
    const callers = readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml") && usesOf(parse(name)).includes("./.github/workflows/windows-tests.yml"));
    expect(callers).toEqual(["release.yml"]);
  });

  test("a step that fails stops no later one, and still fails the job; no step can use up the job's time", () => {
    const checkout = job.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
    for (const step of job.steps.slice(checkout + 1)) expect(step.if).toBe("!cancelled()");
    expect(text("windows-tests.yml")).not.toContain("continue-on-error");
    const limits = WINDOWS_TESTS.map((command) => job.steps[stepRunning(job, command)]!["timeout-minutes"]!);
    expect(limits.reduce((sum, minutes) => sum + minutes, 0)).toBeLessThanOrEqual(job["timeout-minutes"]);
  });

  test("keeps line ends before the checkout, prints the tools' versions, then builds and tests", () => {
    const order = [stepContaining(job, "core.autocrlf false"), job.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")), rustInstall(job), stepContaining(job, '"clangd --version"'), ...WINDOWS_TESTS.map((command) => stepRunning(job, command))];
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("installs each tool at native-tests.yml's version", () => {
    const native = parse("native-tests.yml").jobs.native!;
    for (const action of ["java", "go", "python"]) {
      const setup = (steps: Step[]) => steps.find((step) => step.uses?.startsWith(`actions/setup-${action}@`));
      expect(setup(job.steps)).toMatchObject({ uses: setup(native.steps)!.uses!, with: setup(native.steps)!.with! });
    }
    const pyrefly = runs(native).find((run) => run.includes("pyrefly=="))!;
    expect(stepRunning(job, pyrefly)).toBeGreaterThanOrEqual(0);
  });

  test("unpacks the pinned clangd with Windows' own tar: the runner's Git Bash has no unzip, and its tar reads no zip file", () => {
    const install = job.steps[stepContaining(job, "clangd.zip")]!.run!.split("\n");
    expect(install).toContain('"$SYSTEMROOT/System32/tar.exe" -xf clangd.zip');
    for (const step of job.steps) expect(step.run ?? "").not.toMatch(/^\s*(unzip|tar)\b/m);
  });
});

describe("every workflow", () => {
  const names = readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml"));

  test("the six workflows are there", () => {
    expect(names.sort()).toEqual(["build-packages.yml", "ci.yml", "dev-release.yml", "native-tests.yml", "release.yml", "windows-tests.yml"]);
  });

  test("only build-packages.yml builds a platform package: the six-target matrix lives in one file", () => {
    const building = names.filter((name) => text(name).includes("scripts/build-package.ts \"$TARGET\"") || text(name).includes("matrix.target"));
    expect(building).toEqual(["build-packages.yml"]);
  });

  for (const name of names) {
    test(`${name} pins tmb's Bun version`, () => {
      const versions = bunVersions(parse(name));
      expect(versions.length).toBeGreaterThan(0);
      expect(new Set(versions)).toEqual(new Set(["1.4"]));
    });

    test(`${name} uses only actions/*, oven-sh/setup-bun and the repo's own reusable workflows, the ones the repo's Actions policy allows`, () => {
      const actions = usesOf(parse(name));
      expect(actions.length).toBeGreaterThan(0);
      for (const action of actions) expect(action).toMatch(ALLOWED_ACTION);
      expect(text(name)).not.toMatch(/uses:\s*(?!actions\/|oven-sh\/setup-bun@|\.\/\.github\/(workflows|actions)\/)\S/);
      // A local reusable workflow or composite action is one of this repo's own files.
      for (const local of actions.filter((action) => action.startsWith("./.github/workflows/"))) expect(names).toContain(path.basename(local));
      for (const local of actions.filter((action) => action.startsWith("./.github/actions/"))) expect(existsSync(path.join(REPO_ROOT, local, "action.yml"))).toBe(true);
    });

    test(`${name} publishes nothing to npm: no npm publish, no npm token or registry, no npm upgrade and no id-token`, () => {
      const raw = text(name);
      expect(raw).not.toContain("npm publish");
      expect(raw).not.toContain("id-token");
      expect(raw).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|registry-url|registry\.npmjs\.org|npm install -g npm/);
    });
  }
});

type CompositeAction = { runs: { using: string; steps: (Step & { shell?: string })[] } };

describe("the test tools action", () => {
  const action = Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, TEST_TOOLS, "action.yml"), "utf8")) as CompositeAction;
  const steps = action.runs.steps;
  const job: Job = { steps };
  const setup = (name: string): Step | undefined => steps.find((step) => step.uses?.startsWith(`actions/${name}@`));

  test("is a composite action using only actions/* and shell installs, each shell step naming its shell", () => {
    expect(action.runs.using).toBe("composite");
    for (const step of steps) {
      if (step.uses) expect(step.uses).toMatch(/^actions\/[\w.-]+@/);
      else expect(step.shell).toBe("bash");
    }
  });

  test("the cargo cache action uses only actions/* and shell steps, and installs the pinned toolchain first", () => {
    const { using, steps } = (Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, CARGO_CACHE, "action.yml"), "utf8")) as CompositeAction).runs;
    expect(using).toBe("composite");
    for (const step of steps) expect(step.uses ?? step.shell).toMatch(/^(actions\/[\w.-]+@.*|bash)$/);
    expect(rustInstall({ steps })).toBe(0);
  });

  test("sets up corretto 27, Go 1.27 and Python 3.13 with Pyrefly 1.5.3, the versions the frozen answers were made with", () => {
    expect(setup("setup-java")?.with).toEqual({ distribution: "corretto", "java-version": "27" });
    expect(setup("setup-go")?.with).toMatchObject({ "go-version": "1.27" });
    expect(setup("setup-python")?.with).toEqual({ "python-version": "3.13" });
    expect(stepRunning(job, "python -m pip install pyrefly==1.5.3")).toBeGreaterThan(steps.indexOf(setup("setup-python")!));
  });

  test("installs every tool unless the caller turns it off, as release.yml never does", () => {
    const { inputs } = action as unknown as { inputs: Record<string, { default: string }> };
    expect(Object.values(inputs).map((input) => input.default)).toEqual(["true", "true", "true", "true", "true"]);
    const conditions = steps.map((step) => (step as { if?: string }).if);
    expect(new Set(conditions)).toEqual(new Set([undefined, ...Object.keys(inputs).map((tool) => `inputs.${tool} == 'true'`)]));
    expect(conditions[rustInstall(job)]).toBeUndefined();
    const used = Object.values(parse("release.yml").jobs).flatMap((job) => job.steps.filter((step) => step.uses === TEST_TOOLS));
    expect(used.map((step) => step.with)).toEqual([undefined]);
  });

  test("installs clangd through apt", () => {
    expect(stepRunning(job, "sudo apt-get update && sudo apt-get install -y clangd")).toBeGreaterThanOrEqual(0);
  });

  test("installs the pinned Rust toolchain, then adds its rust-analyzer, makes it the default and fetches the SQL parser's crates", () => {
    const install = rustInstall(job);
    const analyzer = stepContaining(job, "rustup component add rust-analyzer");
    expect(install).toBeGreaterThanOrEqual(0);
    expect(analyzer).toBeGreaterThan(install);
    const script = steps[analyzer]!.run!;
    expect(steps[analyzer]!["working-directory"]).toBe("rust");
    expect(script).toContain('rustup default "$toolchain"');
    expect(script).toContain("cargo fetch --locked --manifest-path ../src/languages/sql/parser/Cargo.toml");
  });
});

describe("every test job", () => {
  /** Each workflow's job that runs `bun test`, the whole suite. */
  const testJobs = readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .flatMap((name) => Object.entries(parse(name).jobs).filter(([, job]) => runs(job).includes("bun test")).map(([id, job]) => ({ name, id, job })));

  test("release.yml's test job is the one that runs the whole suite", () => {
    expect(testJobs.map(({ name, id }) => `${name}:${id}`)).toEqual(["release.yml:test"]);
  });

  for (const { name, id, job } of testJobs) {
    test(`${name}'s ${id} job sets up its tools from the shared action alone, before bun test`, () => {
      const tools = job.steps.findIndex((step) => step.uses === TEST_TOOLS);
      expect(tools).toBeGreaterThan(job.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")));
      expect(tools).toBeLessThan(stepRunning(job, "bun test"));
      // No language tool set up beside the action, where it could drift from the other test job.
      expect(job.steps.filter((step) => /^actions\/setup-(java|go|python)@/.test(step.uses ?? ""))).toEqual([]);
      expect(runs(job).filter((run) => /rustup|apt-get|pip install/.test(run))).toEqual([]);
    });
  }
});

type MatrixEntry = { target: string; os: string; container: string; binary: string; smoke: string };
type BuildJob = Job & { "runs-on": string; container?: string; strategy: { matrix: { include: MatrixEntry[] } } };

/** The runner each target builds on: its own os and cpu, but for darwin-arm64, built on the Intel Mac and not run. */
const RUNNERS: Record<string, string> = {
  "darwin-arm64": "macos-15-intel",
  "darwin-x64": "macos-15-intel",
  "linux-x64-gnu": "ubuntu-latest",
  "linux-arm64-gnu": "ubuntu-24.04-arm",
  "linux-x64-musl": "ubuntu-latest",
  "win32-x64-msvc": "windows-latest",
};

/** The step index of the first step whose run command contains `part`, -1 when none does. */
const stepContaining = (job: Job, part: string): number => job.steps.findIndex((step) => (step.run ?? "").includes(part));

describe("build-packages.yml", () => {
  const workflow = parse("build-packages.yml");
  const build = workflow.jobs.build as BuildJob;

  test("is a reusable workflow whose caller chooses whether every package is smoke-tested, by default not, and how long they are kept, by default a day", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(workflow.on.workflow_call).toMatchObject({ inputs: { "smoke-all": { type: "boolean", default: false }, "retention-days": { type: "number", default: 1 } } });
    expect(Object.keys(workflow.jobs)).toEqual(["build"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  test("builds each of the six platform packages in npm/ on its runner", () => {
    const targets = build.strategy.matrix.include.map((entry) => entry.target);
    expect(targets.sort()).toEqual(PLATFORM_TARGETS.map((t) => t.target).sort());
    expect(targets.sort()).toEqual(readdirSync(path.join(REPO_ROOT, "npm")).sort());
    for (const entry of build.strategy.matrix.include) expect({ target: entry.target, os: entry.os }).toEqual({ target: entry.target, os: RUNNERS[entry.target]! });
    expect(build["runs-on"]).toBe("${{ matrix.os }}");
  });

  test("musl builds in an Alpine container, every other target on the runner itself", () => {
    expect(build.container).toBe("${{ matrix.container }}");
    for (const entry of build.strategy.matrix.include) expect({ target: entry.target, alpine: entry.container.startsWith("alpine:") }).toEqual({ target: entry.target, alpine: entry.target === "linux-x64-musl" });
  });

  test("each target installs the pinned Rust, builds its package with the repo's script, runs and smoke-tests it when its turn comes, and then uploads it", () => {
    const order = [
      rustInstall(build),
      stepRunning(build, "bun install --frozen-lockfile"),
      stepRunning(build, 'bun scripts/build-package.ts "$TARGET"'),
      stepRunning(build, "rustup target add aarch64-apple-darwin"),
      stepRunning(build, "bun scripts/build-package.ts darwin-arm64 --cross-macos"),
      stepRunning(build, "./npm/$TARGET/$BINARY --help"),
      stepRunning(build, 'bun scripts/smoke-package.ts "$TARGET"'),
      build.steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact@")),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const index of [order[2]!, order[6]!]) expect(build.steps[index]!.env).toEqual({ TARGET: "${{ matrix.target }}" });
    // The target is added to the toolchain rust/rust-toolchain.toml pins, not to the runner's default.
    expect(build.steps[order[3]!]!["working-directory"]).toBe("rust");
    expect(build.if).toBeUndefined();
    for (const entry of build.strategy.matrix.include) {
      const target = PLATFORM_TARGETS.find((t) => t.target === entry.target)!;
      expect(entry.binary).toBe(platformFiles(target).binary);
    }
  });

  test("the Windows package is built from files with the commit's own line ends: git is told so before the checkout", () => {
    const lineEnds = stepRunning(build, KEEP_LINE_ENDS);
    expect(lineEnds).toBeGreaterThanOrEqual(0);
    expect(lineEnds).toBeLessThan(build.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")));
    expect(build.steps[lineEnds]!.if).toBe("matrix.target == 'win32-x64-msvc'");
  });

  test("uploads every package", () => {
    const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")) as Step & { if?: string };
    expect(upload.if).toBeUndefined();
    expect(upload.with).toMatchObject({ name: "${{ matrix.target }}", path: "npm/${{ matrix.target }}", "if-no-files-found": "error", "retention-days": "${{ inputs.retention-days }}" });
  });
});

type Values = Record<string, unknown>;
type RawJob = Job & { "runs-on"?: string; container?: string; strategy?: { matrix?: Record<string, unknown[] | string> } };
/** One job as an event starts it: on one machine, with the commands whose conditions hold. */
type StartedJob = { workflow: string; job: string; machine: string; container: string; target?: string; commands: string[] };

/** A condition's or a placeholder's value; throws on a name the test gives no value, so no condition is passed over. */
function evaluate(expression: string, values: Values, cancelled = false): unknown {
  const literal = expression.replace(/\b(?:matrix|inputs|github|runner|needs|steps)(?:\.[\w-]+)+/g, (name) => {
    if (!(name in values)) throw new Error(`no value for ${name} in \`${expression}\``);
    return JSON.stringify(values[name]);
  });
  return new Function("always", "cancelled", "fromJSON", `return (${literal});`)(() => true, () => cancelled, JSON.parse);
}

type Ending = "success" | "failure" | "cancelled" | "skipped";
type ReleaseRun = { event: "push" | "workflow_dispatch"; outputs?: Record<string, string>; endings?: Record<string, Ending>; cancelled?: boolean };

/**
 * How each top-level job of release.yml ends, by GitHub's rules: a condition that calls no status
 * function also needs every job before it, at any depth, to have succeeded. A job that starts ends as
 * `endings` says, in success when it says nothing.
 */
function releaseRun({ event, outputs = {}, endings = {}, cancelled = false }: ReleaseRun): Record<string, Ending> {
  const { jobs } = parse("release.yml");
  const results: Record<string, Ending> = {};
  const before = (id: string): string[] => [jobs[id]!.needs ?? []].flat().flatMap((need) => [need, ...before(need)]);
  const finish = (id: string): void => {
    if (id in results) return;
    const needs = [jobs[id]!.needs ?? []].flat();
    needs.forEach(finish);
    const condition = jobs[id]!.if ?? "true";
    const values: Values = { "github.event_name": event };
    for (const need of needs) {
      values[`needs.${need}.result`] = results[need];
      for (const name of Object.keys((jobs[need] as Job & { outputs?: Record<string, string> }).outputs ?? {})) values[`needs.${need}.outputs.${name}`] = outputs[name] ?? "";
    }
    const held = /\b(always|cancelled|failure)\(\)/.test(condition) || (!cancelled && before(id).every((need) => results[need] === "success"));
    results[id] = held && evaluate(condition, values, cancelled) ? (endings[id] ?? "success") : "skipped";
  };
  Object.keys(jobs).forEach(finish);
  return results;
}
const startedIn = (run: ReleaseRun): string[] => Object.entries(releaseRun(run)).filter(([, ending]) => ending !== "skipped").map(([id]) => id);
const fill = (text: string, values: Values): string => text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expression: string) => String(evaluate(expression, values)));
const named = (scope: string, entries: Values): Values => Object.fromEntries(Object.entries(entries).map(([key, value]) => [`${scope}.${key}`, value]));

/** A job's matrix as one set of values per job it makes: its `include` list, or every combination of its lists. */
function combinations(matrix: Record<string, unknown[]> | undefined): Values[] {
  if (matrix === undefined) return [{}];
  if (matrix.include) return matrix.include as Values[];
  return Object.entries(matrix).reduce<Values[]>((all, [key, list]) => all.flatMap((entry) => list.map((value) => ({ ...entry, [key]: value }))), [{}]);
}

/** Every job of a workflow that starts with these values, the jobs of the workflows it calls included, each under the calling job's name. */
function startedJobs(workflow: string, values: Values, caller?: string): StartedJob[] {
  return Object.entries(parse(workflow).jobs as Record<string, RawJob>).flatMap(([id, job]) => {
    if (job.if !== undefined && !evaluate(job.if, values)) return [];
    const name = caller ?? id;
    if (job.uses) {
      const called = path.basename(job.uses);
      const inputs = (parse(called).on.workflow_call as { inputs?: Record<string, { default?: unknown }> } | null)?.inputs ?? {};
      const given = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, job.with?.[key] ?? input.default]));
      return startedJobs(called, { ...values, ...named("inputs", given) }, name).map((started) => ({ ...started, workflow }));
    }
    const lists = job.strategy?.matrix && Object.fromEntries(Object.entries(job.strategy.matrix).map(([key, list]) => [key, typeof list === "string" ? (evaluate(/^\$\{\{(.+)\}\}$/.exec(list)![1]!, values) as unknown[]) : list]));
    return combinations(lists).map((entry) => {
      const local: Values = { ...values, ...named("matrix", entry) };
      const machine = fill(job["runs-on"]!, local);
      local["runner.os"] = machine.startsWith("macos") ? "macOS" : machine.startsWith("windows") ? "Windows" : "Linux";
      const steps = job.steps.filter((step) => step.run !== undefined && ((step as { if?: string }).if === undefined || evaluate((step as { if?: string }).if!, local)));
      return { workflow, job: name, machine, container: fill(job.container ?? "", local), target: entry.target as string | undefined, commands: steps.map((step) => step.run!) };
    });
  });
}

/** Whether a push of the branch or tag `name` starts a workflow. */
function startsOnPush(workflow: Workflow, kind: "branches" | "tags", name: string): boolean {
  if (!("push" in workflow.on)) return false;
  const filter = (workflow.on.push ?? {}) as { branches?: string[]; tags?: string[] };
  if (!filter.branches && !filter.tags) return true;
  // GitHub reads the patterns in order: one with `!` takes out what an earlier one let in.
  return (filter[kind] ?? []).reduce((starts, pattern) => {
    const without = pattern.startsWith("!");
    return new Bun.Glob(without ? pattern.slice(1) : pattern).match(name) ? !without : starts;
  }, false);
}

/** Every job an event starts, over all the workflows. */
const jobsOf = (starts: (workflow: Workflow) => boolean, values: Values): StartedJob[] =>
  readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml") && starts(parse(name)))
    .flatMap((name) => startedJobs(name, values));

/** A pull request whose change reaches something for every job of ci.yml. */
const PICKED: Values = { "needs.core.result": "success", "needs.pick.outputs.shards": '["1/2","2/2"]', ...Object.fromEntries(["core", "cargo", "tests", "hono"].map((name) => [`needs.pick.outputs.${name}`, "true"])) };

/** What a pushed tag's jobs read: the run it takes the packages of, empty when it builds them. */
function tagValues(channel: string, packagesRun: string): Values {
  const tag = channel === "rc" ? "v1.0.0-rc.1" : "v1.0.0";
  return { "github.ref": `refs/tags/${tag}`, "github.event_name": "push", "needs.version.result": "success", "needs.version.outputs.channel": channel, "needs.version.outputs.packages-run": packagesRun, "needs.build.result": packagesRun ? "skipped" : "success", "needs.publish.result": "success" };
}
function byHand(ref: string, channel = ""): Values {
  return { "github.ref": ref, "github.event_name": "workflow_dispatch", "needs.version.result": "success", "needs.version.outputs.channel": channel, "needs.version.outputs.packages-run": "", "needs.build.result": "success", "needs.publish.result": "skipped" };
}

const EVENTS = {
  "a pull request": jobsOf((workflow) => "pull_request" in workflow.on || "pull_request_target" in workflow.on, { "github.ref": "refs/pull/1/merge", "github.event_name": "pull_request", ...PICKED }),
  "a push to dev": jobsOf((workflow) => startsOnPush(workflow, "branches", "dev"), { "github.ref": "refs/heads/dev", "github.event_name": "push", "needs.core.result": "skipped", "needs.pick.outputs.core": "", "needs.pick.outputs.cargo": "", "needs.pick.outputs.tests": "" }),
  "an rc tag": jobsOf((workflow) => startsOnPush(workflow, "tags", "v1.0.0-rc.1"), tagValues("rc", "7")),
  "a run by hand": startedJobs("release.yml", byHand("refs/heads/dev")),
};
const STABLE_TAG = startedJobs("release.yml", tagValues("stable", "7"));
/** The same tags when no passed run's packages are left. */
const BUILDING_TAGS = { rc: startedJobs("release.yml", tagValues("rc", "")), stable: startedJobs("release.yml", tagValues("stable", "")) };

const onPlainLinux = (job: StartedJob): boolean => job.machine.startsWith("ubuntu-") && job.container === "";
const RUN_BINARY = "./npm/$TARGET/$BINARY --help";
const SMOKE_TEST = 'bun scripts/smoke-package.ts "$TARGET"';

describe("what each event runs, and where", () => {
  /** Every command that builds a package without running it: all that dev may do off plain Linux. */
  const BUILD_COMMANDS = [
    KEEP_LINE_ENDS,
    INSTALL_RUST,
    "bun install --frozen-lockfile",
    'bun scripts/build-package.ts "$TARGET"',
    "rustup target add aarch64-apple-darwin",
    "bun scripts/build-package.ts darwin-arm64 --cross-macos",
  ];
  const buildsOnly = (command: string): boolean => BUILD_COMMANDS.includes(command) || command.startsWith("apk add ");

  test("a pull request starts Linux jobs only, none in a container", () => {
    expect(EVENTS["a pull request"].map(({ workflow, job, machine }) => `${workflow}:${job} on ${machine}`)).toEqual(["static", "pick", "core", "crates", "shard", "shard", "test"].map((job) => `ci.yml:${job} on ubuntu-latest`));
    expect(EVENTS["a pull request"].every(onPlainLinux)).toBe(true);
  });

  for (const event of ["a pull request", "a push to dev"] as const) {
    test(`${event} runs no test on macOS, on Windows or in a container: a job there only builds a package`, () => {
      const jobs = EVENTS[event];
      expect(jobs.length).toBeGreaterThan(0);
      const tests = jobs.filter((job) => !onPlainLinux(job)).flatMap((job) => job.commands.filter((command) => !buildsOnly(command)).map((command) => `${job.workflow}:${job.job} on ${job.machine}: ${command}`));
      expect(tests).toEqual([]);
      expect(jobs.flatMap((job) => job.commands).filter((command) => /\b(docker|podman)\b/.test(command))).toEqual([]);
    });
  }

  /** ci.yml's static checks and lint: none builds the Rust core. */
  const STATIC = [
    "bun install --frozen-lockfile",
    "bun run typecheck",
    "bun run lint:boundaries",
    INSTALL_RUST,
    "cargo fmt --all --check",
    "bun run test:lint",
    "bun tests/lint/links.ts",
  ];

  /** What a job split off a pull request's run needs for itself, and checks no code: the hand-over, the cache and the gate. */
  const isHousekeeping = (command: string): boolean => /^(chmod \+x rust\/target|cargo clean |failed=0\n)/.test(command);

  test("a push to dev runs static checks and lint only: no test of the code, no build of the Rust core, no language tool", () => {
const jobs = EVENTS["a push to dev"].filter((job) => job.workflow === "ci.yml");
    expect(jobs.map((job) => job.job)).toEqual(["static", "test"]);
    expect(jobs[0]!.commands).toEqual(STATIC);
    const { scripts } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts["test:lint"]).toBe("bun test --config=tests/lint/bunfig.toml tests/lint");
    expect(readFileSync(path.join(REPO_ROOT, "tests", "lint", "bunfig.toml"), "utf8")).toContain('preload = ["./tests/lib/isolate-state.ts"]');
  });

  test("a pull request runs the same, then the tests its change reaches and never the whole suite", () => {
    const commands = (id: string) => EVENTS["a pull request"].find((job) => job.job === id)!.commands.filter((command) => command !== "bun install --frozen-lockfile" && !isHousekeeping(command));
    expect(EVENTS["a pull request"][0]!.commands).toEqual(STATIC);
    expect(commands("pick")).toEqual(['bun run test:changed "$BASE" --list']);
    expect(commands("core")).toEqual(["bun run build:native"]);
    expect(commands("crates")).toEqual(['bun run test:changed "$BASE" --crates']);
    expect(commands("shard")).toEqual(['bun tests/lib/pinned-repo.ts "$RUNNER_TEMP/pinned/hono"', 'bun run test:changed "$BASE" --shard "$SHARD"']);
  });

  test("a push to dev builds all six packages and runs only the Linux glibc ones", () => {
    const packages = EVENTS["a push to dev"].filter((job) => job.target !== undefined);
    expect(packages.map((job) => job.target!).sort()).toEqual(PLATFORM_TARGETS.map((t) => t.target).sort());
    for (const command of [RUN_BINARY, SMOKE_TEST]) expect(packages.filter((job) => job.commands.includes(command)).map((job) => job.target!).sort()).toEqual(["linux-arm64-gnu", "linux-x64-gnu"]);
  });

  test("a run by hand of release.yml runs every test on every machine: the suite, the Rust core on Linux and macOS, and the language tools and the installer on Windows", () => {
    const ran = (machine: string): string[] => EVENTS["a run by hand"].filter((job) => job.machine === machine && job.container === "").flatMap((job) => job.commands);
    const native = ["bun run test:rust", "bun run build:native", "bun test tests/unit/native"];
    expect(ran("ubuntu-latest")).toEqual(expect.arrayContaining(["bun run typecheck", "bun run lint:boundaries", "bun test", "bun tests/lint/links.ts", ...native]));
    expect(ran("macos-latest")).toEqual(expect.arrayContaining(native));
    expect(ran("windows-latest")).toEqual(
      expect.arrayContaining([
        ...WINDOWS_TESTS,
        expect.stringContaining("Invoke-ScriptAnalyzer -Path install/install.ps1"),
        "pwsh -NoProfile -File tests/install/install-ps1.tests.ps1",
        "powershell -NoProfile -ExecutionPolicy Bypass -File tests/install/install-ps1.tests.ps1",
      ]),
    );
  });

  test("a run by hand of release.yml runs every command a pull request runs, or the wider one that holds it", () => {
    const checked = new Set(EVENTS["a run by hand"].flatMap((job) => job.commands));
    // The formatter runs in test:rust (scripts/test-rust.ts), tests/lint in `bun test`, and what test:changed picks is part of both.
    const wider: Record<string, string> = { "cargo fmt --all --check": "bun run test:rust", "bun run test:lint": "bun test", 'bun run test:changed "$BASE" --list': "bun test", 'bun run test:changed "$BASE" --crates': "bun run test:rust", 'bun run test:changed "$BASE" --shard "$SHARD"': "bun test" };
    expect(EVENTS["a pull request"].flatMap((job) => job.commands).filter((command) => !isHousekeeping(command) && !checked.has(wider[command] ?? command))).toEqual([]);
  });

  for (const [event, jobs] of [["a run by hand", EVENTS["a run by hand"]], ["an rc tag with no packages to take", BUILDING_TAGS.rc], ["a stable tag with no packages to take", BUILDING_TAGS.stable]] as const) {
    test(`${event} builds all six packages, and runs and smoke-tests every one but darwin-arm64`, () => {
      const packages = jobs.filter((job) => job.target !== undefined);
      const all = PLATFORM_TARGETS.map((t) => t.target as string).sort();
      expect(packages.map((job) => job.target!).sort()).toEqual(all);
      for (const command of [RUN_BINARY, SMOKE_TEST]) expect(packages.filter((job) => job.commands.includes(command)).map((job) => job.target!).sort()).toEqual(all.filter((target) => target !== "darwin-arm64"));
    });
  }

  /** The jobs of a workflow that `id` waits for, directly or through another job. */
  function waitsFor(workflow: Workflow, id: string): string[] {
    const found = new Set<string>();
    const pending = [id];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const need of [workflow.jobs[next]!.needs ?? []].flat()) if (!found.has(need)) pending.push((found.add(need), need));
    }
    return [...found].sort();
  }

  test("a tag's publish waits for every other job a tag can start", () => {
    const others = [...new Set(BUILDING_TAGS.rc.map((job) => job.job))].filter((job) => job !== "publish");
    expect(waitsFor(parse("release.yml"), "publish")).toEqual(others.sort());
    expect(EVENTS["a run by hand"].filter((job) => job.job === "native-macos").map((job) => job.machine)).toEqual(["macos-latest"]);
  });

  /** The version job's commands that read the tag, in order. */
  const READS_THE_TAG = ["channel \"$GITHUB_REF_NAME\" >> \"$GITHUB_OUTPUT\"", "check-stable \"$GITHUB_REF_NAME\" \"$GITHUB_SHA\"", "inherit \"$GITHUB_REF_NAME\" \"$GITHUB_SHA\" >> \"$GITHUB_OUTPUT\""].map((command) => `bun scripts/release-rules.ts ${command}`);
  const CHECKS_AND_BUILDS = ["version", "test", "native", "native-macos", "install-windows", "windows", "build"];

  describe("a run of release.yml started by hand checks and builds everything, and releases nothing", () => {
    // The channels a tag would give show that the event alone holds the release back.
    for (const ref of ["refs/heads/dev", "refs/tags/v1.0.0-rc.1", "refs/tags/v1.0.0"]) {
      for (const channel of ["", "rc", "stable"]) {
        test(`on ${ref}, with ${channel === "" ? "no channel" : `the channel ${channel}`}`, () => {
          const jobs = startedJobs("release.yml", byHand(ref, channel));
          expect([...new Set(jobs.map((job) => job.job))]).toEqual(CHECKS_AND_BUILDS);
          expect(jobs.find((job) => job.job === "version")!.commands).toEqual([]);
        });
      }
    }

    test("whichever job fails", () => {
      expect(startedIn({ event: "workflow_dispatch" })).toEqual(CHECKS_AND_BUILDS);
      for (const id of CHECKS_AND_BUILDS) for (const ending of ["failure", "cancelled"] as const) expect(startedIn({ event: "workflow_dispatch", endings: { [id]: ending } })).not.toContain("publish");
    });

    test("the rules judge it by every job it starts, named as GitHub names it", () => {
      const names = Object.entries(parse("release.yml").jobs as Record<string, RawJob>).flatMap(([id, job]) => {
        if (!job.uses) return [id];
        return Object.values(parse(path.basename(job.uses)).jobs as Record<string, RawJob & { name: string }>).flatMap((called) =>
          combinations(called.strategy?.matrix as Record<string, unknown[]> | undefined).map((entry) => `${id} / ${fill(called.name, { ...named("matrix", entry), ...named("inputs", job.with ?? {}) })}`),
        );
      });
      const mayLack = (name: string): boolean => MAY_LACK_SUCCESS.includes(name.split(" / ")[0]!);
      expect(names.filter((name) => !mayLack(name)).sort()).toEqual([...RELEASE_CHECKS].sort());
      expect(names.filter(mayLack).map((name) => name.split(" / ")[0]!).sort()).toEqual([...MAY_LACK_SUCCESS].sort());
    });
  });

  describe("a pushed tag", () => {
    const inherited = (channel: string) => ({ event: "push", outputs: { channel, "packages-run": "7" } }) as const;
    const building = (channel: string) => ({ event: "push", outputs: { channel, "packages-run": "" } }) as const;

    test("with a passed run's packages starts version and publish alone, and move-main on stable", () => {
      expect(startedIn(inherited("rc"))).toEqual(["version", "publish"]);
      expect(startedIn(inherited("stable"))).toEqual(["version", "publish", "move-main"]);
      expect(EVENTS["an rc tag"].map((job) => job.job)).toEqual(["version", "publish"]);
      expect(STABLE_TAG.map((job) => job.job)).toEqual(["version", "publish", "move-main"]);
    });

    test("without them also builds, and runs no test but the packages' own", () => {
      expect(startedIn(building("rc"))).toEqual(["version", "build", "publish"]);
      expect(startedIn(building("stable"))).toEqual(["version", "build", "publish", "move-main"]);
    });

    test("has its version job read the tag, check a stable one and decide what it inherits, in that order", () => {
      for (const jobs of [EVENTS["an rc tag"], STABLE_TAG]) expect(jobs.find((job) => job.job === "version")!.commands).toEqual(READS_THE_TAG);
    });

    test("publishes for no other ending of version and build, whatever version said before it failed", () => {
      const endings = ["success", "failure", "cancelled", "skipped"] as const;
      const condition = parse("release.yml").jobs.publish!.if!;
      const published: string[] = [];
      for (const version of endings) for (const build of endings) for (const packagesRun of ["7", ""]) for (const cancelled of [false, true]) {
        const values = { "github.event_name": "push", "needs.version.result": version, "needs.version.outputs.packages-run": packagesRun, "needs.build.result": build };
        if (evaluate(condition, values, cancelled)) published.push(`version ${version}, build ${build}, packages of ${packagesRun || "this run"}${cancelled ? ", cancelled" : ""}`);
      }
      expect(published).toEqual(["version success, build success, packages of this run", "version success, build skipped, packages of 7"]);
    });

    test("releases nothing when version or build failed or was cancelled, and moves main only after its publish", () => {
      for (const ending of ["failure", "cancelled"] as const) {
        for (const run of [inherited("stable"), building("stable")]) {
          expect(startedIn({ ...run, endings: { version: ending } })).toEqual(["version"]);
          expect(startedIn({ ...run, endings: { publish: ending } })).not.toContain("move-main");
        }
        expect(startedIn({ ...building("stable"), endings: { build: ending } })).toEqual(["version", "build"]);
      }
      expect(startedIn({ ...inherited("stable"), cancelled: true })).not.toContain("publish");
    });
  });

  test("nothing a release waits for, on any channel, asks for an Apple Silicon machine", () => {
    const channels = [
      { workflow: "dev-release.yml", last: "publish", jobs: EVENTS["a push to dev"] },
      { workflow: "release.yml", last: "publish", jobs: BUILDING_TAGS.rc },
      { workflow: "release.yml", last: "move-main", jobs: BUILDING_TAGS.stable },
    ];
    for (const { workflow, last, jobs } of channels) {
      const needed = [last, ...waitsFor(parse(workflow), last)];
      const macs = jobs.filter((job) => job.workflow === workflow && needed.includes(job.job) && job.machine.startsWith("macos")).map((job) => job.machine);
      expect(macs.length).toBeGreaterThan(0);
      // GitHub's Intel Mac runners end in -intel; its other macOS runners are Apple Silicon.
      expect(macs.filter((machine) => !machine.endsWith("-intel"))).toEqual([]);
    }
  });
});

/** The command that makes the release in each workflow's `publish` job. */
const createsRelease = (job: Job): number => stepContaining(job, "gh release create");

/** The six platform targets a step's `for target in ...;` loop names. */
const loopTargets = (script: string): string[] | undefined => /for target in ([^;]+);/.exec(script)?.[1]?.trim().split(/\s+/);

/** The build and publish jobs of a release workflow, as both release workflows hold them. */
function describeBuildAndPublish(name: string, permissions: Record<string, string>): void {
  const workflow = parse(name);
  const build = workflow.jobs.build!;
  const publish = workflow.jobs.publish!;

  test("the build job calls build-packages.yml, which uploads the six packages, and runs no step of its own", () => {
    expect(build.uses).toBe(BUILD_PACKAGES);
    expect(build.steps).toEqual([]);
  });

  test("publish needs every build", () => {
    const needs = [publish.needs ?? []].flat();
    expect(needs).toContain("build");
  });

  test("publish sets one version, checks each platform package is complete, builds dist/ and points the main package at the release, before packing", () => {
    const download = publish.steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
    const order = [
      stepRunning(publish, "bun install --frozen-lockfile"),
      download,
      stepContaining(publish, "chmod +x"),
      stepRunning(publish, 'bun scripts/set-version.ts "$VERSION"'),
      stepRunning(publish, "bun scripts/build-package.ts verify"),
      stepRunning(publish, "bun scripts/build-package.ts dist"),
      stepRunning(publish, 'bun scripts/release-assets.ts point "$VERSION"'),
      stepContaining(publish, "npm pack"),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(publish.steps[download]!.with).toEqual({ path: "npm" });
    for (const target of PLATFORM_TARGETS.filter((t) => t.os !== "win32")) expect(publish.steps[order[2]!]!.run).toContain(`npm/${target.target}/${platformFiles(target).binary}`);
  });

  test("publish packs the six platform packages and the main package, archives the six platform packages, writes SHA256SUMS over them and both installers, checks the assets, then attaches them all to the GitHub release", () => {
    const pack = stepContaining(publish, "npm pack");
    const archive = stepRunning(publish, 'bun scripts/release-assets.ts archive "$RUNNER_TEMP/assets"');
    const sums = stepContaining(publish, "sha256sum");
    const check = stepRunning(publish, 'bun scripts/release-assets.ts check "$VERSION" "$RUNNER_TEMP/assets"');
    const create = createsRelease(publish);
    expect([pack, archive, sums, check, create].every((index) => index >= 0)).toBe(true);
    expect(pack < archive && archive < sums && sums < check && check < create).toBe(true);
    // The archives are packed from the verified packages, their binaries already executable.
    expect(archive).toBeGreaterThan(stepRunning(publish, "bun scripts/build-package.ts verify"));
    expect(archive).toBeGreaterThan(stepContaining(publish, "chmod +x"));
    const packScript = publish.steps[pack]!.run!;
    expect(packScript).toContain('npm pack "./npm/$target" --pack-destination "$RUNNER_TEMP/assets"');
    expect(loopTargets(packScript)?.sort()).toEqual(PLATFORM_TARGETS.map((t) => t.target).sort());
    expect(packScript.trim().split("\n").at(-1)!.trim()).toBe('npm pack --pack-destination "$RUNNER_TEMP/assets"');
    expect(publish.steps[sums]!.run).toBe('cd "$RUNNER_TEMP/assets" && sha256sum trustmybot-code-graph-*.tgz code-graph-*.tar.gz code-graph-*.zip install.sh install.ps1 > SHA256SUMS');
    // Every archive name matches one of the checksum line's patterns.
    const patterns = ["code-graph-*.tar.gz", "code-graph-*.zip"].map((glob) => new Bun.Glob(glob));
    for (const { target } of PLATFORM_TARGETS) expect(patterns.some((glob) => glob.match(archiveName(target)))).toBe(true);
    expect(publish.steps[create]!.run).toContain('"$RUNNER_TEMP"/assets/*');
  });

  for (const script of [INSTALL_SCRIPT, INSTALL_POWERSHELL_SCRIPT]) {
    test(`publish copies install/${script} into the assets before SHA256SUMS is written, so the release attaches it and the checksums cover it`, () => {
      const copy = stepRunning(publish, `cp install/${script} "$RUNNER_TEMP/assets/${script}"`);
      const sums = stepContaining(publish, "sha256sum");
      expect(copy).toBeGreaterThan(stepContaining(publish, "npm pack"));
      expect(copy).toBeLessThan(sums);
      expect(publish.steps[sums]!.run!.split(" > ")[0]!.split(" ")).toContain(script);
      expect(sums).toBeLessThan(stepRunning(publish, 'bun scripts/release-assets.ts check "$VERSION" "$RUNNER_TEMP/assets"'));
      expect(existsSync(path.join(REPO_ROOT, "install", script))).toBe(true);
    });
  }

  test("publish may write the repo's contents, for the release and its tag, and nothing else", () => {
    expect(publish.permissions).toEqual(permissions);
    expect(publish.env?.GH_TOKEN).toBe("${{ github.token }}");
  });

  test("no step sets a version with npm version, which leaves the platform packages and the optional dependencies behind", () => {
    expect(text(name)).not.toContain("npm version");
  });
}

describe("dev-release.yml", () => {
  const dev = parse("dev-release.yml");

  test("runs on pushes to dev, and builds and releases only from dev when started by hand", () => {
    expect(dev.on.push).toEqual({ branches: ["dev"] });
    expect(dev.jobs.build!.if).toBe("github.ref == 'refs/heads/dev'");
    expect(dev.jobs.publish!.if).toBe("github.ref == 'refs/heads/dev'");
    expect(Object.keys(dev.jobs)).toEqual(["build", "publish"]);
  });

  test("releases the dev version from scripts/dev-version.ts", () => {
    const job = dev.jobs.publish!;
    expect(runs(job).some((command) => command.includes("bun scripts/dev-version.ts"))).toBe(true);
    // The version is read from the tags in the commit's history.
    expect(job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))!.with).toEqual({ "fetch-depth": 0 });
    expect(stepContaining(job, "bun scripts/dev-version.ts")).toBeLessThan(stepRunning(job, 'bun scripts/set-version.ts "$VERSION"'));
    expect(text("dev-release.yml")).toContain("VERSION: ${{ steps.version.outputs.version }}");
  });

  test("creates a prerelease tagged v<dev version> on the pushed commit, never marked latest", () => {
    const job = dev.jobs.publish!;
    const create = job.steps[createsRelease(job)]!.run!;
    expect(create).toContain('gh release create "v$VERSION" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --prerelease --latest=false');
    expect(create).not.toContain("--latest ");
  });

  describeBuildAndPublish("dev-release.yml", { contents: "write" });
});

describe("both release workflows", () => {
  test("build the platform packages with build-packages.yml, where only release.yml asks to smoke-test every one and to keep them 90 days", () => {
    expect(parse("release.yml").jobs.build!.with).toEqual({ "smoke-all": true, "retention-days": 90 });
    expect(parse("dev-release.yml").jobs.build!.with).toBeUndefined();
  });
});

describe("release.yml", () => {
  const release = parse("release.yml");
  const raw = text("release.yml");

  test("runs on every pushed tag but a dev build's, so a tag of another shape fails, by hand without inputs, and on nothing else", () => {
    expect(release.on).toEqual({ push: { tags: ["**", "!v*-dev.*", "!v*-rc.*.dev.*"] }, workflow_dispatch: null });
    for (const tag of ["v1.0.0", "v1.0.0-rc.1", "v1.0.0-rc.10", "v1.0", "release-1", "dev"]) expect(startsOnPush(release, "tags", tag), tag).toBe(true);
    for (const tag of ["v0.1.0-dev.8", "v0.1.0-dev.8.gh44", "v0.1.0-rc.2.dev.60", "v0.1.0-rc.2.dev.60.gh217"]) expect(startsOnPush(release, "tags", tag), tag).toBe(false);
    expect(runs(release.jobs.version!)[0]).toBe('bun scripts/release-rules.ts channel "$GITHUB_REF_NAME" >> "$GITHUB_OUTPUT"');
  });

  test("the version job checks a stable tag before anything is tested or published", () => {
    expect(runs(release.jobs.version!)).toContain('bun scripts/release-rules.ts check-stable "$GITHUB_REF_NAME" "$GITHUB_SHA"');
    expect(release.jobs.test!.needs).toBe("version");
    expect(release.jobs.publish!.needs).toEqual(["version", "build"]);
    expect(release.jobs.build!.needs).toBe("version");
  });

  test("the install-windows job runs the install.ps1 test on windows-latest in PowerShell 7 and in Windows PowerShell 5.1", () => {
    const job = release.jobs["install-windows"] as Job & { "runs-on"?: string };
    expect(job["runs-on"]).toBe("windows-latest");
    const test7 = stepRunning(job, "pwsh -NoProfile -File tests/install/install-ps1.tests.ps1");
    const test51 = stepRunning(job, "powershell -NoProfile -ExecutionPolicy Bypass -File tests/install/install-ps1.tests.ps1");
    expect(test7).toBeGreaterThan(job.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")));
    expect(test51).toBeGreaterThan(test7);
    for (const file of [path.join("install", INSTALL_POWERSHELL_SCRIPT), path.join("tests", "install", "install-ps1.tests.ps1")]) expect(existsSync(path.join(REPO_ROOT, file))).toBe(true);
  });

  test("the install-windows job lints install.ps1 with PSScriptAnalyzer only when the runner image has it, before the tests", () => {
    const job = release.jobs["install-windows"]!;
    const lint = stepContaining(job, "Invoke-ScriptAnalyzer -Path install/install.ps1");
    expect(lint).toBeGreaterThanOrEqual(0);
    expect(job.steps[lint]!.run).toContain("if (Get-Module -ListAvailable -Name PSScriptAnalyzer)");
    expect(lint).toBeLessThan(stepContaining(job, "install-ps1.tests.ps1"));
  });

  test("the test job runs the whole suite and the static checks", () => {
    const commands = runs(release.jobs.test!);
    for (const command of ["bun install --frozen-lockfile", "bun run typecheck", "bun run lint:boundaries", "bun test"]) expect(commands).toContain(command);
  });

  test("releases the tag's version on the tag's channel; the version job outputs no npm dist-tag", () => {
    expect(release.jobs.publish!.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      VERSION: "${{ needs.version.outputs.version }}",
      CHANNEL: "${{ needs.version.outputs.channel }}",
    });
    expect((release.jobs.version as Job & { outputs?: Record<string, string> }).outputs).toEqual({
      version: "${{ steps.version.outputs.version }}",
      channel: "${{ steps.version.outputs.channel }}",
      "packages-run": "${{ steps.inherit.outputs.packages-run }}",
      bypass: "${{ steps.inherit.outputs.bypass }}",
    });
  });

  test("a run by hand on a tag's ref never holds up the tag's own run, and two pushes of one tag wait for each other", () => {
    const { group, "cancel-in-progress": cancel } = (release as Workflow & { concurrency: { group: string; "cancel-in-progress": boolean } }).concurrency;
    const groupOf = (event: string, tag: string) => fill(group, { "github.event_name": event, "github.ref_name": tag });
    expect(groupOf("workflow_dispatch", "v1.0.0-rc.1")).not.toBe(groupOf("push", "v1.0.0-rc.1"));
    expect(groupOf("push", "v1.0.0-rc.1")).toBe("release-push-v1.0.0-rc.1");
    expect(groupOf("push", "v1.0.0-rc.2")).not.toBe(groupOf("push", "v1.0.0-rc.1"));
    expect(group.match(/github\.\w+/g)!.sort()).toEqual(["github.event_name", "github.ref_name"]);
    expect(cancel).toBe(false);
  });

  test("the version job asks GitHub what the tag inherits, with a token that reads runs", () => {
    const version = release.jobs.version!;
    const step = version.steps.find((step) => step.id === "inherit")!;
    expect(step.run).toBe('bun scripts/release-rules.ts inherit "$GITHUB_REF_NAME" "$GITHUB_SHA" >> "$GITHUB_OUTPUT"');
    expect(step.env).toEqual({ GH_TOKEN: "${{ github.token }}", PUSHED_OBJECT: "${{ github.event.after }}", TRIGGERING_ACTOR: "${{ github.triggering_actor }}" });
    expect(version.permissions).toEqual({ contents: "read", actions: "read" });
  });

  test("publish asks both rules again right before it creates the release, on every tag, with the version job's values and answer", () => {
    const { steps, permissions, env } = release.jobs.publish!;
    const version = release.jobs.version!;
    const create = createsRelease(release.jobs.publish!);
    const [stable, inherit] = steps.slice(create - 2, create) as [Step, Step];
    const before = (command: string) => version.steps.find((step) => step.run?.includes(`release-rules.ts ${command} `))!;
    expect(stable.run).toBe(before("check-stable").run!);
    expect(inherit.run).toBe(before("inherit").run!.replace(' >> "$GITHUB_OUTPUT"', ' "$PACKAGES_RUN" "$BYPASS"'));
    expect<Record<string, string | undefined>>({ GH_TOKEN: env!.GH_TOKEN, ...stable.env }).toEqual(before("check-stable").env!);
    expect<Record<string, string | undefined>>({ GH_TOKEN: env!.GH_TOKEN, ...inherit.env }).toEqual({ ...before("inherit").env!, PACKAGES_RUN: "${{ needs.version.outputs.packages-run }}", BYPASS: "${{ needs.version.outputs.bypass }}" });
    // A step without a condition runs only when every step before it succeeded.
    for (const step of [stable, inherit, steps[create]!]) {
      expect(step.if).toBeUndefined();
      expect(step).not.toHaveProperty("continue-on-error");
    }
    for (const scope of Object.keys(version.permissions!)) expect(["read", "write"]).toContain(permissions![scope]!);
    expect(raw).not.toContain("continue-on-error");
  });

  test("publish downloads the packages of the inherited run, or of its own when there is none", () => {
    const downloads = release.jobs.publish!.steps.filter((step) => step.uses === "actions/download-artifact@v4");
    const taken = (packagesRun: string) => downloads.filter((step) => evaluate(step.if!, { "needs.version.outputs.packages-run": packagesRun })).map((step) => step.with);
    expect(taken("")).toEqual([{ path: "npm" }]);
    expect(taken("7")).toEqual([{ path: "npm", "run-id": "${{ needs.version.outputs.packages-run }}", "github-token": "${{ github.token }}" }]);
  });

  test("the release's notes get the bypass through the environment, never into a script", () => {
    const notes = release.jobs.publish!.steps[stepContaining(release.jobs.publish!, "release-rules.ts notes")]!;
    expect(notes.env).toEqual({ BYPASS: "${{ needs.version.outputs.bypass }}" });
    for (const job of Object.values(release.jobs)) for (const run of runs(job)) expect(run).not.toContain("${{");
  });

  describeBuildAndPublish("release.yml", { contents: "write", actions: "read" });

  test("the version comes from the tag only: no step reads package.json's version", () => {
    expect(raw).not.toMatch(/package\.json|npm_package_version|npm pkg get/);
  });

  test("creates the tag's GitHub release with the assets, a prerelease for an rc, with the notes command's notes", () => {
    const commands = runs(release.jobs.publish!);
    const create = commands.findIndex((command) => command.includes("gh release create"));
    const notes = commands.indexOf('bun scripts/release-rules.ts notes "$GITHUB_REF_NAME" > "$RUNNER_TEMP/notes.md"');
    expect(notes).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(notes);
    expect(commands[create]).toContain('flags="--prerelease --latest=false"');
    expect(commands[create]).toContain('gh release create "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --verify-tag $flags');
    expect(commands[create]).toContain("--notes-file");
  });

  test("main moves only after a stable publish", () => {
    const move = release.jobs["move-main"]!;
    expect(move.needs).toEqual(["version", "publish"]);
    expect(move.permissions).toEqual({ contents: "write" });
    expect(runs(move)).toContain('bun scripts/release-rules.ts move-main "$GITHUB_SHA"');
  });
});
