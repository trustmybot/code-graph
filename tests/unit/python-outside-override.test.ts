// May edges to overrides of a method declared outside the repo, for Python in type-based resolution
// (CODE_GRAPH.md, "Edges on proof", edge case 6): a call pyright answers with a method a class outside
// the repo declares, such as `Thread.run` or `Mapping.__getitem__`, stays external with no must edge,
// and gets a may edge, rule `override`, to each repo class's own method of that name below the
// receiver's class. The fixture subclasses `collections.abc.Mapping`, `threading.Thread` and the
// protocol `typing.SupportsInt`; each expectation is read off the rule, not off the graph's output.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { dependencyFolder, installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(60_000);

const NO_PYRIGHT = !existsSync(path.join(dependencyFolder("pyright"), "package.json"));
if (NO_PYRIGHT) console.warn("skipped: python-outside-override.test.ts: pyright is not installed");

const lines = (...l: string[]) => `${l.join("\n")}\n`;

/** Each call under test ends its line with `# <tag>`, which names the line. */
const OUTSIDE = lines(
  "from collections.abc import Mapping",
  "from threading import Thread",
  "from typing import SupportsInt",
  "",
  "",
  "class Store(Mapping[str, int]):",
  "    def __getitem__(self, key):",
  "        return 1",
  "",
  "    def __iter__(self):",
  "        return iter([])",
  "",
  "    def __len__(self):",
  "        return 0",
  "",
  "",
  "class Cached(Store):",
  "    def __getitem__(self, key):",
  "        return 2",
  "",
  "",
  "class Plain(Store):",
  "    pass",
  "",
  "",
  "class Worker(Thread):",
  "    def run(self):",
  "        return None",
  "",
  "",
  "class Fast(Worker):",
  "    def run(self):",
  "        return None",
  "",
  "",
  "class Idle(Thread):",
  "    pass",
  "",
  "",
  "class Busy(Idle):",
  "    def run(self):",
  "        return None",
  "",
  "",
  "class Num(SupportsInt):",
  "    def __int__(self):",
  "        return 1",
  "",
  "",
  "class Loose:",
  "    def __int__(self):",
  "        return 2",
  "",
  "",
  "def lookup(m: Mapping[str, int]):",
  '    return m.__getitem__("k")  # mapping',
  "",
  "",
  "def start(t: Thread):",
  "    return t.run()  # thread",
  "",
  "",
  "def start_idle(t: Idle):",
  "    return t.run()  # repo-receiver",
  "",
  "",
  "def start_busy(t: Busy):",
  "    return t.run()  # own-method",
  "",
  "",
  "def joined(t: Thread):",
  "    return t.join()  # no-override",
  "",
  "",
  "def on_class(w: Worker):",
  "    return Thread.run(w)  # on-class",
  "",
  "",
  "def through_super(w: Worker):",
  "    return super(Worker, w).run()  # super",
  "",
  "",
  "def unknown(x):",
  "    return x.run()  # unknown",
  "",
  "",
  "def as_int(n: SupportsInt):",
  "    return n.__int__()  # protocol",
);

const lineOf = (tag: string): number => {
  const at = OUTSIDE.split("\n").findIndex((l) => l.endsWith(`# ${tag}`));
  if (at === -1) throw new Error(`no line tagged ${tag}`);
  return at + 1;
};

let project: string;
let bin: string;
let gitOnly: string;
let db: Database;

type MayRow = { line: number; dst: string; candidates: number; rule: string };
type CallRow = { line: number; dst: string | null; call_state: string };

beforeAll(async () => {
  if (NO_PYRIGHT) return;
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-outside-override-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-outside-override-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-outside-override-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with the standard library's stubs alone.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
  writeFileSync(path.join(project, ".gitignore"), ".code-graph/\n");
  writeFileSync(path.join(project, "outside.py"), OUTSIDE);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, git(project, "rev-parse", "HEAD"), "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
});

afterAll(() => {
  if (NO_PYRIGHT) return;
  db.close();
  restoreEnv();
  for (const folder of [project, bin, gitOnly]) rmSync(folder, { recursive: true, force: true });
});

/** The may edges of the call on a tagged line, as `target (candidates)`. */
const mayAt = (tag: string): string[] =>
  (
    db
      .query(
        `SELECT m.line, d.qualified_name AS dst, m.candidates, m.rule FROM may_edges m JOIN symbols d ON d.id = m.dst_id
         WHERE m.layer = 'b' AND m.line = ? ORDER BY d.qualified_name`,
      )
      .all(lineOf(tag)) as MayRow[]
  ).map((r) => `${r.dst} (${r.candidates})`);

/** The call edges of a tagged line: their target, null for none, and their state. */
const callsAt = (tag: string): CallRow[] =>
  db
    .query(
      `SELECT e.line, d.qualified_name AS dst, e.call_state FROM edges e LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.line = ? AND e.call_state IS NOT NULL`,
    )
    .all(lineOf(tag)) as CallRow[];

describe.skipIf(NO_PYRIGHT)("may edges to repo overrides of a method declared outside the repo", () => {
  test("a receiver typed by the outside class gets a may edge to each repo subclass's own method, labelled with the candidate count", () => {
    expect(mayAt("mapping")).toEqual(["Cached.__getitem__ (2)", "Store.__getitem__ (2)"]);
    expect(mayAt("thread")).toEqual(["Busy.run (3)", "Fast.run (3)", "Worker.run (3)"]);
  });

  test("a receiver typed as a repo class that inherits the outside method gets a may edge to each override below it", () => {
    expect(mayAt("repo-receiver")).toEqual(["Busy.run (1)"]);
  });

  test("a typing Protocol counts a repo class that subclasses it explicitly, never one that only matches its structure", () => {
    expect(mayAt("protocol")).toEqual(["Num.__int__ (1)"]);
  });

  test("every may edge of the fixture is the override rule's", () => {
    const rules = db.query("SELECT DISTINCT rule FROM may_edges WHERE layer = 'b'").all() as { rule: string }[];
    expect(rules.map((r) => r.rule)).toEqual(["override"]);
  });

  test("the call stays external with no must edge", () => {
    for (const tag of ["mapping", "thread", "repo-receiver", "protocol"]) {
      const calls = callsAt(tag);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toMatchObject({ dst: null, call_state: "external" });
    }
  });

  test("a repo class that does not define the method is no candidate", () => {
    const targets = (db.query("SELECT d.qualified_name AS dst FROM may_edges m JOIN symbols d ON d.id = m.dst_id WHERE m.layer = 'b'").all() as { dst: string }[]).map((r) => r.dst);
    for (const inherits of ["Plain", "Idle"]) expect(targets.filter((t) => t.startsWith(`${inherits}.`))).toEqual([]);
    expect(mayAt("no-override")).toEqual([]);
  });

  test("a call on the class, through super(), on an unknown receiver, or of a repo class's own method gets no may edge from this case", () => {
    expect(mayAt("on-class")).toEqual([]);
    expect(mayAt("super")).toEqual([]);
    expect(mayAt("unknown")).toEqual([]);
    // Busy defines run itself: the must edge goes to it and nothing is below it.
    expect(callsAt("own-method")).toEqual([{ line: lineOf("own-method"), dst: "Busy.run", call_state: "resolved" }]);
    expect(mayAt("own-method")).toEqual([]);
  });
});
