// Uses of a type in Python (trustmybot/code-graph#158): a class named in an annotation, a type
// argument, a `type` statement or a string there has a `uses_type` edge from the symbol that writes
// it, the same by name and by type. A name that a type parameter, a TypeVar or a nearer binding
// hides, or that nothing proves, has none, and a name read as a value keeps its own edge.
import { expect, setDefaultTimeout, test } from "bun:test";
import { deadCode } from "../../src/index.ts";
import { describeTypeUses } from "../lib/type-uses.ts";

setDefaultTimeout(120_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "shop/__init__.py": "from .rows import Row as Line\n",
  "shop/rows.py": lines(
    "import enum",
    "class Row:",
    "    class Cell: pass",
    "    def copy(self) -> 'Row': return self",
    "class Color(enum.Enum):",
    "    RED = 1",
    "class Lonely:",
    "    def copy(self, other: 'Lonely') -> 'Lonely | None': return None",
    "class OnlyNamed: pass",
    "if enum: ",
    "    class Twice: pass",
    "else:",
    "    class Twice: pass",
  ),
  "shop/uses.py": lines(
    "from typing import Annotated, Callable, Literal, Optional, cast",
    "import shop.rows",
    "import shop.rows as rows",
    "from . import Line, rows as again",
    "from .rows import Color, OnlyNamed, Row",
    "def parameter(r: Row, *more: int): pass",
    "def defaulted(r: Row = None): pass",
    "def star(*r: Row): pass",
    "def returned() -> Row: pass",
    "def optional(r: Row | None): pass",
    "def argument(r: Optional[dict[str, Row]]): pass",
    "def callback(r: Callable[[Row], int]): pass",
    "def quoted(r: 'list[Row]') -> \"Row\": pass",
    "def renamed(r: Line): pass",
    "def dotted(r: shop.rows.Row): pass",
    "def aliased(r: rows.Row): pass",
    "def through(r: 'again.Row'): pass",
    "def nested(r: Row.Cell): pass",
    "def member(r: Literal[Color.RED, 'Row']): pass",
    "def annotated(r: Annotated[OnlyNamed, 'Row']): pass",
    "def casted(x): return cast('Row', x)",
    "def local(x):",
    "    r: Row = x",
    "    return r",
    "class Held:",
    "    row: Row",
    "    def __init__(self, x): self.color: Color = x",
    "class Listed(list['Row']): pass",
    "variable: Row = None",
    "type Alias = list[Row]",
    "async def later(r: Row): pass",
  ),
  "shop/none.py": lines(
    "from typing import TypeVar",
    "from .rows import Row as T1, Twice",
    "from .gone import Missing",
    "import outside",
    "Row = TypeVar('Row')",
    "def variable(r: Row) -> Row: return r",
    "def parameter[T1](r: T1) -> T1: return r",
    "class Box[T1]:",
    "    def get(self) -> T1: ...",
    "type Many[T1] = list[T1]",
    "def missing(r: Missing, o: outside.Row, u: Unknown): pass",
    "def twice(r: Twice): pass",
  ),
  "shop/near.py": lines(
    "from .rows import Row",
    "class Outer:",
    "    class Row: pass",
    "    def inner(self, r: Row): pass",
    "    def body(self):",
    "        r: Row = 1",
    "        return r",
    "def local():",
    "    class Row: pass",
    "    def reads(r: Row): pass",
    "    return reads",
    "def hidden(Row, x):",
    "    r: Row = x",
    "    return r",
    "class Around:",
    "    class Row: pass",
    "    own: Row",
    "    class Beside:",
    "        row: Row",
  ),
  "shop/values.py": lines(
    "from .rows import Row, Color",
    "def makes(): return Row()",
    "def tests(x): return isinstance(x, Row)",
    "class Sub(Row): pass",
    "ROWS = list[Row]",
    "def both(r: Row): return Color",
  ),
};

const USERS = "aliased argument callback casted defaulted dotted later local optional parameter quoted renamed returned star through".split(" ");

const ROW = "shop/rows.py#Row";

describeTypeUses("Python", FILES, { runs: true, required: true, name: "pyrefly" }, ({ db, layer, from, edges }) => {
  test("each kind of use gives one edge to the class, by each way to import it", () => {
    expect(from("shop/uses.py")).toEqual(
      [
        ...USERS.map((user) => `${user} -> ${ROW}`),
        `Held -> ${ROW}`,
        "Held.__init__ -> shop/rows.py#Color",
        `Listed -> ${ROW}`,
        "annotated -> shop/rows.py#OnlyNamed",
        "member -> shop/rows.py#Color",
        "nested -> shop/rows.py#Row.Cell",
        `shop/uses.py -> ${ROW}`,
        `variable -> ${ROW}`,
      ].sort(),
    );
  });

  test("a type parameter, a TypeVar, a class each branch declares and a name nothing proves give none", () => {
    expect(from("shop/none.py")).toEqual([]);
    expect(db().query("SELECT count(*) AS n FROM edges WHERE layer = ? AND kind = 'uses_type' AND dst_id IS NULL").get(layer)).toEqual({ n: 0 });
  });

  test("a nearer class of the name wins, as Python's scopes give it", () => {
    const near = from("shop/near.py");
    expect(near.filter((e) => !e.includes("reads"))).toEqual(["Around -> shop/near.py#Around.Row", `Around.Beside -> ${ROW}`, `Outer.body -> ${ROW}`, "Outer.inner -> shop/near.py#Outer.Row"]);
    expect(near.filter((e) => e.includes("reads"))).toEqual([expect.stringMatching(/reads -> shop\/near\.py#.*Row$/)]);
  });

  test("a construction, a base class and a name read as a value keep their own edge, and get no second one", () => {
    expect(from("shop/values.py")).toEqual([`both -> ${ROW}`]);
    expect(edges("shop/values.py", "instantiates")).toContain(`Sub -> ${ROW}`);
    expect(edges("shop/values.py", "references")).toEqual([`ROWS -> ${ROW}`, "both -> shop/rows.py#Color", `tests -> ${ROW}`]);
  });

  test("a class an annotation alone names is not unused; one only its own members name is", () => {
    const unused = deadCode(db(), layer, { category: "unused", kind: "type", limit: 200 }).rows.map((r) => r.qualifiedName);
    expect(unused).toContain("Lonely");
    expect(unused).not.toContain("OnlyNamed");
    expect(unused).not.toContain("Color");
  });
});
