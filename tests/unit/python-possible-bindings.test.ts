// A use of a Python name that more than one binding may hold has a may edge to each definition of the
// repo it can mean, and no must edge (CODE_GRAPH.md, "Edges on proof"), so no answer loses the use.
// Expectations are read off that rule, not off the graph.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, deadCode, impact, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-possible-bindings-")));
  git(project, "init", "-q", "-b", "main");
});
afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** What `read` gives of the graph of `files`, by name. */
async function graphOf<T>(files: Record<string, string>, read: (db: Database) => T): Promise<T> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    return read(db);
  } finally {
    db.close();
  }
}

/** The may edges of `files`, as `file:line kind -> path:line 1 of N`, sorted. */
const mays = (files: Record<string, string>): Promise<string[]> =>
  graphOf(files, (db) => {
    const rows = db
      .query(
        `SELECT s.path || ':' || e.line || ' ' || e.kind || ' -> ' || d.path || ':' || d.start_line || ' 1 of ' || e.candidates AS edge, e.rule AS rule
           FROM may_edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = 'a'`,
      )
      .all() as { edge: string; rule: string }[];
    expect(rows.filter((r) => r.rule !== "several-bindings")).toEqual([]);
    return rows.map((r) => r.edge).sort();
  });

const COMPAT = lines("try:", "    from fastlib import quick", "except ImportError:", "    def quick(x):", "        return slow(x)", "def slow(x): return x", "def plain(): return 1");

test("a function used only as a value, through an import that may give another, is shown as used by each answer", async () => {
  await graphOf(
    {
      "compat.py": COMPAT,
      "app.py": lines("from compat import quick", "def main(run):", "    return run(quick)", "main(print)"),
      "tests/test_q.py": lines("from compat import quick", "def test_q():", "    check = quick", "    assert check(1) == 1"),
      "tests/test_two.py": lines("from compat import plain, quick", "def test_two():", "    plain()", "    check = quick", "    assert check(1) == 1"),
      "tests/test_plain.py": lines("from compat import plain", "def test_plain():", "    plain()"),
    },
    (db) => {
      const dead = deadCode(db, "a", { limit: 200 });
      expect(dead.rows.filter((row) => row.qualifiedName === "quick")).toEqual([]);
      const users = (lookupSymbol(db, "a", "quick").cards[0]?.possibleCallers ?? []).map((row) => `${row.path} ${row.edge} ${row.label}`);
      expect(users.sort()).toEqual(["app.py imports", "app.py references", "tests/test_q.py imports", "tests/test_q.py references", "tests/test_two.py imports", "tests/test_two.py references"].map((user) => `${user} possible, 1 of 1`));
      const answer = impact(db, "a", "quick", { includePossible: true });
      if (answer.symbol === null) throw new Error("no symbol quick");
      expect(answer.possibleCallers?.map((row) => [row.qualifiedName, row.label])).toEqual([
        ["main", "possible, 1 of 1"],
        ["app.py", "possible"],
      ]);
      expect(answer.possibleTests?.map((row) => row.test)).toEqual(["tests/test_q.py", "tests/test_two.py"]);
      const covering = testsFor(db, "a", ["quick"]);
      expect(covering.tests).toEqual([]);
      expect(covering.possibleTests?.map((row) => row.test)).toEqual(["tests/test_q.py", "tests/test_two.py"]);
      const removed = impact(db, "a", "plain", { unreachable: true });
      if (removed.symbol === null) throw new Error("no symbol plain");
      expect(removed.unreachableTests?.map((row) => row.test)).toEqual(["tests/test_plain.py"]);
      expect(removed.unreachableTestsLeftOut).toBe(1);
    },
  );
});

