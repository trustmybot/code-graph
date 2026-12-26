// A Python name links to a function only when that binding of the name is the one that runs
// (src/languages/python/README.md). A name has the bindings its scope gives it (The Python Language
// Reference, 4.2): for code of a function every one the module may end with, for code at the
// module's top those before it, less each that a later one always replaces.
// Expectations are read off those rules, not off the graph.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

let project: string;
let sha: string;
let written = new Map<string, string>();
beforeEach(() => {
  written = new Map();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-bindings-")));
  git(project, "init", "-q", "-b", "main");
});
afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** Where each call and base written in a file ends, by `file:line name`: `path:line` of its target, or null; with `kind`, each edge of that kind, a file as its path. */
async function targets(files: Record<string, string>, kind?: string): Promise<Record<string, string | null>> {
  const kinds = kind === undefined ? ["calls", "instantiates"] : [kind];
  if (Object.entries(files).some(([file, text]) => written.get(file) !== text)) sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  written = new Map(Object.entries(files));
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    const rows = db
      .query(
        `SELECT s.path AS "from", e.line AS at, e.dst_name AS name, d.kind AS kind, d.path AS path, d.start_line AS line
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'a' AND e.kind IN (${kinds.map(() => "?").join(", ")}) AND e.dst_name <> 'overload'`,
      )
      .all(...kinds) as { from: string; at: number; name: string; kind: string | null; path: string; line: number }[];
    return Object.fromEntries(rows.map((r) => [`${r.from}:${r.at} ${r.name}`, r.kind === null ? null : r.kind === "file" ? r.path : `${r.path}:${r.line}`]));
  } finally {
    db.close();
  }
}

const FAST = { "fast.py": "def run(): pass\n", "slow.py": "def run(): pass\n" };

test("an import and a def of one name under a condition: neither is linked, in a function or after them", async () => {
  for (const [first, second] of [
    ["if fast:", "else:"],
    ["try:", "except ImportError:"],
    ["if TYPE_CHECKING:", "else:"],
  ]) {
    const found = await targets({
      ...FAST,
      "m.py": lines(first as string, "    from fast import run", second as string, "    def run(): pass", "def use():", "    return run()", "run()"),
    });
    expect([first, found]).toEqual([first, { "m.py:6 run": null, "m.py:7 run": null }]);
  }
});

test("a condition with no other arm keeps what the name was before it", async () => {
  const found = await targets({ ...FAST, "m.py": lines("def run(): pass", "try:", "    from fast import run", "except ImportError:", "    pass", "def use():", "    run()", "run()") });
  expect(found).toEqual({ "m.py:7 run": null, "m.py:8 run": null });
});

test("two imports of one name, and two definitions of it, one in each arm", async () => {
  const found = await targets({
    ...FAST,
    "m.py": lines("try:", "    from fast import run", "except ImportError:", "    from slow import run", "if fast:", "    def go(): pass", "else:", "    def go(): pass", "run()", "def use():", "    run()", "    go()"),
  });
  expect(found).toEqual({ "m.py:9 run": null, "m.py:11 run": null, "m.py:12 go": null });
});

test("one binding of a name links under a condition as anywhere", async () => {
  const found = await targets({ ...FAST, "m.py": lines("try:", "    from fast import run", "except ImportError:", "    raise", "def use():", "    run()", "run()") });
  expect(found).toEqual({ "m.py:6 run": "fast.py:1", "m.py:7 run": "fast.py:1" });
});

test("a later binding with no condition replaces the ones before it, for the code that runs after", async () => {
  const found = await targets({
    ...FAST,
    "m.py": lines("from fast import run", "run()", "def use():", "    run()", "def run(): pass", "run()", "from slow import run", "run()", "class Kept(Base): x = run()", "def go(): pass", "go = None", "go()"),
  });
  expect(found).toEqual({ "m.py:2 run": "fast.py:1", "m.py:4 run": "slow.py:1", "m.py:6 run": "m.py:5", "m.py:8 run": "slow.py:1", "m.py:9 run": "slow.py:1", "m.py:9 Base": null, "m.py:12 go": null });
});

test("an arm that raises gives nothing to the code after it, and both arms together replace what was before", async () => {
  const found = await targets({
    ...FAST,
    "m.py": lines(
      "from fast import run", //      1
      "if a:", //                     2
      "    def run(): pass", //       3
      "elif b:", //                   4
      "    def run(): pass", //       5
      "    raise SystemExit", //      6
      "else:", //                     7
      "    raise SystemExit", //      8
      "run()", //                     9
    ),
  });
  expect(found).toEqual({ "m.py:9 run": "m.py:3" });
});

