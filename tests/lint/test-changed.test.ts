// What scripts/test-changed.ts picks for a change, on small made-up repos, and that its table has a
// row for each crate and language folder of this one, and a way to each test file, so a new one is
// not silently untested.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXTRACTOR_VERSION } from "../../src/native/constants.ts";
import { COVERS, FIXED_SET, jobsFor, LEFT_OUT, missingRows, MOST_SHARDS, needsOf, SECONDS, select, shardsOf, unreachedTests } from "../../scripts/test-changed.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "test-changed.ts");
const unit = (name: string): string => `tests/unit/${name}.test.ts`;

describe("the table", () => {
  test("has a row for each crate, each language of the extractor and each folder of src/languages", () => {
    expect(missingRows(ROOT)).toEqual([]);
  });

  test("names only paths and test files that exist", () => {
    const paths = Object.keys(COVERS).filter((key) => ![key, `${key}.rs`, `${key}.ts`].some((file) => existsSync(path.join(ROOT, file))));
    // One row covers the files whose names start with it.
    expect(paths).toEqual(["rust/cli/src/build", "rust/tools/src/python"]);
    const tests = [...new Set([...Object.values(COVERS).flat(), ...FIXED_SET])].map(unit);
    expect(tests.filter((file) => !existsSync(path.join(ROOT, file)))).toEqual([]);
  });

  test("leads to each test file of tests/unit, or LEFT_OUT says why not", () => {
    const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" });
    expect(listed.status).toBe(0);
    const files = listed.stdout.split("\0").filter((file) => file && existsSync(path.join(ROOT, file)));
    // A file here: add it to the row of the code it tests, or to LEFT_OUT with its reason.
    expect(unreachedTests(files, ROOT)).toEqual([]);
    // Each file left out is one that nothing reaches.
    expect(unreachedTests(files, ROOT, {})).toEqual(Object.keys(LEFT_OUT).map(unit).sort());
    expect(Object.values(LEFT_OUT).filter((why) => !why.trim())).toEqual([]);
  });

  test.each([
    ["rust/extract/src/rust/test_marks.rs", ["rust-test-marks"]],
    ["rust/extract/src/typescript/load.rs", ["dynamic-imports", "run-scripts"]],
    ["rust/extract/src/typescript/files.rs", ["dynamic-imports", "run-scripts"]],
    ["rust/extract/src/python/reads.rs", ["value-references"]],
    ["rust/resolve/src/resolver.rs", ["folder-imports", "dynamic-imports", "type-uses", "typescript/holder-defaults"]],
    ["rust/read/src/card.rs", ["type-uses"]],
    ["rust/read/src/impact.rs", ["type-uses"]],
    ["rust/read/src/dead_code.rs", ["type-uses"]],
    ["rust/read/src/diff.rs", ["type-uses"]],
    ["rust/read/src/layer.rs", ["type-uses"]],
    ["rust/build/src/layer.rs", ["type-uses", "value-references", "path-constants", "python-holder-defaults", "rust-macro-calls"]],
    ["rust/build/src/tool_edges.rs", ["python-holder-defaults", "rust-macro-calls"]],
    ["rust/resolve/src/paths.rs", ["path-constants"]],
    ["rust/extract/src/typescript/mod.rs", ["value-references", "typescript/holder-defaults"]],
    ["src/languages/typescript/tool.ts", ["value-references"]],
    ["src/languages/typescript/rules/member.ts", ["typescript/holder-defaults"]],
    ["src/languages/typescript/rules/parameter.ts", ["typescript/holder-defaults"]],
    ["src/languages/typescript/rules/value.ts", ["typescript/holder-defaults"]],
    ["rust/extract/src/typescript/scope.rs", ["typescript/holder-defaults"]],
    ["rust/read/src/areas.rs", ["test-code-from-areas", "rust-test-marks"]],
    ["rust/read/src/scope.rs", ["scope-folder-anchor"]],
  ])("a change to %s picks %j", (file, names) => {
    expect([...select([file], ROOT).tests.keys()]).toEqual(expect.arrayContaining(names.map(unit)));
  });

  test.each([
    ...["bash", "go", "java", "python", "rust", "typescript"].map((language) => [language, ["native/resolve", "native/build", "native/knowledge-recheck"]] as const),
    ...["c", "cpp", "perl", "settings", "sql"].map((language) => [language, ["native/resolve", "native/build"]] as const),
  ])("a change to any file of the %s extractor picks the tests whose saved answers hold what it finds: %j", (language, names) => {
    const folder = `rust/extract/src/${language}`;
    const files = readdirSync(path.join(ROOT, folder), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".rs"));
    expect(files).not.toEqual([]);
    for (const file of files) {
      const changed = `${folder}/${file.split(path.sep).join("/")}`;
      expect([...select([changed], ROOT).tests.keys()], changed).toEqual(expect.arrayContaining(names.map(unit)));
    }
  });

  test.each([
    ["docs/USAGE.md", ["cli/diff", "tool-cannot-run"]],
    ["src/languages/typescript/README.md", ["tool-cannot-run"]],
    // No test reads it: what one read moved to docs/USAGE.md.
    ["README.md", []],
  ])("a change of the page %s alone picks the tests that read it: %j", (page, names) => {
    expect([...select([page], ROOT).tests.keys()].sort()).toEqual(names.map(unit).sort());
  });

  test("a new extractor version picks each test whose saved answers hold it", () => {
    // Held under the version's own name, or as the column of a stored row, written in either form.
    const holds = new RegExp(`"EXTRACTOR_VERSION": |\\|${EXTRACTOR_VERSION}\\||"extractor": ?${EXTRACTOR_VERSION}\\b`);
    const folder = path.join(ROOT, "tests", "fixtures", "expected");
    const saved = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".json") && holds.test(readFileSync(path.join(folder, file), "utf8")));
    const holders = saved.map((file) => `tests/${file.split(path.sep).join("/").replace(/\.json$/, ".test.ts")}`);
    // The holders known today, so a form this no longer reads shows.
    expect(holders).toEqual(expect.arrayContaining(["native/build", "native/build-types", "native/cli-parity"].map(unit)));
    for (const file of ["rust/read/src/layer.rs", "src/native/constants.ts"]) {
      expect(readFileSync(path.join(ROOT, file), "utf8")).toMatch(new RegExp(`const EXTRACTOR_VERSION.* = ${EXTRACTOR_VERSION};`));
      expect([...select([file], ROOT).tests.keys()], file).toEqual(expect.arrayContaining(holders));
    }
  });

  test("a change of the tool list picks each test whose saved answers hold it", () => {
    const file = "rust/cli/src/tools.json";
    const tools = (JSON.parse(readFileSync(path.join(ROOT, file), "utf8")) as { name: string }[]).map((tool) => tool.name);
    // Its texts are saved as a digest, so a file that names every tool is taken to hold the list.
    const saved = readdirSync(path.join(ROOT, "tests", "fixtures"), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".json"))
      .map((name) => `tests/fixtures/${name.split(path.sep).join("/")}`)
      .filter((name) => {
        const text = readFileSync(path.join(ROOT, name), "utf8");
        return tools.every((tool) => text.includes(tool));
      });
    const holders = [...select(saved, ROOT).tests.keys()];
    expect(holders).toEqual(expect.arrayContaining(["native/graph-session", "native/mcp-parity"].map(unit)));
    expect([...select([file], ROOT).tests.keys()]).toEqual(expect.arrayContaining(holders));
  });

  test("a crate whose cargo tests need a language tool gets it, with no bun test picked", () => {
    const needs = (crate: string) => Object.entries(needsOf({ crates: new Set([crate]), tests: new Map(), untested: [] }, ROOT)).filter(([, wanted]) => wanted).map(([need]) => need);
    expect(needs("code-graph-build")).toEqual(["python"]);
    expect(needs("code-graph-read")).toEqual([]);
  });
});

