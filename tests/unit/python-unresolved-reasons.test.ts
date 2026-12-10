// Why an unresolved Python call has no target, in type-based resolution (README.md, "Why a call is
// unresolved"; CODE_GRAPH.md, "The three states of a call site"): each reason is read off pyright's
// facts at the call, never its text:
// - a callee that is no name, as `table[k]()`, or a name pyright declares as a parameter or a
//   variable, is a value that is called: indirect;
// - an attribute of a value whose type pyright does not know: untyped-receiver;
// - a name pyright gives no declaration for: no-declaration;
// - a name the repo defines more than once, which no rule picks between: ambiguous.
// A call through an import of a module that is not installed stays unresolved with its reason,
// declared as a dependency or not, provided by a non-Python file of the repo or not: nothing static
// proves the module is outside code, since the repo may build it itself (CODE_GRAPH.md, "Type-based
// resolution reads the working tree and the installed packages").
// A reason is stored on unresolved rows only. The fixtures are small programs of their own; each
// expectation is read off those rules, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-reasons-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-reasons-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-reasons-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: the standard library's stubs are all pyright reads outside the repo.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

const APP = lines(
  "def run(cb):",
  "    cb()  # site:parameter",
  "",
  "def table_call(table, k):",
  "    table[k]()  # site:element",
  "",
  "def untyped(x):",
  "    x.grow()  # site:untyped",
  "",
  "def undeclared():",
  "    nothing_here()  # site:undeclared",
  "",
  "import random",
  "if random.random() > 0.5:",
  "    def twice():",
  "        return 1",
  "else:",
  "    def twice():",
  "        return 2",
  "",
  "def ambiguous():",
  "    twice()  # site:ambiguous",
  "",
  "def resolved():",
  "    run(print)  # site:resolved",
);

type Row = { src: string; call_state: string; reason: string | null };

describe("type-based resolution, Python: an unresolved call says why", () => {
  test("each call states the reason pyright's facts give, on unresolved rows only, and the stats count them", async () => {
    for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", "app.py": APP })) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "first");
    const sha = git(project, "rev-parse", "HEAD");
    const db = openGraphDb(project, null);
    try {
      const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
      expect(stats.strategyNote).toBeNull();
      const at = (marker: string): Row[] => {
        const line = APP.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`)) + 1;
        return db
          .query(
            `SELECT s.qualified_name AS src, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
              WHERE e.layer = 'b' AND s.path = 'app.py' AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
          )
          .all(line) as Row[];
      };
      expect(at("parameter")).toEqual([{ src: "run", call_state: "unresolved", reason: "indirect" }]);
      expect(at("element")).toEqual([{ src: "table_call", call_state: "unresolved", reason: "indirect" }]);
      expect(at("untyped")).toEqual([{ src: "untyped", call_state: "unresolved", reason: "untyped-receiver" }]);
      expect(at("undeclared")).toEqual([{ src: "undeclared", call_state: "unresolved", reason: "no-declaration" }]);
      expect(at("ambiguous")).toEqual([{ src: "ambiguous", call_state: "unresolved", reason: "ambiguous" }]);
      expect(at("resolved")).toEqual([{ src: "resolved", call_state: "resolved", reason: null }]);
      const misplaced = db.query("SELECT count(*) AS n FROM edges WHERE layer = 'b' AND reason IS NOT NULL AND call_state IS NOT 'unresolved'").get() as { n: number };
      expect(misplaced.n).toBe(0);
      const counted = Object.fromEntries(stats.unresolvedCalls.map((c) => [c.reason, c.calls]));
      expect(counted["indirect"]).toBeGreaterThanOrEqual(2);
      for (const reason of ["untyped-receiver", "no-declaration", "ambiguous"]) expect(counted[reason]).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });
});

