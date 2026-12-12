// A Python construction in type-based resolution (README.md, "Calls"): `C(...)` keeps the class as
// its target and gains, as a further target and a must edge, the one `__init__` def Python's lookup
// proves runs: C's own, or the first one C's method resolution order reaches. When any step of the
// proof fails, a decorated class, a binding other than one plain def, a `__new__`, a metaclass, a
// library class first, or a def held by a function, the construction reaches the class alone. The
// fixtures are small programs of their own; each expectation is read off the rule.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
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

function commit(files: Record<string, string>): string {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-construction-init-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-construction-init-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-construction-init-git-")));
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

type Row = { file: string; src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; strategy: string; kind: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: Row[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy, e.kind
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as Row[];
  return { db, rows };
}

/**
 * The call of `name` written on `line` of `file`: its state and every node it reaches, the call's
 * own row first. The state is on the call's first row alone; each further target is a row of its own
 * at the call's place, with no state.
 */
function callAt(rows: Row[], file: string, name: string, line: number): { state: string; target: string | null; more: string[] } {
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line && (r.kind === "calls" || r.kind === "instantiates"));
  const own = found.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`${own.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  // Every row of the call is at the same place.
  expect(new Set(found.map((r) => `${r.src}:${r.pos}`)).size).toBe(1);
  return { state: own[0]!.call_state!, target: own[0]!.dst, more: found.filter((r) => r.call_state === null).map((r) => r.dst!).sort() };
}

const withInit = (cls: string, init: string) => ({ state: "resolved", target: cls, more: [init] });
const alone = (cls: string) => ({ state: "resolved", target: cls, more: [] });

describe("a construction reaches the class and the __init__ that runs", () => {
  const SHAPES = lines(
    "class Base:", // 1
    "    def __init__(self, n=0):",
    "        self.n = n",
    "",
    "", // 5
    "class Child(Base):",
    "    pass",
    "",
    "",
    "class Grandchild(Child):", // 10
    "    pass",
    "",
    "",
    "class Left:",
    "    def __init__(self):", // 15
    "        self.side = 1",
    "",
    "",
    "class Right:",
    "    def __init__(self):", // 20
    "        self.side = 2",
    "",
    "",
    "class Both(Left, Right):",
    "    pass", // 25
    "",
    "",
    "class Via(Base):",
    "    pass",
    "", // 30
    "",
    "class Own(Base):",
    "    def __init__(self):",
    "        super().__init__(1)",
    "", // 35
    "",
    "class Diamond(Via, Own):",
    "    pass",
    "",
    "", // 40
    "class Typed(metaclass=type):",
    "    def __init__(self):",
    "        self.t = 1",
    "",
    "", // 45
    "class Wrap:",
    "    def __init__(self, f):",
    "        self.f = f",
    "",
    "", // 50
    "@Wrap",
    "def wrapped():",
    "    return 0",
    "",
    "", // 55
    "def go():",
    "    Base()",
    "    Child()",
    "    Grandchild()",
    "    Both()", // 60
    "    Diamond()",
    "    Typed()",
    "    return 0",
  );

  test("a class's own __init__, one level and two levels up, and through multiple inheritance in method resolution order", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/shapes.py": SHAPES });
    expect(callAt(rows, "pkg/shapes.py", "Base", 57)).toEqual(withInit("pkg/shapes.py:Base", "pkg/shapes.py:Base.__init__"));
    expect(callAt(rows, "pkg/shapes.py", "Child", 58)).toEqual(withInit("pkg/shapes.py:Child", "pkg/shapes.py:Base.__init__"));
    expect(callAt(rows, "pkg/shapes.py", "Grandchild", 59)).toEqual(withInit("pkg/shapes.py:Grandchild", "pkg/shapes.py:Base.__init__"));
    // The first base in the order decides: Left before Right.
    expect(callAt(rows, "pkg/shapes.py", "Both", 60)).toEqual(withInit("pkg/shapes.py:Both", "pkg/shapes.py:Left.__init__"));
    // Diamond, Via, Own, Base: Own comes before Base in the order, so Own's __init__ runs.
    expect(callAt(rows, "pkg/shapes.py", "Diamond", 61)).toEqual(withInit("pkg/shapes.py:Diamond", "pkg/shapes.py:Own.__init__"));
    // Naming `type` as the metaclass is the default one.
    expect(callAt(rows, "pkg/shapes.py", "Typed", 62)).toEqual(withInit("pkg/shapes.py:Typed", "pkg/shapes.py:Typed.__init__"));
    db.close();
  });

  test("a bare decorator line that is a class calls it, and runs its __init__", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/shapes.py": SHAPES });
    expect(callAt(rows, "pkg/shapes.py", "Wrap", 51)).toEqual(withInit("pkg/shapes.py:Wrap", "pkg/shapes.py:Wrap.__init__"));
    db.close();
  });

  test("a construction of an imported class, by name and through a module's attribute, reaches the inherited __init__", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/shapes.py": SHAPES,
      "app/__init__.py": "",
      "app/main.py": lines("import pkg.shapes as shapes", "from pkg.shapes import Child", "", "", "def go():", "    Child()", "    return shapes.Grandchild()"),
    });
    expect(callAt(rows, "app/main.py", "Child", 6)).toEqual(withInit("pkg/shapes.py:Child", "pkg/shapes.py:Base.__init__"));
    expect(callAt(rows, "app/main.py", "Grandchild", 7)).toEqual(withInit("pkg/shapes.py:Grandchild", "pkg/shapes.py:Base.__init__"));
    db.close();
  });
});

describe("a construction reaches the class alone when the __init__ that runs is not proven", () => {
  const CASES = lines(
    "from dataclasses import dataclass", // 1
    "",
    "",
    "class Base:",
    "    def __init__(self):", // 5
    "        self.n = 0",
    "",
    "",
    "class Plain:",
    "    pass", // 10
    "",
    "",
    "class Failure(Exception):",
    "    pass",
    "", // 15
    "",
    "class LibraryFirst(Exception, Base):",
    "    pass",
    "",
    "", // 20
    "@dataclass",
    "class Record:",
    "    n: int = 0",
    "",
    "", // 25
    "@dataclass",
    "class RecordOfBase(Base):",
    "    pass",
    "",
    "", // 30
    "def keep(cls):",
    "    return cls",
    "",
    "",
    "@keep", // 35
    "class Kept:",
    "    def __init__(self):",
    "        self.k = 1",
    "",
    "", // 40
    "class BelowKept(Kept):",
    "    pass",
    "",
    "",
    "def setup(self):", // 45
    "    self.a = 1",
    "",
    "",
    "class Assigned:",
    "    __init__ = setup", // 50
    "",
    "",
    "class BelowAssigned(Assigned):",
    "    pass",
    "", // 55
    "",
    "FLAG = True",
    "",
    "",
    "class Guarded:", // 60
    "    if FLAG:",
    "        def __init__(self):",
    "            self.g = 1",
    "",
    "", // 65
    "class Tried:",
    "    try:",
    "        def __init__(self):",
    "            self.t = 1",
    "    except Exception:", // 70
    "        pass",
    "",
    "",
    "class Fresh:",
    "    def __new__(cls):", // 75
    "        return super().__new__(cls)",
    "",
    "    def __init__(self):",
    "        self.f = 1",
    "", // 80
    "",
    "class BelowFresh(Fresh):",
    "    def __init__(self):",
    "        self.b = 1",
    "", // 85
    "",
    "class Meta(type):",
    "    pass",
    "",
    "", // 90
    "class Measured(metaclass=Meta):",
    "    def __init__(self):",
    "        self.m = 1",
    "",
    "", // 95
    "def keep_fn(f):",
    "    return f",
    "",
    "",
    "class DecoratedDef:", // 100
    "    @keep_fn",
    "    def __init__(self):",
    "        self.d = 1",
    "",
    "", // 105
    "class Factory(Base):",
    "    @classmethod",
    "    def make(cls):",
    "        return cls()",
    "", // 110
    "",
    "def go():",
    "    Plain()",
    "    Failure()",
    "    LibraryFirst()", // 115
    "    Record()",
    "    RecordOfBase()",
    "    Kept()",
    "    BelowKept()",
    "    Assigned()", // 120
    "    BelowAssigned()",
    "    Guarded()",
    "    Tried()",
    "    Fresh()",
    "    BelowFresh()", // 125
    "    Measured()",
    "    DecoratedDef()",
    "    return 0",
  );

  test("no class of the repo in the order binds __init__, or a library class comes first", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/cases.py": CASES });
    expect(callAt(rows, "pkg/cases.py", "Plain", 113)).toEqual(alone("pkg/cases.py:Plain"));
    expect(callAt(rows, "pkg/cases.py", "Failure", 114)).toEqual(alone("pkg/cases.py:Failure"));
    expect(callAt(rows, "pkg/cases.py", "LibraryFirst", 115)).toEqual(alone("pkg/cases.py:LibraryFirst"));
    db.close();
  });

  test("a class in the order is decorated: the decorated class itself, a class below it, and a decorated class with a written __init__", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/cases.py": CASES });
    expect(callAt(rows, "pkg/cases.py", "Record", 116)).toEqual(alone("pkg/cases.py:Record"));
    expect(callAt(rows, "pkg/cases.py", "RecordOfBase", 117)).toEqual(alone("pkg/cases.py:RecordOfBase"));
    expect(callAt(rows, "pkg/cases.py", "Kept", 118)).toEqual(alone("pkg/cases.py:Kept"));
    expect(callAt(rows, "pkg/cases.py", "BelowKept", 119)).toEqual(alone("pkg/cases.py:BelowKept"));
    db.close();
  });

  test("__init__ bound by assignment, under `if`, under `try`, or as a decorated def", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/cases.py": CASES });
    expect(callAt(rows, "pkg/cases.py", "Assigned", 120)).toEqual(alone("pkg/cases.py:Assigned"));
    expect(callAt(rows, "pkg/cases.py", "BelowAssigned", 121)).toEqual(alone("pkg/cases.py:BelowAssigned"));
    expect(callAt(rows, "pkg/cases.py", "Guarded", 122)).toEqual(alone("pkg/cases.py:Guarded"));
    expect(callAt(rows, "pkg/cases.py", "Tried", 123)).toEqual(alone("pkg/cases.py:Tried"));
    expect(callAt(rows, "pkg/cases.py", "DecoratedDef", 127)).toEqual(alone("pkg/cases.py:DecoratedDef"));
    db.close();
  });

  test("a class in the order defines __new__, or the class names a metaclass", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/cases.py": CASES });
    expect(callAt(rows, "pkg/cases.py", "Fresh", 124)).toEqual(alone("pkg/cases.py:Fresh"));
    expect(callAt(rows, "pkg/cases.py", "BelowFresh", 125)).toEqual(alone("pkg/cases.py:BelowFresh"));
    expect(callAt(rows, "pkg/cases.py", "Measured", 126)).toEqual(alone("pkg/cases.py:Measured"));
    db.close();
  });

  test("`cls()` in a classmethod of a class whose construction proves its __init__ adds it (python-cls-construction.test.ts)", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/cases.py": CASES });
    expect(callAt(rows, "pkg/cases.py", "cls", 109)).toEqual(withInit("pkg/cases.py:Factory", "pkg/cases.py:Base.__init__"));
    db.close();
  });

  test("a class defined inside a function adds no __init__", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/inner.py": lines("def build():", "    class Inner:", "        def __init__(self):", "            self.i = 1", "", "    return Inner()"),
    });
    expect(callAt(rows, "pkg/inner.py", "Inner", 6).more).toEqual([]);
    db.close();
  });
});

describe("a rebinding of __init__ after the class body leaves the construction the class alone", () => {
  const MODELS = lines(
    "class Base:", // 1
    "    def __init__(self):",
    "        self.n = 0",
    "",
    "", // 5
    "class Child(Base):",
    "    pass",
    "",
    "",
    "class Unrelated:", // 10
    "    def __init__(self):",
    "        self.u = 0",
    "",
    "",
    "def go():", // 15
    "    Base()",
    "    Child()",
    "    Unrelated()",
    "    return 0",
  );
  const WRAPPER = ["def wrapper(self):", "    return None", "", ""];
  const run = (patch: Record<string, string>) => typeBased({ "pkg/__init__.py": "", "pkg/models.py": MODELS, ...patch });
  const base = "pkg/models.py:Base";
  const child = "pkg/models.py:Child";
  const unrelated = "pkg/models.py:Unrelated";

  test("an assignment to the deciding class's __init__ in another file: the class and every class it decides for keep the class alone", async () => {
    const { db, rows } = await run({ "pkg/patch.py": lines("from pkg.models import Base", "", "", ...WRAPPER, "Base.__init__ = wrapper") });
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    // A rebinding on another class changes nothing for this one.
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    db.close();
  });

  test("an assignment to a class before the deciding one: that class keeps the class alone, the deciding class above it does not change", async () => {
    const { db, rows } = await run({ "pkg/patch.py": lines("import pkg.models as models", "", "", ...WRAPPER, "models.Child.__init__ = wrapper") });
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(withInit(base, "pkg/models.py:Base.__init__"));
    db.close();
  });

  test("`setattr` with the literal name, in a test file", async () => {
    const plain = await run({ "tests/test_patch.py": lines("from pkg.models import Base", "", "", ...WRAPPER, "def test_it():", '    setattr(Base, "__init__", wrapper)') });
    expect(callAt(plain.rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(plain.rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    expect(callAt(plain.rows, "pkg/models.py", "Unrelated", 18)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    plain.db.close();
  });

  test("`monkeypatch.setattr` with the literal name rebinds as `setattr` does", async () => {
    const { db, rows } = await run({ "tests/test_patch.py": lines("from pkg.models import Child", "", "", ...WRAPPER, "def test_it(monkeypatch):", '    monkeypatch.setattr(Child, "__init__", wrapper)') });
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(withInit(base, "pkg/models.py:Base.__init__"));
    db.close();
  });

  test("`del` of a class's __init__", async () => {
    const { db, rows } = await run({ "pkg/patch.py": lines("from pkg.models import Base", "", "", "del Base.__init__") });
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    db.close();
  });

  test("a rebinding whose receiver names no one class leaves every construction the class alone", async () => {
    const { db, rows } = await run({ "pkg/patch.py": lines(...WRAPPER, "def patch(k):", "    k.__init__ = wrapper") });
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(alone(unrelated));
    db.close();
  });

  test("a rebinding on an unrelated class, and a setattr of another name, change nothing", async () => {
    const { db, rows } = await run({
      "pkg/patch.py": lines("from pkg.models import Unrelated, Base", "", "", ...WRAPPER, "Unrelated.__init__ = wrapper", 'setattr(Base, "build", wrapper)', "name = '__init__'", "setattr(Base, name, wrapper)"),
    });
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(withInit(base, "pkg/models.py:Base.__init__"));
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(withInit(child, "pkg/models.py:Base.__init__"));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(alone(unrelated));
    db.close();
  });
});

describe("a rebinding through a receiver that may be any class below its own leaves that class and every class below it alone", () => {
  // Lines 8 to 10 hold the method that rebinds; line 24 a statement of make before the constructions.
  const models = (method: [string, string, string], first = "    pass") =>
    lines(
      "class Base:", // 1
      "    def __init__(self):",
      "        self.n = 0",
      "",
      "    def quiet(self):", // 5
      "        return None",
      "",
      ...method, // 8, 9, 10
      "",
      "", // 12
      "class Sub(Base):",
      "    def __init__(self):",
      "        self.s = 0", // 15
      "",
      "",
      "class Unrelated:",
      "    def __init__(self):",
      "        self.u = 0", // 20
      "",
      "",
      "def make():",
      first,
      "    Base()", // 25
      "    Sub()",
      "    Unrelated()",
      "    return 0",
    );
  const run = (text: string, more: Record<string, string> = {}) => typeBased({ "pkg/__init__.py": "", "pkg/models.py": text, ...more });
  const base = "pkg/models.py:Base";
  const sub = "pkg/models.py:Sub";
  const unrelated = "pkg/models.py:Unrelated";
  const belowAlone = (rows: Row[]): void => {
    expect(callAt(rows, "pkg/models.py", "Base", 25)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Sub", 26)).toEqual(alone(sub));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 27)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
  };

  test("`cls.__init__ = …` in `__init_subclass__`: a subclass with its own __init__ gains no __init__, the class edge stays", async () => {
    const { db, rows } = await run(models(["    def __init_subclass__(cls, **kw):", "        super().__init_subclass__(**kw)", "        cls.__init__ = Base.quiet"]));
    belowAlone(rows);
    db.close();
  });

  test("`cls.__init__ = …` in a classmethod", async () => {
    const { db, rows } = await run(models(["    @classmethod", "    def patch(cls):", "        cls.__init__ = Base.quiet"], "    Sub.patch()"));
    belowAlone(rows);
    db.close();
  });

  test("`self.__class__.__init__ = …` in an instance method", async () => {
    const { db, rows } = await run(models(["    def reset(self):", "        self.n = 1", "        self.__class__.__init__ = Base.quiet"]));
    belowAlone(rows);
    db.close();
  });

  test("`setattr(cls, \"__init__\", …)` in `__class_getitem__`", async () => {
    const { db, rows } = await run(models(["    def __class_getitem__(cls, item):", '        setattr(cls, "__init__", Base.quiet)', "        return cls"]));
    belowAlone(rows);
    db.close();
  });

  test("`self.__init__ = …` in an instance method keeps what the rule did: its own class alone", async () => {
    const { db, rows } = await run(models(["    def reset(self):", "        self.n = 1", "        self.__init__ = self.quiet"]));
    expect(callAt(rows, "pkg/models.py", "Base", 25)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Sub", 26)).toEqual(withInit(sub, "pkg/models.py:Sub.__init__"));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 27)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    db.close();
  });

  test("a method that rebinds nothing keeps every __init__ edge", async () => {
    const { db, rows } = await run(models(["    @classmethod", "    def build(cls):", "        return cls()"]));
    expect(callAt(rows, "pkg/models.py", "Base", 25)).toEqual(withInit(base, "pkg/models.py:Base.__init__"));
    expect(callAt(rows, "pkg/models.py", "Sub", 26)).toEqual(withInit(sub, "pkg/models.py:Sub.__init__"));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 27)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    db.close();
  });

  test("`cls.__init__ = …` in a method of a metaclass: a class it makes, and one below that, gain no __init__; a class of plain `type` keeps it", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/meta.py": lines(
        "def quiet(self):", // 1
        "    return None",
        "",
        "",
        "class Meta(type):", // 5
        "    def stamp(cls):",
        "        cls.__init__ = quiet",
        "",
        "",
        "class Made(metaclass=Meta):", // 10
        "    def __init__(self):",
        "        self.m = 0",
        "",
        "",
        "class Later(Made):", // 15
        "    def __init__(self):",
        "        self.l = 0",
        "",
        "",
        "class Plain:", // 20
        "    def __init__(self):",
        "        self.p = 0",
        "",
        "",
        "def make():", // 25
        "    Later.stamp()",
        "    Later()",
        "    Plain()",
        "    return 0",
      ),
    });
    expect(callAt(rows, "pkg/meta.py", "Later", 27)).toEqual(alone("pkg/meta.py:Later"));
    expect(callAt(rows, "pkg/meta.py", "Plain", 28)).toEqual(withInit("pkg/meta.py:Plain", "pkg/meta.py:Plain.__init__"));
    db.close();
  });

  const everyAlone = (rows: Row[]): void => {
    expect(callAt(rows, "pkg/models.py", "Base", 25)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Sub", 26)).toEqual(alone(sub));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 27)).toEqual(alone(unrelated));
  };
  const plain = models(["    def plain(self):", "        return 0", ""]);
  const WRAPPER = ["def wrapper(self):", "    return None", "", ""];

  test("`type(self).__init__ = …` still names no one class: every construction keeps the class alone", async () => {
    const { db, rows } = await run(models(["    def reset(self):", "        self.n = 1", "        type(self).__init__ = Base.quiet"]));
    everyAlone(rows);
    db.close();
  });

  test("a loop variable as the receiver still names no one class", async () => {
    const { db, rows } = await run(plain, { "pkg/patch.py": lines("from pkg.models import Base, Sub", "", "", ...WRAPPER, "for k in (Base, Sub):", "    k.__init__ = wrapper") });
    everyAlone(rows);
    db.close();
  });

  test("`setattr` on a parameter still names no one class", async () => {
    const { db, rows } = await run(plain, { "pkg/patch.py": lines(...WRAPPER, "def patch(k):", '    setattr(k, "__init__", wrapper)') });
    everyAlone(rows);
    db.close();
  });
});

