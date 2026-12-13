// The parity of the Rust build's TypeScript, TSX and JavaScript with the TypeScript modules
// (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): for each of the three languages, the
// extraction `extractFileNative` gives a file equals the one `extractFile` gives the same file, as
// parseOne in src/build.ts stores it, in value and in JSON text. The cases: the source fixtures of the
// TypeScript and JavaScript unit tests (tests/unit/typescript/*.test.ts, tests/unit/minified.test.ts
// and the TypeScript and JavaScript files of tests/unit/sql*.test.ts), the benchmark's hono corpus at
// its pinned commit (tests/lib/pinned-repo.ts), every git-tracked TypeScript and JavaScript file of
// this repo, and cases of their own: generic calls the repair reads, JSX, decorators, classes,
// overloads, namespaces, template strings with SQL, empty and broken files, CRLF and non-ASCII text.
// Both halves hold the same grammar versions and the same list of globals.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Node as TreeNode } from "web-tree-sitter";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { SQL_HOLE } from "../../../src/languages/sql/index.ts";
import { GLOBALS } from "../../../src/languages/typescript/globals.ts";
import { javascript, tsx, typescript } from "../../../src/languages/typescript/index.ts";
import { CONSTANT_LENGTH_MAX } from "../../../src/languages/typescript/rules.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { PINNED_HONO, pinnedRepo } from "../../lib/pinned-repo.ts";
import { fixturesOf, lines, ROOT, trackedFiles, typeScriptExtraction } from "./extraction.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(600_000);

type Language = "typescript" | "tsx" | "javascript";
const LANGUAGES: Language[] = ["typescript", "tsx", "javascript"];

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(LANGUAGES);
});

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
function expectParity(language: Language, file: string, text: string): Extraction {
  return expectSameAnswer(extractFileNative(language, file, text), typeScriptExtraction(parsers, language, file, text));
}

/** Asserts all three languages read the text as their TypeScript modules do. */
function expectParityAsAll(file: string, text: string): Record<Language, Extraction> {
  return { typescript: expectParity("typescript", file, text), tsx: expectParity("tsx", file, text), javascript: expectParity("javascript", file, text) };
}

/** The language module that reads a file by its ending, as the build picks it. */
function languageOf(file: string): Language | undefined {
  return [typescript, tsx, javascript].find((m) => m.endings.some((e) => file.endsWith(e)))?.name as Language | undefined;
}

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (extraction: Extraction, kind: string): string[] => extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** Every ending the three modules read. */
const ENDINGS: string[] = [...typescript.endings, ...tsx.endings, ...javascript.endings];

// The files a unit test writes as an object of paths to texts, such as `"src/a.ts": [...].join("\n")`:
// each property whose key is a path one of the three modules reads and whose value is made of literals
// and the constants named here alone. The test file is read with the TypeScript grammar, so a value is
// found wherever the test writes it.
function filesOf(testFile: string): { file: string; text: string }[] {
  const source = readFileSync(path.join(ROOT, testFile), "utf8");
  const tree = parsers.get("typescript")!.parse(source);
  if (!tree) throw new Error(`no tree for ${testFile}`);
  const found: { file: string; text: string }[] = [];
  const known = { lines, SQL_HOLE, CONSTANT_LENGTH_MAX };
  const evaluate = (value: TreeNode): unknown => new Function(...Object.keys(known), `"use strict"; return (${value.text});`)(...Object.values(known));
  const walk = (node: TreeNode): void => {
    // A string of more than one line that is no property of a path: a source the test reads
    // by another route, such as `const SOURCE = \`…\``, read as a TypeScript file.
    const keyed = node.parent?.type === "pair" && node.parent.childForFieldName("key")?.type === "string";
    if ((node.type === "string" || node.type === "template_string") && !keyed) {
      try {
        const text = evaluate(node);
        if (typeof text === "string" && text.includes("\n")) found.push({ file: "src/source.ts", text });
      } catch {
        // A template whose substitutions name anything but the known constants.
      }
    }
    if (node.type === "pair") {
      const key = node.childForFieldName("key");
      const value = node.childForFieldName("value");
      const file = key?.type === "string" ? key.text.slice(1, -1) : undefined;
      if (file && value && languageOf(file)) {
        try {
          const text = evaluate(value);
          if (typeof text === "string") found.push({ file, text });
        } catch {
          // Not made of literals and the known constants alone.
        }
      }
    }
    for (const c of node.namedChildren) if (c) walk(c);
  };
  try {
    walk(tree.rootNode);
  } finally {
    tree.delete();
  }
  return found;
}

