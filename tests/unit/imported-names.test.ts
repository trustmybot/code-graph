// An import by name links to what the file it names gives under that name, else to the file alone
// (CODE_GRAPH.md, "How a name is looked up"). An ES module gives what it exports (ECMA-262, 16.2.3),
// and a Python module what is bound at its top level (The Python Language Reference, 7.11): never a
// key of an object, a member of a type, a parameter, or what a function declares inside itself.
// Expectations are read off those rules, not off the graph.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-imported-names-")));
  git(project, "init", "-q", "-b", "main");
});
afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

describe.each(["name-based", "type-based"] as const)("%s", (strategy) => {
  /** Where each import of the file `from` ends, by the name it takes: `name@line in path`, or the path of a file. */
  async function importsOf(from: string, files: Record<string, string>): Promise<Record<string, string>> {
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "tsconfig.json": "{}\n", ...files });
    const db = openGraphDb(project, null);
    try {
      await buildLayer(db, project, sha, "a", { force: true, strategy });
      const rows = db
        .query(
          `SELECT e.dst_name AS name, d.kind AS kind, d.qualified_name AS dst, d.start_line AS line, d.path AS path
             FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.layer = 'a' AND e.kind = 'imports' AND s.path = ?`,
        )
        .all(from) as { name: string; kind: string; dst: string; line: number; path: string }[];
      return Object.fromEntries(rows.map((r) => [r.name, r.kind === "file" ? r.path : `${r.dst}@${r.line} in ${r.path}`]));
    } finally {
      db.close();
    }
  }

  test("TypeScript: a name the file does not export links to the file alone, whatever inside it has that name", async () => {
    const inside = ["key", "method", "member", "shorthand", "field", "nested", "param", "Local", "Kind", "size", "resize", "Red", "within", "hidden"];
    const found = await importsOf("use.ts", {
      "hooks.ts": lines(
        "export const hooks = { key: () => 1, method() { return 2; } };",
        "export class Runner { member() { return 3; } static shorthand() {} field = 4; }",
        "export function outer(param: number) { function nested() { return param; } class Local {} type Kind = 1; return [nested, Local, 1 as Kind]; }",
        "export interface Shape { size: number; resize(): void }",
        "export enum Color { Red }",
        "export namespace Space { export function within() {} }",
        "function hidden() {}",
      ),
      "use.ts": `import { hooks, Runner, outer, Shape, Color, ${inside.join(", ")} } from "./hooks";\n`,
    });
    expect(found).toEqual({
      hooks: "hooks@1 in hooks.ts",
      Runner: "Runner@2 in hooks.ts",
      outer: "outer@3 in hooks.ts",
      Shape: "Shape@4 in hooks.ts",
      Color: "Color@5 in hooks.ts",
      ...Object.fromEntries(inside.map((name) => [name, "hooks.ts"])),
    });
  });

  test("TypeScript: an exported type is linked, never one a function above it declares under the same name", async () => {
    const found = await importsOf("use.ts", {
      "shapes.ts": lines(
        "export function wrap() {", //              1
        "  class Box { a = 1 }", //                 2
        "  interface Row { a: 1 }", //              3
        "  type Size = 1;", //                      4
        "  enum Color { Red }", //                  5
        "  return [new Box(), Color.Red, 1 as Size, {} as Row];",
        "}", //                                     7
        "export class Box { b = 2 }", //            8
        "export interface Row { b: 2 }", //         9
        "export type Size = 2;", //                 10
        "export enum Color { Blue }", //            11
      ),
      "use.ts": 'import { Box, Row, Size, Color } from "./shapes";\n',
    });
    expect(found).toEqual({ Box: "Box@8 in shapes.ts", Row: "Row@9 in shapes.ts", Size: "Size@10 in shapes.ts", Color: "Color@11 in shapes.ts" });
  });

  test("Python: a name the module does not bind at its top links to the file alone", async () => {
    const inside = ["method", "attribute", "Inner", "param", "local", "nested", "Local", "key"];
    const found = await importsOf("use.py", {
      "m.py": lines(
        "class Runner:", //                 1
        "    attribute = 1", //             2
        "    def method(self): pass", //    3
        "    class Inner: pass", //         4
        "def outer(param):", //             5
        "    local = 1", //                 6
        "    def nested(): pass", //        7
        "    class Local: pass", //         8
        'table = {"key": 1}', //            9
        "if table:", //                     10
        "    def branch(): pass", //        11
      ),
      "use.py": `from m import Runner, outer, table, branch, ${inside.join(", ")}\n`,
    });
    expect(found).toEqual({
      Runner: "Runner@1 in m.py",
      outer: "outer@5 in m.py",
      table: "table@9 in m.py",
      branch: "branch@11 in m.py",
      ...Object.fromEntries(inside.map((name) => [name, "m.py"])),
    });
  });

  test("Python: a name found only inside the module's code hides neither its top-level one nor a submodule", async () => {
    const found = await importsOf("use.py", {
      "pkg/__init__.py": lines("class Registry:", "    def part(self): pass", "def make():", "    def piece(): pass", "    class Box: pass", "class Box: pass", "class Meter:", "    def read(self): pass", "def read(): pass"),
      "pkg/part.py": "RATE = 1\n",
      "pkg/piece.py": "RATE = 2\n",
      "use.py": "from pkg import part, piece, Box, read\n",
    });
    expect(found).toEqual({ part: "pkg/part.py", piece: "pkg/piece.py", Box: "Box@6 in pkg/__init__.py", read: "read@9 in pkg/__init__.py" });
  });

  test("Python: an import of a module links to its file, never to what the module declares under its own name", async () => {
    const found = await importsOf("use.py", {
      "conf.py": "def conf(): pass\n",
      "tool.py": "def tool(): pass\n",
      "pkg/__init__.py": "from .given import given\n",
      "pkg/part.py": "def part(): pass\n",
      "pkg/given.py": "def given(): pass\n",
      "use.py": lines("import conf", "from tool import tool", "from pkg import part, given"),
    });
    // `pkg` binds `given` to the function, and `part` to nothing: it is the submodule.
    expect(found).toEqual({ conf: "conf.py", tool: "tool@1 in tool.py", part: "pkg/part.py", given: "given@1 in pkg/given.py" });
  });
});
