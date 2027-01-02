// The unused list in Python, Java, Go and Rust (docs/CODE_GRAPH.md, "Dead code is listed in four
// categories"): a function read as a value is used where it is read; a use of a method an interface, a
// protocol, a trait or an abstract class declares is a use of each method that implements it, and the
// declaration itself is never listed; and a name its package or module only gives again is
// `re-export-only`. Beside each used symbol is one nothing uses, which stays listed. By name and by
// type alike, unless a test says why the two differ. A language whose own tool this machine lacks is
// tested by name alone, unless CI requires the tool (CODE_GRAPH_REQUIRE_JDK, _GO, _RUST_ANALYZER).
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { javaFound, jdkRequired } from "../lib/jdk.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, type DeadCodeRow, deadCode, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");
const NAME = "name-based";
const TYPE = "type-based";
const runs = (program: string, arg: string): boolean => spawnSync(program, [arg]).status === 0;
const required = (name: string): boolean => (process.env[name] ?? "") !== "";

/** A layer of the project `files` make, by each strategy asked, and its lists. */
interface Lists {
  db: () => Database;
  /** The rows of the unused list, by name. */
  unused: (layer: string) => string[];
  /** The rows of every list, by name. */
  listed: (layer: string) => string[];
  /** How a row of the unused list is reached. */
  reached: (layer: string, name: string) => DeadCodeRow["reachability"] | undefined;
}

/** Runs `tests` over the project of `files`, once by name and, where `tool` runs or CI requires it, once by type. */
function inBoth(language: string, files: Record<string, string>, tool: { runs: boolean; required: boolean; name: string }, tests: (layer: string, lists: Lists) => void): void {
  const typed = tool.runs || tool.required;
  if (!typed) console.warn(`skipped: the type-based tests of dead-languages.test.ts for ${language}: no ${tool.name}`);
  describe(language, () => {
    let project: string;
    let db: Database;
    const rows = (layer: string) => deadCode(db, layer, { limit: 200 }).rows;
    const lists: Lists = {
      db: () => db,
      unused: (layer) => rows(layer).filter((row) => row.category === "unused").map((row) => row.qualifiedName),
      listed: (layer) => rows(layer).map((row) => row.qualifiedName),
      reached: (layer, name) => rows(layer).find((row) => row.category === "unused" && row.qualifiedName === name)?.reachability,
    };
    beforeAll(async () => {
      project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-dead-languages-")));
      git(project, "init", "-q");
      const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files }, language);
      db = openGraphDb(project, null);
      for (const strategy of typed ? [NAME, TYPE] : [NAME]) await buildLayer(db, project, sha, strategy as "name-based", { force: true, strategy: strategy as "name-based" });
    }, 600_000);
    afterAll(() => {
      db?.close();
      if (project) rmSync(project, { recursive: true, force: true });
    });
    describe.each(typed ? [NAME, TYPE] : [NAME])("%s", (layer) => {
      beforeEach(() => {
        if (layer === TYPE && !tool.runs) throw new Error(`this run requires ${tool.name}, and it does not run`);
      });
      tests(layer, lists);
    });
  });
}

const each = (names: string[], check: (name: string) => void): void => names.forEach(check);

// ---------------------------------------------------------------------------------------------------