describe("a rebinding of a library class's __init__ changes no construction of the repo, installed or not", () => {
  const MODELS = lines(
    "class Base:", // 1
    "    def __init__(self):",
    "        self.n = 0",
    "",
    "", // 5
    "class Child(Base):",
    "    pass",
    "",
    "",
    "class Unrelated:", // 10
    "    def __init__(self):",
    "        self.u = 0",
    "",
    "",
    "def go():", // 15
    "    Base()",
    "    Child()",
    "    Unrelated()",
    "    return 0",
  );
  const WRAPPER = ["def wrapper(self):", "    return None", "", ""];
  const run = (patch: Record<string, string>) => typeBased({ "pkg/__init__.py": "", "pkg/models.py": MODELS, ...patch });
  const base = "pkg/models.py:Base";
  const child = "pkg/models.py:Child";
  const unrelated = "pkg/models.py:Unrelated";
  const unchanged = (rows: Row[]): void => {
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(withInit(base, "pkg/models.py:Base.__init__"));
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(withInit(child, "pkg/models.py:Base.__init__"));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
  };
  const everyAlone = (rows: Row[]): void => {
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(alone(unrelated));
  };
  /** The stand-in Python on the PATH names a package folder outside the repo that holds these files. */
  const installed = (files: Record<string, string>): void => {
    const site = path.join(bin, "site-packages");
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
      writeFileSync(path.join(site, file), text);
    }
    writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify({ path: [site], prefix: "/fake/prefix" })}'\n`);
  };
  const MONKEYPATCHED = { "tests/test_patch.py": lines("from somelib import Thing", "", "", ...WRAPPER, "def test_it(monkeypatch):", '    monkeypatch.setattr(Thing, "__init__", wrapper)') };
  const LIBRARY = { "somelib/__init__.py": lines("class Thing:", "    def __init__(self):", "        self.t = 0") };

  test("`monkeypatch.setattr` on a class imported from a library that is not installed", async () => {
    const { db, rows } = await run(MONKEYPATCHED);
    unchanged(rows);
    db.close();
  });

  test("the same line with the library installed gives the same edges", async () => {
    installed(LIBRARY);
    const withPackage = await run(MONKEYPATCHED);
    unchanged(withPackage.rows);
    withPackage.db.close();
  });

  test("the same line with only a stub package for the library installed", async () => {
    installed({ "somelib-stubs/__init__.pyi": lines("class Thing:", "    def __init__(self) -> None: ...") });
    const { db, rows } = await run(MONKEYPATCHED);
    unchanged(rows);
    db.close();
  });

  test("`import lib` then an assignment through its attributes, `setattr` on an `as` alias, and `del` through a module alias", async () => {
    const { db, rows } = await run({
      "pkg/patch.py": lines(
        "import somelib",
        "import somelib.sub as sub",
        "from somelib.sub import Thing as Other",
        "",
        "",
        ...WRAPPER,
        "somelib.sub.Thing.__init__ = wrapper",
        'setattr(Other, "__init__", wrapper)',
        "del sub.Thing.__init__",
      ),
    });
    unchanged(rows);
    db.close();
  });

  test.each([
    ["a parameter", lines(...WRAPPER, "def patch(k):", "    k.__init__ = wrapper")],
    ["a local", lines("import somelib", "", "", ...WRAPPER, "def patch():", "    k = somelib.make()", "    k.__init__ = wrapper")],
    ["a name the unresolved import and an assignment bind", lines("from somelib import Thing", "", "", ...WRAPPER, "Thing = Thing.make()", "Thing.__init__ = wrapper")],
    ["a name the unresolved import binds under `try` and `except ImportError` rebinds", lines("try:", "    from somelib import Thing", "except ImportError:", "    Thing = object", "", "", ...WRAPPER, 'setattr(Thing, "__init__", wrapper)')],
  ])("a receiver that is %s still leaves every construction the class alone", async (_, patch) => {
    const { db, rows } = await run({ "pkg/patch.py": patch });
    everyAlone(rows);
    db.close();
  });

  test("a relative import of a missing module is never a library: every construction keeps the class alone", async () => {
    const missing = await run({ "pkg/patch.py": lines("from .missing import Thing", "", "", ...WRAPPER, "Thing.__init__ = wrapper") });
    everyAlone(missing.rows);
    missing.db.close();
  });

  test("a repo class reached by a relative import keeps the class alone for that class only", async () => {
    const { db, rows } = await run({ "pkg/patch.py": lines("from .models import Base", "", "", ...WRAPPER, "Base.__init__ = wrapper") });
    expect(callAt(rows, "pkg/models.py", "Base", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/models.py", "Child", 17)).toEqual(alone(child));
    expect(callAt(rows, "pkg/models.py", "Unrelated", 18)).toEqual(withInit(unrelated, "pkg/models.py:Unrelated.__init__"));
    db.close();
  });
});

