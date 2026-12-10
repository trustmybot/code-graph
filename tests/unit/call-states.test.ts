// Every call written in a function is in one of three states (trustmybot/tmb#252): resolved to a
// definition of the repo; external, when the language's own lookup proves its name a
// built-in or an import from a package; or unresolved. The three counts add up to the calls
// written there, and a call in an unnamed function is that function's own and adds to the named
// function around it. The fixtures are small programs of their own; each count below is read off
// the rule, call by call, not off the graph's output.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { BUILTINS_FILE, builtinsText, pythonBuiltins } from "../../src/languages/python/builtins.gen.ts";
import { BUILTINS_PYTHON_VERSION } from "../../src/languages/python/builtins.ts";
import { GLOBALS_FILE, globalsText } from "../../src/languages/typescript/globals.gen.ts";
import { type CallCounts, callCounts, lookupSymbol } from "../../src/lookups.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

let project: string;
let store: Store;

async function build(files: Record<string, string>): Promise<{ db: Database; layer: string; close: () => void }> {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  // These test name-based resolution, so the repo names them; the default is type-based resolution (trustmybot/tmb#337).
  writeSetting(store, HUMAN, "graph_resolution", "name-based");
  await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  return { db: view.db, layer: view.layer, close: () => view.db.close() };
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-call-states-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  store?.close();
  rmSync(project, { recursive: true, force: true });
});

const counts = (resolved: number, external: number, unresolved: number): CallCounts => ({ resolved, external, unresolved });

function card(db: Database, layer: string, name: string, file: string) {
  const [found] = lookupSymbol(db, layer, name, file).cards;
  if (!found) throw new Error(`no ${name} in ${file}`);
  return found;
}

/** The own counts of each unnamed function in `file`, in the order they are written. */
function unnamedCounts(db: Database, layer: string, file: string): CallCounts[] {
  const rows = db.query("SELECT id FROM symbols WHERE layer = ? AND path = ? AND unnamed = 1 ORDER BY start_line, id").all(layer, file) as { id: number }[];
  return rows.map((r) => callCounts(db, r.id));
}

describe("TypeScript", () => {
  const FILES: Record<string, string> = {
    "src/shapes.ts": ["export function surface(w: number, h: number) { return w * h; }", "export class Crate { open() { return 1; } }", "export function maker() { return () => 2; }", ""].join("\n"),
    // A script, with no import or export: its top-level names are globals of every script, so a
    // built-in of the same name is not proven to be the built-in.
    "src/legacy.js": "function queueMicrotask(cb) { cb(); }\n",
    "src/use.ts": [
      'import { surface, Crate, maker } from "./shapes.ts";',
      'import * as nodePath from "node:path";',
      'import paint from "some-painter";',
      'import { tally } from "some-counter";',
      'import { gone } from "./nowhere.ts";',
      "export function measure(items: number[]) {",
      "  surface(2, 3);", // resolved
      "  new Crate();", // resolved
      "  Math.max(1, 2);", // external: Math is a global and declares max
      '  parseFloat("4");', // external: a global
      '  nodePath.join("a", "b");', // external: called on an import of a package
      '  paint("x");', // external: a default import of a package
      "  tally(items);", // external: a named import of a package
      "  gone();", // unresolved: a relative import names the repo's own code
      "  items.map((n) => Math.abs(n));", // items.map: unresolved, no receiver type is guessed; Math.abs is the arrow's own
      "  maker()();", // maker(): resolved; the call of its result: unresolved
      "  queueMicrotask(() => {});", // unresolved: a script of the repo declares that name at its top
      "}",
      "export function shadowed(parseFloat: (s: string) => number) {",
      '  return parseFloat("1");', // unresolved: the parameter is not the global
      "}",
      "const Reflect = { own() { return 0; } };",
      "export function fileShadow() {",
      "  return Reflect.own();", // not external: the file declares Reflect
      "}",
      "export function notAMember() {",
      "  return Math.nothingSuch();", // unresolved: the global declares no such member
      "}",
      "",
    ].join("\n"),
  };

  test("each call is resolved, external or unresolved, and the three add up to the calls written", async () => {
    const { db, layer, close } = await build(FILES);
    try {
      const measure = card(db, layer, "measure", "src/use.ts");
      // 12 calls written in measure and 1 in its arrow: 3 resolved, 6 external, 4 unresolved.
      expect(measure.calls).toEqual(counts(3, 6, 4));
      expect(measure.callsNote).toBe("Unresolved calls: 4 of 13. The graph could not prove where they go; search its body by text for them.");
      expect(card(db, layer, "shadowed", "src/use.ts").calls).toEqual(counts(0, 0, 1));
      const fileShadow = card(db, layer, "fileShadow", "src/use.ts").calls;
      expect(fileShadow.external).toBe(0);
      expect(fileShadow.resolved + fileShadow.unresolved).toBe(1);
      expect(card(db, layer, "notAMember", "src/use.ts").calls).toEqual(counts(0, 0, 1));
      expect(card(db, layer, "surface", "src/shapes.ts").calls).toEqual(counts(0, 0, 0));
      expect(card(db, layer, "surface", "src/shapes.ts").callsNote).toBeUndefined();
    } finally {
      close();
    }
  });

  test("each call a card lists says its state (trustmybot/tmb#477)", async () => {
    const { db, layer, close } = await build(FILES);
    try {
      const measure = card(db, layer, "measure", "src/use.ts");
      const callee = (name: string) => measure.callees.find((c) => c.name === name);
      expect(callee("surface")).toMatchObject({ state: "resolved", target: { path: "src/shapes.ts" } });
      expect(callee("parseFloat")).toMatchObject({ state: "external", target: null });
      expect(callee("gone")).toMatchObject({ state: "unresolved", target: null });
    } finally {
      close();
    }
  });

  test("a call in an unnamed function counts in that function's own counts", async () => {
    const { db, layer, close } = await build(FILES);
    try {
      // The arrows of use.ts, in order: `(n) => Math.abs(n)`, then `() => {}`.
      expect(unnamedCounts(db, layer, "src/use.ts")).toEqual([counts(0, 1, 0), counts(0, 0, 0)]);
    } finally {
      close();
    }
  });
});