test("the Python benchmark's ground truth refuses a Python below 3.12, by a plain message", () => {
  const script = path.join(ROOT, "tests", "benchmark", "python_ground_truth.py");
  const as = (minor: number) => {
    const code = `import runpy, sys; sys.version_info = (3, ${minor}, 0, "final", 0); runpy.run_path(sys.argv[1])`;
    const run = spawnSync("python3", ["-I", "-c", code, script], { input: '{"files": {}}', encoding: "utf8" });
    return { status: run.status, out: run.stdout, err: run.stderr };
  };
  expect(as(11)).toEqual({ status: 1, out: "", err: "the Python benchmark needs Python 3.12 or later, but this is Python 3.11: put a newer python3 first on PATH\n" });
  expect(as(12)).toEqual({ status: 0, out: '{"version": "3.12.0", "files": {}}', err: "" });
});

describe("the shards", () => {
  const COMPILER_FAILURES = [unit("typescript/compiler-failures-bun"), unit("typescript/compiler-failures-node")];
  const TABLE = [...new Set([...Object.values(COVERS).flat(), ...FIXED_SET])].map(unit);
  const secondsOf = (files: string[]): number => files.reduce((sum, file) => sum + (SECONDS[file.replace(/^tests\/|\.test\.ts$/g, "")] ?? 1), 0);

  test("each picked test runs in exactly one, whatever is picked and in whatever order", () => {
    const made = (count: number): string[] => Array.from({ length: count }, (_, i) => unit(`made-${i}`));
    const picks = [[], made(1), made(59), made(61), made(500), [COMPILER_FAILURES[0]!], COMPILER_FAILURES, [...made(3), unit("graph"), unit("pyrefly-tool"), "tests/lint/test-changed.test.ts"], TABLE, ...Object.values(COVERS).map((row) => row.map(unit))];
    for (const pick of picks) {
      const shards = shardsOf(pick);
      expect(shards.flat().sort()).toEqual([...new Set(pick)].sort());
      expect(shards.every((shard) => shard.length > 0)).toBe(true);
      expect(shards.length).toBeLessThanOrEqual(MOST_SHARDS);
      expect(shardsOf([...pick].reverse())).toEqual(shards);
    }
  });

  test("a change of every file of the table splits into shards of about the same time", () => {
    const seconds = shardsOf(TABLE).map(secondsOf);
    expect(seconds).toHaveLength(MOST_SHARDS);
    expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(10);
  });

  test.each([
    "rust/tools/src/marked.rs",
    "rust/tools/src/typescript.rs",
    "src/languages/typescript/failures.ts",
    "src/languages/typescript/process.ts",
    "src/languages/typescript/projects.ts",
    "src/languages/typescript/tool.ts",
    "tests/unit/typescript/compiler-failures.ts",
  ])("a change to %s runs the compiler's failures on each runtime, in two shards", (file) => {
    const shards = shardsOf(select([file], ROOT).tests.keys());
    const holding = COMPILER_FAILURES.map((name) => shards.findIndex((shard) => shard.includes(name)));
    expect(holding).not.toContain(-1);
    expect(new Set(holding).size).toBe(2);
  });

  test("a small pick takes one machine", () => {
    expect(shardsOf([unit("near-names"), unit("impact")])).toEqual([[unit("impact"), unit("near-names")]]);
  });

  test("the times name only test files that exist", () => {
    expect(Object.keys(SECONDS).filter((name) => !existsSync(path.join(ROOT, "tests", `${name}.test.ts`)))).toEqual([]);
  });

  test("a job has something to run when its part of the pick is not empty; tests that call nothing of the Rust core need no build of it", () => {
    const picked = (crates: string[], tests: string[]) => jobsFor({ crates: new Set(crates), tests: new Map(tests.map((name) => [name, new Set(["changed"])])), untested: [] });
    expect(picked([], [])).toEqual({ core: "false", cargo: "false", crates: "", tests: "false", shards: "[]" });
    expect(picked(["b", "a"], [])).toEqual({ core: "false", cargo: "true", crates: "a b", tests: "false", shards: "[]" });
    expect(picked([], ["tests/lint/links.test.ts", "tests/unit/release/workflows.test.ts"])).toMatchObject({ core: "false", tests: "true", shards: '["1/1"]' });
    expect(picked([], [unit("graph"), unit("pyrefly-tool")])).toMatchObject({ core: "true", tests: "true", shards: '["1/2","2/2"]' });
  });
});

