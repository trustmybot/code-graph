// Python files with no `.py` ending, found by their `#!` line (rust/tools/src/python_scripts.rs;
// docs/CODE_GRAPH.md, "Which environment", edge case 11), by the real Pyrefly and the real ty: a
// script gets type-based answers, alone in a repo and beside `.py` files, with its own path and lines
// in the graph; no import finds it; and one beside a module of its name keeps name-based resolution,
// which the note says and asks nothing of the user.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreEnv } from "../lib/env.ts";
import { findPythonTool, indexPython, PYTHON_TOOLS, type PythonTool } from "./native/python-index.ts";

setDefaultTimeout(300_000);

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-scripts-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** Only its type tells which `ring` a till's call runs. */
const till = (first: string): string => `${first}class Bell:\n    def ring(self):\n        return 1\n\n\nclass Till:\n    def ring(self):\n        return 2\n\n\ndef sell(till: Till):\n    return till.ring()\n`;
const SCRIPT = till("#!/usr/bin/env python3\n");

/** The parts of a note for the user to act on, but for the environment this test sets none of. */
const asked = (actionable: string): string[] => actionable.split("; python: ").filter((part) => part !== "" && !part.includes("no Python environment found"));

for (const tool of PYTHON_TOOLS) {
  describe(tool, () => {
    beforeAll(() => findPythonTool(tool));
    const index = (tool: PythonTool, files: Record<string, string>) => indexPython(tool, path.join(scratch, "repo"), files);

    test("a script alone in a repo is answered by type", async () => {
      const { calls, actionable, note } = await index(tool, { "bin/sell": SCRIPT });
      expect(calls).toEqual(["bin/sell sell > bin/sell Till.ring:8, type-based"]);
      expect(asked(actionable)).toEqual([]);
      expect(note).toContain("so type-based resolution");
      expect(note).not.toContain("script-");
    });

    test("so is one beside .py files, whose module it imports, and no import finds the script", async () => {
      const { calls, actionable } = await index(tool, {
        "bin/sell": "#!/usr/bin/env python3\nimport shop\n\n\ndef open_shop():\n    return shop.make().ring()\n",
        "bin/shop.py": "class Bell:\n    def ring(self):\n        return 1\n\n\nclass Till:\n    def ring(self):\n        return 2\n\n\ndef make() -> Till:\n    return Till()\n",
        "bin/other.py": "import sell\n\n\ndef again():\n    return sell.open_shop()\n",
      });
      expect(calls.filter((call) => call.startsWith("bin/sell"))).toEqual(["bin/sell open_shop > bin/shop.py make:11, type-based", "bin/sell open_shop > bin/shop.py Till.ring:7, type-based"]);
      expect(calls.filter((call) => call.startsWith("bin/other.py"))).toEqual(["bin/other.py again > unresolved, type-based"]);
      expect(asked(actionable)).toEqual([]);
    });

    test("a type it imports and names in an annotation has its use", async () => {
      const { uses } = await index(tool, {
        "bin/sell": "#!/usr/bin/env python3\nfrom shop import Till\n\n\ndef sell(till: Till) -> 'Till':\n    return till\n",
        "shop.py": till(""),
      });
      expect(uses).toContain("bin/sell sell > shop.py Till");
    });

    test("one beside a module of its name keeps name-based resolution, and the note only informs", async () => {
      const { calls, actionable, note } = await index(tool, { sell: "#!/usr/bin/env python3\ndef go():\n    return stop()\n\n\ndef stop():\n    return 1\n", "sell.py": till("") });
      expect(calls).toEqual(["sell go > sell stop:6, name-based", "sell.py sell > sell.py Till.ring:7, type-based"]);
      expect(note).toContain("1 script with no .py ending, such as sell, is beside a module of the same name, so name-based resolution");
      expect(asked(actionable)).toEqual([]);
    });
  });
}