describe("only a class proven as one class at the call gains the __init__ it runs", () => {
  const BASE = lines("class Base:", "    def __init__(self, *args):", "        self.args = args");
  const HELD = lines(
    "from pkg import models", // 1
    "from pkg.models import Base",
    "",
    "",
    "Alias = Base", // 5
    "",
    "",
    "class Holder:",
    "    provider_class: type[Base] = Base",
    "", // 10
    "    def __init__(self):",
    "        self.fixed = Base",
    "",
    "    def build(self):",
    "        self.provider_class()", // 15
    "        self.fixed()",
    "        return Holder.provider_class()",
    "",
    "    @classmethod",
    "    def make(cls):", // 20
    "        return cls()",
    "",
    "",
    "def through(param: type[Base]):",
    "    return param()", // 25
    "",
    "",
    "def local():",
    "    k = Base",
    "    return k()", // 30
    "",
    "",
    "def direct():",
    "    Base()",
    "    models.Base()", // 35
    "    Alias()",
    "    return 0",
  );
  const files = {
    "pkg/__init__.py": "",
    "pkg/models.py": BASE,
    "pkg/held.py": HELD,
    "app/__init__.py": "",
    "app/main.py": lines("import pkg.held as held", "from pkg.held import Alias", "", "", "def go():", "    Alias()", "    return held.Alias()"),
  };
  const base = "pkg/models.py:Base";
  const init = "pkg/models.py:Base.__init__";

  test("a class held by an instance or class attribute keeps its target and gains no __init__", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/held.py", "provider_class", 15)).toEqual(alone(base));
    expect(callAt(rows, "pkg/held.py", "fixed", 16)).toEqual(alone(base));
    expect(callAt(rows, "pkg/held.py", "provider_class", 17).more).toEqual([]);
    db.close();
  });

  test("a local variable gains no __init__; `cls` in a classmethod and a parameter typed type[C] gain the one their class's construction runs (python-cls-construction.test.ts)", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/held.py", "cls", 21)).toEqual(withInit("pkg/held.py:Holder", "pkg/held.py:Holder.__init__"));
    expect(callAt(rows, "pkg/held.py", "param", 25)).toEqual(withInit(base, init));
    expect(callAt(rows, "pkg/held.py", "k", 30).more).toEqual([]);
    db.close();
  });

  test("`type(self)(...)` in an instance method reaches the class and its __init__ (python-cls-construction.test.ts)", async () => {
    const { db, rows } = await typeBased({ ...files, "pkg/again.py": lines("class Again:", "    def __init__(self):", "        self.a = 1", "", "    def copy(self):", "        return type(self)()") });
    expect(callAt(rows, "pkg/again.py", "type(self)", 6)).toEqual(withInit("pkg/again.py:Again", "pkg/again.py:Again.__init__"));
    db.close();
  });

  test("the class's name written directly, through a module's attribute, and a once-bound module-level alias, here and imported, gain it", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/held.py", "Base", 34)).toEqual(withInit(base, init));
    expect(callAt(rows, "pkg/held.py", "Base", 35)).toEqual(withInit(base, init));
    // The variable stays the call's target; the class and its __init__ follow it.
    const alias = { state: "resolved", target: "pkg/held.py:Alias", more: [base, init].sort() };
    expect(callAt(rows, "pkg/held.py", "Alias", 36)).toEqual(alias);
    expect(callAt(rows, "app/main.py", "Alias", 6)).toEqual(alias);
    expect(callAt(rows, "app/main.py", "Alias", 7)).toEqual(alias);
    db.close();
  });
});

