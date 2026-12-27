// A method called on a value an `isinstance` test narrows is the tested class's, as that is the one
// that runs (docs/CODE_GRAPH.md, "Edges on proof"; trustmybot/code-graph#139), whatever type the value
// is declared with: a Protocol, a type variable bound to one, a base class, an unrelated class or a
// union. By the real Pyrefly and the real ty.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreEnv } from "../lib/env.ts";
import { findPythonTool, indexPython, PYTHON_TOOLS } from "./native/python-index.ts";

setDefaultTimeout(300_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-narrowing-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** The methods of the tested class, `Proxy`, and of each type a value is declared with. */
const LOGGERS = lines(
  "from typing import Any, Protocol, TypeVar",
  "",
  "",
  "class Bindable(Protocol):",
  "    def bind(self, **values: Any) -> 'Bindable': ...",
  "",
  "",
  "class Base:",
  "    def bind(self, **values: Any) -> 'Base':",
  "        return self",
  "",
  "",
  "class Proxy(Base):",
  "    def bind(self, **values: Any) -> 'Proxy':",
  "        return self",
  "",
  "",
  "class Other:",
  "    def bind(self, **values: Any) -> 'Other':",
  "        return self",
  "",
  "",
  'Bound = TypeVar("Bound", bound=Bindable)',
);
/** Each function's name, and the type its `x` is declared with. */
const DECLARED: [name: string, type: string][] = [
  ["protocol", "Bindable"],
  ["bound", "Bound"],
  ["base", "Base"],
  ["other", "Other"],
  ["union", "Proxy | Other"],
];
const REPO = {
  "loggers.py": LOGGERS,
  "use.py": lines(
    "from loggers import Base, Bindable, Bound, Other, Proxy",
    ...DECLARED.flatMap(([name, type]) => ["", "", `def ${name}(x: ${type}) -> None:`, "    if isinstance(x, Proxy):", "        x.bind()"]),
    ...DECLARED.flatMap(([name, type]) => ["", "", `def rebound_${name}(x: ${type}) -> None:`, "    if isinstance(x, Proxy):", "        x = x.bind()"]),
    ...DECLARED.flatMap(([name, type]) => ["", "", `def left_${name}(x: ${type}) -> None:`, "    if not isinstance(x, Proxy):", "        return", "    x.bind()"]),
    "",
    "",
    "def untested(x: Bindable) -> None:",
    "    x.bind()",
  ),
};

for (const tool of PYTHON_TOOLS) {
  describe(tool, () => {
    beforeAll(() => findPythonTool(tool));

    test("a call under isinstance, in its branch or after the other one left, reaches the tested class's method", async () => {
      const { targets } = await indexPython(tool, path.join(scratch, "repo"), REPO);
      const reached = (caller: string) => targets.filter((t) => t.startsWith(`use.py ${caller} > `)).map((t) => t.replace(/^.* > loggers\.py /, ""));
      const PROXY = "Proxy.bind:14";
      // Pyrefly's report names the bound's method beside it for a type variable, and an `x` that is an
      // `Other` too is of a class that extends both (README.md, "A value an isinstance test narrows").
      const expected: Record<string, string[]> = { bound: tool === "pyrefly" ? ["Bindable.bind:5", PROXY] : [PROXY], other: ["Other.bind:19", PROXY] };
      const all = DECLARED.flatMap(([name]) => [name, `rebound_${name}`, `left_${name}`].map((caller) => [caller, expected[name] ?? [PROXY]] as const));
      expect(Object.fromEntries(all.map(([caller]) => [caller, reached(caller)]))).toEqual(Object.fromEntries(all));
      // With no test, the call is the declared type's.
      expect(reached("untested")).toEqual(["Bindable.bind:5"]);
    });
  });
}
