// The note of a language tool that fails (rust/tools/src/quoted.rs; docs/CODE_GRAPH.md, "Where a
// language's tool comes from"): with a state folder and a repo whose paths are longer than what the
// note keeps of an error, and hold spaces, it still gives the tool's reason, and never the path of
// code-graph's scratch copy. Every language's tool is asked, each a stand-in that fails with an error
// naming a file by its whole path before the reason.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, openGraphDb } from "../../src/index.ts";
import { errorText } from "../../src/languages/typescript/failures.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { dependencyFolder } from "../lib/pinned-tools.ts";
import { privateStateDir } from "../lib/private-folder.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(120_000);

const REASON = "the disk went away";
/** Folders whose path is longer than the error a note keeps, their names with spaces; SQLite opens no file whose path is over 512. */
const DEEP = Array.from({ length: 3 }, (_, i) => `a long folder with a plain name ${i} ${"x".repeat(60)}`).join("/");

/** What a stand-in does: its answer to the question of its version, and how it fails when it is run. */
const FAILS = `const said = process.cwd() + "/src/one.x: ${REASON}";`;
const ON_STDERR = `${FAILS} console.error("Error: cannot read " + said); process.exit(1);`;
/** A language server that answers each request with an error. */
const AS_SERVER = `${FAILS}
let heard = "";
process.stdin.on("data", (data) => {
  heard += data;
  for (let found = null; (found = /"id":(\\d+)/.exec(heard)) !== null; heard = heard.slice(found.index + found[0].length)) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: Number(found[1]), error: { code: 1, message: "cannot read " + said } });
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
  }
});`;

type Tool = { who: string; files: Record<string, string>; program: string; versionArg: string; version: string; run: string; python?: string };
const TOOLS: Tool[] = [
  { who: "python: Pyrefly", files: { "a.py": "def f():\n    f()\n" }, program: "pyrefly", versionArg: "--version", version: "pyrefly 1.5.3", run: ON_STDERR, python: "pyrefly" },
  { who: "python: ty", files: { "a.py": "def f():\n    f()\n" }, program: "ty", versionArg: "--version", version: "ty 1.5.0", run: AS_SERVER, python: "ty" },
  { who: "java: javac", files: { "A.java": "class A { int f() { return f(); } }\n" }, program: "java", versionArg: "-version", version: 'openjdk version "27"', run: ON_STDERR },
  { who: "c, cpp: clangd", files: { "a.c": "int f(void) { return f(); }\n" }, program: "clangd", versionArg: "--version", version: "clangd version 20.1.0", run: AS_SERVER },
  {
    who: "rust: rust-analyzer",
    files: { "Cargo.toml": '[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\n', "src/lib.rs": "pub fn f() { f() }\n" },
    program: "rust-analyzer",
    versionArg: "--version",
    version: "rust-analyzer 1.95.0 (abc 2026-01-01)",
    run: ON_STDERR,
  },
  { who: "typescript, tsx, javascript: the TypeScript compiler", files: { "a.ts": "export function f(): void {\n  f();\n}\n" }, program: "node", versionArg: "--no-version", version: "", run: ON_STDERR },
  {
    who: "go: Go's type checker (go/types)",
    files: { "go.mod": "module a.test/a\n\ngo 1.22\n", "a.go": "package a\n\nfunc F() { F() }\n" },
    program: "go",
    versionArg: "version",
    version: "go version go1.22.0 stubos/stubarch",
    // Its build of the helper writes a helper that fails.
    run: `const { chmodSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "env") console.log(process.argv[3] === "-json" ? JSON.stringify({ GOVERSION: "go1.22.0", GOHOSTOS: "stubos", GOHOSTARCH: "stubarch", GOROOT: "/", GOCACHE: "/" }) : "");
else {
  const out = process.argv[process.argv.indexOf("-o") + 1];
  writeFileSync(out, ${JSON.stringify(`#!${process.execPath}\n${ON_STDERR}\n`)});
  chmodSync(out, 0o755);
}`,
  },
];

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-error-notes-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("a tool that fails with a long path before its reason", () => {
  for (const tool of TOOLS) {
    test(tool.who, async () => {
      const repo = path.join(scratch, DEEP, "repo");
      const above = privateStateDir();
      const stateDir = path.join(above, DEEP, "state");
      const bin = path.join(scratch, "bin");
      for (const dir of [repo, bin, path.join(stateDir, "tools")]) mkdirSync(dir, { recursive: true });
      expect(Math.min(repo.length, stateDir.length)).toBeGreaterThan(300);
      const commit = gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}build/\n`, ...tool.files });
      if (tool.program === "clangd") {
        mkdirSync(path.join(repo, "build"));
        writeFileSync(path.join(repo, "build", "compile_commands.json"), JSON.stringify([{ directory: repo, file: "a.c", arguments: ["cc", "-c", "a.c"] }]));
      }
      if (tool.program === "node") cpSync(realpathSync(dependencyFolder("typescript5")), path.join(stateDir, "tools", "typescript"), { recursive: true });
      const version = `if (process.argv[2] === ${JSON.stringify(tool.versionArg)}) { console.log(${JSON.stringify(tool.version)}); console.error(${JSON.stringify(tool.version)}); process.exit(0); }`;
      // The compiler's process runs in its script's folder: its stand-in names a file of the repo.
      const run = tool.program === "node" ? tool.run.replace("process.cwd()", JSON.stringify(repo)) : tool.run;
      writeFileSync(path.join(bin, tool.program), `#!${process.execPath}\n${version}\n${run}\n`);
      chmodSync(path.join(bin, tool.program), 0o755);
      if (tool.python !== undefined) setEnv("CODE_GRAPH_PYTHON_TOOL", tool.python);
      const db = openGraphDb(repo, null);
      try {
        const { actionableNote } = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places: { searchPath: bin, stateDir, program: "code-graph" } });
        expect(actionableNote).toStartWith(tool.who);
        expect(actionableNote).toContain(`: ${REASON}`);
        expect(actionableNote).not.toContain(path.join(stateDir, "scratch"));
      } finally {
        db.close();
        rmSync(above, { recursive: true, force: true });
      }
    });
  }
});

test("an error inside the compiler's process keeps its reason after a long path, and is cut without one", () => {
  for (const written of [`'/${DEEP}/a.ts'`, `/${"folder/".repeat(60)}a.ts`]) expect(errorText(new Error(`cannot read ${written}: ${REASON}`))).toBe(`Error: cannot read ${written}: ${REASON}`);
  expect(errorText(new Error("x".repeat(400)))).toHaveLength(160);
});