const PYTHON: Record<string, string> = {
  "app/values.py": lines(
    "import functools",
    "def make():",
    "    def returned(): return 1",
    "    def idle(): return 2",
    "    return returned",
    "def give(run):",
    "    def passed(): return 1",
    "    run(passed)",
    "def keep(box):",
    "    def stored(): return 1",
    "    def keyed(): return 1",
    "    box.cb = stored",
    "    box.all = {'k': keyed}",
    "def kinds():",
    "    class Local: pass",
    "    class IdleLocal: pass",
    "    return Local",
    "def decorate(fn):",
    "    @functools.wraps(fn)",
    "    def wrapper(): return fn()",
    "    return wrapper",
    "def outer():",
    "    def one(): return 1",
    "    def two(): return give(one)",
    "    return two()",
    "def choose(first):",
    "    if first:",
    "        def either(): return 1",
    "    else:",
    "        def either(): return 2",
    "    return either",
    // Only itself reads it.
    "def again():",
    "    def itself(): return itself",
    // The parameter, not the function another scope has, is what is returned.
    "def hidden(shadowed): return shadowed",
    "def other():",
    "    def shadowed(): return 1",
    "make(); give(print); keep(object()); kinds(); decorate(print); outer(); again(); hidden(1); other(); choose(1)",
  ),
  "app/store.py": lines(
    "import abc",
    "from typing import Generic, Protocol, TypeVar",
    "T = TypeVar('T')",
    "class Store(abc.ABC, Generic[T]):",
    "    @abc.abstractmethod",
    "    def load(self): ...",
    "    @property",
    "    @abc.abstractmethod",
    '    def idle(self):',
    '        """Says whether it is idle."""',
    "        raise NotImplementedError",
    "    @abc.abstractmethod",
    "    def coded(self): return print(1)",
    "    def empty(self): pass",
    "class Shape(Protocol):",
    "    def area(self) -> int: ...",
    "    def unasked(self) -> int: pass",
  ),
  "app/impl.py": lines(
    "from .store import Store, Shape",
    "class Disk(Store):",
    "    def load(self): return 1",
    "    def idle(self): return 2",
    "    def coded(self): return 2",
    "    def extra(self): return 3",
    "class Typed(Store[int]):",
    "    def load(self): return 4",
    "class Square(Shape):",
    "    def area(self) -> int: return 1",
    "    def unasked(self) -> int: return 2",
    "class Loose:",
    "    def area(self) -> int: return 5",
    "Disk(); Typed(); Square(); Loose()",
  ),
  "app/use.py": lines("from .store import Store, Shape", "def run(store: Store, shape: Shape):", "    return store.load() + shape.area()", "run(None, None)"),
  "pkg/__init__.py": lines(
    "from .core import exported, used, _private",
    "from .core import renamed as other",
    "from .core import annotated, called",
    "from .star import *",
    "from .sub import deep",
    "try:",
    "    from .core import tried",
    "except ImportError:",
    "    tried = None",
    "def of(x: annotated): return called()",
  ),
  "pkg/core.py": lines(...["exported", "used", "_private", "renamed", "called", "tried", "lone", "imported"].map((name) => `def ${name}(): return "${name}"`), "class annotated: pass"),
  "pkg/star.py": lines("def starred(): return 1", "def _hidden(): return 2"),
  "pkg/sub/__init__.py": lines("from .impl import deep"),
  "pkg/sub/impl.py": lines("def deep(): return 1"),
  "pkg/plain.py": lines("from .core import imported"),
  "app/hooks.py": lines(
    "def register(run): run()",
    "class Hooks:",
    "    def __init_subclass__(cls):",
    "        cls.kept = cls.assigned",
    "    def argument(self): return 1",
    "    def assigned(self): return 2",
    "    def ignored(self): return 3",
    "    def start(self): register(self.argument)",
    "Hooks().start()",
  ),
  "app/usepkg.py": lines("from pkg import used", "used()"),
  "app/lots.py": lines(
    "class Lot:",
    "    @property",
    "    def worth(self): return 1",
    "    @property",
    "    def spare(self): return 2",
    "    @property",
    "    def checked(self): return 3",
    "def price(lot): return lot.worth, lot.checked",
    "Lot(); price(None)",
  ),
  "app/parts.py": lines(
    "from functools import cached_property",
    "def own_property(*of): return property",
    "class Box:",
    "    @property",
    "    def read(self): return 1",
    "    @read.setter",
    "    def read(self, value): pass",
    "    @read.deleter",
    "    def read(self): pass",
    "    @property",
    "    def unread(self): return 1",
    "    @unread.setter",
    "    def unread(self, value): pass",
    "    @property",
    "    def own(self): return 1",
    "    @own.setter",
    "    def own(self, value): print(self.own)",
    "    @own.deleter",
    "    def own(self): self.own",
    "    @own_property(1)",
    "    def called(self): return 1",
    "    @called.setter",
    "    def called(self, value): pass",
    "    @property",
    "    def spoken(self): return 1",
    "    def uses(self): return self.read, self.called",
    "class Below(Box):",
    "    @property",
    "    def read(self): return 2",
    "    @read.setter",
    "    def read(self, value): Box.read.fset(self, value)",
    "    @property",
    "    def unread(self): return 2",
    "    @unread.setter",
    "    def unread(self, value): pass",
    "class Apart:",
    "    @property",
    "    def read(self): return 3",
    "    @read.setter",
    "    def read(self, value): pass",
    "class Set(Box):",
    "    @property",
    "    def spoken(self): return 2",
    "    @spoken.setter",
    "    def spoken(self, value): Box.spoken.fset(self, value)",
    "Box().uses(); Below(); Apart(); Set()",
  ),
  "tests/test_lots.py": lines("from app.lots import Lot", "def test_spare(lot): assert lot.spare"),
};

