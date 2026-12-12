import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PINNED_HONO } from "../../lib/pinned-repo.ts";
import { REPO_ROOT } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

type Step = { uses?: string; run?: string; "working-directory"?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; permissions?: Record<string, string>; steps: Step[]; env?: Record<string, string> };
type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string>; jobs: Record<string, Job> };

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");
const text = (name: string): string => readFileSync(path.join(WORKFLOWS, name), "utf8");
const parse = (name: string): Workflow => Bun.YAML.parse(text(name)) as Workflow;
const runs = (job: Job): string[] => job.steps.map((step) => step.run ?? "").filter((run) => run !== "");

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

  test("has the job named test, the check the rulesets require, and the native job of the Rust core", () => {
    expect(Object.keys(ci.jobs)).toEqual(["test", "native"]);
  });

  test("uses only GitHub-owned actions and oven-sh/setup-bun, the ones the repo's Actions policy allows", () => {
    const actions = Object.values(ci.jobs).flatMap((job) => job.steps.flatMap((step) => (step.uses ? [step.uses] : [])));
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action).toMatch(/^(actions\/|github\/|oven-sh\/setup-bun@)/);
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

  test("the test job installs the pinned toolchain before bun test, which builds the addon", () => {
    const job = ci.jobs.test!;
    expect(rustInstall(job)).toBeGreaterThanOrEqual(0);
    expect(rustInstall(job)).toBeLessThan(stepRunning(job, "bun test"));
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

  test("the three workflows are there", () => {
    expect(names.sort()).toEqual(["ci.yml", "dev-release.yml", "release.yml"]);
  });

  for (const name of names) {
    test(`${name} pins tmb's Bun version`, () => {
      const versions = bunVersions(parse(name));
      expect(versions.length).toBeGreaterThan(0);
      expect(new Set(versions)).toEqual(new Set(["1.4"]));
    });

    test(`${name} uses no npm token: trusted publishing authenticates`, () => {
      expect(text(name)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
    });
  }
});

/** The job's npm publish command, after the npm upgrade trusted publishing needs. */
function publishCommand(job: Job): string {
  const commands = runs(job);
  const upgrade = commands.indexOf("npm install -g npm@^11.5.1");
  const publish = commands.findIndex((command) => command.startsWith("npm publish"));
  expect(upgrade).toBeGreaterThanOrEqual(0);
  expect(publish).toBeGreaterThan(upgrade);
  expect(job.permissions?.["id-token"]).toBe("write");
  return commands[publish]!;
}

describe("dev-release.yml", () => {
  const dev = parse("dev-release.yml");

  test("runs on pushes to dev, and publishes only from dev when started by hand", () => {
    expect(dev.on.push).toEqual({ branches: ["dev"] });
    expect(dev.jobs.publish!.if).toBe("github.ref == 'refs/heads/dev'");
  });

  test("publishes the dev version under the dist-tag dev through trusted publishing", () => {
    const job = dev.jobs.publish!;
    expect(runs(job).some((command) => command.includes("bun scripts/dev-version.ts"))).toBe(true);
    expect(publishCommand(job)).toBe("npm publish --provenance --access public --tag dev");
    expect(text("dev-release.yml")).toContain('npm version "$VERSION" --no-git-tag-version');
    expect(text("dev-release.yml")).toContain("VERSION: ${{ steps.version.outputs.version }}");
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
    expect(release.jobs.publish!.needs).toEqual(["version", "test"]);
  });

  test("the tests run on the tag before the publish", () => {
    const commands = runs(release.jobs.test!);
    for (const command of ["bun install --frozen-lockfile", "bun run typecheck", "bun run lint:boundaries", "bun test"]) expect(commands).toContain(command);
  });

  test("publishes the tag's version under the channel's dist-tag through trusted publishing", () => {
    const job = release.jobs.publish!;
    expect(publishCommand(job)).toBe('npm publish --provenance --access public --tag "$DIST_TAG"');
    expect(job.env).toMatchObject({
      VERSION: "${{ needs.version.outputs.version }}",
      DIST_TAG: "${{ needs.version.outputs.dist_tag }}",
      CHANNEL: "${{ needs.version.outputs.channel }}",
    });
    expect(runs(job)).toContain('npm version "$VERSION" --no-git-tag-version --allow-same-version');
  });

  test("the version comes from the tag only: no step reads package.json's version", () => {
    expect(raw).not.toMatch(/package\.json|npm_package_version|npm pkg get/);
  });

  test("creates the GitHub release after the npm publish, a prerelease for an rc, with the notes command's notes", () => {
    const commands = runs(release.jobs.publish!);
    const publish = commands.findIndex((command) => command.startsWith("npm publish"));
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
