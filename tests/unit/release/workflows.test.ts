import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PINNED_HONO } from "../../lib/pinned-repo.ts";
import { REPO_ROOT } from "../../lib/paths.ts";
import { platformFiles } from "../../../scripts/build-package.ts";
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

/** The reusable workflow that builds and smoke-tests the six platform packages. */
const BUILD_PACKAGES = "./.github/workflows/build-packages.yml";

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

  test("has the job named test, the check the rulesets require, the native job of the Rust core and the packages job", () => {
    expect(Object.keys(ci.jobs)).toEqual(["test", "native", "packages"]);
  });

  test("builds and smoke-tests all six platform packages on every pull request and push, uploading nothing", () => {
    const packages = ci.jobs.packages!;
    expect(packages.uses).toBe(BUILD_PACKAGES);
    expect(packages.with?.upload).toBeUndefined();
    expect(packages.if).toBeUndefined();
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

  test("the native job installs the pinned toolchain, then checks, builds and tests the Rust addon on Linux and macOS", () => {
    const native = ci.jobs.native as Job & { strategy?: { matrix?: { os?: string[] } } };
    expect(native.strategy?.matrix?.os).toEqual(["ubuntu-latest", "macos-latest"]);
    const order = [rustInstall(native), ...["bun run test:rust", "bun run build:native", "bun test tests/unit/native"].map((command) => stepRunning(native, command))];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the test job installs from the lockfile, typechecks, lints the boundaries, runs the tests and checks the links, in that order", () => {
    const commands = runs(ci.jobs.test!);
    const order = ["bun install --frozen-lockfile", "bun run typecheck", "bun run lint:boundaries", "bun test", "bun tests/lint/links.ts"].map((command) =>
      commands.indexOf(command),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("caches hono at the commit the tests pin", () => {
    expect(text("ci.yml")).toContain(`key: pinned-hono-${PINNED_HONO.commit}`);
    expect(text("release.yml")).toContain(`key: pinned-hono-${PINNED_HONO.commit}`);
  });
});

describe("every workflow", () => {
  const names = readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml"));

  test("the four workflows are there", () => {
    expect(names.sort()).toEqual(["build-packages.yml", "ci.yml", "dev-release.yml", "release.yml"]);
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

    test(`${name} uses no npm token: trusted publishing authenticates`, () => {
      expect(text(name)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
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

  test("sets up temurin 27, Go 1.27 and Python 3.13 with Pyrefly 1.5.3, the versions the frozen answers were made with", () => {
    expect(setup("setup-java")?.with).toEqual({ distribution: "temurin", "java-version": "27" });
    expect(setup("setup-go")?.with).toMatchObject({ "go-version": "1.27" });
    expect(setup("setup-python")?.with).toEqual({ "python-version": "3.13" });
    expect(stepRunning(job, "python -m pip install pyrefly==1.5.3")).toBeGreaterThan(steps.indexOf(setup("setup-python")!));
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

  test("ci.yml's and release.yml's test jobs are the ones that run the whole suite; dev-release.yml runs no tests", () => {
    expect(testJobs.map(({ name, id }) => `${name}:${id}`).sort()).toEqual(["ci.yml:test", "release.yml:test"]);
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

/** The job's command that publishes the main package, after the npm upgrade trusted publishing needs. */
function publishCommand(job: Job): string {
  const commands = runs(job);
  const upgrade = commands.indexOf("npm install -g npm@^11.5.1");
  const publish = commands.findIndex((command) => command.startsWith("npm publish --"));
  expect(upgrade).toBeGreaterThanOrEqual(0);
  expect(publish).toBeGreaterThan(upgrade);
  expect(job.permissions?.["id-token"]).toBe("write");
  return commands[publish]!;
}

type MatrixEntry = { target: string; os: string; container: string; binary: string };
type BuildJob = Job & { "runs-on": string; container?: string; strategy: { matrix: { include: MatrixEntry[] } } };

/** The runner each target builds on: its own os and cpu, so the build is native and the binary runs. */
const RUNNERS: Record<string, string> = {
  "darwin-arm64": "macos-latest",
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

  test("is a reusable workflow whose caller chooses whether the packages are uploaded, by default not", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(workflow.on.workflow_call).toMatchObject({ inputs: { upload: { type: "boolean", default: false } } });
    expect(Object.keys(workflow.jobs)).toEqual(["build"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  test("builds each of the six platform packages in npm/ on a runner of its own target", () => {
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

  test("each target installs the pinned Rust, builds its package with the repo's script, runs the binary's --help, smoke-tests the package and then uploads it", () => {
    const order = [
      rustInstall(build),
      stepRunning(build, "bun install --frozen-lockfile"),
      stepRunning(build, 'bun scripts/build-package.ts "$TARGET"'),
      stepRunning(build, "./npm/$TARGET/$BINARY --help"),
      stepRunning(build, 'bun scripts/smoke-package.ts "$TARGET"'),
      build.steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact@")),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(build.steps[order[2]!]!.env).toEqual({ TARGET: "${{ matrix.target }}" });
    expect(build.steps[order[4]!]!.env).toEqual({ TARGET: "${{ matrix.target }}" });
    // The smoke step runs for every target: neither it nor its job is conditional.
    expect((build.steps[order[4]!] as Step & { if?: string }).if).toBeUndefined();
    expect(build.if).toBeUndefined();
    for (const entry of build.strategy.matrix.include) {
      const target = PLATFORM_TARGETS.find((t) => t.target === entry.target)!;
      expect(entry.binary).toBe(platformFiles(target).binary);
    }
  });

  test("uploads each package only when the caller asks", () => {
    const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")) as Step & { if?: string };
    expect(upload.if).toBe("inputs.upload");
    expect(upload.with).toMatchObject({ name: "${{ matrix.target }}", path: "npm/${{ matrix.target }}", "if-no-files-found": "error" });
  });
});

/** The build and publish jobs of a release workflow, as both release workflows hold them. */
function describeBuildAndPublish(name: string, distTag: string): void {
  const workflow = parse(name);
  const build = workflow.jobs.build!;
  const publish = workflow.jobs.publish!;

  test("the build job calls build-packages.yml, asking it to upload the six packages, and runs no step of its own", () => {
    expect(build.uses).toBe(BUILD_PACKAGES);
    expect(build.with).toEqual({ upload: true });
    expect(build.steps).toEqual([]);
  });

  test("publish needs every build", () => {
    const needs = [publish.needs ?? []].flat();
    expect(needs).toContain("build");
  });

  test("publish sets one version across every package, checks each platform package is complete and builds dist/ before publishing", () => {
    const download = publish.steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
    const order = [
      stepRunning(publish, "bun install --frozen-lockfile"),
      download,
      stepContaining(publish, "chmod +x"),
      stepRunning(publish, 'bun scripts/set-version.ts "$VERSION"'),
      stepRunning(publish, "bun scripts/build-package.ts verify"),
      stepRunning(publish, "bun scripts/build-package.ts dist"),
      stepContaining(publish, "npm publish"),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(publish.steps[download]!.with).toEqual({ path: "npm" });
    for (const target of PLATFORM_TARGETS.filter((t) => t.os !== "win32")) expect(publish.steps[order[2]!]!.run).toContain(`npm/${target.target}/${platformFiles(target).binary}`);
  });

  test("publish publishes the six platform packages, then the main package, under the same dist-tag through trusted publishing", () => {
    const loop = stepContaining(publish, 'npm publish "./npm/$target"');
    const main = publish.steps.findIndex((step) => step.run === publishCommand(publish));
    expect(loop).toBeGreaterThanOrEqual(0);
    expect(main).toBeGreaterThan(loop);
    const script = publish.steps[loop]!.run!;
    expect(script).toContain('npm publish "./npm/$target" --provenance --access public --tag "$DIST_TAG"');
    const listed = /for target in ([^;]+);/.exec(script)?.[1]?.trim().split(/\s+/);
    expect(listed?.sort()).toEqual(PLATFORM_TARGETS.map((t) => t.target).sort());
    expect(publishCommand(publish)).toBe('npm publish --provenance --access public --tag "$DIST_TAG"');
    expect(publish.env?.DIST_TAG).toBe(distTag);
  });

  test("no step sets a version with npm version, which leaves the platform packages and the optional dependencies behind", () => {
    expect(text(name)).not.toContain("npm version");
  });
}

describe("dev-release.yml", () => {
  const dev = parse("dev-release.yml");

  test("runs on pushes to dev, and builds and publishes only from dev when started by hand", () => {
    expect(dev.on.push).toEqual({ branches: ["dev"] });
    expect(dev.jobs.build!.if).toBe("github.ref == 'refs/heads/dev'");
    expect(dev.jobs.publish!.if).toBe("github.ref == 'refs/heads/dev'");
    expect(Object.keys(dev.jobs)).toEqual(["build", "publish"]);
  });

  test("publishes the dev version from scripts/dev-version.ts", () => {
    const job = dev.jobs.publish!;
    expect(runs(job).some((command) => command.includes("bun scripts/dev-version.ts"))).toBe(true);
    expect(stepContaining(job, "bun scripts/dev-version.ts")).toBeLessThan(stepRunning(job, 'bun scripts/set-version.ts "$VERSION"'));
    expect(text("dev-release.yml")).toContain("VERSION: ${{ steps.version.outputs.version }}");
  });

  describeBuildAndPublish("dev-release.yml", "dev");
});

describe("both release workflows", () => {
  test("build the platform packages with the same call of build-packages.yml", () => {
    const strip = ({ needs: _needs, if: _if, ...job }: Job): Omit<Job, "needs" | "if"> => job;
    expect(strip(parse("release.yml").jobs.build!)).toEqual(strip(parse("dev-release.yml").jobs.build!));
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
    expect(release.jobs.publish!.needs).toEqual(["version", "test", "build"]);
    expect(release.jobs.build!.needs).toBe("version");
  });

  test("the tests run on the tag before the publish", () => {
    const commands = runs(release.jobs.test!);
    for (const command of ["bun install --frozen-lockfile", "bun run typecheck", "bun run lint:boundaries", "bun test"]) expect(commands).toContain(command);
  });

  test("publishes the tag's version under the channel's dist-tag", () => {
    expect(release.jobs.publish!.env).toMatchObject({
      VERSION: "${{ needs.version.outputs.version }}",
      DIST_TAG: "${{ needs.version.outputs.dist_tag }}",
      CHANNEL: "${{ needs.version.outputs.channel }}",
    });
  });

  describeBuildAndPublish("release.yml", "${{ needs.version.outputs.dist_tag }}");

  test("the version comes from the tag only: no step reads package.json's version", () => {
    expect(raw).not.toMatch(/package\.json|npm_package_version|npm pkg get/);
  });

  test("creates the GitHub release after the npm publish, a prerelease for an rc, with the notes command's notes", () => {
    const commands = runs(release.jobs.publish!);
    const publish = commands.findIndex((command) => command.startsWith("npm publish --"));
    const create = commands.findIndex((command) => command.includes("gh release create"));
    expect(create).toBeGreaterThan(publish);
    expect(commands[create]).toContain('flags="--prerelease --latest=false"');
    expect(commands[create]).toContain("--notes-file");
    expect(commands).toContain('bun scripts/release-rules.ts notes "$GITHUB_REF_NAME" > "$RUNNER_TEMP/notes.md"');
    expect(release.jobs.publish!.permissions).toEqual({ contents: "write", "id-token": "write" });
  });

  test("main moves only after a stable publish", () => {
    const move = release.jobs["move-main"]!;
    expect(move.needs).toEqual(["version", "publish"]);
    expect(move.if).toBe("needs.version.outputs.channel == 'stable'");
    expect(move.permissions).toEqual({ contents: "write" });
    expect(runs(move)).toContain('bun scripts/release-rules.ts move-main "$GITHUB_SHA"');
  });
});