describe("an exception class runs its __init__ after BaseException.__new__", () => {
  const ERRORS = lines(
    "class AppError(Exception):", // 1
    "    def __init__(self, code):",
    "        super().__init__(code)",
    "        self.code = code",
    "", // 5
    "",
    "class NotFound(AppError):",
    "    pass",
    "",
    "", // 10
    "class Stop(BaseException):",
    "    def __init__(self):",
    "        super().__init__()",
    "",
    "", // 15
    "class Bare(Exception):",
    "    pass",
    "",
    "",
    "class Pair(tuple):", // 20
    "    def __init__(self, *a):",
    "        self.a = a",
    "",
    "",
    "class Text(str):", // 25
    "    def __init__(self, v):",
    "        self.v = v",
    "",
    "",
    "class Table(dict):", // 30
    "    def __init__(self):",
    "        super().__init__()",
    "",
    "",
    "def go():", // 35
    "    AppError(1)",
    "    NotFound(2)",
    "    Stop()",
    "    Bare()",
    "    Pair()", // 40
    "    Text('x')",
    "    Table()",
    "    return 0",
  );

  test("a repo exception class with its own or an inherited repo __init__ reaches it", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/errors.py": ERRORS });
    expect(callAt(rows, "pkg/errors.py", "AppError", 36)).toEqual(withInit("pkg/errors.py:AppError", "pkg/errors.py:AppError.__init__"));
    expect(callAt(rows, "pkg/errors.py", "NotFound", 37)).toEqual(withInit("pkg/errors.py:NotFound", "pkg/errors.py:AppError.__init__"));
    expect(callAt(rows, "pkg/errors.py", "Stop", 38)).toEqual(withInit("pkg/errors.py:Stop", "pkg/errors.py:Stop.__init__"));
    db.close();
  });

  test("an exception class with no repo __init__, and a class deriving from tuple, str or dict, keep the class alone", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/errors.py": ERRORS });
    expect(callAt(rows, "pkg/errors.py", "Bare", 39)).toEqual(alone("pkg/errors.py:Bare"));
    expect(callAt(rows, "pkg/errors.py", "Pair", 40)).toEqual(alone("pkg/errors.py:Pair"));
    expect(callAt(rows, "pkg/errors.py", "Text", 41)).toEqual(alone("pkg/errors.py:Text"));
    expect(callAt(rows, "pkg/errors.py", "Table", 42)).toEqual(alone("pkg/errors.py:Table"));
    db.close();
  });
});

