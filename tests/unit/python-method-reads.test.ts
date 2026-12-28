// A Python method read as a value and not called is a use of the method: a `references` edge from the
// symbol that owns the read, one per reader and method, on the proof a call of it needs
// (docs/CODE_GRAPH.md, "A name read as a value, not called, is a `references` edge"). By name, and by
// type with the real Pyrefly and the real ty. Expectations are read off that rule and Python's
// attribute lookup, not off the graph.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, deadCode, openGraphDb } from "../../src/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { privateStateDir } from "../lib/private-folder.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { ensureNativeAddon } from "./native/parity.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { PYTHON_TOOLS } from "./native/python-index.ts";
import { tyProgram } from "./native/ty-program.ts";

setDefaultTimeout(300_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** The methods of `App` that `targets` writes, each by its own form of target. */
const WRITTEN = ["looped", "entered", "packed", "listed", "entered_packed", "comp", "comp_packed"];

const targets = (receiver: string): string[] => [
  `    for ${receiver}.looped in xs: pass`,
  `    with cm as ${receiver}.entered: pass`,
  `    for (${receiver}.packed, other) in xs: pass`,
  `    for [other, ${receiver}.listed] in xs: pass`,
  `    with cm as (${receiver}.entered_packed, other): pass`,
  `    [1 for ${receiver}.comp in xs]`,
  `    {1 for (${receiver}.comp_packed, other) in xs}`,
];

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "app/base.py": lines(
    "def register(*handlers): pass",
    "",
    "class Flask:",
    "    limit = 10",
    "    def __init__(self):",
    "        self.items = []",
    "        self.rebound = register",
    "    def __init_subclass__(cls):",
    "        f = cls.finalize",
    "        register(f)",
    "    def handler(self): pass",
    "    def finalize(self): pass",
    "    def rebound(self): pass",
    "    def nobody(self): pass",
    "    def typed(self): pass",
    "    def written(self): pass",
    "    @classmethod",
    "    def made(cls): pass",
    "    @staticmethod",
    "    def static(): pass",
    "    @property",
    "    def total(self): return 1",
    "    def start(self):",
    "        register(self.handler)",
    "        register(self.handler, self.made, self.static)",
    "    def fields(self):",
    "        register(self.items, self.limit, self.total)",
    "    def reads_rebound(self):",
    "        register(self.rebound)",
    "    def called(self):",
    "        self.handler()",
  ),
  "app/below.py": lines(
    "from app.base import Flask, register",
    "",
    "class Below(Flask):",
    "    def inherited(self):",
    "        register(self.handler)",
    "",
    "class Shadow(Flask):",
    "    def __init__(self, other):",
    "        self.handler = other",
    "    def shadowed(self):",
    "        register(self.handler)",
    "",
    "class Stated(Flask):",
    "    finalize: object",
    "    def stated(self):",
    "        register(self.finalize)",
    "",
    "class Runner:",
    "    def run(self): pass",
    "",
    "class Holder:",
    "    def __init__(self, runner: Runner):",
    "        self.run = runner.run",
    "",
    "def writes(app: Flask, other):",
    "    app.written = other",
    "    del app.written",
    "",
    "def by_class():",
    "    register(Flask.handler)",
    "",
    "def by_type(app: Flask):",
    "    register(app.typed)",
    "",
    "def by_field(holder: Holder):",
    "    register(holder.run)",
    "",
    "def unproven(app):",
    "    register(app.nobody)",
  ),
  "app/targets.py": lines(
    "class App:",
    "    slot = 0",
    ...WRITTEN.map((name) => `    def ${name}(self): pass`),
    "    def noted(self): pass",
    "    def looped_over(self): pass",
    "    def opened(self): pass",
    "    def drawn_from(self): pass",
    "    def keyed(self): pass",
    "",
    "def on_object(app: App, xs, cm):",
    ...targets("app"),
    "",
    "def on_class(xs, cm):",
    ...targets("App"),
    "",
    "def reads_beside(xs):",
    "    for x in App.looped_over: pass",
    "    with App.opened as y: pass",
    "    [z for z in App.drawn_from]",
    "    for xs[App.keyed] in xs: pass",
    "",
    "def annotates():",
    "    x: App.noted = 1",
    "",
    "def field_looped(xs):",
    "    for App.slot in xs: pass",
    "",
    "def field_entered(cm):",
    "    with cm as App.slot: pass",
    "",
    "def field_packed(xs):",
    "    for (App.slot, other) in xs: pass",
    "",
    "def field_comp(xs):",
    "    [1 for App.slot in xs]",
  ),
};

let project: string;
let commit: string;
let db: Database;

beforeAll(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-method-reads-")));
  commit = gitRepo(project, FILES);
  db = openGraphDb(project, null);
});

