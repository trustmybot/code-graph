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

/** Properties read on `self` and `cls`: each form of one, where it is inherited, overridden or bound otherwise. */
const PROPERTIES = lines(
  "import threading",
  "from functools import cached_property",
  "class Parcel:",
  "    def __init__(self):",
  "        self.size = 1",
  "        self.replaced = 1",
  "    @property",
  "    def label(self): return 1",
  "    @property",
  "    def size(self): return 1",
  "    @size.setter",
  "    def size(self, value): pass",
  "    @size.deleter",
  "    def size(self): pass",
  "    @cached_property",
  "    def weight(self): return 1",
  "    @cached_property",
  "    def replaced(self): return 1",
  "    @property",
  "    def covered(self): return 1",
  "    covered = 1",
  "    @property",
  "    def noted(self): return 1",
  "    noted: int",
  "    @property",
  "    def doubled(self): return 1",
  "    @property",
  "    def doubled(self): return 2",
  "    @property",
  "    def __secret(self): return 1",
  "    @property",
  "    def unread(self): return 1",
  "    def reads_label(self): return self.label, self.label.upper()",
  "    def reads_size(self): return self.size",
  "    def reads_weight(self): return self.weight",
  "    def reads_secret(self): return self.__secret",
  "    def reads_rebound(self): return self.replaced, self.covered, self.noted, self.doubled",
  "    def writes_size(self):",
  "        self.size = 2",
  "        self.size += 2",
  "        del self.size",
  "    @classmethod",
  "    def of_class(cls): return cls.label",
  "",
  "class Box(Parcel):",
  "    def reads_inherited(self): return self.label, self.size, self.weight",
  "    def reads_other_secret(self): return self.__secret",
  "",
  "class Crate(Box):",
  "    @property",
  "    def label(self): return 2",
  "    def reads_own(self): return self.label",
  "",
  "class Plain(Crate): pass",
  "",
  "class Pallet(Plain):",
  "    @cached_property",
  "    def label(self): return 3",
  "",
  "class Stamped(Parcel):",
  "    label = 4",
  "    def reads_field(self): return self.label",
  "",
  "class Beside:",
  "    @property",
  "    def label(self): return 5",
  "",
  "class Worker(threading.Thread):",
  "    @property",
  "    def badge(self): return 1",
  "    def reads_badge(self): return self.badge",
  "",
  "def by_own_name(): return Parcel.label",
);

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
  "app/members.py": lines(
    "from functools import cached_property",
    "from not_installed import far_property",
    "class own_property:",
    "    def __init__(self, func): self.func = func",
    "    def __get__(self, instance, owner=None): return self.func(instance)",
    "class Ticket:",
    "    limit = 10",
    "    @property",
    "    def token(self): return 1",
    "    @property",
    "    def name(self): return 1",
    "    @property",
    "    def idle(self): return 1",
    "    @cached_property",
    "    def summary(self): return 1",
    "    @own_property",
    "    def digest(self): return 1",
    "    @far_property",
    "    def origin(self): return 1",
    "    def hook(self): pass",
    "    def title(self): pass",
    "    def has_it(self): return self.token",
    "    @classmethod",
    "    def class_has_it(cls): return cls.token",
    "",
    "class Plain:",
    "    def has_it_not(self): return self.token, self.hook",
    "",
    "def helper(): pass",
  ),
  "app/reads.py": lines(
    "import os",
    "import threading",
    "from pathlib import Path, PurePath",
    "from not_installed import Outer, outer",
    "from app import members",
    "from app.members import Plain, Ticket",
    "",
    "def reads_property(r): return r.token, r.token",
    "def reads_method(r): return [r.hook]",
    "def reads_deeper(r, make): return r.ticket.token, make().hook",
    "def reads_before_a_call(r): return r.token.upper()",
    "class Worker(threading.Thread):",
    "    def base_outside(self): return self.hook",
    "class Route(PurePath):",
    "    def found_outside(self): return self.name",
    "",
    "def no_member(r): return r.limit, r.helper, r.Ticket, r.elsewhere",
    "def on_module(): return members.token, os.token, outer.token",
    "def on_builtin(): return str.title, 'a'.title",
    "def writes_it(r):",
    "    r.token = 1",
    "    r.token += 1",
    "    del r.token",
    "def binds_it(r, xs, cm):",
    "    for r.token in xs: pass",
    "    with cm as r.hook: pass",
    "def calls_it(r): return r.hook()",
    "def by_text(r): return getattr(r, 'token')",
    "def in_annotation(r):",
    "    x: r.token = 1",
    "",
    "def one_outside(p: Path): return p.name",
    "def each_outside(p: Path | threading.Thread): return p.name",
    "def or_unknown(p: Path | Outer): return p.name",
    "def or_without_it(p: Path | Plain): return p.name",
    "def or_of_the_repo(p: Path | Ticket): return p.name",
    "def typed(t: Ticket): return t.token, t.summary, t.digest, t.origin",
  ),
  "app/props.py": PROPERTIES,
  // A method value on `self` and `cls` that classes below override, one of them as a property.
  "app/steps.py": lines(
    "def register(*handlers): pass",
    "",
    "class Step:",
    "    def act(self): pass",
    "    def alone(self): pass",
    "    def __kept(self): pass",
    "    def reads(self): register(self.act); register(self.act)",
    "    @classmethod",
    "    def reads_on_cls(cls): register(cls.act)",
    "    def reads_alone(self): register(self.alone)",
    "    def reads_kept(self): register(self.__kept)",
    "",
    "class Middle(Step):",
    "    def reads_inherited(self): register(self.act)",
    "",
    "class Low(Middle):",
    "    def act(self): pass",
    "    def __kept(self): pass",
    "    def reads_lowest(self): register(self.act)",
    "",
    "class Beside(Step):",
    "    @property",
    "    def act(self): return 1",
    "",
    "class Field(Step):",
    "    act = 1",
    "",
    "def by_name(): register(Step.act)",
    "def by_value(step: Step): register(step.act)",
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

    test("fields keep their edges beside a property's", () => {
      expect(members("Flask.fields")).toEqual(["reads_field Flask.items name-based", "reads_field Flask.limit name-based", "references Flask.total name-based"]);
    });

    /** The may edges `reader` has, as "kind member rule, 1 of N". */
    const possible = (reader: string): string[] => {
      const rows = db
        .query(
          `SELECT m.kind || ' ' || d.qualified_name || ' ' || m.rule || ', 1 of ' || m.candidates AS edge FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
            WHERE m.layer = ? AND s.qualified_name = ? ORDER BY edge`,
        )
        .all(layer, reader) as { edge: string }[];
      return rows.map((row) => row.edge);
    };

    test("a property read on self or cls is one edge to it, whatever its form, by the class order", () => {
      expect(members("Parcel.reads_label")).toEqual(["references Parcel.label name-based"]);
      expect(members("Parcel.of_class")).toEqual(["references Parcel.label name-based"]);
      expect(members("Parcel.reads_weight")).toEqual(["references Parcel.weight name-based"]);
      expect(members("Worker.reads_badge")).toEqual(["references Worker.badge name-based"]);
      expect(members("by_own_name")).toEqual(["references Parcel.label name-based"]);
    });

    test("an inherited property is an edge to the nearest base's", () => {
      expect(members("Box.reads_inherited")).toEqual(["label", "size", "weight"].map((name) => `references Parcel.${name} name-based`));
      expect(members("Crate.reads_own")).toEqual(["references Crate.label name-based"]);
    });

    test("a read of a property with a setter and a deleter is an edge to its getter alone, and a write is none", () => {
      const read = db
        .query(`SELECT d.end_line AS line FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.qualified_name = 'Parcel.reads_size'`)
        .all(layer);
      expect(read).toEqual([{ line: PROPERTIES.split("\n").indexOf("    def size(self): return 1") + 1 }]);
      expect(members("Parcel.writes_size")).toEqual([]);
      expect(members("Parcel.__init__")).toEqual([]);
    });

    test("each override of the property below the reader's class is a may edge, and one of no class below is not", () => {
      const both = ["references Crate.label override, 1 of 2", "references Pallet.label override, 1 of 2"];
      expect(possible("Parcel.reads_label")).toEqual(both);
      expect(possible("Parcel.of_class")).toEqual(both);
      expect(possible("Box.reads_inherited")).toEqual(both);
      expect(possible("Crate.reads_own")).toEqual(["references Pallet.label override, 1 of 1"]);
      expect(possible("Parcel.reads_weight")).toEqual([]);
      expect(possible("by_own_name")).toEqual([]);
    });

    test("each override of a method read as a value on self or cls, below the reader's class, is a may edge", () => {
      const both = ["references Beside.act override, 1 of 2", "references Low.act override, 1 of 2"];
      expect(members("Step.reads")).toEqual([`references Step.act ${strategy}`]);
      expect(possible("Step.reads")).toEqual(both);
      expect(possible("Step.reads_on_cls")).toEqual(both);
      expect(possible("Middle.reads_inherited")).toEqual(["references Low.act override, 1 of 1"]);
      for (const reader of ["Step.reads_alone", "Low.reads_lowest", "by_name", "by_value"]) expect(possible(reader)).toEqual([]);
    });

    test("a method value of a name Python keeps to its class has no override", () => {
      expect(members("Step.reads_kept")).toEqual([`references Step.__kept ${strategy}`]);
      expect(possible("Step.reads_kept")).toEqual([]);
    });

    test("a property's name the class binds otherwise, or that two properties share, is no edge to it", () => {
      expect(members("Parcel.reads_rebound").filter((edge) => edge.startsWith("references"))).toEqual([]);
      expect(members("Stamped.reads_field")).toEqual(["reads_field Stamped.label name-based"]);
      expect(possible("Stamped.reads_field")).toEqual([]);
    });

    test("a name Python keeps to its class is read there alone", () => {
      expect(members("Parcel.reads_secret")).toEqual(["references Parcel.__secret name-based"]);
      expect(members("Box.reads_other_secret")).toEqual([]);
    });

    test("a property read on self leaves the unused rows, and one nothing reads stays", () => {
      const unused = deadCode(db, layer, { limit: 200 }).rows.filter((row) => row.category === "unused").map((row) => row.qualifiedName);
      for (const read of ["Parcel.label", "Parcel.weight", "Crate.label", "Pallet.label"]) expect(unused).not.toContain(read);
      expect(unused).toEqual(expect.arrayContaining(["Parcel.unread", "Beside.label"]));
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

    /** The names `reader` has as unresolved references, which are no calls. */
    const unproven = (reader: string): string[] => {
      const rows = db
        .query(
          `SELECT e.dst_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id
            WHERE e.layer = ? AND s.qualified_name = ? AND e.kind = 'references' AND e.dst_id IS NULL AND e.call_state IS NULL ORDER BY name`,
        )
        .all(layer, reader) as { name: string }[];
      return rows.map((row) => row.name);
    };

    /** The unused rows with no unresolved use of their name, which the listing puts first. */
    const surest = (): string[] =>
      deadCode(db, layer, { limit: 200 })
        .rows.filter((row) => row.category === "unused" && row.unresolvedSameName === 0)
        .map((row) => row.qualifiedName);

    test("a property or a method read on a value nothing proves is one unresolved reference for a reader", () => {
      expect(unproven("reads_property")).toEqual(["token"]);
      expect(unproven("reads_method")).toEqual(["hook"]);
      expect(unproven("reads_deeper")).toEqual(["hook", "token"]);
      expect(unproven("reads_before_a_call")).toEqual(["token"]);
      expect(unproven("unproven")).toEqual(["nobody"]);
    });

    test("a read on self is kept when a base outside the repo may have the name", () => {
      expect(unproven("Worker.base_outside")).toEqual(["hook"]);
    });

    test("such a read takes its method or property out of the surest unused rows, and one nothing reads stays", () => {
      const rows = surest();
      expect(rows).toContain("Ticket.idle");
      for (const read of ["Ticket.token", "Ticket.hook", "Flask.nobody", "Flask.handler"]) expect(rows).not.toContain(read);
    });

    test("a name no method or property of the repo has is not kept", () => {
      expect(unproven("no_member")).toEqual([]);
    });

    test("a read on self or cls of a class known to have the name, or not to, is not kept", () => {
      expect(unproven("Ticket.has_it")).toEqual([]);
      expect(unproven("Ticket.class_has_it")).toEqual([]);
      expect(unproven("Plain.has_it_not")).toEqual([]);
    });

    test("a read on a module, a package's name or a built-in is not kept", () => {
      expect(unproven("on_module")).toEqual([]);
      expect(unproven("on_builtin")).toEqual([]);
    });

    test("a write, a deletion, a target, a callee, a getattr and an annotation are no read to keep", () => {
      for (const reader of ["writes_it", "binds_it", "calls_it", "by_text", "in_annotation", "writes", "on_object"]) expect(unproven(reader)).toEqual([]);
    });

    test("a read the tool finds outside the repo is not kept; by name its type is not known", () => {
      const kept = strategy === "type-based" ? [] : ["name"];
      expect(unproven("one_outside")).toEqual(kept);
      expect(unproven("each_outside")).toEqual(kept);
      expect(unproven("Route.found_outside")).toEqual(kept);
    });

    test("a property read on a value typed as its class is kept, whatever makes it one: no tool's answer links it", () => {
      expect(unproven("typed")).toEqual(["digest", "origin", "summary", "token"]);
    });

    test("a read on a union with a type not known, or one of the repo, is kept", () => {
      for (const reader of ["or_unknown", "or_without_it", "or_of_the_repo"]) expect(unproven(reader)).toEqual(["name"]);
    });
  });
}