describe("Python", () => {
  const FILES: Record<string, string> = {
    "pkg/__init__.py": "",
    "pkg/geometry.py": "def surface(w, h):\n    return w * h\n",
    // A module of the repo, found from any folder: an import of it is not proven a package.
    "lib/helpers.py": "def go():\n    return 1\n",
    "pkg/use.py": [
      "import os",
      "import json as j",
      "from collections import OrderedDict",
      "from .geometry import surface",
      "import helpers",
      "",
      "def measure(items):",
      "    surface(2, 3)", // resolved
      "    len(items)", // external: a builtin
      "    os.getcwd()", // external: called on an import of a package
      "    j.dumps({})", // external: an import bound under another name
      "    OrderedDict()", // external: a name imported from a package
      "    items.append(1)", // unresolved: no receiver type is guessed
      "    helpers.go()", // not external: the repo has a helpers module
      '    "x".join([])', // unresolved: called on no name
      "    sorted(items, key=lambda v: abs(v))", // sorted and abs: external; abs is the lambda's own call, which adds to measure, the named function around it
      "    str.upper('a')", // external: the builtin str has a callable upper
      "    dict.nothing_such()", // unresolved: the builtin has no such attribute
      "",
      "def own_open(path):",
      "    def open(p):",
      "        return p",
      "    return open(path)", // resolved or unresolved, never external: the function binds open
      "",
      "class Shelf:",
      "    len = 3",
      "    size = len([1])", // not external: the class body binds len before the builtins
      "",
    ].join("\n"),
    "pkg/starred.py": ["from os.path import *", "", "def uses():", "    return len([])", ""].join("\n"), // not external: the star may bind len
  };

  test("each call is resolved, external or unresolved, and the three add up to the calls written", async () => {
    const { db, layer, close } = await build(FILES);
    try {
      const measure = card(db, layer, "measure", "pkg/use.py").calls;
      // 12 calls: surface resolved; len, os.getcwd, j.dumps, OrderedDict, sorted, abs, str.upper
      // external; items.append, "x".join, dict.nothing_such unresolved; helpers.go resolved or unresolved.
      expect(measure.external).toBe(7);
      expect(measure.resolved + measure.external + measure.unresolved).toBe(12);
      expect(measure.unresolved).toBeGreaterThanOrEqual(3);
      const ownOpen = card(db, layer, "own_open", "pkg/use.py").calls;
      expect(ownOpen.external).toBe(0);
      expect(ownOpen.resolved + ownOpen.unresolved).toBe(1);
      const shelf = card(db, layer, "Shelf", "pkg/use.py").calls;
      expect(shelf.external).toBe(0);
      expect(shelf.resolved + shelf.unresolved).toBe(1);
      expect(card(db, layer, "uses", "pkg/starred.py").calls).toEqual(counts(0, 0, 1));
    } finally {
      close();
    }
  });
});

describe("the built-in lists", () => {
  test("the TypeScript globals are what the compiler's default library declares", () => {
    expect(readFileSync(GLOBALS_FILE, "utf8")).toBe(globalsText());
  });

  const builtins = pythonBuiltins();
  const same = builtins !== null && builtins.version === BUILTINS_PYTHON_VERSION;
  // The list follows one Python version; another version, or none on PATH, cannot check it.
  if (!same) console.warn(`skipped: the Python builtins list: no Python ${BUILTINS_PYTHON_VERSION} on PATH`);
  test.skipIf(!same)(`the Python builtins are what Python ${BUILTINS_PYTHON_VERSION}'s builtins module holds (skipped without that Python on PATH)`, () => {
    expect(readFileSync(BUILTINS_FILE, "utf8")).toBe(builtinsText(builtins!));
  });
});

describe("schema", () => {
  test("a graph of schema 5 gains the call state column and keeps its edges", () => {
    const dir = path.join(project, ".code-graph");
    mkdirSync(dir, { recursive: true });
    // Open once to learn the file's place, then wind it back to schema 5 without the column.
    openGraphDb(project).close();
    const file = path.join(dir, "graph.db");
    const old = new Database(file);
    old.run("ALTER TABLE edges DROP COLUMN call_state");
    old.run("PRAGMA user_version = 5");
    old.close();
    const db = openGraphDb(project);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(GRAPH_SCHEMA_VERSION);
      expect(db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'call_state'").get()).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
