// The parity of the Rust build's Python with the TypeScript module (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): the extraction `extractFileNative` gives a .py file equals the one
// `extractFile` gives the same file, as parseOne in src/build.ts stores it, in value and in JSON
// text. The cases: every source fixture of the Python unit tests (tests/unit/python*.test.ts, read
// from their text), the Python and bash files of tests/unit/sql.test.ts, whose strings hold SQL,
// every git-tracked .py file of this repo, the benchmark's scripts among them, the benchmark's
// pinned Python corpora when they are fetched, and cases of their own: decorators, dataclass
// fields, nested classes and functions, SQL in f-strings and in `%` and `.format` templates, empty
// and broken files, CRLF and non-ASCII text. Both halves also parse with the same grammar version
// and hold the same built-in names.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import { type Extraction, NODE_LABELS, type SourceLanguage } from "../../../src/languages/contract.ts";
import { BUILTINS } from "../../../src/languages/python/builtins.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { PINNED_DATASETTE, PINNED_FLASK, PINNED_HTTPX, PINNED_REQUESTS, PINNED_RICH, pinnedRepo } from "../../lib/pinned-repo.ts";
import { ensureNativeAddon, expectSameAnswer, fixturesOf, lines, trackedFiles, unitTests } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["python", "bash"]);
});

/** The TypeScript extraction of a file, as the build stores it (parseOne in src/build.ts). */
function typeScriptExtraction(language: SourceLanguage, file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, file, language, text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
const expectParity = (file: string, text: string, language: SourceLanguage = "python"): Extraction =>
  expectSameAnswer(extractFileNative(language, file, text), typeScriptExtraction(language, file, text));

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (e: Extraction, kind: string): string[] => e.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** The tables an extraction's edges read and write, as `kind name`. */
const tablesOf = (e: Extraction): string[] => e.edges.filter((d) => d.data !== undefined).map((d) => `${d.kind} ${d.dst_name}`);

/**
 * The files of a test that writes its repo as `"path": text,` entries, a string literal or
 * `[…].join("\n")` of them, whose path ends in one of `endings`.
 */
function filesOf(testFile: string, endings: string[]): Map<string, string> {
  const text = readFileSync(path.join(ROOT, testFile), "utf8");
  const files = new Map<string, string>();
  for (const m of text.matchAll(/^\s*"([^"\n]+)":\s*/gm)) {
    const file = m[1]!;
    if (!endings.some((e) => file.endsWith(e))) continue;
    const from = m.index + m[0].length;
    // The expression ends at the first `,` closing a line that leaves it whole.
    for (let end = text.indexOf(",\n", from); end > 0; end = text.indexOf(",\n", end + 1)) {
      try {
        const value: unknown = new Function(`"use strict"; return (${text.slice(from, end)});`)();
        if (typeof value === "string") files.set(file, value);
        break;
      } catch {
        // Not yet the whole expression.
      }
    }
  }
  return files;
}

describe("the grammar and the built-in names", () => {
  test("the grammar crate is the grammar version package.json pins", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const pin = { ...packageJson.dependencies, ...packageJson.devDependencies }["tree-sitter-python"];
    expect(pin).toBeDefined();
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    expect(cargo.match(/^tree-sitter-python = "=([^"]+)"$/m)?.[1]).toBe(pin!);
    const lock = readFileSync(path.join(ROOT, "rust", "Cargo.lock"), "utf8");
    expect(lock.match(/name = "tree-sitter-python"\nversion = "([^"]+)"/)?.[1]).toBe(pin!);
  });

  test("the Rust built-in names are the TypeScript ones, each with the same callable attributes", () => {
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as { extractBuiltins(language: string): string };
    const python = JSON.parse(addon.extractBuiltins("python")) as { BUILTINS: [string, string[]][] };
    expect(python.BUILTINS).toEqual([...BUILTINS].map(([name, members]) => [name, [...members]]));
    expect(python.BUILTINS.map(([name]) => name)).toContain("len");
    expect(python.BUILTINS.find(([name]) => name === "str")?.[1]).toContain("join");
  });
});

