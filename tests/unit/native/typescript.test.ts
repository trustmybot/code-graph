// The parity of the Rust build's TypeScript, TSX and JavaScript with the deleted TypeScript modules
// (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): for each of the three languages, the
// extraction `extractFileNative` gives a file equals, in value and in JSON text, the one `extractFile`
// gave the same file, as parseOne in src/build.ts stored it, frozen in
// tests/fixtures/expected/unit/native/typescript.json before the TypeScript was deleted
// (tests/lib/frozen.ts). The cases: the source fixtures of the TypeScript and JavaScript unit tests at
// the delete (tests/unit/typescript/*.test.ts, tests/unit/minified.test.ts and the TypeScript and
// JavaScript files of tests/unit/sql*.test.ts) and the 40 smallest git-tracked TypeScript and
// JavaScript files of this repo of 500 bytes or more then, all saved in
// tests/fixtures/extraction/typescript.json; the benchmark's hono corpus at its pinned commit
// (tests/lib/pinned-repo.ts), frozen as a digest and counts per file; and cases of their own: generic
// calls the repair reads, JSX, decorators, classes, overloads, namespaces, template strings with SQL,
// empty and broken files, CRLF and non-ASCII text. Both halves hold the grammar versions installed
// under package.json's pins and the same list of globals.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NODE_LABELS } from "../../../src/index.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { PINNED_HONO, pinnedRepo } from "../../lib/pinned-repo.ts";
import { corpus, ensureNativeAddon, extractionSummary, lines, ROOT } from "./parity.ts";

setDefaultTimeout(600_000);

type Language = "typescript" | "tsx" | "javascript";
const LANGUAGES: Language[] = ["typescript", "tsx", "javascript"];

const frozen = frozenAnswers(import.meta.path);

beforeAll(() => {
  ensureNativeAddon();
});

type Extraction = ReturnType<typeof extractFileNative>;

/** Asserts the Rust extraction of the file is the frozen TypeScript one of case `name`, and returns it. */
function expectParity(name: string, language: Language, file: string, text: string): Extraction {
  return frozen.expect(`${name} as ${language}`, extractFileNative(language, file, text));
}

/** Asserts all three languages read the text as their TypeScript modules did. */
function expectParityAsAll(name: string, file: string, text: string): Record<Language, Extraction> {
  return { typescript: expectParity(name, "typescript", file, text), tsx: expectParity(name, "tsx", file, text), javascript: expectParity(name, "javascript", file, text) };
}

/** Asserts the Rust extraction of a big file has the frozen digest and counts of the TypeScript one, and returns it. */
function expectSummary(name: string, language: Language, file: string, text: string): Extraction {
  const extraction = extractFileNative(language, file, text);
  frozen.expect(`${name} as ${language}`, extractionSummary(extraction));
  return extraction;
}

/** The endings each module read (the `endings` of the deleted src/languages/typescript modules). */
const ENDINGS_OF: Record<Language, string[]> = { typescript: [".ts", ".mts", ".cts"], tsx: [".tsx"], javascript: [".js", ".mjs", ".cjs", ".jsx"] };

/** The language module that reads a file by its ending, as the build picks it. */
function languageOf(file: string): Language | undefined {
  return LANGUAGES.find((l) => ENDINGS_OF[l].some((e) => file.endsWith(e)));
}

/** Every ending the three modules read. */
const ENDINGS: string[] = LANGUAGES.flatMap((l) => ENDINGS_OF[l]);

/**
 * The saved inputs: by unit test, the files it wrote as an object of paths to texts (a text of more
 * than one line no path names is `src/source.ts`, read as each language) and its fixtures; and a
 * subset of this repo's TypeScript and JavaScript files.
 */
const CORPUS = corpus<{ units: Record<string, { files: { file: string; text: string }[]; fixtures: string[] }>; repo: Record<string, string> }>("typescript");

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (extraction: Extraction, kind: string): string[] => extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