describe("a name gains the __init__ only when its one binding in its scope brings the class in", () => {
  const BASE = lines("class Base:", "    def __init__(self, *args):", "        self.args = args");
  const MIXED = lines(
    "from pkg.models import Base", // 1
    "",
    "",
    "class Holder:",
    "    runner_class = None", // 5
    "",
    "    def run(self):",
    "        cls = self.runner_class",
    "        if cls is None:",
    "            from .models import Base as cls", // 10
    "        return cls(self)",
    "",
    "",
    "def through(kind=None):",
    "    if kind is None:", // 15
    "        from pkg.models import Base as kind",
    "    return kind()",
    "",
    "",
    "def imported_once():", // 20
    "    from pkg.models import Base as Made",
    "    return Made()",
    "",
    "",
    "def module_name():", // 25
    "    return Base()",
  );
  const files = { "pkg/__init__.py": "", "pkg/models.py": BASE, "pkg/mixed.py": MIXED };
  const init = "pkg/models.py:Base.__init__";

  test("a name in a def bound by an assignment from an attribute or by a parameter, and also by an import of the class, gains no __init__", async () => {
    const { db, rows } = await typeBased(files);
    // pyright names the import alone; the other binding may hold any class, so the call is unresolved, as the called-value rule leaves an import beside other bindings.
    const unresolved = { state: "unresolved", target: null, more: [] };
    expect(callAt(rows, "pkg/mixed.py", "cls", 11)).toEqual(unresolved);
    expect(callAt(rows, "pkg/mixed.py", "kind", 17)).toEqual(unresolved);
    db.close();
  });

  test("a name whose one binding in its scope is an import of the class, in a def and at module level, gains it", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/mixed.py", "Base", 22)).toEqual(withInit("pkg/models.py:Base", init));
    expect(callAt(rows, "pkg/mixed.py", "Base", 26)).toEqual(withInit("pkg/models.py:Base", init));
    db.close();
  });

  test("a name no binding of the file shows, brought in by a star import, keeps the class alone", async () => {
    const { db, rows } = await typeBased({ ...files, "pkg/star.py": lines("from pkg.models import *", "", "", "def go():", "    return Base()") });
    expect(callAt(rows, "pkg/star.py", "Base", 5)).toEqual(alone("pkg/models.py:Base"));
    db.close();
  });
});