describe("the grammars and the globals", () => {
  test("the grammar crates are the grammar versions package.json pins, as installed", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const pins = { ...packageJson.dependencies, ...packageJson.devDependencies };
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    const lock = readFileSync(path.join(ROOT, "rust", "Cargo.lock"), "utf8");
    for (const grammar of ["tree-sitter-typescript", "tree-sitter-javascript"]) {
      const crate = cargo.match(new RegExp(`^${grammar} = "=([^"]+)"$`, "m"))?.[1];
      expect(crate).toBeDefined();
      // package.json may pin a range (tree-sitter-typescript is "^0.23.2"): the crate is the version
      // installed under that range, the one the TypeScript side parses with.
      const installed = (JSON.parse(readFileSync(path.join(ROOT, "node_modules", grammar, "package.json"), "utf8")) as { version: string }).version;
      expect(Bun.semver.satisfies(installed, pins[grammar]!)).toBe(true);
      expect(crate).toBe(installed);
      expect(lock).toContain(`name = "${grammar}"\nversion = "${installed}"`);
    }
  });

  test("the Rust list of globals is the TypeScript list, for each of the three languages", () => {
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as { extractBuiltins(language: string): string };
    const expected: [string, string[]][] = [...GLOBALS].map(([name, members]) => [name, [...members]]);
    expect(expected.length).toBeGreaterThan(900);
    for (const language of LANGUAGES) {
      const { GLOBALS: actual } = JSON.parse(addon.extractBuiltins(language)) as { GLOBALS: [string, string[]][] };
      expect(actual).toEqual(expected);
    }
    expect(expected).toContainEqual(["JSON", expect.arrayContaining(["parse", "stringify"])]);
  });
});

describe("the fixtures of the unit tests", () => {
  const typeScriptTests = readdirSync(path.join(ROOT, "tests", "unit", "typescript"))
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => `tests/unit/typescript/${f}`);
  const sqlTests = readdirSync(path.join(ROOT, "tests", "unit"))
    .filter((f) => f.startsWith("sql") && f.endsWith(".test.ts"))
    .map((f) => `tests/unit/${f}`);
  const tests = [...typeScriptTests, "tests/unit/minified.test.ts", ...sqlTests].sort();

  test("the TypeScript, JavaScript and SQL unit tests are found and give files", () => {
    expect(tests).toEqual(expect.arrayContaining(["tests/unit/typescript/sql-constants.test.ts", "tests/unit/minified.test.ts", "tests/unit/sql.test.ts", "tests/unit/sql-labels.test.ts"]));
    expect(filesOf("tests/unit/sql.test.ts").length).toBeGreaterThan(5);
    expect(filesOf("tests/unit/typescript/sql-constants.test.ts").length).toBeGreaterThan(5);
    expect(filesOf("tests/unit/minified.test.ts").some((f) => f.file.endsWith(".js"))).toBe(true);
  });

  for (const testFile of tests) {
    test(`the files and fixtures of ${testFile} extract as the TypeScript modules extract them`, () => {
      const files = filesOf(testFile);
      const fixtures = fixturesOf(testFile);
      expect(files.length + fixtures.length).toBeGreaterThan(0);
      for (const { file, text } of files) {
        if (file === "src/source.ts") expectParityAsAll(file, text);
        else expectParity(languageOf(file)!, file, text);
      }
      for (const [i, text] of fixtures.entries()) expectParityAsAll(`fixture/${i}.ts`, text);
    });
  }
});

