// The pytest module's parametrize rule, for Python in type-based resolution (python/README.md, "A
// parametrized parameter"): a call `p(…)` of a test's parameter that a `pytest.mark.parametrize` mark
// fills gets a may edge to each def or class of the repo written as a value of `p`. The fixtures are
// small programs of their own; each expectation is read off pytest's documented behaviour, not off
// the graph's output. Each call is found by the comment on its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parametrize-may-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parametrize-may-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parametrize-may-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: pytest is not installed, as in a repo checked out alone.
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

/** The values the marks write: two classes and four functions. */
const TARGETS = lines(
  "class Int:",
  "    pass",
  "",
  "",
  "class Str:",
  "    pass",
  "",
  "",
  "def alpha():",
  "    return 1",
  "",
  "",
  "def beta():",
  "    return 2",
  "",
  "",
  "def gamma():",
  "    return 3",
  "",
  "",
  "def delta():",
  "    return 4",
);

/** A value list in another module, bound once at its top. */
const VALUES = lines("from targets import alpha, beta", "", "IMPORTED = [alpha, beta]");

/** Marks on test functions: each shape of argnames and argvalues, and what gives nothing. */
const FUNCTIONS = lines(
  "import pytest",
  "import pytest as pt",
  "from pytest import mark",
  "import targets",
  "from targets import Int, Str, alpha, beta, gamma, delta",
  "from values import IMPORTED",
  "",
  "LOCAL = [gamma, delta]",
  "BUILT = list([alpha])",
  "COMPREHENDED = [f for f in [alpha]]",
  "JOINED = [alpha] + [beta]",
  "TWICE = [alpha]",
  "TWICE = [beta]",
  "",
  "",
  '@pytest.mark.parametrize("FieldClass", [Int, Str])',
  "def test_decorator(FieldClass):",
  "    FieldClass()  # site:decorator",
  "",
  "",
  '@pytest.mark.parametrize("value", [targets.Int, targets.alpha, 1, "s", None])',
  "def test_attributes(value):",
  "    value()  # site:attributes",
  "",
  "",
  '@pytest.mark.parametrize("a, b", [(alpha, beta), (gamma, delta), (Int,)])',
  "def test_comma_names(a, b):",
  "    b()  # site:comma_names",
  "",
  "",
  '@pytest.mark.parametrize(("a", "b"), [[alpha, beta], [gamma, delta]])',
  "def test_tuple_names(a, b):",
  "    a()  # site:tuple_names",
  "",
  "",
  '@pytest.mark.parametrize(["a", "b"], [pytest.param(alpha, gamma, id="x"), pytest.param(beta, delta, marks=pytest.mark.skip)])',
  "def test_param(a, b):",
  "    b()  # site:param",
  "",
  "",
  '@mark.parametrize("fn", [alpha])',
  '@pt.mark.parametrize("other", [1, 2])',
  '@pytest.mark.parametrize("fn2", (beta,))',
  "def test_stacked(fn, other, fn2):",
  "    fn()  # site:stacked_fn",
  "    fn2()  # site:stacked_fn2",
  "    other()  # site:stacked_other",
  "",
  "",
  '@pytest.mark.parametrize(argnames="fn", argvalues=(alpha, beta))',
  "def test_keywords(fn):",
  "    fn()  # site:keywords",
  "",
  "",
  '@pytest.mark.parametrize("fn", LOCAL)',
  "def test_local_list(fn):",
  "    fn()  # site:local_list",
  "",
  "",
  '@pytest.mark.parametrize("fn", IMPORTED)',
  "def test_imported_list(fn):",
  "    fn()  # site:imported_list",
  "",
  "",
  '@pytest.mark.parametrize("fn", BUILT)',
  "def test_built(fn):",
  "    fn()  # site:built",
  "",
  "",
  '@pytest.mark.parametrize("fn", COMPREHENDED)',
  "def test_comprehended(fn):",
  "    fn()  # site:comprehended",
  "",
  "",
  '@pytest.mark.parametrize("fn", JOINED)',
  "def test_joined(fn):",
  "    fn()  # site:joined",
  "",
  "",
  '@pytest.mark.parametrize("fn", TWICE)',
  "def test_twice(fn):",
  "    fn()  # site:twice",
  "",
  "",
  '@pytest.mark.parametrize("fn", (f for f in [alpha]))',
  "def test_generator(fn):",
  "    fn()  # site:generator",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha], indirect=True)',
  "def test_indirect_all(fn):",
  "    fn()  # site:indirect_all",
  "",
  "",
  '@pytest.mark.parametrize("fn, g", [(alpha, beta)], indirect=["fn"])',
  "def test_indirect_some(fn, g):",
  "    fn()  # site:indirect_named",
  "    g()  # site:indirect_other",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha], indirect=False)',
  "def test_indirect_false(fn):",
  "    fn()  # site:indirect_false",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha])',
  "def test_nested(fn):",
  "    def inner():",
  "        return fn()  # site:nested",
  "    return inner",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha])',
  "def test_rebound(fn):",
  "    fn = beta",
  "    fn()  # site:rebound",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha])',
  "def helper_not_collected(fn):",
  "    fn()  # site:not_collected",
  "",
  "",
  '@pytest.mark.parametrize("fn", [alpha])',
  "def test_called_directly(fn):",
  "    fn()  # site:both",
  "",
  "",
  "def run_it():",
  "    test_called_directly(beta)",
);

