import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PINNED_HONO } from "../../lib/pinned-repo.ts";
import { REPO_ROOT } from "../../lib/paths.ts";
import { platformFiles } from "../../../scripts/build-package.ts";
import { needsOf } from "../../../scripts/test-changed.ts";
import { archiveName, INSTALL_POWERSHELL_SCRIPT, INSTALL_SCRIPT } from "../../../scripts/release-assets.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

type Step = { uses?: string; run?: string; "working-directory"?: string; with?: Record<string, unknown>; env?: Record<string, string> };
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

/** The reusable workflow that builds the six platform packages. */
const BUILD_PACKAGES = "./.github/workflows/build-packages.yml";

/** The reusable workflow that tests the Rust core on the machine its caller names. */
const NATIVE_TESTS = "./.github/workflows/native-tests.yml";

/** Every `uses` of a workflow: each step's action and each job's reusable workflow. */
const usesOf = (workflow: Workflow): string[] =>
  Object.values(workflow.jobs).flatMap((job) => [...(job.uses ? [job.uses] : []), ...job.steps.flatMap((step) => (step.uses ? [step.uses] : []))]);

/** The command that installs rust/rust-toolchain.toml's pin with the runner's own rustup. */
const INSTALL_RUST = "rustup show active-toolchain || rustup toolchain install";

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

  test("has one job, named test, the check the rulesets require, on Linux", () => {
    expect(Object.keys(ci.jobs)).toEqual(["test"]);
    expect((ci.jobs.test as Job & { "runs-on"?: string; name?: string })["runs-on"]).toBe("ubuntu-latest");
    expect((ci.jobs.test as Job & { name?: string }).name).toBeUndefined();
    expect(ci.jobs.test!.if).toBeUndefined();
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

  /** The step index of the first step that uses `action`. */
  const stepUsing = (action: string): number => ci.jobs.test!.steps.findIndex((step) => step.uses?.startsWith(action));

  test("a pull request picks its tests, installs what they need, then runs them", () => {
    const job = ci.jobs.test!;
    const order = [stepRunning(job, 'bun run test:changed "$BASE" --list'), stepUsing(TEST_TOOLS), stepUsing("actions/cache@"), stepRunning(job, 'bun run test:changed "$BASE"')];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const index of [order[0]!, order[3]!]) expect(job.steps[index]!.env!.BASE).toBe("origin/${{ github.base_ref }}");
    // The base branch is fetched, or the merge base is not found.
    expect(job.steps[stepUsing("actions/checkout@")]!.with).toEqual({ "fetch-depth": 0 });
  });

  test("the job passes the test tools action each tool the picked tests can need, and no other", () => {
    const outputs = ci.jobs.test!.steps[stepUsing(TEST_TOOLS)]!.with!;
    const inputs = Object.keys((Bun.YAML.parse(readFileSync(path.join(REPO_ROOT, TEST_TOOLS, "action.yml"), "utf8")) as { inputs: Record<string, unknown> }).inputs);
    expect(outputs).toEqual(Object.fromEntries(inputs.map((tool) => [tool, `\${{ steps.pick.outputs.${tool} }}`])));
    expect(Object.keys(needsOf({ crates: new Set(), tests: new Map(), untested: [] }, REPO_ROOT)).sort()).toEqual([...inputs, "hono"].sort());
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

describe("every workflow", () => {
  const names = readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml"));

  test("the five workflows are there", () => {
    expect(names.sort()).toEqual(["build-packages.yml", "ci.yml", "dev-release.yml", "native-tests.yml", "release.yml"]);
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

  test("is a reusable workflow whose caller chooses whether every package is smoke-tested, by default not", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(workflow.on.workflow_call).toMatchObject({ inputs: { "smoke-all": { type: "boolean", default: false } } });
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

  test("uploads every package", () => {
    const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")) as Step & { if?: string };
    expect(upload.if).toBeUndefined();
    expect(upload.with).toMatchObject({ name: "${{ matrix.target }}", path: "npm/${{ matrix.target }}", "if-no-files-found": "error" });
  });
});

type Values = Record<string, unknown>;
type RawJob = Job & { "runs-on"?: string; container?: string; strategy?: { matrix?: Record<string, unknown[]> } };
/** One job as an event starts it: on one machine, with the commands whose conditions hold. */
type StartedJob = { workflow: string; job: string; machine: string; container: string; target?: string; commands: string[] };

/** A condition's or a placeholder's value; throws on a name the test gives no value, so no condition is passed over. */
function evaluate(expression: string, values: Values): unknown {
  const literal = expression.replace(/\b(?:matrix|inputs|github|runner|needs|steps)(?:\.[\w-]+)+/g, (name) => {
    if (!(name in values)) throw new Error(`no value for ${name} in \`${expression}\``);
    return JSON.stringify(values[name]);
  });
  return new Function(`return (${literal});`)();
}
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
      const inputs = (parse(called).on.workflow_call as { inputs?: Record<string, { default?: unknown }> }).inputs ?? {};
      const given = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, job.with?.[key] ?? input.default]));
      return startedJobs(called, { ...values, ...named("inputs", given) }, name).map((started) => ({ ...started, workflow }));
    }
    return combinations(job.strategy?.matrix).map((entry) => {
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
  return (filter[kind] ?? []).some((pattern) => new Bun.Glob(pattern).match(name));
}

/** Every job an event starts, over all the workflows. */
const jobsOf = (starts: (workflow: Workflow) => boolean, values: Values): StartedJob[] =>
  readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml") && starts(parse(name)))
    .flatMap((name) => startedJobs(name, values));

const EVENTS = {
  "a pull request": jobsOf((workflow) => "pull_request" in workflow.on || "pull_request_target" in workflow.on, { "github.ref": "refs/pull/1/merge", "github.event_name": "pull_request", "steps.pick.outputs.hono": "true" }),
  "a push to dev": jobsOf((workflow) => startsOnPush(workflow, "branches", "dev"), { "github.ref": "refs/heads/dev", "github.event_name": "push", "steps.pick.outputs.hono": "" }),
  "an rc tag": jobsOf((workflow) => startsOnPush(workflow, "tags", "v1.0.0-rc.1"), { "github.ref": "refs/tags/v1.0.0-rc.1", "needs.version.outputs.channel": "rc" }),
};

const onPlainLinux = (job: StartedJob): boolean => job.machine.startsWith("ubuntu-") && job.container === "";
const RUN_BINARY = "./npm/$TARGET/$BINARY --help";
const SMOKE_TEST = 'bun scripts/smoke-package.ts "$TARGET"';

describe("what each event runs, and where", () => {
  /** Every command that builds a package without running it: all that dev may do off plain Linux. */
  const BUILD_COMMANDS = [
    INSTALL_RUST,
    "bun install --frozen-lockfile",
    'bun scripts/build-package.ts "$TARGET"',
    "rustup target add aarch64-apple-darwin",
    "bun scripts/build-package.ts darwin-arm64 --cross-macos",
  ];
  const buildsOnly = (command: string): boolean => BUILD_COMMANDS.includes(command) || command.startsWith("apk add ");

  test("a pull request starts Linux jobs only, none in a container", () => {
    expect(EVENTS["a pull request"].map(({ workflow, job, machine }) => `${workflow}:${job} on ${machine}`)).toEqual(["ci.yml:test on ubuntu-latest"]);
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

  test("a push to dev runs static checks and lint only: no test of the code, no build of the Rust core, no language tool", () => {
    expect(EVENTS["a push to dev"].filter((job) => job.workflow === "ci.yml").map((job) => job.commands)).toEqual([STATIC]);
    const { scripts } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts["test:lint"]).toBe("bun test --config=tests/lint/bunfig.toml tests/lint");
    expect(readFileSync(path.join(REPO_ROOT, "tests", "lint", "bunfig.toml"), "utf8")).toContain('preload = ["./tests/lib/isolate-state.ts"]');
    // The steps a push skips: each that uses an action after the checks.
    const conditions = parse("ci.yml").jobs.test!.steps.filter((step) => step.uses === TEST_TOOLS || step.uses?.startsWith("actions/cache@")).map((step) => (step as { if?: string }).if);
    expect(conditions).toEqual(["github.event_name == 'pull_request'", "steps.pick.outputs.hono == 'true'"]);
  });

  test("a pull request runs the same, then the tests its change reaches and never the whole suite", () => {
    const [job] = EVENTS["a pull request"];
    expect(job!.commands).toEqual([...STATIC, 'bun run test:changed "$BASE" --list', 'bun tests/lib/pinned-repo.ts "$RUNNER_TEMP/pinned/hono"', 'bun run test:changed "$BASE"']);
  });

  test("a push to dev builds all six packages and runs only the Linux glibc ones", () => {
    const packages = EVENTS["a push to dev"].filter((job) => job.target !== undefined);
    expect(packages.map((job) => job.target!).sort()).toEqual(PLATFORM_TARGETS.map((t) => t.target).sort());
    for (const command of [RUN_BINARY, SMOKE_TEST]) expect(packages.filter((job) => job.commands.includes(command)).map((job) => job.target!).sort()).toEqual(["linux-arm64-gnu", "linux-x64-gnu"]);
  });

  test("an rc tag runs every test on every machine: the suite, the Rust core on Linux and macOS, and the Windows installer", () => {
    const ran = (machine: string): string[] => EVENTS["an rc tag"].filter((job) => job.machine === machine && job.container === "").flatMap((job) => job.commands);
    const native = ["bun run test:rust", "bun run build:native", "bun test tests/unit/native"];
    expect(ran("ubuntu-latest")).toEqual(expect.arrayContaining(["bun run typecheck", "bun run lint:boundaries", "bun test", "bun tests/lint/links.ts", ...native]));
    expect(ran("macos-latest")).toEqual(expect.arrayContaining(native));
    expect(ran("windows-latest")).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Invoke-ScriptAnalyzer -Path install/install.ps1"),
        "pwsh -NoProfile -File tests/install/install-ps1.tests.ps1",
        "powershell -NoProfile -ExecutionPolicy Bypass -File tests/install/install-ps1.tests.ps1",
      ]),
    );
  });

  test("an rc tag runs every command a pull request runs, or the wider one that holds it", () => {
    const tagged = new Set(EVENTS["an rc tag"].flatMap((job) => job.commands));
    // The formatter runs in test:rust (scripts/test-rust.ts), tests/lint in `bun test`, and what test:changed picks is part of both.
    const wider: Record<string, string> = { "cargo fmt --all --check": "bun run test:rust", "bun run test:lint": "bun test", 'bun run test:changed "$BASE" --list': "bun test", 'bun run test:changed "$BASE"': "bun test" };
    expect(EVENTS["a pull request"].flatMap((job) => job.commands).filter((command) => !tagged.has(wider[command] ?? command))).toEqual([]);
  });

  test("an rc tag builds all six packages, and runs and smoke-tests every one but darwin-arm64", () => {
    const packages = EVENTS["an rc tag"].filter((job) => job.target !== undefined);
    const all = PLATFORM_TARGETS.map((t) => t.target as string).sort();
    expect(packages.map((job) => job.target!).sort()).toEqual(all);
    for (const command of [RUN_BINARY, SMOKE_TEST]) expect(packages.filter((job) => job.commands.includes(command)).map((job) => job.target!).sort()).toEqual(all.filter((target) => target !== "darwin-arm64"));
  });

  /** The jobs of a workflow that `id` waits for, directly or through another job. */
  function waitsFor(workflow: Workflow, id: string): string[] {
    const found = new Set<string>();
    const pending = [id];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const need of [workflow.jobs[next]!.needs ?? []].flat()) if (!found.has(need)) pending.push((found.add(need), need));
    }
    return [...found].sort();
  }

  test("a tag's publish waits for every job of the run but the native tests on macOS", () => {
    const others = [...new Set(EVENTS["an rc tag"].map((job) => job.job))].filter((job) => !["publish", "native-macos"].includes(job));
    expect(waitsFor(parse("release.yml"), "publish")).toEqual(others.sort());
    expect(EVENTS["an rc tag"].filter((job) => job.job === "native-macos").map((job) => job.machine)).toEqual(["macos-latest"]);
  });

  test("nothing a release waits for, on any channel, asks for an Apple Silicon machine", () => {
    const channels = [
      { workflow: "dev-release.yml", last: "publish", jobs: EVENTS["a push to dev"] },
      { workflow: "release.yml", last: "publish", jobs: EVENTS["an rc tag"] },
      { workflow: "release.yml", last: "move-main", jobs: startedJobs("release.yml", { "github.ref": "refs/tags/v1.0.0", "needs.version.outputs.channel": "stable" }) },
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
function describeBuildAndPublish(name: string): void {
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
    expect(publish.permissions).toEqual({ contents: "write" });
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
    expect(stepContaining(job, "bun scripts/dev-version.ts")).toBeLessThan(stepRunning(job, 'bun scripts/set-version.ts "$VERSION"'));
    expect(text("dev-release.yml")).toContain("VERSION: ${{ steps.version.outputs.version }}");
  });

  test("creates a prerelease tagged v<dev version> on the pushed commit, never marked latest", () => {
    const job = dev.jobs.publish!;
    const create = job.steps[createsRelease(job)]!.run!;
    expect(create).toContain('gh release create "v$VERSION" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --prerelease --latest=false');
    expect(create).not.toContain("--latest ");
  });

  describeBuildAndPublish("dev-release.yml");
});

describe("both release workflows", () => {
  test("build the platform packages with build-packages.yml, where only a tag asks to smoke-test every one", () => {
    expect(parse("release.yml").jobs.build!.with).toEqual({ "smoke-all": true });
    expect(parse("dev-release.yml").jobs.build!.with).toBeUndefined();
  });
});

describe("release.yml", () => {
  const release = parse("release.yml");
  const raw = text("release.yml");

  test("runs on every pushed tag and on nothing else, so a tag of another shape fails", () => {
    expect(release.on).toEqual({ push: { tags: ["**"] } });
    expect(runs(release.jobs.version!)[0]).toBe('bun scripts/release-rules.ts channel "$GITHUB_REF_NAME" >> "$GITHUB_OUTPUT"');
  });

  test("the version job checks a stable tag before anything is tested or published", () => {
    expect(runs(release.jobs.version!)).toContain('bun scripts/release-rules.ts check-stable "$GITHUB_REF_NAME" "$GITHUB_SHA"');
    expect(release.jobs.test!.needs).toBe("version");
    expect(release.jobs.publish!.needs).toEqual(["version", "test", "native", "install-windows", "build"]);
    expect(release.jobs.build!.needs).toBe("version");
  });

  test("the install-windows job runs the install.ps1 test on windows-latest in PowerShell 7 and in Windows PowerShell 5.1", () => {
    const job = release.jobs["install-windows"] as Job & { "runs-on"?: string };
    expect(job["runs-on"]).toBe("windows-latest");
    expect(job.if).toBeUndefined();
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

  test("the tests run on the tag before the publish", () => {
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
    });
  });

  describeBuildAndPublish("release.yml");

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
    expect(move.if).toBe("needs.version.outputs.channel == 'stable'");
    expect(move.permissions).toEqual({ contents: "write" });
    expect(runs(move)).toContain('bun scripts/release-rules.ts move-main "$GITHUB_SHA"');
  });
});
