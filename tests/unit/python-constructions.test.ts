// A construction of a class of the repo resolves to the class, whoever writes the `__init__` it runs
// (docs/CODE_GRAPH.md, "A construction resolves to the class"; trustmybot/code-graph#194), by the real
// Pyrefly and the real ty; the `__init__` or `__new__` is a further target only when the repo writes it.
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
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-constructions-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** Each class, constructed by a function `of_<name>`, and the methods its construction reaches besides. */
const CLASSES: [name: string, body: string[], methods: string[]][] = [
  ["Bare", ["class Bare:", "    pass"], []],
  ["Own", ["class Own:", "    def __init__(self) -> None:", "        self.n = 1"], ["Own.__init__"]],
  ["Heir", ["class Heir(Own):", "    pass"], ["Own.__init__"]],
  ["Makes", ["class Makes:", "    def __new__(cls) -> 'Makes':", "        return super().__new__(cls)"], ["Makes.__new__"]],
  ["MadeBelow", ["class MadeBelow(Makes):", "    pass"], ["Makes.__new__"]],
  ["Record", ["@dataclass", "class Record:", "    n: int = 0"], []],
  ["Failure", ["class Failure(Exception):", "    pass"], []],
  ["Outside", ["class Outside(somelib.Base):", "    pass"], []],
];
const REPO = {
  "app.py": lines(
    "from dataclasses import dataclass",
    "import somelib",
    ...CLASSES.flatMap(([, body]) => ["", "", ...body]),
    ...CLASSES.flatMap(([name]) => ["", "", `def of_${name}():`, `    return ${name}()`]),
    "",
    "",
    "def of_library():",
    "    return ValueError()",
  ),
};

for (const tool of PYTHON_TOOLS) {
  describe(tool, () => {
    beforeAll(() => findPythonTool(tool));

    test("each construction reaches its class, then the method of the repo it runs", async () => {
      const { calls } = await indexPython(tool, path.join(scratch, "repo"), REPO);
      const reached = (caller: string) => calls.filter((call) => call.startsWith(`app.py ${caller} > `)).map((call) => call.replace(/^.* > (app\.py )?/, "").replace(/(:\d+)?, type-based$/, ""));
      expect(Object.fromEntries(CLASSES.map(([name]) => [name, reached(`of_${name}`).sort()]))).toEqual(Object.fromEntries(CLASSES.map(([name, , methods]) => [name, [name, ...methods].sort()])));
      expect(reached("of_library")).toEqual(["external"]);
    });
  });
}
