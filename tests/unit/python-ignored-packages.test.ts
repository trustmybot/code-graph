// The folders of packages a repo's settings name that git ignores, such as `libs` filled by
// `pip install --target libs`, are read from disk, inside the repo alone (rust/tools/src/python_ignored.rs;
// docs/CODE_GRAPH.md, "Which environment", edge case 12; trustmybot/code-graph#185), by the real Pyrefly
// and the real ty.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreEnv } from "../lib/env.ts";
import { writeFiles } from "../lib/project.ts";
import { findPythonTool, indexPython, PYTHON_TOOLS, type PythonTool } from "./native/python-index.ts";

setDefaultTimeout(300_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-ignored-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

const MAIN = lines("import reqs", "", "", "class Till:", "    def ring(self) -> int:", "        return 1", "", "", "def far() -> None:", "    reqs.go()", "", "", "def near() -> int:", "    return reqs.same(Till()).ring()");
/** Only its declared type says that `same` gives back what it takes. */
const REQS = lines("from typing import TypeVar", "", "T = TypeVar('T')", "", "", "def go() -> None: ...", "", "", "def same(x: T) -> T:", "    return x");
const FOUND = { far: "external", near: "app/main.py Till.ring:5" };

/** What the call in `far` and the last call in `near` reach. */
function ends(calls: string[]): { far: string | undefined; near: string | undefined } {
  const last = (caller: string) => calls.filter((call) => call.startsWith(`app/main.py ${caller} > `)).map((call) => call.replace(/^.* > /, "").replace(/, type-based$/, ""));
  return { far: last("far").at(-1), near: last("near").find((end) => end.includes("Till.ring")) ?? last("near").find((end) => end === "unresolved") };
}

const SETTINGS: Record<PythonTool, Record<string, string>[]> = {
  pyrefly: [
    { "pyrefly.toml": 'site-package-path = ["libs"]\n' },
    { "pyrefly.toml": 'search-path = ["libs"]\n' },
    { "mypy.ini": "[mypy]\nmypy_path = libs\n" },
    { "pyrightconfig.json": '{ "extraPaths": ["libs"] }\n' },
  ],
  ty: [{ "ty.toml": '[environment]\nextra-paths = ["libs"]\n' }, { "pyproject.toml": '[tool.ty.environment]\nroot = [".", "libs"]\n' }],
};

for (const tool of PYTHON_TOOLS) {
  describe(tool, () => {
    beforeAll(() => findPythonTool(tool));

    test.each(SETTINGS[tool].map((settings) => [Object.values(settings)[0]!.trim(), settings] as const))("a call into the folder is external, and what its types give resolves: %s", async (_, settings) => {
      const { calls, note } = await indexPython(tool, path.join(scratch, "repo"), { "app/main.py": MAIN, ...settings }, { "libs/reqs/__init__.py": REQS });
      expect(ends(calls)).toEqual(FOUND);
      expect(note).not.toContain("does not point to a directory");
      expect(calls.filter((call) => call.startsWith("libs/"))).toEqual([]);
    });

    test("a link out of the repo is not followed", async () => {
      writeFiles(scratch, { "elsewhere/reqs/__init__.py": REQS });
      const repo = path.join(scratch, "repo");
      const settings = SETTINGS[tool][0]!;
      writeFiles(repo, { "libs/other.py": "" });
      symlinkSync(path.join(scratch, "elsewhere", "reqs"), path.join(repo, "libs", "reqs"));
      const { calls } = await indexPython(tool, repo, { "app/main.py": MAIN, ...settings }, { "libs/other.py": "" });
      expect(ends(calls)).toEqual({ far: "unresolved", near: "unresolved" });
    });
  });
}