describe("in a made-up repo", () => {
  let repo: string;

  const git = (...args: string[]): void => {
    const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
    if (done.status !== 0) throw new Error(done.stderr);
  };
  function write(files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    }
  }
  /** Runs the script with --list on what is changed since the first commit. */
  function list(base = "base", env: Record<string, string> = {}): { status: number | null; out: string; err: string; picked: Record<string, string> } {
    const { GITHUB_OUTPUT: _, ...inherited } = process.env;
    const run = spawnSync(process.execPath, [SCRIPT, base, "--list"], { cwd: repo, encoding: "utf8", env: { ...inherited, ...env } });
    return { status: run.status, out: run.stdout, err: run.stderr, picked: Object.fromEntries([...run.stdout.matchAll(/^ {2}(\S.*?) {2}\((.*)\)$/gm)].map((match) => [match[1]!, match[2]!])) };
  }
  /** Runs one job's part of what is changed since the first commit. */
  function part(...args: string[]): { status: number | null; out: string; err: string } {
    const run = spawnSync(process.execPath, [SCRIPT, "base", ...args], { cwd: repo, encoding: "utf8" });
    return { status: run.status, out: run.stdout, err: run.stderr };
  }
  /** The files of the made-up repo, by what each is for. */
  const FILES: Record<string, string> = {
    "package.json": "{}",
    "README.md": "# Shop\n",
    "rust/read/Cargo.toml": '[package]\nname = "code-graph-read"\n',
    "rust/read/src/near.rs": "",
    "rust/read/src/error.rs": "",
    "rust/extract/Cargo.toml": '[package]\nname = "code-graph-extract"\n',
    "rust/extract/src/python/mod.rs": "",
    "src/shop.ts": "export const price = 1;\n",
    "src/cart.ts": 'import { price } from "./shop.ts";\nexport const total = price;\n',
    "src/types.ts": "export type Price = number;\n",
    "tests/lib/git.ts": "export const git = 1;\n",
    "tests/unit/helper.ts": "export const help = 1;\n",
    "tests/fixtures/orders/one.json": "{}",
    "tests/fixtures/expected/unit/orders.json": "{}",
    ...Object.fromEntries([...FIXED_SET, "near-names", "native/lookup-symbol", "native/python"].map((name) => [unit(name), ""])),
    [unit("cart")]: 'import { total } from "../../src/cart.ts";\nimport type { Price } from "../../src/types.ts";\nconsole.log(total as Price);\n',
    [unit("orders")]: 'import { help } from "./helper.ts";\nconsole.log(help, ["fixtures", "orders"], "go.mod");\n',
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "code-graph-test-changed-"));
    write(FILES);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("tag", "base");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("a changed crate runs its own cargo tests and the bun tests of its longest row", () => {
    write({ "rust/read/src/near.rs": "// new" });
    expect(list().picked).toEqual({ "cargo test -p code-graph-read": "the crate changed", [unit("near-names")]: "covers rust/read/src/near" });
  });

  test("a file of a crate with no row of its own runs the crate's row", () => {
    write({ "rust/read/src/error.rs": "// new" });
    expect(list().picked[unit("native/lookup-symbol")]).toBe("covers rust/read");
  });

  test("a changed language of the extractor runs that language's tests", () => {
    write({ "rust/extract/src/python/mod.rs": "// new" });
    expect(list().picked).toEqual({ "cargo test -p code-graph-extract": "the crate changed", [unit("native/python")]: "covers rust/extract/src/python" });
  });

  test("a changed src/ file runs the tests that import it, through another file too; a type alone runs none", () => {
    write({ "src/shop.ts": "export const price = 2;\n" });
    expect(list().picked).toEqual({ [unit("cart")]: "imports src/shop.ts" });
    git("commit", "-qam", "shop");
    git("tag", "shop");
    write({ "src/types.ts": "export type Price = bigint;\n" });
    expect(list("shop").picked).toEqual({});
  });

  test("a changed test file, committed or not, runs", () => {
    write({ [unit("cart")]: `${FILES[unit("cart")]}// new\n` });
    git("commit", "-qam", "cart");
    write({ [unit("new")]: "" });
    expect(list().picked).toEqual({ [unit("cart")]: "changed", [unit("new")]: "changed" });
  });

  test("a frozen answer, a fixture and a helper run the tests that read them", () => {
    for (const [file, why] of [
      ["tests/fixtures/expected/unit/orders.json", "reads tests/fixtures/expected/unit/orders.json"],
      ["tests/fixtures/orders/one.json", "reads tests/fixtures/orders/one.json"],
      ["tests/unit/helper.ts", "imports tests/unit/helper.ts"],
    ] as const) {
      write({ [file]: `${FILES[file]}\n` });
      expect(list().picked).toEqual({ [unit("orders")]: why });
      write({ [file]: FILES[file]! });
    }
  });

  test("what any test can depend on runs the fixed set, never the whole suite", () => {
    for (const file of ["package.json", "tests/lib/git.ts"]) {
      write({ [file]: `${FILES[file]}\n` });
      expect(Object.keys(list().picked).sort()).toEqual(FIXED_SET.map(unit).sort());
      write({ [file]: FILES[file]! });
    }
  });

  test("a helper that too many tests import runs the fixed set", () => {
    write(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [unit(`many-${i}`), 'import { help } from "./helper.ts";\nconsole.log(help);\n'])));
    git("add", "-A");
    git("commit", "-qm", "many");
    git("tag", "many");
    write({ "tests/unit/helper.ts": "export const help = 2;\n" });
    expect(Object.keys(list("many").picked).sort()).toEqual(FIXED_SET.map(unit).sort());
  });

  test("prose alone picks nothing, and says so", () => {
    write({ "README.md": "# Shops\n" });
    const run = list();
    expect(run.status).toBe(0);
    expect(run.picked).toEqual({});
    expect(run.out).toContain("no test picked for README.md");
    expect(run.out).toContain("0 test files and 0 crates; needs nothing built or installed");
  });

  test("a deleted file is no error", () => {
    git("rm", "-q", unit("cart"), "src/cart.ts");
    expect(list()).toMatchObject({ status: 0, picked: {} });
  });

  test("a shard runs its own tests and no cargo test, and a failure in it fails", () => {
    const config = "tests/lint/bunfig.toml";
    const ok = 'import { test } from "bun:test";\ntest("fine", () => {});\n';
    write({ [config]: "", "rust/read/src/near.rs": "// new", [unit("near-names")]: ok, [unit("cart")]: ok });
    const run = part("--shard", "1/1");
    expect(run.out).toContain("$ bun test ./tests/unit/cart.test.ts ./tests/unit/near-names.test.ts");
    expect(run.out).not.toContain("cargo test");
    expect({ status: run.status, err: run.status === 0 ? "" : run.err }).toEqual({ status: 0, err: "" });
    write({ [unit("cart")]: ok.replace("{}", '{ throw new Error("broken"); }') });
    expect(part("--shard", "1/1").status).toBe(1);
  });

  test("a shard that the pick does not make, or two parts at once, is refused", () => {
    write({ [unit("cart")]: "// new" });
    expect(part("--shard", "2/2")).toMatchObject({ status: 1, err: expect.stringContaining("there is no shard '2/2': the picked tests are split into 1") });
    expect(part("--shard", "1/1", "--crates")).toMatchObject({ status: 1, err: expect.stringContaining("name one base ref") });
  });

  test("the crates' part runs no bun test", () => {
    write({ [unit("cart")]: "// new" });
    const run = part("--crates");
    expect(run.status).toBe(0);
    expect(run.out).toContain("0 test files and 0 crates");
    expect(run.out).not.toContain("$ bun test");
  });

  test("a workflow step gets the tools the picked tests need, and which jobs have something to run", () => {
    const output = path.join(repo, "..", `${path.basename(repo)}-output`);
    writeFileSync(output, "");
    try {
      write({ "tests/unit/helper.ts": "export const help = 2;\n" });
      list("base", { GITHUB_OUTPUT: output });
      expect(readFileSync(output, "utf8")).toBe("java=false\ngo=true\npython=false\nclangd=false\nrust-analyzer=false\nhono=false\ncore=true\ncargo=false\ncrates=\ntests=true\nshards=[\"1/1\"]\n");
    } finally {
      rmSync(output, { force: true });
    }
  });

  test("a base that is no commit fails, naming it", () => {
    const run = list("origin/gone");
    expect(run.status).toBe(1);
    expect(run.err).toContain("the base ref 'origin/gone' does not resolve to a commit");
  });

  test("a new test file is unreached until a row, an import, a fixture or LEFT_OUT has it; a test helper is no way to it", () => {
    write({ [unit("lonely")]: 'import { help } from "./helper.ts";\nconsole.log(help);\n' });
    const files = [...Object.keys(FILES), unit("lonely")];
    expect(unreachedTests(files, repo)).toEqual([unit("lonely")]);
    expect(unreachedTests(files, repo, { lonely: "a reason" })).toEqual([]);
    write({ [unit("lonely")]: 'import { price } from "../../src/shop.ts";\nconsole.log(price);\n' });
    expect(unreachedTests(files, repo)).toEqual([]);
  });

  test("a new crate or language folder has no row", () => {
    write({ "rust/billing/Cargo.toml": '[package]\nname = "billing"\n', "src/languages/ruby/README.md": "", "rust/extract/src/ruby/mod.rs": "" });
    expect(missingRows(repo)).toEqual(["rust/billing", "rust/extract/src/ruby", "src/languages/ruby"]);
  });
});