test("a test that takes a name the graph does not find in the file is not said to reach nothing else", async () => {
  await graphOf(
    {
      "compat.py": lines("from fastlib import *", "def plain(): return 1"),
      "tests/test_two.py": lines("from compat import plain, quick", "def test_two():", "    plain()", "    assert quick(1) == 1"),
      "tests/test_whole.py": lines("import compat", "from compat import plain", "def test_whole():", "    plain()"),
    },
    (db) => {
      const removed = impact(db, "a", "plain", { unreachable: true });
      if (removed.symbol === null) throw new Error("no symbol plain");
      expect([removed.unreachableTests?.map((row) => row.test), removed.unreachableTestsLeftOut]).toEqual([["tests/test_whole.py"], 1]);
    },
  );
});

const FAST = { "fast.py": "def run(): pass\n", "slow.py": "def run(): pass\n" };

test("a call, a value read, a decorator, a base and an import each have an edge to each definition", async () => {
  const m = lines(
    "if a:", //                              1
    "    from fast import run", //           2
    "else:", //                              3
    "    def run(): pass", //                4
    "if a:", //                              5
    "    class Shape: pass", //              6
    "else:", //                              7
    "    class Shape: pass", //              8
    "def use(): run()", //                   9
    "def give(): return run", //            10
    "@run", //                              11
    "def made(): pass", //                  12
    "class Round(Shape): pass", //          13
  );
  const both = (from: string) => [`${from} -> fast.py:1 1 of 2`, `${from} -> m.py:4 1 of 2`];
  const shapes = (from: string) => [`${from} -> m.py:6 1 of 2`, `${from} -> m.py:8 1 of 2`];
  expect(await mays({ ...FAST, "m.py": m })).toEqual([...both("m.py:9 calls"), ...both("m.py:10 references"), ...both("m.py:11 calls"), ...shapes("m.py:13 instantiates")].sort());
  const use = lines("from m import run as go, Shape as S", "go()", "def f(): return go", "class A(S): pass", "import m", "def g(): return m.run", "m.run()", "def h():", "    from m import run as inner", "    inner()");
  const found = await mays({ ...FAST, "m.py": m, "use.py": use });
  expect(found.filter((edge) => edge.startsWith("use.py"))).toEqual(
    [
      ...["use.py:1 imports", "use.py:2 calls", "use.py:3 references", "use.py:6 references", "use.py:7 calls", "use.py:9 imports", "use.py:10 calls"].flatMap(both),
      ...["use.py:1 imports", "use.py:4 instantiates"].flatMap(shapes),
    ].sort(),
  );
});

test("each name with several bindings on the way is followed, and a chain that comes back ends", async () => {
  const found = await mays({
    ...FAST,
    "a.py": lines("try:", "    from b import run", "except ImportError:", "    from slow import run"),
    "b.py": lines("try:", "    from a import run", "except ImportError:", "    from fast import run"),
    "use.py": lines("from a import run", "run()"),
  });
  expect(found.filter((edge) => edge.startsWith("use.py"))).toEqual(["use.py:1 imports -> fast.py:1 1 of 2", "use.py:1 imports -> slow.py:1 1 of 2", "use.py:2 calls -> fast.py:1 1 of 2", "use.py:2 calls -> slow.py:1 1 of 2"]);
});

test("a value and a package's name are no definition; a variable the module assigns is one", async () => {
  const found = await mays({
    "m.py": lines("try:", "    from outside import run, go", "except ImportError:", "    run = None", "    def go(): pass", "def use():", "    run()", "    go()", "def change():", "    global change", "    change = 1"),
    "use.py": lines("from m import change", "change()"),
  });
  expect(found).toEqual(["m.py:7 calls -> m.py:4 1 of 1", "m.py:8 calls -> m.py:5 1 of 1", "use.py:1 imports -> m.py:9 1 of 1", "use.py:2 calls -> m.py:9 1 of 1"]);
});

test("a binding that cannot hold at the use, and a name with one binding, have no may edge", async () => {
  expect(await mays({ ...FAST, "m.py": lines("from fast import run", "run()", "def run(): pass", "def use(): run()"), "use.py": lines("from m import run", "run()", "def f(): return run") })).toEqual([]);
  expect(await mays({ ...FAST, "m.py": lines("try:", "    from fast import run", "except ImportError:", "    raise", "def use(): return run") })).toEqual([]);
});