describe("a name gains the __init__ when all its bindings lead to the same class", () => {
  const CONSOLE = lines("class Console:", "    def __init__(self, width=80):", "        self.width = width");
  const OTHER = lines("class Console:", "    def __init__(self):", "        self.width = 0");
  const GUARDED = lines(
    "from typing import TYPE_CHECKING", // 1
    "",
    "if TYPE_CHECKING:",
    "    from .console import Console",
    "", // 5
    "",
    "def show():",
    "    return Console()",
    "",
    "", // 10
    'if __name__ == "__main__":',
    "    from .console import Console",
    "",
    "    Console()",
  );
  const TWICE = lines(
    "import sys", // 1
    "from pkg.console import Console",
    "",
    "if sys.version_info >= (3, 8):",
    "    from pkg.console import Console", // 5
    "",
    "",
    "def show():",
    "    return Console()",
  );
  const SELF = lines(
    "class Panel:", // 1
    "    def __init__(self, title):",
    "        self.title = title",
    "",
    "", // 5
    "from .panel import Panel as Panel",
    "",
    "",
    "def make():",
    "    return Panel('x')", // 10
  );
  const USER = lines(
    "from pkg.panel import Panel", // 1
    "from pkg.guarded import Console",
    "",
    "",
    "def build():", // 5
    "    Console()",
    "    return Panel('y')",
  );
  const EITHER = lines(
    "try:", // 1
    "    from pkg.console import Console",
    "except ImportError:",
    "    from pkg.other import Console",
    "", // 5
    "",
    "def show():",
    "    return Console()",
  );
  const files = {
    "pkg/__init__.py": "",
    "pkg/console.py": CONSOLE,
    "pkg/other.py": OTHER,
    "pkg/guarded.py": GUARDED,
    "pkg/twice.py": TWICE,
    "pkg/panel.py": SELF,
    "pkg/user.py": USER,
    "pkg/either.py": EITHER,
  };
  const consoleInit = withInit("pkg/console.py:Console", "pkg/console.py:Console.__init__");
  const panelInit = withInit("pkg/panel.py:Panel", "pkg/panel.py:Panel.__init__");

  test("an import under `if TYPE_CHECKING:` and the same import in a `__main__` block, or an import repeated in a block, keep the class and gain its __init__", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/guarded.py", "Console", 8)).toEqual(consoleInit);
    expect(callAt(rows, "pkg/twice.py", "Console", 9)).toEqual(consoleInit);
    db.close();
  });

  test("a class statement beside `from .mod import C as C` in its own module keeps the class and gains its __init__, there and where another module imports it", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/panel.py", "Panel", 10)).toEqual(panelInit);
    expect(callAt(rows, "pkg/user.py", "Panel", 7)).toEqual(panelInit);
    expect(callAt(rows, "pkg/user.py", "Console", 6)).toEqual(consoleInit);
    db.close();
  });

  test("two imports of one name that lead to different classes stay unresolved", async () => {
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, "pkg/either.py", "Console", 8)).toEqual({ state: "unresolved", target: null, more: [] });
    db.close();
  });
});

describe("a name called in a method is looked up past the class body around it", () => {
  const SCHEMAS = lines(
    "class OpenAPIResponse:", // 1
    "    def __init__(self, body):",
    "        self.body = body",
    "",
    "", // 5
    "class Schemas:",
    "    def OpenAPIResponse(self, body):",
    "        return OpenAPIResponse(body)",
  );

  test("a method whose class body binds the called name reaches the module's class and its __init__", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/schemas.py": SCHEMAS });
    expect(callAt(rows, "pkg/schemas.py", "OpenAPIResponse", 8)).toEqual(withInit("pkg/schemas.py:OpenAPIResponse", "pkg/schemas.py:OpenAPIResponse.__init__"));
    db.close();
  });
});