/** Marks on a class and in `pytestmark`, at module and class level, and a mark that is not pytest's. */
const CLASSES = lines(
  "import pytest",
  "from targets import Int, Str, alpha, beta",
  "",
  'pytestmark = pytest.mark.parametrize("modfn", [alpha])',
  "",
  "",
  '@pytest.mark.parametrize("kind", [Int])',
  "class TestDecorated:",
  "    def test_method(self, kind, modfn):",
  "        kind()  # site:class_decorator",
  "        modfn()  # site:module_mark",
  "",
  "",
  "class TestPytestmark:",
  '    pytestmark = [pytest.mark.parametrize("kind", [Str]), pytest.mark.skip]',
  "",
  "    def test_method(self, kind):",
  "        kind()  # site:class_pytestmark",
);

/** A module-level `pytestmark` that is a list, and a `parametrize` that is not pytest's. */
const OTHERS = lines(
  "import pytest",
  "from targets import alpha, beta",
  "",
  "",
  "class _Marks:",
  "    def parametrize(self, names, values):",
  "        return lambda f: f",
  "",
  "",
  "class lookalike:",
  "    mark = _Marks()",
  "",
  "",
  'pytestmark = [pytest.mark.parametrize("modfn", [beta]), pytest.mark.slow]',
  "",
  "",
  '@lookalike.mark.parametrize("fn", [alpha])',
  "def test_lookalike(fn, modfn):",
  "    fn()  # site:lookalike",
  "    modfn()  # site:module_list",
);

const FILES: Record<string, string> = { "targets.py": TARGETS, "values.py": VALUES, "test_functions.py": FUNCTIONS, "test_classes.py": CLASSES, "test_others.py": OTHERS };

/** The line of the call a marker comment is on. */
function siteLine(text: string, marker: string): number {
  const at = text.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`));
  if (at === -1) throw new Error(`no line marked # site:${marker}`);
  return at + 1;
}

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };

async function typeBased(files: Record<string, string>) {
  write({ ".gitignore": ".code-graph/\n", ...files });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path, m.line, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
  return { db, rows };
}

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** One rule's may edges of the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], files: Record<string, string>, file: string, marker: string, rule = "parametrize"): string[] {
  const line = siteLine(files[file]!, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === rule).map((r) => `${r.dst} (${r.candidates})`);
}

/** The call rows of the edges table on a line: target and state. */
function callAt(db: Database, files: Record<string, string>, file: string, marker: string): { dst_id: number | null; call_state: string }[] {
  return db
    .query("SELECT e.dst_id, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL")
    .all(file, siteLine(files[file]!, marker)) as { dst_id: number | null; call_state: string }[];
}