test("code in one arm sees no binding of the other", async () => {
  const found = await targets({
    ...FAST,
    "m.py": lines("if fast:", "    from fast import run", "    run()", "    def use():", "        run()", "else:", "    def run(): pass", "    run()", "    def use():", "        run()"),
  });
  expect(found).toEqual({ "m.py:3 run": "fast.py:1", "m.py:5 run": "fast.py:1", "m.py:8 run": "m.py:7", "m.py:10 run": "m.py:7" });
});

test("a loop, a with, a :=, a del, an except and a global each bind the name too", async () => {
  const bound = {
    "for run in given: pass": null,
    "with given as run: pass": null,
    "if (run := given): pass": null,
    "del run": null,
    "while given: run = 1": null,
    "run += 1": null,
    "match given:\n    case run: pass": null,
    "def change():\n    global run\n    run = 1": null,
    // Python deletes the name at the end of the handler.
    "try: pass\nexcept Exception as run: pass": "m.py:2",
    // Not the module's name.
    "def change():\n    run = 1": "m.py:2",
    "x = [run for run in given]": "m.py:2",
    "given.run = 1": "m.py:2",
  };
  for (const [statement, target] of Object.entries(bound)) {
    const found = await targets({ ...FAST, "m.py": lines("from fast import run", "def run(): pass", statement, "run()") });
    expect([statement, Object.values(found)]).toEqual([statement, [target]]);
  }
});

test("a definition wrapped as a decorator wraps it keeps the name; another call of it gives a value", async () => {
  const wrapped = { "run = cached(run)": "m.py:1", "run = traced(cached(run, size=1), depth=2)": "m.py:1", "run = run()": null, "run = pick(run, other)": null, "run = [run]": null };
  for (const [statement, target] of Object.entries(wrapped)) {
    const found = await targets({ "m.py": lines("def run(): pass", statement, "def use():", "    run()"), "use.py": lines("from m import run", "run()", "import m", "m.run()") });
    expect([statement, found["m.py:4 run"], found["use.py:2 run"], found["use.py:4 run"]]).toEqual([statement, target, target, target]);
  }
});

test("what a file binds only when it is run as a program is nothing to a file that imports it", async () => {
  const found = await targets({
    ...FAST,
    "m.py": lines("def run(): pass", "def use():", "    run()", "if __name__ == '__main__':", "    from fast import run", "    run()"),
    "use.py": lines("from m import run", "run()"),
  });
  expect(found).toEqual({ "m.py:3 run": null, "m.py:6 run": "fast.py:1", "use.py:2 run": "m.py:1" });
});

test("overloads of a name and its one function are one binding", async () => {
  const found = await targets({
    "m.py": lines("from typing import overload", "@overload", "def run(a: int): ...", "@overload", "def run(a: str): ...", "def run(a): pass", "run(1)", "def use():", "    run(1)"),
  });
  expect(found).toEqual({ "m.py:7 run": "m.py:6", "m.py:9 run": "m.py:6" });
});

test("another file's import, call, read and base go by what the module ends with", async () => {
  const taken = ["either", "last", "Shape", "given", "again"];
  const files = {
    ...FAST,
    "m.py": lines(
      "try:", //                              1
      "    from fast import run as either", //2
      "except ImportError:", //               3
      "    def either(): pass", //            4
      "from fast import run as last", //      5
      "def last(): pass", //                  6
      "if either:", //                        7
      "    class Shape: pass", //             8
      "else:", //                             9
      "    class Shape: pass", //            10
      "def given(): pass", //                11
      "def change():", //                    12
      "    global given", //                 13
      "    given = None", //                 14
      "def again(): pass", //                15
      "def again(): pass", //                16
    ),
    "use.py": lines(`from m import ${taken.join(", ")}`, "either()", "last()", "class A(Shape): pass", "given()", "again()", "kept = [either, last, Shape, again]"),
  };
  const calls = await targets(files);
  expect(calls).toEqual({ "use.py:2 either": null, "use.py:3 last": "m.py:6", "use.py:4 Shape": null, "use.py:5 given": null, "use.py:6 again": "m.py:16" });
  const imports = await targets(files, "imports");
  expect(imports).toMatchObject({ "use.py:1 either": "m.py", "use.py:1 last": "m.py:6", "use.py:1 Shape": "m.py", "use.py:1 given": "m.py", "use.py:1 again": "m.py:16" });
  const reads = await targets(files, "references");
  expect(reads).toEqual({ "use.py:7 last": "m.py:6", "use.py:7 again": "m.py:16" });
});

test("a method called on a class the module binds twice is not linked", async () => {
  const found = await targets({
    "shop.py": lines("class Shop:", "    def open(): pass"),
    "m.py": lines("try:", "    from shop import Shop", "except ImportError:", "    class Shop:", "        def open(): pass", "Shop.open()", "def use():", "    Shop.open()", "class Mine(Shop): pass"),
  });
  expect(found).toEqual({ "m.py:6 open": null, "m.py:8 open": null, "m.py:9 Shop": null });
});