afterAll(() => {
  restoreEnv();
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

for (const layer of ["name-based", ...PYTHON_TOOLS] as const) {
  describe(layer, () => {
    const strategy = layer === "name-based" ? "name-based" : "type-based";

    beforeAll(async () => {
      if (layer === "name-based") {
        await buildLayer(db, project, commit, layer, { force: true, strategy });
        return;
      }
      ensureNativeAddon();
      const program = layer === "ty" ? await tyProgram(privateStateDir()) : pyrefly();
      setEnv("CODE_GRAPH_PYTHON_TOOL", layer);
      const places = { searchPath: path.dirname(program), stateDir: privateStateDir(), program: "code-graph" };
      await buildLayer(db, project, commit, layer, { force: true, strategy, places });
    });

    /** The edges `reader` makes to a class's members, as "kind member strategy", each once. */
    const members = (reader: string): string[] => {
      const rows = db
        .query(
          `SELECT e.kind || ' ' || d.qualified_name || ' ' || e.strategy AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.layer = ? AND s.qualified_name = ? AND d.kind IN ('method', 'field') ORDER BY edge`,
        )
        .all(layer, reader) as { edge: string }[];
      return rows.map((row) => row.edge);
    };

    test("a method passed as an argument is one edge for a reader, however often it reads it", () => {
      expect(members("Flask.start")).toEqual([`references Flask.handler ${strategy}`, `references Flask.made ${strategy}`, `references Flask.static ${strategy}`]);
    });

    test("a method assigned from cls is an edge", () => {
      expect(members("Flask.__init_subclass__")).toEqual([`references Flask.finalize ${strategy}`]);
    });

    test("an inherited method, and one read on its class's own name, are edges", () => {
      expect(members("Below.inherited")).toEqual([`references Flask.handler ${strategy}`]);
      expect(members("by_class")).toEqual([`references Flask.handler ${strategy}`]);
    });

    test("a name the class, or a class below the method's, binds otherwise is no edge to the method", () => {
      expect(members("Shadow.shadowed")).toEqual(["reads_field Shadow.handler name-based"]);
      expect(members("Stated.stated")).toEqual(["reads_field Stated.finalize name-based"]);
      expect(members("Flask.reads_rebound")).toEqual([]);
    });

    test("fields keep their edges and a property's read makes none", () => {
      expect(members("Flask.fields")).toEqual(["reads_field Flask.items name-based", "reads_field Flask.limit name-based"]);
    });

    test("a write and a deletion are no read of the method, and a call stays a call", () => {
      expect(members("writes")).toEqual([]);
      expect(members("Flask.called")).toEqual([`calls Flask.handler ${strategy}`]);
    });

    test("a method read on another receiver is an edge when the tool gives its type", () => {
      expect(members("by_type")).toEqual(strategy === "type-based" ? ["references Flask.typed type-based"] : []);
    });

    test("a field that holds another class's method of its name is no read of that method", () => {
      expect(members("by_field")).toEqual([]);
    });

    test("a loop's, a comprehension's and a `with`'s target is no read of the method, which stays unused", () => {
      expect(members("on_object")).toEqual([]);
      expect(members("on_class")).toEqual([]);
      const unused = deadCode(db, layer, { limit: 200 }).rows.filter((row) => row.category === "unused").map((row) => row.qualifiedName);
      expect(unused).toEqual(expect.arrayContaining(WRITTEN.map((name) => `App.${name}`)));
    });

    test("what a loop, a comprehension or a `with` reads beside its target is an edge", () => {
      expect(members("reads_beside")).toEqual(["drawn_from", "keyed", "looped_over", "opened"].map((name) => `references App.${name} ${strategy}`));
    });

    test("a method named in an annotation is no read of it", () => {
      expect(members("annotates")).toEqual([]);
    });

    test("a field that is a loop's, a comprehension's or a `with`'s target keeps its edge", () => {
      for (const reader of ["field_looped", "field_entered", "field_packed", "field_comp"]) {
        expect(members(reader)).toEqual(["reads_field App.slot name-based"]);
      }
    });

    test("an unproven read leaves no edge and no unresolved row, and the method stays unused", () => {
      const unresolved = db.query("SELECT dst_name FROM edges WHERE layer = ? AND dst_id IS NULL AND dst_name = 'nobody'").all(layer);
      expect(unresolved).toEqual([]);
      const unused = deadCode(db, layer, { limit: 200 }).rows.filter((row) => row.category === "unused").map((row) => row.qualifiedName);
      expect(unused).toContain("Flask.nobody");
      expect(unused).not.toContain("Flask.handler");
      expect(unused).not.toContain("Flask.finalize");
    });
  });
}