describe("the grammars and the globals", () => {
  test("the grammar crates are the grammar versions package.json pinned, as installed", () => {
    // The ranges package.json pinned for the deleted TypeScript modules' grammars, and the versions installed under them.
    const { pins, installed: installedOf } = frozen.value<{ pins: Record<string, string>; installed: Record<string, string> }>("the grammar versions package.json pinned, as installed");
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    const lock = readFileSync(path.join(ROOT, "rust", "Cargo.lock"), "utf8");
    for (const grammar of ["tree-sitter-typescript", "tree-sitter-javascript"]) {
      const crate = cargo.match(new RegExp(`^${grammar} = "=([^"]+)"$`, "m"))?.[1];
      expect(crate).toBeDefined();
      // package.json may pin a range (tree-sitter-typescript is "^0.23.2"): the crate is the version
      // installed under that range, the one the TypeScript side parses with.
      const installed = installedOf[grammar]!;
      expect(Bun.semver.satisfies(installed, pins[grammar]!)).toBe(true);
      expect(crate).toBe(installed);
      expect(lock).toContain(`name = "${grammar}"\nversion = "${installed}"`);
    }
  });

  test("the Rust list of globals is the TypeScript list, for each of the three languages", () => {
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as { extractBuiltins(language: string): string };
    for (const language of LANGUAGES) {
      const { GLOBALS: actual } = JSON.parse(addon.extractBuiltins(language)) as { GLOBALS: [string, string[]][] };
      frozen.expect("GLOBALS", actual);
      expect(actual.length).toBeGreaterThan(900);
      expect(actual).toContainEqual(["JSON", expect.arrayContaining(["parse", "stringify"])]);
    }
  });
});

describe("the fixtures of the unit tests", () => {
  const tests = Object.keys(CORPUS.units);
  const filesOf = (testFile: string): { file: string; text: string }[] => CORPUS.units[testFile]!.files;

  test("the TypeScript, JavaScript and SQL unit tests are found and give files", () => {
    expect(tests).toEqual(expect.arrayContaining(["tests/unit/typescript/sql-constants.test.ts", "tests/unit/minified.test.ts", "tests/unit/sql.test.ts", "tests/unit/sql-labels.test.ts"]));
    expect(filesOf("tests/unit/sql.test.ts").length).toBeGreaterThan(5);
    expect(filesOf("tests/unit/typescript/sql-constants.test.ts").length).toBeGreaterThan(5);
    expect(filesOf("tests/unit/minified.test.ts").some((f) => f.file.endsWith(".js"))).toBe(true);
  });

  for (const testFile of tests) {
    test(`the files and fixtures of ${testFile} extract as the TypeScript modules extracted them`, () => {
      const files = filesOf(testFile);
      const fixtures = CORPUS.units[testFile]!.fixtures;
      expect(files.length + fixtures.length).toBeGreaterThan(0);
      for (const [j, { file, text }] of files.entries()) {
        if (file === "src/source.ts") expectParityAsAll(`${testFile} file ${j} ${file}`, file, text);
        else expectParity(`${testFile} file ${j} ${file}`, languageOf(file)!, file, text);
      }
      for (const [i, text] of fixtures.entries()) expectParityAsAll(`${testFile} fixture ${i}`, `fixture/${i}.ts`, text);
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
      const e = expectSummary(`hono: ${file}`, languageOf(file)!, file, readFileSync(path.join(found.folder, file), "utf8"));
      calls += e.edges.filter((x) => x.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(1000);
  });
}

test("the saved TypeScript and JavaScript files of this repo extract as the TypeScript modules extracted them", () => {
  const files = Object.keys(CORPUS.repo);
  expect(files.length).toBe(40);
  expect(files.every((f) => languageOf(f) !== undefined)).toBe(true);
  for (const file of files) {
    const e = expectParity(file, languageOf(file)!, file, CORPUS.repo[file]!);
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
    const all = expectParityAsAll("an empty file", "src/empty.ts", "");
    for (const language of LANGUAGES) expect(all[language].symbols).toHaveLength(1);
  });

  for (const c of CASES) {
    test(`${c.name}: each language reads it as its TypeScript module does`, () => {
      c.check(expectParityAsAll(c.name, c.file, c.text));
    });
  }
});