describe("python through the Rust build", () => {
  test("every git-tracked .py file of this repo, the benchmark's scripts among them, extracts as the TypeScript module extracts it", () => {
    const files = trackedFiles(".py");
    for (const script of ["python_ground_truth.py", "python_runtime.py", "python_judge.py"]) expect(files).toContain(`tests/benchmark/${script}`);
    let calls = 0;
    for (const file of files) {
      const extraction = expectParity(file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
      calls += extraction.edges.filter((e) => e.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(100);
  });

  const unit = unitTests("python");
  test("the Python unit tests are read", () => {
    expect(unit).toContain("tests/unit/python-fields.test.ts");
    expect(unit).toContain("tests/unit/python-overload.test.ts");
    expect(unit.length).toBeGreaterThan(20);
  });
  for (const testFile of unit) {
    test(`the fixtures of ${testFile} extract as the TypeScript module extracts them`, () => {
      for (const [i, text] of fixturesOf(testFile).entries()) expectParity(`fixture/${i}.py`, text);
    });
  }
  test("the unit tests give Python fixtures", () => {
    const python = unit.flatMap(fixturesOf).filter((t) => /^\s*(def|class|import|from) /m.test(t));
    expect(python.length).toBeGreaterThan(50);
  });

  // The benchmark's Python corpora (tests/benchmark/python.ts) are pinned checkouts, fetched by
  // `bun run fetch`; with no copy the test says so and is skipped.
  for (const pinned of [PINNED_FLASK, PINNED_DATASETTE, PINNED_REQUESTS, PINNED_RICH, PINNED_HTTPX]) {
    const repo = pinnedRepo(pinned);
    if ("skip" in repo) console.warn(`skipped: the ${pinned.name} corpus of python.test.ts: ${repo.skip}`);
    test.skipIf("skip" in repo)(`every .py file of the benchmark's ${pinned.name} corpus extracts as the TypeScript module extracts it`, () => {
      if ("error" in repo) throw new Error(repo.error);
      if (!("folder" in repo)) return;
      const run = spawnSync("git", ["ls-files", "-z", "*.py"], { cwd: repo.folder, encoding: "utf8" });
      const files = run.stdout.split("\0").filter((f) => f !== "");
      expect(files.length).toBeGreaterThan(10);
      for (const file of files) expectParity(file, readFileSync(path.join(repo.folder, file), "utf8"));
    });
  }
});

describe("SQL in strings of code, the cases of tests/unit/sql.test.ts", () => {
  const files = filesOf("tests/unit/sql.test.ts", [".py", ".sh"]);
  test("its Python and bash files are read", () => {
    for (const file of ["src/archive.py", "src/peek.py", "src/mark.py", "src/ledger.py", "src/count.py", "src/routines.py", "src/racks.py", "scripts/seed.sh"]) {
      expect(files.has(file)).toBe(true);
    }
  });
  for (const [file, text] of files) {
    test(`${file} extracts as the TypeScript module extracts it`, () => {
      expectParity(file, text, file.endsWith(".sh") ? "bash" : "python");
    });
  }
  test("their strings give tables, as sqlInCode reads them", () => {
    expect(tablesOf(expectParity("src/archive.py", files.get("src/archive.py")!))).toEqual(["writes_data shelves"]);
    expect(tablesOf(expectParity("scripts/seed.sh", files.get("scripts/seed.sh")!, "bash"))).toEqual(["writes_data crate_moves"]);
    const routines = expectParity("src/routines.py", files.get("src/routines.py")!);
    expect(routines.symbols.some((s) => s.lang === "sql")).toBe(true);
  });
});

// Cases of their own: each rule of the module, written to show it, and files no parser reads whole.
const CASES: { name: string; file: string; text: string; check: (e: Extraction) => void }[] = [
  {
    name: "decorators: a bare one is a call, a called one is that call, an overload stub is no node",
    file: "src/deco.py",
    text: lines(
      "from typing import overload",
      "import functools",
      "",
      "@functools.cache",
      "@register",
      "@route('/x')",
      "def handler(x):",
      "    return x",
      "",
      "@overload",
      "def parse(x: int) -> int: ...",
      "@overload",
      "def parse(x: str) -> str: ...",
      "def parse(x):",
      "    return x",
    ),
    check: (e) => {
      expect(namesOf(e, "function")).toEqual(["handler", "parse"]);
      expect(e.edges.filter((d) => d.kind === "calls").map((d) => d.dst_name)).toEqual(expect.arrayContaining(["cache", "register", "route"]));
    },
  },
  {
    name: "dataclass fields: annotations, defaults, a field on self, and a lambda that is no field",
    file: "src/models.py",
    text: lines(
      "from dataclasses import dataclass, field",
      "",
      "@dataclass",
      "class Crate:",
      '    """A crate on a shelf."""',
      "    id: int",
      "    size: int = 0",
      "    tags: list = field(default_factory=list)",
      "    weigh = lambda self: self.size",
      "",
      "    def __init__(self, id):",
      "        self.id = id",
      "        self.moved, (self.at, *self.rest) = False, (0, 1)",
      "",
      "    @staticmethod",
      "    def make(other):",
      "        other.ignored = 1",
    ),
    check: (e) => {
      expect(namesOf(e, "field")).toEqual(["Crate.id", "Crate.size", "Crate.tags", "Crate.moved", "Crate.at", "Crate.rest"]);
      expect(e.symbols.find((s) => s.qualified_name === "Crate")).toMatchObject({ doc: "A crate on a shelf.", makesObjects: 1 });
      expect(e.symbols.find((s) => s.qualified_name === "Crate.__init__")).toMatchObject({ constructs: 1 });
    },
  },
  {
    name: "nested classes and functions, closures, comprehensions, global and nonlocal",
    file: "src/nested.py",
    text: lines(
      "import os as system, json",
      "from . import sibling",
      "from .pkg import Thing as Other, *",
      "__all__ = ['Outer', 'top']",
      "count = 0",
      "a, (b, *c) = 1, (2, 3)",
      "for i in range(3):",
      "    pass",
      "with open('x') as fh, open('y') as (g, h):",
      "    pass",
      "class Outer(Base, metaclass=Meta):",
      "    class Inner(object):",
      "        def go(self):",
      "            return self.go()",
      "    def run(self):",
      "        class Local(Outer.Inner):",
      "            def go(self):",
      "                return Local()",
      "        def helper():",
      "            nonlocal x",
      "            return [helper() for y in self.items if y]",
      "        x = lambda: helper()",
      "        return Local().go(), system.path.join('a'), json.dumps(x), len([]), ''.join([])",
      "def top():",
      "    global count",
      "    count += 1",
      "    import sys",
      "    return sys.exit(Other(sibling.f()))",
    ),
    check: (e) => {
      expect(namesOf(e, "type")).toEqual(["Outer", "Outer.Inner", "Local"]);
      expect(namesOf(e, "global_variable")).toEqual(expect.arrayContaining(["count", "a", "b", "c", "i", "fh", "g", "h"]));
      expect(e.exports).toContainEqual({ kind: "all", names: ["Outer", "top"] });
      expect(e.edges.some((d) => d.external?.kind === "builtin")).toBe(true);
      expect(e.edges.some((d) => d.external?.kind === "import")).toBe(true);
    },
  },
  {
    name: "SQL in f-strings, in `%` and `.format` templates, joined by `+` and side by side",
    file: "src/queries.py",
    text: lines(
      "def queries(cur, t, n):",
      '    cur.execute(f"select \'{{n}}\' from moves where id = {t}")',
      '    cur.execute("insert into ledger (a) values (%s)" % (n,))',
      '    cur.execute("update racks set a = %(a)s where b = %d and c = \'%%\'" % {"a": 1})',
      '    cur.execute("delete from {} where id = {}".format(t, n))',
      '    cur.execute("select a from shelves " + "where b = " + t)',
      '    cur.execute("select a "',
      '                "from pallets "',
      "                f\"where id = {n}\")",
      "    cur.execute(r'select * from raw_names -- \\d')",
      "    cur.execute('select * from esc\\x41ped -- \\N{BULLET}')",
      '    label = "Delete selected rows"',
    ),
    check: (e) => {
      // `.format` fills the table's name: the store alone.
      expect(tablesOf(e)).toEqual(["reads_data moves", "writes_data ledger", "writes_data racks", "writes_data ", "reads_data shelves", "reads_data pallets", "reads_data raw_names", "reads_data escaped"]);
      expect(e.edges.filter((d) => d.data !== undefined).every((d) => d.src === 1)).toBe(true);
    },
  },
  { name: "an empty file", file: "src/empty.py", text: "", check: (e) => expect(e.symbols).toHaveLength(1) },
  {
    name: "a broken file: unclosed brackets, a def with no body, a stray dedent",
    file: "src/broken.py",
    text: lines("def broken(a, b:", "    return f(a", "class :", "  x = 1", " y = [1, 2", "import", "from import x", "lambda"),
    check: (e) => expect(e.symbols[0]!.qualified_name).toBe("src/broken.py"),
  },
  {
    name: "CRLF line ends",
    file: "src/crlf.py",
    text: 'import os\r\n\r\nclass A:\r\n    """Doc."""\r\n    def f(self):\r\n        return os.getcwd()\r\n',
    check: (e) => expect(namesOf(e, "method")).toEqual(["A.f"]),
  },
  {
    name: "non-ASCII names, docs and strings, in the basic plane and past it",
    file: "src/ünïcode.py",
    text: lines(
      "# Modul für 📦 Kisten.",
      "class Kiste:",
      "    größe: int = 0",
      "    def wähle(self, 名前='🚚'):",
      '        """Wählt 🚚."""',
      "        return self.größe + len('😀') + ähnlich(名前)",
      'x = "select * from tabelle_ä where 🚚 = 1"',
      "y = '𝔘' * 200",
    ),
    check: (e) => {
      expect(namesOf(e, "field")).toEqual(["Kiste.größe"]);
      expect(e.symbols[0]!.doc).toBe("Modul für 📦 Kisten.");
    },
  },
];

describe("cases of their own", () => {
  for (const c of CASES) test(c.name, () => c.check(expectParity(c.file, c.text)));
});
