// Every program code-graph starts for type-based resolution starts in its own folder, not the
// caller's (rust/tools/src/spawn.rs), so what it reads there never depends on the repo indexed.
// The command line is run in a repo with stand-ins, which record the folder they start in.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath } from "../../src/index.ts";
import { withGraphFile } from "../lib/graph-file.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { REPO_ROOT } from "../lib/paths.ts";
import { gitRepo, RECORD_IGNORE, writeFiles } from "../lib/project.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(600_000);

const PROCESS_SCRIPT = path.join(REPO_ROOT, "src", "languages", "typescript", "process.ts");
const GIT = Bun.which("git")!;

beforeAll(async () => {
  ensureCliBinary();
  await installPinnedTools();
});

let scratch: string;
let bin: string;
let repo: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-start-folder-")));
  bin = path.join(scratch, "bin");
  repo = path.join(scratch, "repo");
  mkdirSync(bin);
  program("git", `exec '${GIT}' "$@"`);
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A shell program in the one folder of the PATH. */
function program(name: string, body: string): void {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs `code-graph <args>` in `cwd` with `PATH`, and returns what it printed; it must exit 0. */
async function run(args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const printed: string[] = [];
  const keep = (text: string) => void printed.push(text);
  const code = await runCli(args, { cwd, out: keep, err: keep, env: { PATH: bin, PWD: cwd, HOME: scratch, ...env } });
  expect({ code, printed: code === 0 ? "" : printed.join("\n") }).toEqual({ code: 0, printed: "" });
  return printed.join("\n");
}

/** What the repo's graph holds: how it was built, and its edges by their ends' names. */
function graph(): { layers: unknown[]; edges: unknown[] } {
  return withGraphFile(
    graphDbPath(repo),
    (db) => ({
      layers: db.query("SELECT strategy, strategy_note, built_with FROM layers").all(),
      edges: db
        .query(
          `SELECT s.path, s.qualified_name AS src, d.path AS dst_path, d.qualified_name AS dst, e.dst_name, e.kind, e.line, e.pos, e.call_state, e.strategy, e.reason
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id ORDER BY 1, 2, 7, 8, 5, 6, 4`,
        )
        .all(),
    }),
    { readOnly: true },
  );
}

const TYPESCRIPT_REPO = {
  ".gitignore": RECORD_IGNORE,
  "tsconfig.json": "{}\n",
  "src/shop.ts": 'import { Cart } from "./cart.ts";\nexport function total(cart: Cart): number {\n  return cart.sum();\n}\n',
  "src/cart.ts": "export class Cart {\n  sum(): number {\n    return 1;\n  }\n}\n",
};
/** The call `cart.sum()`, which only a type resolves. */
const TYPED_CALL = expect.objectContaining({ src: "total", dst: "Cart.sum", call_state: "resolved", strategy: "type-based" });

describe("the TypeScript compiler's process", () => {
  beforeEach(() => symlinkSync(process.execPath, path.join(bin, "bun")));

  test("on Bun, it starts in its script's folder, without the repo's bunfig.toml and .env", async () => {
    const preloaded = path.join(scratch, "preloaded");
    const seen = path.join(scratch, "seen.json");
    gitRepo(repo, {
      ...TYPESCRIPT_REPO,
      "bunfig.toml": 'preload = ["./preload.js"]\n',
      "preload.js": `require("node:fs").writeFileSync(${JSON.stringify(preloaded)}, "");\n`,
      ".env": "START_FOLDER_MARK=repo\n",
    });
    const scripts = path.join(scratch, "scripts");
    const script = path.join(scripts, "process.ts");
    mkdirSync(scripts);
    const record = `{ cwd: process.cwd(), mark: process.env.START_FOLDER_MARK ?? null }`;
    writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(${record}));\nawait import(${JSON.stringify(PROCESS_SCRIPT)});\n`);
    await run(["index"], repo, { CODE_GRAPH_TYPESCRIPT_SCRIPT: script });
    expect(graph().edges).toContainEqual(TYPED_CALL);
    expect(existsSync(preloaded)).toBe(false);
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({ cwd: scripts, mark: null });
  });

  test("a relative PATH entry and a relative repo give the graph the absolute ones give", async () => {
    gitRepo(repo, TYPESCRIPT_REPO);
    await run(["index", "--repo", repo], scratch);
    const absolute = graph();
    expect(absolute.edges).toContainEqual(TYPED_CALL);
    rmSync(path.dirname(graphDbPath(repo)), { recursive: true });
    // git starts in the repo, so it is found by an absolute folder; `bun` only by the relative one.
    const gitOnly = path.join(scratch, "git-only");
    mkdirSync(gitOnly);
    symlinkSync(path.join(bin, "git"), path.join(gitOnly, "git"));
    await run(["index", "--repo", "repo"], scratch, { PATH: ["bin", gitOnly].join(path.delimiter) });
    expect(graph()).toEqual(absolute);
  });
});

test("each tool's version check, and `go env`, start in the program's folder", async () => {
  gitRepo(repo, {
    ".gitignore": RECORD_IGNORE,
    "a.go": "package a\n",
    "a.rs": "fn a() {}\n",
    "a.c": "int a(void) { return 1; }\n",
    "A.java": "class A {}\n",
    "a.py": "def a(): pass\n",
  });
  const starts = path.join(scratch, "starts");
  const reports: Record<string, string> = {
    go: `[ "$1" = env ] && echo '{"GOVERSION":"go1.27.5"}' || echo 'go version go1.27.5 linux/amd64'`,
    java: `echo 'openjdk version "25.0.1"' >&2`,
    clangd: "echo 'clangd version 23.1.0'",
    "rust-analyzer": "echo 'rust-analyzer 1.100.1 (20ddd0171 2026-11-25)'",
    pyrefly: "echo 'pyrefly 1.5.3'",
    ty: "echo 'ty 1.5.0'",
  };
  for (const [name, report] of Object.entries(reports)) program(name, `echo "${name} $1 $(pwd -P)" >> '${starts}'\n${report}`);
  await run(["tools"], repo);
  const started = readFileSync(starts, "utf8").trim().split("\n");
  for (const start of ["go version", "go env", "java -version", "clangd --version", "rust-analyzer --version", "pyrefly --version", "ty --version"]) {
    expect(started).toContain(`${start} ${bin}`);
  }
  expect(started.filter((start) => !start.endsWith(` ${bin}`))).toEqual([]);
});

test("with the state folder inside the repo, rustc is not asked for its version, by a build or by a check that the layer is current", async () => {
  gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}\nstate/\n`, "Cargo.toml": '[package]\nname = "one"\nversion = "0.1.0"\n', "src/lib.rs": "pub fn a() {\n    b();\n}\nfn b() {}\n" });
  const starts = path.join(scratch, "starts");
  program("rustc", `echo "rustc $1 $(pwd -P)" >> '${starts}'\necho 'rustc 1.100.1'`);
  program("rust-analyzer", `echo "rust-analyzer $1 $(pwd -P)" >> '${starts}'\necho 'rust-analyzer 1.100.1 (20ddd0171 2026-11-25)'`);
  const state = path.join(repo, "state");
  mkdirSync(state);
  const env = { CODE_GRAPH_STATE_DIR: state };
  await run(["index"], repo, env);
  const { strategy_note } = graph().layers[0] as { strategy_note: string };
  expect(strategy_note).toContain(`rust-analyzer cannot run (the state folder ${state} is inside the repo being indexed, ${repo};`);
  expect(await run(["index"], repo, env)).toContain("nothing to build");
  // The tool's copy is found by its version, asked in the folder that holds it.
  expect([...new Set(readFileSync(starts, "utf8").trim().split("\n"))]).toEqual([`rust-analyzer --version ${bin}`]);
});