inBoth("python", PYTHON, { runs: true, required: true, name: "pyrefly" }, (layer, { unused, listed, reached, db }) => {
  test("a nested function or class returned, passed, stored or kept in a literal is used where it is written", () => {
    each(["returned", "passed", "stored", "keyed", "Local", "wrapper", "one", "either"], (name) => expect(listed(layer)).not.toContain(name));
  });

  test("one nothing reads, one only itself reads and one whose name a parameter hides stay unused", () => {
    expect(unused(layer)).toEqual(expect.arrayContaining(["idle", "IdleLocal", "itself", "shadowed"]));
  });

  test("a method an abstract class or a protocol declares with no code is in no list; one with code is judged", () => {
    each(["Store.load", "Store.idle", "Shape.area", "Shape.unasked"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Store.coded", "Store.empty"]));
  });

  test("a use of a declared method uses each method that implements it, a generic base's too", () => {
    each(["Disk.load", "Typed.load", "Square.area"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Disk.idle", "Disk.coded", "Disk.extra", "Square.unasked", "Loose.area"]));
  });

  test("a method only read as a value, on self or on cls, is used; one nobody uses stays unused", () => {
    each(["Hooks.argument", "Hooks.assigned"], (name) => expect(listed(layer)).not.toContain(name));
    expect(reached(layer, "Hooks.ignored")).toBe("unused");
  });

  test("a property read on a value nothing proves has an unresolved use, so it is not among the surest unused rows", () => {
    const uses = (name: string) => deadCode(db(), layer, { limit: 200 }).rows.find((row) => row.category === "unused" && row.qualifiedName === name)?.unresolvedSameName;
    expect([uses("Lot.worth"), uses("Lot.checked"), uses("Lot.spare")]).toEqual([1, 1, 1]);
    expect(uses("Hooks.ignored")).toBe(0);
  });

  /** The unused rows of `app/parts.py` of each name: a property's parts share theirs. */
  const unusedParts = (...names: string[]): number[] => names.map((name) => unused(layer).filter((row) => row === name).length);

  test("a use of a property's getter uses its setter and its deleter, an override's too", () => {
    expect(unusedParts("Box.read", "Below.read", "Box.called")).toEqual([0, 0, 0]);
  });

  test("a property with no used part keeps each part in the unused list, and one of its name elsewhere uses none", () => {
    expect(unusedParts("Box.unread", "Below.unread", "Apart.read")).toEqual([2, 2, 2]);
  });

  test("a part of a property that only its other parts name is unused, where one of them names the base's too", () => {
    expect(unusedParts("Box.own", "Set.spoken", "Box.spoken")).toEqual([3, 2, 0]);
  });

  test("a name only a package's __init__ imports is re-export-only", () => {
    each(["exported", "_private", "renamed", "starred", "deep", "tried"], (name) => expect(reached(layer, name)).toBe("re-export-only"));
    each(["lone", "_hidden"], (name) => expect(reached(layer, name)).toBe("unused"));
  });

  test("one another file uses through the package, one the __init__ reads and one a plain module imports are used", () => {
    each(["used", "called", "annotated", "imported"], (name) => expect(unused(layer)).not.toContain(name));
  });

  test("the edges name the package's file, the symbol and the module as written", () => {
    const edges = db()
      .query("SELECT s.path || ' ' || e.dst_name || ' ' || e.hint || ' ' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 're_exports' ORDER BY edge")
      .all(layer) as { edge: string }[];
    expect(edges.map((row) => row.edge)).toEqual([
      "pkg/__init__.py * .star pkg/star.py",
      "pkg/__init__.py _private .core _private",
      "pkg/__init__.py deep .sub deep",
      "pkg/__init__.py exported .core exported",
      "pkg/__init__.py renamed .core renamed",
      "pkg/__init__.py tried .core tried",
      "pkg/__init__.py used .core used",
      "pkg/sub/__init__.py deep .impl deep",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------

const java = (pkg: string, ...body: string[]): string => lines(`package ${pkg};`, "import java.util.function.Supplier;", "import java.util.function.IntFunction;", ...body);

const JAVA: Record<string, string> = {
  "src/main/java/geo/Values.java": java(
    "geo",
    "public class Values {",
    "  Supplier<Integer> kept;",
    "  int viaThis() { return 1; }",
    "  static int viaType() { return 2; }",
    "  int stored() { return 3; }",
    "  int idle() { return 4; }",
    "  int over() { return 1; }",
    "  int over(int a, int b) { return a; }",
    "  static int take(Supplier<Integer> s) { return s.get(); }",
    "  Supplier<Integer> run() {",
    "    take(this::viaThis);",
    "    kept = this::stored;",
    "    take(this::over);",
    "    return Values::viaType;",
    "  }",
    "}",
    "class Below extends Values {",
    "  int own() { return 1; }",
    "  int alone() { return 1; }",
    "  { take(this::own); take(Other::given); }",
    "}",
  ),
  "src/main/java/geo/Other.java": java("geo", "public class Other {", "  static int given() { return 1; }", "  static int kept() { return 1; }", "}"),
  "src/main/java/geo/Shape.java": java(
    "geo",
    "public interface Shape<T> {",
    "  double area();",
    "  double unasked();",
    "  void put(T value);",
    "  void put(T value, int times);",
    "  default double twice() { return 2; }",
    "  default double idleDefault() { return 2; }",
    "  interface Part { int run(); }",
    "}",
  ),
  "src/main/java/geo/Base.java": java(
    "geo",
    "public abstract class Base {",
    "  abstract double load();",
    "  abstract double idle();",
    "  double plain() { return 1; }",
    "  native int elsewhere();",
    "}",
  ),
  "src/main/java/geo/Circle.java": java(
    "geo",
    "public class Circle extends Base implements Shape<Integer> {",
    "  public double area() { return 1; }",
    "  public double unasked() { return 1; }",
    "  public void put(Integer value) {}",
    "  public void put(Integer value, int times) {}",
    "  double load() { return 1; }",
    "  double idle() { return 1; }",
    "  double plain() { return super.plain(); }",
    "  double extra() { return 2; }",
    "}",
  ),
  // It implements the interface through a class that does not name it.
  "src/main/java/geo/Kept.java": java("geo", "public class Kept {", "  public double area() { return 3; }", "  public double unasked() { return 3; }", "}"),
  "src/main/java/geo/Loose.java": java("geo", "public class Loose {", "  public double area() { return 1; }", "}"),
  "src/main/java/far/Far.java": java("far", "import geo.Shape;", "public class Far extends geo.Kept implements Shape.Part {", "  public int run() { return 1; }", "  public int rest() { return 1; }", "}"),
  "src/main/java/far/Again.java": java("far", "import geo.*;", "public abstract class Again extends Kept implements Shape<String> {}"),
  // Each overload of an interface's method is used or not on its own, whichever class holds it.
  "src/main/java/sink/Sink.java": java("sink", "public interface Sink<T> {", "  void put(String s);", "  void put(String s, T t);", "  void skip(String s);", "}"),
  "src/main/java/sink/Impl.java": java(
    "sink",
    "public class Impl implements Sink<Long> {",
    "  public void put(String s) {}",
    "  public void put(int i) {}",
    "  public void put(String s, Long t) {}",
    "  public void put(int i, int j, int k) {}",
    "  public void skip(String s) {}",
    "}",
  ),
  "src/main/java/sink/Held.java": java("sink", "public class Held {", "  public void put(String s) {}", "  public void put(int i) {}", "  public void put(String s, Long t) {}", "  public void skip(String s) {}", "}"),
  "src/main/java/sink/Heir.java": java("sink", "public class Heir extends Held implements Sink<Long> {", "  public void put(int i, int j, int k) {}", "}"),
  "src/main/java/sink/Run.java": java(
    "sink",
    "public class Run {",
    "  static void all(Sink<Long> s) { s.put(\"x\"); s.put(\"x\", 1L); }",
    "  public static void main(String[] a) { all(new Impl()); all(new Heir()); }",
    "}",
  ),
  // A type parameter hides which overload implements a member: each class that `Fill` calls has one that does.
  "src/main/java/fill/Slot.java": java("fill", "public interface Slot<T> { void fill(T t); }"),
  "src/main/java/fill/Text.java": java("fill", "public interface Text { void fill(String s); }"),
  "src/main/java/fill/Plain.java": java("fill", "public class Plain {", "  public void fill(String s) {}", "}"),
  "src/main/java/fill/Beside.java": java("fill", "public class Beside extends Plain implements Slot<String> {", "  public void fill(Long idle) {}", "  public void fill(Long idle, int two) {}", "}"),
  "src/main/java/fill/Bound.java": java("fill", "public class Bound<T extends Number> {", "  public void fill(T idle) {}", "  public void fill(String s) {}", "}"),
  "src/main/java/fill/Under.java": java("fill", "public class Under extends Bound<Integer> implements Slot<String> {}"),
  "src/main/java/fill/Own.java": java("fill", "public class Own<T extends Number> implements Slot<String> {", "  public void fill(T idle) {}", "  public void fill(String s) {}", "}"),
  // `Far` inherits neither the private nor the abstract method, so `Top.fill(T)` is the one that runs.
  "src/main/java/fill/Top.java": java("fill", "public abstract class Top<T> {", "  private void fill(String idle) {}", "  public void fill(T t) {}", "}"),
  "src/main/java/fill/Mid.java": java("fill", "public class Mid<U> extends Top<U> {}"),
  "src/main/java/fill/Far.java": java("fill", "public class Far extends Mid<String> implements Text {}"),
  "src/main/java/fill/Root.java": java("fill", "public abstract class Root {", "  public abstract void fill(String s);", "}"),
  "src/main/java/fill/Stem.java": java("fill", "public abstract class Stem<T> extends Root {", "  public void fill(T t) {}", "}"),
  "src/main/java/fill/Leaf.java": java("fill", "public class Leaf extends Stem<String> implements Text {}"),
  "src/main/java/fill/Local.java": java(
    "fill",
    "public class Local {",
    "  static <T extends Number> Slot<String> make() {",
    "    class Inside implements Slot<String> {",
    "      public void fill(T idle) {}",
    "      public void fill(String s) {}",
    "    }",
    "    return new Inside();",
    "  }",
    "}",
  ),
  // `Text.fill(String)` is `Sure`'s own beside one it inherits, and one `Kin` inherits beside its own.
  "src/main/java/fill/Sure.java": java("fill", "public class Sure extends Bound<Integer> implements Text {", "  public void fill(String s) {}", "  public void fill(Long idle) {}", "}"),
  "src/main/java/fill/Kin.java": java("fill", "public class Kin extends Plain implements Text {", "  public void fill(Long idle) {}", "}"),
  "src/main/java/fill/Fill.java": java(
    "fill",
    "public class Fill {",
    "  static void slot(Slot<String> s) { s.fill(\"x\"); }",
    "  static void text(Text t) { t.fill(\"x\"); }",
    "  static void all() {",
    "    slot(new Beside()); slot(new Under()); slot(new Own<Integer>()); slot(Local.make());",
    "    text(new Far()); text(new Leaf()); text(new Sure()); text(new Kin());",
    "  }",
    "}",
  ),
  "src/main/java/geo/Use.java": java(
    "geo",
    "public class Use {",
    "  static double all(Shape<Integer> s, Base b, Shape.Part p) { s.put(1); p.run(); return s.area() + s.twice() + b.load(); }",
    "  public static void main(String[] a) { all(new Circle(), new Circle(), new far.Far()); new Loose(); new Values().run(); new Below(); fill.Fill.all(); }",
    "}",
  ),
};

inBoth("java", JAVA, { runs: javaFound, required: jdkRequired, name: "JDK" }, (layer, { unused, listed, db }) => {
  const at = (name: string) => deadCode(db(), layer, { category: "unused", limit: 200 }).rows.filter((row) => row.qualifiedName === name).map((row) => row.line);

  test("a method a method reference names, on `this` or on a type of the file or of another, is used", () => {
    each(["Values.viaThis", "Values.viaType", "Values.stored", "Other.given"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Values.idle", "Below.alone", "Other.kept"]));
  });

  test("an overload and a method of a class with a superclass: javac proves which; by name the reference is an unresolved use", () => {
    if (layer === TYPE) {
      expect(listed(layer)).not.toContain("Below.own");
      expect(at("Values.over")).toEqual([11]);
      return;
    }
    const sameName = deadCode(db(), layer, { limit: 200 }).rows.filter((row) => ["Below.own", "Values.over"].includes(row.qualifiedName)).map((row) => row.unresolvedSameName);
    expect(sameName).toEqual([1, 1, 1]);
  });

  test("a method an interface or an abstract class declares with no body is in no list; a `native` one is", () => {
    each(["Shape.area", "Shape.unasked", "Shape.put", "Shape.Part.run", "Base.load", "Base.idle"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Shape.idleDefault", "Base.elsewhere"]));
  });

  test("a use of a declared method uses each method that implements or overrides it, an inherited one too", () => {
    each(["Circle.area", "Circle.load", "Kept.area", "Far.run"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Circle.unasked", "Circle.idle", "Circle.extra", "Kept.unasked", "Loose.area", "Far.rest"]));
  });

  test("a call through `super` runs the method it names, and no override of it", () => {
    expect(listed(layer)).toContain("Circle.plain");
  });

  test("an overload nothing calls through the interface stays unused beside the one that is called", () => {
    // By name the call `s.put(1)` may be of either.
    expect(at("Circle.put")).toEqual(layer === TYPE ? [8] : []);
  });

  test("an overload beside the one that takes the member's own types is no use of it, in the class or in one it inherits from", () => {
    expect(at("Impl.put")).toEqual([6, 8]);
    expect(at("Held.put")).toEqual([6]);
    expect(at("Heir.put")).toEqual([5]);
    expect(unused(layer)).toEqual(expect.arrayContaining(["Impl.skip", "Held.skip"]));
  });

  test("with a type parameter in the way, each method of the class that takes as many parameters may implement the member, its own and an inherited one", () => {
    // The package's import lines come first: a class's first method is on line 5, `Inside`'s on line 7.
    each(["Plain.fill", "Bound.fill", "Own.fill", "Inside.fill", "Stem.fill"], (name) => expect(at(name)).toEqual([]));
    // The one that takes one more parameter implements nothing.
    expect(at("Beside.fill")).toEqual([6]);
  });

  test("a private or an abstract method that takes the member's types does not hide the inherited one that runs", () => {
    expect(at("Top.fill")).not.toContain(6);
    expect(at("Stem.fill")).toEqual([]);
  });

  test("a method that surely implements the member leaves the overloads beside it unused, in the class or inherited", () => {
    expect(at("Sure.fill")).toEqual([6]);
    expect(at("Kin.fill")).toEqual([5]);
  });

  test("a type's heritage clause is an edge to each type of the repo it names", () => {
    const above = db()
      .query("SELECT s.qualified_name || ' ' || d.qualified_name AS pair FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'uses_type' AND e.hint = '<heritage>' ORDER BY pair")
      .all(layer) as { pair: string }[];
    expect(above.map((row) => row.pair)).toEqual(["Again Kept", "Again Shape", "Below Values", "Beside Plain", "Beside Slot", "Circle Base", "Circle Shape", "Far Kept", "Far Mid", "Far Shape.Part", "Far Text", "Heir Held", "Heir Sink", "Impl Sink",
      "Inside Slot", "Kin Plain", "Kin Text", "Leaf Stem", "Leaf Text", "Mid Top", "Own Slot", "Stem Root", "Sure Bound", "Sure Text", "Under Bound", "Under Slot"]);
  });
});

// ---------------------------------------------------------------------------------------------------

const JAVA_MEMBERS: Record<string, string> = {
  "pad/Pad.java": lines("package pad;", "public interface Pad { void jot(String s); }"),
  // The line comment hides `int n,`: the first `jot` takes one String.
  "pad/Memo.java": lines("package pad;", "public class Memo implements Pad {", "  public void jot( //* was */ int n,", "      String s) {}", "  public void jot(String s, int idle) {}", "}"),
  "deep/Base.java": lines("package deep;", "public class Base {", "  public abstract static class In {", "    abstract void go();", "  }", "}"),
  "deep/Mid.java": lines("package deep;", "public class Mid extends Base {}"),
  "deep/Outer.java": lines(
    "package deep;",
    "public class Outer extends Mid {",
    "  class Kin extends In {",
    "    void go() {}",
    "    void idle() {}",
    "  }",
    "  static void all(In i) { i.go(); }",
    "  void run() { all(new Kin()); }",
    "}",
  ),
  "Main.java": lines("class Main {", "  static void all(pad.Pad p) { p.jot(\"x\"); }", "  public static void main(String[] a) { all(new pad.Memo()); new deep.Outer().run(); }", "}"),
};

inBoth("java member types and comments", JAVA_MEMBERS, { runs: javaFound, required: jdkRequired, name: "JDK" }, (layer, { unused, listed, db }) => {
  test("a line comment that starts `//*` in a signature hides its line alone: the overload the interface's use runs is used", () => {
    const lines = deadCode(db(), layer, { category: "unused", limit: 200 }).rows.filter((row) => row.qualifiedName === "Memo.jot").map((row) => row.line);
    expect(lines).not.toContain(3);
  });

  test("a method of an inner class that extends a member type its outer class inherits is used through that type", () => {
    expect(listed(layer)).not.toContain("Outer.Kin.go");
    expect(unused(layer)).toContain("Outer.Kin.idle");
  });
});

// A class may implement a class, whose methods have bodies: a use of one is a use of what stands for it.
const TYPESCRIPT: Record<string, string> = {
  "src/shelf.ts": lines("export class Shelf {", "  load() { return 1; }", "  rest() { return 1; }", "}"),
  "src/held.ts": lines("export class Held {", "  load() { return 2; }", "  rest() { return 2; }", "}"),
  "src/box.ts": lines('import { Held } from "./held.ts";', 'import { Shelf } from "./shelf.ts";', "export class Box extends Held implements Shelf {}", "function use(s: Shelf) { return s.load(); }", "use(new Box());"),
};

inBoth("typescript", TYPESCRIPT, { runs: true, required: false, name: "compiler" }, (layer, { unused, listed }) => {
  test("a method a class inherits is used through the class it implements, whose method has a body", () => {
    expect(listed(layer)).not.toContain("Held.load");
    expect(unused(layer)).toContain("Held.rest");
  });
});

// ---------------------------------------------------------------------------------------------------

const GO: Record<string, string> = {
  "go.mod": lines("module example.test/m", "", "go 1.21"),
  "main.go": lines(
    "package main",
    "",
    "type Shape interface {",
    "\tArea() int",
    "\tUnasked() int",
    "}",
    "",
    "type Square struct{}",
    "",
    "func (Square) Area() int { return 1 }",
    "func (Square) Unasked() int { return 1 }",
    "func (Square) Extra() int { return 1 }",
    "",
    "type Loose struct{}",
    "",
    "func (Loose) Area() int { return 1 }",
    "",
    "func all(s Shape) int { return s.Area() }",
    "",
    "func main() {",
    "\tall(Square{})",
    "\t_ = Loose{}",
    "}",
  ),
  "values.go": lines(
    "package main",
    "",
    "func (Square) Serve() {}",
    "func (Square) Print() {}",
    "",
    "func register(f func()) { f() }",
    "",
    "func routes(s Square) {",
    "\tregister(s.Serve)",
    "\t_ = Square.Print",
    "}",
  ),
};

inBoth("go", GO, { runs: runs("go", "version"), required: required("CODE_GRAPH_REQUIRE_GO"), name: "go" }, (layer, { unused, listed, db }) => {
  test("a method an interface declares is in no list, called or not", () => {
    each(["Shape.Area", "Shape.Unasked"], (name) => expect(listed(layer)).not.toContain(name));
  });

  test("a method that is in no interface, one nothing calls through it and one of a type that does not satisfy it stay unused", () => {
    expect(unused(layer)).toEqual(expect.arrayContaining(["Square.Unasked", "Square.Extra", "Loose.Area"]));
  });

  test("a call through the interface uses the method of a type the checker says satisfies it; by name nothing says so", () => {
    expect(unused(layer).includes("Square.Area")).toBe(layer === NAME);
  });

  test("a method read as a value has an unresolved use by name, so it is not among the surest unused rows; the checker links it", () => {
    const uses = (name: string) => deadCode(db(), layer, { limit: 200 }).rows.find((row) => row.category === "unused" && row.qualifiedName === name)?.unresolvedSameName;
    const read = layer === NAME ? 1 : undefined;
    expect([uses("Square.Serve"), uses("Square.Print")]).toEqual([read, read]);
    expect(uses("Square.Extra")).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------

const LONG = "std::collections::HashMap<String, std::collections::HashMap<String, Vec<String>>>";
const RUST: Record<string, string> = {
  "Cargo.toml": lines("[package]", 'name = "m"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines(
    "mod store;",
    "pub mod disk;",
    "mod core;",
    "mod star;",
    "mod own;",
    "mod twice;",
    "mod glob;",
    "pub use crate::core::exported;",
    "pub use self::core::{renamed as other, used};",
    "pub use star::*;",
    "use core as c;",
    "pub use c::through_alias;",
    "use own::private_use;",
    "pub(self) use own::private_too;",
    "pub mod prelude {",
    "    pub use super::own::nested;",
    "    pub(crate) use crate::own::for_crate;",
    "}",
    "use crate::store::Store;",
    "",
    "pub fn run(s: &dyn Store) -> i32 { used(); s.load() + s.shared() }",
    "",
    "pub fn make() -> fn() -> i32 {",
    "    fn returned() -> i32 { 1 }",
    "    fn idle() -> i32 { 2 }",
    "    returned",
    "}",
  ),
  "src/store.rs": lines(
    "pub trait Store {",
    "    fn load(&self) -> i32;",
    "    fn unasked(&self) -> i32;",
    `    fn long(&self, first: ${LONG}, second: ${LONG}) -> i32 where Self: Sized;`,
    "    fn shared(&self) -> i32 { 1 }",
    "    fn idle_default(&self) -> i32 { 1 }",
    "}",
  ),
  "src/disk.rs": lines(
    "use crate::store::Store as Kept;",
    "use crate::store;",
    "pub struct Disk;",
    "impl Kept for Disk {",
    "    fn load(&self) -> i32 { 1 }",
    "    fn unasked(&self) -> i32 { 1 }",
    `    fn long(&self, _: ${LONG}, _: ${LONG}) -> i32 { 1 }`,
    "    fn shared(&self) -> i32 { 2 }",
    "}",
    "impl Disk { pub fn extra(&self) -> i32 { 1 } }",
    "pub struct Of<T>(pub T);",
    "impl<T> store::Store for Of<T> {",
    "    fn load(&self) -> i32 { 1 }",
    "    fn unasked(&self) -> i32 { 1 }",
    `    fn long(&self, _: ${LONG}, _: ${LONG}) -> i32 { 1 }`,
    "}",
    "pub struct Loose;",
    "impl Loose { pub fn load(&self) -> i32 { 1 } }",
    "pub trait Here { fn here(&self) -> i32; }",
    "impl Here for Loose { fn here(&self) -> i32 { 1 } }",
    "pub fn ask(h: &dyn Here) -> i32 { h.here() }",
  ),
  "src/twice.rs": lines(
    "use crate::glob::*;",
    "pub trait One { fn hit(&self); }",
    "pub trait Two { fn hit(&self); }",
    "pub struct Both;",
    "impl One for Both { fn hit(&self) {} }",
    "impl Two for Both { fn hit(&self) {} }",
    "pub struct Own;",
    "impl One for Own { fn hit(&self) {} }",
    "impl Own { pub fn hit(&self, _: i32) {} }",
    // Its trait is one only a glob import names, which no edge proves.
    "pub struct Star;",
    "impl One for Star { fn hit(&self) {} }",
    "impl Starred for Star { fn hit(&self) {} }",
    "pub fn go(a: &dyn One) { a.hit(); }",
  ),
  "src/glob.rs": lines("pub trait Starred { fn hit(&self); }"),
  "src/core.rs": lines(...["exported", "used", "renamed", "lone", "through_alias"].map((name) => `pub fn ${name}() -> i32 { 1 }`)),
  "src/star.rs": lines("pub fn starred() -> i32 { 1 }", "fn hidden() -> i32 { 1 }"),
  "src/own.rs": lines(...["private_use", "private_too", "nested", "for_crate"].map((name) => `pub fn ${name}() -> i32 { 1 }`)),
};

inBoth("rust", RUST, { runs: runs("rust-analyzer", "--version"), required: required("CODE_GRAPH_REQUIRE_RUST_ANALYZER"), name: "rust-analyzer" }, (layer, { unused, listed, reached, db }) => {
  test("a nested function returned is used, and one nothing reads is not", () => {
    expect(listed(layer)).not.toContain("returned");
    expect(unused(layer)).toContain("idle");
  });

  test("a method a trait declares with no body is in no list, however long its signature; one with a body is judged", () => {
    each(["Store.load", "Store.unasked", "Store.long", "Here.here"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toContain("Store.idle_default");
  });

  test("a use of a trait's method uses each method that implements it, a default one's override too", () => {
    each(["Disk.load", "Disk.shared", "Of.load", "Loose.here"], (name) => expect(listed(layer)).not.toContain(name));
    expect(unused(layer)).toEqual(expect.arrayContaining(["Disk.unasked", "Disk.long", "Disk.extra", "Of.unasked", "Loose.load"]));
  });

  test("a use of a trait's method uses no method of another trait's block, nor an inherent one", () => {
    const at = (name: string) => deadCode(db(), layer, { category: "unused", limit: 200 }).rows.filter((row) => row.qualifiedName === name).map((row) => row.line);
    // By name the call `a.hit()` may be of either trait.
    expect(at("Both.hit")).toEqual(layer === TYPE ? [6] : []);
    expect(at("Own.hit")).toEqual([9]);
    // Which trait the second block is of is not proven, so its method may be the one called.
    expect(at("Star.hit")).toEqual([]);
  });

  test("what only a public `use` gives again is re-export-only; a private `use` gives nothing", () => {
    each(["exported", "renamed", "starred", "through_alias", "nested", "for_crate"], (name) => expect(reached(layer, name)).toBe("re-export-only"));
    each(["lone", "hidden", "private_use", "private_too"], (name) => expect(reached(layer, name)).toBe("unused"));
    if (layer === TYPE) expect(unused(layer)).not.toContain("used");
  });

  test("a trait's implementation is an edge from the type to the trait, in the file or in another", () => {
    const above = db()
      .query("SELECT s.name || ' ' || d.name AS pair FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'uses_type' AND e.hint = '<heritage>' ORDER BY pair")
      .all(layer) as { pair: string }[];
    expect(above.map((row) => row.pair)).toEqual(["Both One", "Both Two", "Disk Store", "Loose Here", "Of Store", "Own One", "Star One"]);
  });
});