{
  const found = pinnedRepo(PINNED_HONO);
  const name = "every TypeScript and JavaScript file of the benchmark's hono extracts as the TypeScript modules extract it";
  if ("skip" in found) console.warn(`skipped: ${name}: ${found.skip}`);
  test.skipIf("skip" in found)(name, () => {
    if (!("folder" in found)) throw new Error("error" in found ? found.error : found.skip);
    const run = spawnSync("git", ["ls-files", "-z", ...ENDINGS.map((e) => `*${e}`)], { cwd: found.folder, encoding: "utf8" });
    const files = run.stdout.split("\0").filter((f) => f !== "");
    expect(files.length).toBeGreaterThan(100);
    let calls = 0;
    for (const file of files) {
      const e = expectParity(languageOf(file)!, file, readFileSync(path.join(found.folder, file), "utf8"));
      calls += e.edges.filter((x) => x.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(1000);
  });
}

test("every git-tracked TypeScript and JavaScript file of this repo extracts as the TypeScript modules extract it", () => {
  const files = trackedFiles(...ENDINGS);
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n");
  expect(files).toEqual(listed.filter((f) => ENDINGS.some((e) => f.endsWith(e))));
  expect(files).toContain("src/languages/typescript/rules.ts");
  expect(files.length).toBeGreaterThan(200);
  for (const file of files) {
    const e = expectParity(languageOf(file)!, file, readFileSync(path.join(ROOT, file), "utf8"));
    expect(e.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
  }
});

// Cases of their own: each rule written to show it, and files no parser reads whole.
const CASES: { name: string; file: string; text: string; check: (e: Record<Language, Extraction>) => void }[] = [
  {
    name: "generics: calls and declarations with < and >, and a call signature the repair splits from the member before it",
    file: "src/generics.ts",
    text: lines(
      "interface Handler {",
      "  readonly name: string",
      "  <T>(value: T): T",
      "}",
      "export function pick<T extends object, K extends keyof T>(o: T, k: K): T[K] { return o[k]; }",
      "const m = new Map<string, Array<number>>();",
      "export const first = identity<string>(\"a\") as unknown as Promise<Set<number>>;",
      "function identity<T>(x: T): T { return x; }",
      "const less = 1 < 2 && 3 > (4);",
      "const shelf = use<import(\"./shelf\").Shelf>(load());",
    ),
    check: ({ typescript: e }) => {
      expect(namesOf(e, NODE_LABELS.function)).toEqual(expect.arrayContaining(["pick", "identity"]));
      expect(namesOf(e, NODE_LABELS.type)).toContain("Handler");
      expect(e.edges.find((x) => x.dst_name === "identity")).toMatchObject({ kind: "calls", call: 1 });
      expect(e.edges.find((x) => x.dst_name === "use")).toMatchObject({ kind: "calls", call: 1 });
      expect(e.edges.some((x) => x.kind === "instantiates" && x.dst_name === "Map")).toBe(true);
    },
  },
  {
    name: "JSX: components it instantiates, callbacks in attributes, and lower-case tags it does not",
    file: "src/app.tsx",
    text: lines(
      "import { Button } from \"./button\";",
      "export function App({ items }: { items: string[] }) {",
      "  return (",
      "    <div className=\"app\">",
      "      <Button onClick={() => save(items)} />",
      "      <List.Item>{items.map((i) => <span key={i}>{i}</span>)}</List.Item>",
      "    </div>",
      "  );",
      "}",
      "function save(items: string[]) { console.log(items.length); }",
    ),
    check: ({ tsx: e }) => {
      expect(e.edges.some((x) => x.kind === "instantiates" && x.dst_name === "Button")).toBe(true);
      expect(e.edges.some((x) => x.kind === "instantiates" && x.dst_name === "div")).toBe(false);
      expect(namesOf(e, NODE_LABELS.function)).toEqual(expect.arrayContaining(["App", "save", "callback of `onClick`"]));
      expect(e.edges.find((x) => x.dst_name === "log")).toMatchObject({ external: { kind: "builtin", name: "console" } });
    },
  },
  {
    name: "decorators: on a class, a member and a parameter, each called from where it runs",
    file: "src/decorated.ts",
    text: lines(
      "function Injectable() { return (t: unknown) => t; }",
      "function Inject(token: string) { return (t: unknown, k: unknown, i: number) => undefined; }",
      "function Log() { return (t: unknown, k: string) => undefined; }",
      "@Injectable()",
      "export class Service {",
      "  constructor(@Inject(\"db\") private readonly db: Db, public name = \"s\") {}",
      "  @Log()",
      "  run(): void { this.db.query(\"SELECT 1\"); this.stop(); }",
      "  stop() {}",
      "}",
    ),
    check: ({ typescript: e }) => {
      expect(namesOf(e, NODE_LABELS.method)).toEqual(expect.arrayContaining(["Service.constructor", "Service.run", "Service.stop"]));
      expect(namesOf(e, NODE_LABELS.field)).toEqual(expect.arrayContaining(["Service.db", "Service.name"]));
      expect(e.symbols.find((s) => s.qualified_name === "Service")).toMatchObject({ start_line: 4, makesObjects: 1, fields: ["db", "name"] });
      expect(e.edges.filter((x) => ["Injectable", "Inject", "Log"].includes(x.dst_name)).length).toBe(3);
    },
  },
  {
    name: "classes: bases, fields, accessors, static members, arrow-function fields, this-calls and nested functions",
    file: "src/shelf.ts",
    text: lines(
      "/** A shelf. */",
      "export abstract class Shelf extends Base implements Sized {",
      "  static count = 0;",
      "  #secret = 1;",
      "  label: string;",
      "  get size(): number { return this.items.length; }",
      "  set size(n: number) { this.items.length = n; }",
      "  abstract weigh(): number;",
      "  add = (item: Item) => { this.items.push(item); this.total += 1; };",
      "  constructor(protected items: Item[]) { super(); this.label = make(); function make() { return \"x\"; } }",
      "}",
      "class Base {}",
      "const shelf: Shelf = new Kitchen([]);",
      "shelf.add(new Item());",
    ),
    check: ({ typescript: e }) => {
      expect(e.symbols.find((s) => s.qualified_name === "Shelf")).toMatchObject({ bases: ["Base"] });
      expect(namesOf(e, NODE_LABELS.method)).toEqual(expect.arrayContaining(["Shelf.size", "Shelf.weigh", "Shelf.add"]));
      expect(e.edges.find((x) => x.dst_name === "add")).toMatchObject({ hint: expect.any(String) });
      expect(namesOf(e, NODE_LABELS.function)).toContain("make");
    },
  },
  {
    name: "overloads and declarations: function and method overloads, a declare, an enum and a type alias",
    file: "src/overloads.ts",
    text: lines(
      "export function parse(x: string): number;",
      "export function parse(x: number): number;",
      "export function parse(x: unknown): number { return Number(x); }",
      "declare function external(a: number): void;",
      "export interface Reader { read(): string; read(n: number): string; close(): void }",
      "class Impl implements Reader { read(n?: number) { return \"\"; } close() {} }",
      "export enum Color { Red, Green }",
      "export type Pair<T> = { left: T; right: T; swap(): Pair<T> };",
    ),
    check: ({ typescript: e }) => {
      expect(namesOf(e, NODE_LABELS.function)).toContain("parse");
      expect(namesOf(e, NODE_LABELS.type)).toEqual(expect.arrayContaining(["Reader", "Color", "Pair", "Impl"]));
      expect(namesOf(e, NODE_LABELS.method)).toContain("Pair.swap");
      expect(e.edges.find((x) => x.dst_name === "Number")).toMatchObject({ external: { kind: "builtin", name: "Number" } });
    },
  },
  {
    name: "namespaces, modules, imports and re-exports, and the keys read of a JSON file",
    file: "src/spaces.ts",
    text: lines(
      "import config from \"./config.json\";",
      "import * as path from \"node:path\";",
      "import { a as b, c } from \"./local\";",
      "import type { T } from \"./types\";",
      "export * from \"./all\";",
      "export * as ns from \"./ns\";",
      "export { x as y } from \"./x\";",
      "export { b as renamed, c };",
      "namespace Outer { export namespace Inner { export function f() { return path.join(\"a\"); } } }",
      "declare module \"thing\" { export function g(): void; }",
      "export function port() { return config.server.port + config[\"server\"][\"host\"].length + b(); }",
    ),
    check: ({ typescript: e }) => {
      expect(e.exports).toEqual(expect.arrayContaining([{ kind: "star", source: "./all" }, { kind: "namespace", name: "ns", source: "./ns" }]));
      expect(e.edges.some((x) => x.kind === "reads_config" && x.dst_name === "server.port")).toBe(true);
      expect(e.edges.filter((x) => x.kind === "imports").map((x) => x.dst_name)).toEqual(expect.arrayContaining(["a", "c", "T"]));
      expect(e.edges.find((x) => x.dst_name === "join")).toMatchObject({ external: { kind: "import", module: "node:path" } });
    },
  },
  {
    name: "template strings with SQL: constants filled in, holes kept, a statement across a +, and text that is no SQL",
    file: "src/queries.js",
    text: lines(
      "const TABLE = \"orders\";",
      "const COLUMNS = `id, ${\"total\"}`;",
      "export function recent(db, limit) {",
      "  db.query(`SELECT ${COLUMNS} FROM ${TABLE} WHERE created > now() LIMIT ${limit}`);",
      "  db.run(\"INSERT INTO audit (what) \" + \"VALUES ('read')\");",
      "  db.run(`DELETE FROM ${table()} WHERE id = 1`);",
      "  return \"Select a row to update\";",
      "}",
      "function table() { return \"gone\"; }",
    ),
    check: ({ javascript: e }) => {
      expect(e.edges.filter((x) => x.kind === "reads_data").map((x) => x.dst_name)).toContain("orders");
      expect(e.edges.filter((x) => x.kind === "writes_data").map((x) => x.dst_name)).toContain("audit");
      expect(e.edges.some((x) => x.dst_name === "Select a row to update")).toBe(false);
    },
  },
  {
    name: "an empty file, a file of a comment alone, and broken files",
    file: "src/broken.ts",
    text: lines("// Only a comment.", "export function ok() { return 1 }", "function (", "class { x = ;", "const = 3;", "if (x {"),
    check: ({ typescript: e, javascript: j }) => {
      expect(namesOf(e, NODE_LABELS.function)).toContain("ok");
      expect(j.symbols[0]!.kind).toBe(NODE_LABELS.file);
    },
  },
  {
    name: "CRLF line endings",
    file: "src/crlf.ts",
    text: "// A file written on Windows.\r\nexport function one(): number {\r\n  return two();\r\n}\r\n\r\nfunction two() { return 2; }\r\n",
    check: ({ typescript: e }) => {
      expect(e.symbols.find((s) => s.qualified_name === "one")).toMatchObject({ start_line: 2, end_line: 4 });
      expect(e.edges.find((x) => x.dst_name === "two")).toMatchObject({ line: 3 });
    },
  },
  {
    name: "non-ASCII text: names, strings, comments and emoji outside the Basic Multilingual Plane",
    file: "src/unicode.ts",
    text: lines(
      "/** Grüße — 日本語 🎉 */",
      "export function grüße(名前: string) { return `こんにちは ${名前} 🎉`.length + größe(); }",
      "const größe = () => \"ü\".codePointAt(0)!;",
      "export const 𝒳 = { description: \"Die Größe of the 🎉 shelf\", run() { return grüße(\"😀\"); } };",
      "db.query(\"SELECT * FROM \\\"tëst\\\" WHERE n = '🎉'\");",
    ),
    check: ({ typescript: e }) => {
      expect(namesOf(e, NODE_LABELS.function)).toEqual(expect.arrayContaining(["grüße", "größe", "run"]));
      expect(e.symbols.find((s) => s.qualified_name === "grüße")!.doc).toContain("🎉");
      expect(e.edges.filter((x) => x.kind === "reads_data").map((x) => x.dst_name)).toContain("tëst");
    },
  },
];

describe("cases of their own", () => {
  test("an empty file extracts as the TypeScript modules extract it, in each language", () => {
    const all = expectParityAsAll("src/empty.ts", "");
    for (const language of LANGUAGES) expect(all[language].symbols).toHaveLength(1);
  });

  for (const c of CASES) {
    test(`${c.name}: each language reads it as its TypeScript module does`, () => {
      c.check(expectParityAsAll(c.file, c.text));
    });
  }
});