describe("Pyrefly's settings", () => {
  let started: string;
  beforeEach(() => {
    started = path.join(scratch, "started");
    symlinkSync(realpathSync(pyrefly()), path.join(bin, "pyrefly"));
    program("conda", `echo conda >> '${started}'; exit 1`);
  });

  /** An interpreter that records its start, at `rel` in the test's folder. */
  function interpreter(rel: string): string {
    const file = path.join(scratch, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho "$0" >> '${started}'\nexit 1\n`);
    chmodSync(file, 0o755);
    return file;
  }

  /** The repo's settings, and one call of an installed package's function. */
  const python = (settings: Record<string, string>): Record<string, string> => ({
    ".gitignore": RECORD_IGNORE,
    "app/__init__.py": "",
    "app/main.py": "import extpkg\n\n\ndef main() -> None:\n    extpkg.go()\n",
    ...settings,
  });
  const layer = (): { strategy: string; strategy_note: string | null } => graph().layers[0] as { strategy: string; strategy_note: string | null };

  test.each([
    ["an absolute interpreter in pyrefly.toml", (file: string) => ({ "pyrefly.toml": `python-interpreter-path = "${file}"\n` })],
    ["an absolute interpreter in pyproject.toml", (file: string) => ({ "pyproject.toml": `[tool.pyrefly]\npython-interpreter-path = "${file}"\n` })],
    ["a relative interpreter", () => ({ "pyrefly.toml": 'python-interpreter-path = "../named/python"\n' })],
    ["an interpreter in a nested pyrefly.toml", (file: string) => ({ "app/pyrefly.toml": `python-interpreter-path = "${file}"\n` })],
    ["a conda environment", () => ({ "pyrefly.toml": 'conda-environment = "web"\n' })],
    ["an interpreter's name on the PATH", () => ({ "pyrefly.toml": 'fallback-python-interpreter-name = "named"\n' })],
    ["a command that finds the interpreter", (file: string) => ({ "pyrefly.toml": `python-interpreter-find-command = ["${file}"]\n` })],
  ])("%s is not started, and freshness says no environment was found", async (_, settings) => {
    interpreter("bin/named");
    gitRepo(repo, python(settings(interpreter("named/python"))));
    await run(["index"], repo);
    expect(existsSync(started)).toBe(false);
    expect(layer().strategy_note).toContain("no Python environment found");
  });

  const BUILD_SYSTEM = (file: string) => `build-system = { type = "custom", command = ["${file}"], repo-root = "." }\n`;
  const SCRIPT_COMMAND = (file: string) => `script-command = ["${file}"]\n`;
  test.each([
    ["a build system in pyrefly.toml", "pyrefly.toml", BUILD_SYSTEM],
    ["a build system in pyproject.toml", "pyproject.toml", (file: string) => `[tool.pyrefly]\n${BUILD_SYSTEM(file)}`],
    ["a build system in a subfolder's pyrefly.toml", "app/pyrefly.toml", BUILD_SYSTEM],
    ["a script's command in pyrefly.toml", "pyrefly.toml", SCRIPT_COMMAND],
    ["a script's command in pyproject.toml", "pyproject.toml", (file: string) => `[tool.pyrefly]\n${SCRIPT_COMMAND(file)}`],
    ["a script's command in a subfolder's pyrefly.toml", "app/pyrefly.toml", SCRIPT_COMMAND],
    ["a script's command in an extended file", "pyrefly.toml", (file: string) => {
      writeFiles(scratch, { "more.toml": SCRIPT_COMMAND(file) });
      return `extends = "${path.join(scratch, "more.toml")}"\n`;
    }],
  ])("%s is not started, and the note names the settings file", async (_, file, settings) => {
    const script = "# /// script\n# dependencies = []\n# ///\ndef one() -> int:\n    return 1\n\n\none()\n";
    gitRepo(repo, python({ [file]: settings(interpreter("named/command")), "app/script.py": script }));
    await run(["index"], repo);
    expect(existsSync(started)).toBe(false);
    expect(layer().strategy_note).toContain(`${file} names a program for Pyrefly to start`);
    expect(graph().edges).toContainEqual(expect.objectContaining({ dst: "one", call_state: "resolved", strategy: "name-based" }));
  });

  test.each([
    ["virtual environment", "pyvenv.cfg", (env: string) => `python-interpreter-path = "${env}/bin/python"\n`],
    ["conda environment", "conda-meta/history", () => 'conda-environment = "web"\n'],
  ])("a call into a package of the %s they name is external, and its interpreter is not started", async (_, mark, settings) => {
    interpreter("envs/web/bin/python");
    const env = path.join(scratch, "envs", "web");
    const site = path.join(env, "lib", "python3.12", "site-packages");
    writeFiles(env, { [mark]: "" });
    writeFiles(site, { "extpkg/__init__.py": "def go() -> None: ...\n", "extpkg-1.0.dist-info/METADATA": "Name: extpkg\n" });
    writeFiles(scratch, { ".conda/environments.txt": `${env}\n` });
    gitRepo(repo, python({ "pyrefly.toml": settings(env) }));
    await run(["index"], repo);
    expect(existsSync(started)).toBe(false);
    expect(graph().edges).toContainEqual(expect.objectContaining({ src: "main", dst_name: "go", call_state: "external", strategy: "type-based" }));
  });
});