/** Commits the files, builds the type-based layer and gives, by each `# site:` marker of the files, the call rows on its line. */
async function callsBySite(files: Record<string, string>): Promise<Record<string, Row[]>> {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  try {
    const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    const sites: Record<string, Row[]> = {};
    for (const [file, text] of Object.entries(files)) {
      text.split("\n").forEach((l, i) => {
        const marker = /# site:(\S+)$/.exec(l)?.[1];
        if (marker === undefined) return;
        sites[marker] = db
          .query(
            `SELECT s.qualified_name AS src, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
              WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
          )
          .all(file, i + 1) as Row[];
      });
    }
    return sites;
  } finally {
    db.close();
  }
}

/** Calls through imports of modules no environment installs, by an attribute of the module or by a name a `from` import binds. */
const MISSING = lines(
  "import zqvoidlib",
  "from zqvoidlib.kit import make",
  "import zqdemo",
  "import zqcore",
  "import zqsibling",
  "import zqfast",
  "import zqgen_pb2",
  "",
  "def through_attribute():",
  "    zqvoidlib.open()  # site:attribute",
  "",
  "def through_name():",
  "    make()  # site:name",
  "",
  "def own_project():",
  "    zqdemo.speed()  # site:own-project",
  "",
  "def workspace_member():",
  "    zqcore.run()  # site:workspace-member",
  "",
  "def path_dependency():",
  "    zqsibling.run()  # site:path-dependency",
  "",
  "def built_extension():",
  "    zqfast.go()  # site:built",
  "",
  "def generated_module():",
  "    zqgen_pb2.Message()  # site:generated",
);

/** What each call of MISSING stores: unresolved, with the reason pyright's facts give, whatever the repo declares or holds. */
const MISSING_STATES: Record<string, Row[]> = {
  attribute: [{ src: "through_attribute", call_state: "unresolved", reason: "no-declaration" }],
  name: [{ src: "through_name", call_state: "unresolved", reason: "no-declaration" }],
  "own-project": [{ src: "own_project", call_state: "unresolved", reason: "no-declaration" }],
  "workspace-member": [{ src: "workspace_member", call_state: "unresolved", reason: "no-declaration" }],
  "path-dependency": [{ src: "path_dependency", call_state: "unresolved", reason: "no-declaration" }],
  built: [{ src: "built_extension", call_state: "unresolved", reason: "no-declaration" }],
  generated: [{ src: "generated_module", call_state: "unresolved", reason: "no-declaration" }],
};

describe("type-based resolution, Python: a call through an import of a module that is not installed", () => {
  test("is unresolved with its reason when the repo declares nothing and holds no file of the module", async () => {
    expect(await callsBySite({ "app.py": MISSING })).toEqual(MISSING_STATES);
  });

  test("is unresolved with its reason when the repo declares the module, lists its own project, has it as a workspace member or a path dependency, or builds or generates it from a non-Python file", async () => {
    const sites = await callsBySite({
      "app.py": MISSING,
      "pyproject.toml": lines(
        "[project]",
        'name = "zqdemo"',
        'dependencies = ["zqvoidlib>=1.0", "zqcore", "zqsibling"]',
        "",
        "[project.optional-dependencies]",
        'docs = ["zqdemo[speed]"]',
        "",
        "[build-system]",
        'requires = ["maturin>=1.0"]',
        'build-backend = "maturin"',
        "",
        "[tool.uv.workspace]",
        'members = ["packages/*"]',
        "",
        "[tool.uv.sources]",
        "zqcore = { workspace = true }",
        'zqsibling = { path = "../zqsibling" }',
      ),
      "Cargo.toml": lines("[package]", 'name = "zqdemo"', "", "[lib]", 'name = "zqdemo"', 'crate-type = ["cdylib"]'),
      "docs/requirements.txt": lines("zqdemo", "zqfast", "zqgen"),
      "packages/core/pyproject.toml": lines("[project]", 'name = "zqcore"'),
      "packages/core/setup.py": lines("from setuptools import Extension, setup", "", 'setup(ext_modules=[Extension("zq" + "core", ["src/core.c"])])'),
      "zqfast.pyx": lines("def go():", "    return 1"),
      "protos/zqgen.proto": lines('syntax = "proto3";', "message Message {}"),
    });
    expect(sites).toEqual(MISSING_STATES);
  });
});