describe("may edges to the values a pytest.mark.parametrize mark writes for a called test parameter, Python, type-based resolution", () => {
  test("a decorator on the test, its class, and pytestmark at class and module level, a mark or a list of marks, each fill the parameter", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, FILES, "test_functions.py", "decorator")).toEqual(["Int (2)", "Str (2)"]);
    expect(at(rows, FILES, "test_classes.py", "class_decorator")).toEqual(["Int (1)"]);
    expect(at(rows, FILES, "test_classes.py", "module_mark")).toEqual(["alpha (1)"]);
    expect(at(rows, FILES, "test_classes.py", "class_pytestmark")).toEqual(["Str (1)"]);
    expect(at(rows, FILES, "test_others.py", "module_list")).toEqual(["beta (1)"]);
    db.close();
  });

  test("argnames as one name, a comma-separated string or a list or tuple of strings; an entry of N values gives the one at the name's position, pytest.param its positional values", async () => {
    const { db, rows } = await typeBased(FILES);
    // A value written as an attribute of a module gives its def; a literal names no node.
    expect(at(rows, FILES, "test_functions.py", "attributes")).toEqual(["Int (2)", "alpha (2)"]);
    // The entry `(Int,)` holds one value for two names, and is not read.
    expect(at(rows, FILES, "test_functions.py", "comma_names")).toEqual(["beta (2)", "delta (2)"]);
    expect(at(rows, FILES, "test_functions.py", "tuple_names")).toEqual(["alpha (2)", "gamma (2)"]);
    expect(at(rows, FILES, "test_functions.py", "param")).toEqual(["delta (2)", "gamma (2)"]);
    expect(at(rows, FILES, "test_functions.py", "keywords")).toEqual(["alpha (2)", "beta (2)"]);
    db.close();
  });

  test("stacked marks each fill their own names, whichever import form names pytest", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, FILES, "test_functions.py", "stacked_fn")).toEqual(["alpha (1)"]);
    expect(at(rows, FILES, "test_functions.py", "stacked_fn2")).toEqual(["beta (1)"]);
    expect(at(rows, FILES, "test_functions.py", "stacked_other")).toEqual([]);
    db.close();
  });

  test("a value list named at a module's top, in the same file or imported, is read through its name; one built by a call, a comprehension, a concatenation or a generator, or bound twice, gives nothing", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, FILES, "test_functions.py", "local_list")).toEqual(["delta (2)", "gamma (2)"]);
    expect(at(rows, FILES, "test_functions.py", "imported_list")).toEqual(["alpha (2)", "beta (2)"]);
    for (const marker of ["built", "comprehended", "joined", "twice", "generator"]) expect(at(rows, FILES, "test_functions.py", marker)).toEqual([]);
    db.close();
  });

  test("indirect=True, or the name listed in indirect, gives nothing; indirect=False and a name not listed are read", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, FILES, "test_functions.py", "indirect_all")).toEqual([]);
    expect(at(rows, FILES, "test_functions.py", "indirect_named")).toEqual([]);
    expect(at(rows, FILES, "test_functions.py", "indirect_other")).toEqual(["beta (1)"]);
    expect(at(rows, FILES, "test_functions.py", "indirect_false")).toEqual(["alpha (1)"]);
    db.close();
  });

  test("a call in a nested def, a parameter bound again, a def pytest does not collect and a parametrize that is not pytest's give nothing", async () => {
    const { db, rows } = await typeBased(FILES);
    for (const [file, marker] of [
      ["test_functions.py", "nested"],
      ["test_functions.py", "rebound"],
      ["test_functions.py", "not_collected"],
      ["test_others.py", "lookalike"],
    ] as const) {
      expect(rows.filter((r) => r.path === file && r.line === siteLine(FILES[file]!, marker))).toEqual([]);
    }
    db.close();
  });

  test("a test the repo also calls directly gets the parameter rule's candidates and the parametrize rule's, each under its own rule, counted once each", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, FILES, "test_functions.py", "both")).toEqual(["alpha (2)"]);
    expect(at(rows, FILES, "test_functions.py", "both", "parameter")).toEqual(["beta (2)"]);
    db.close();
  });

  test("every call with a parametrize may edge stays one unresolved call with no must edge, and the must edges are the same without the may edges", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(callAt(db, FILES, "test_functions.py", "decorator")).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    const sites = db.query("SELECT DISTINCT m.src_id, m.pos FROM may_edges m WHERE m.layer = 'b' AND m.rule = 'parametrize'").all() as { src_id: number; pos: number }[];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      expect(db.query("SELECT dst_id, call_state FROM edges WHERE layer = 'b' AND src_id = ? AND pos = ?").all(site.src_id, site.pos)).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    }
    const edges = () => db.query("SELECT src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy FROM edges WHERE layer = 'b' ORDER BY rowid").all();
    const withMay = edges();
    db.run("DELETE FROM may_edges");
    expect(edges()).toEqual(withMay);
    expect(rows.every((r) => r.rule === "parametrize" || r.rule === "parameter")).toBe(true);
    db.close();
  });
});

describe("a repo's own module named pytest is not pytest", () => {
  test("a mark read from the repo's own pytest.py gives nothing", async () => {
    const files = {
      "targets.py": TARGETS,
      "pytest.py": lines("class _Marks:", "    def parametrize(self, names, values):", "        return lambda f: f", "", "", "mark = _Marks()"),
      "test_own.py": lines("import pytest", "from targets import alpha", "", "", '@pytest.mark.parametrize("fn", [alpha])', "def test_own(fn):", "    fn()  # site:own"),
    };
    const { db, rows } = await typeBased(files);
    expect(rows.filter((r) => r.rule === "parametrize")).toEqual([]);
    db.close();
  });
});
