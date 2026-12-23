// A file nested very deeply (CODE_GRAPH.md, "Every function"): a syntax tree of more than 1,000 levels
// is not walked, as a walk calls itself once a level, so the file stays in the graph with no symbol,
// the layer's note counts such files, and every other file keeps its graph. A file just under the
// limit is read in every language, by the build and by the Node addon. Readers without a syntax tree
// (package.json and tsconfig.json for imports, chains of SQL operands) have the same limit.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, layerNoteParts, layerRow, openGraphDb, TOO_DEEP } from "../../src/index.ts";
import { extractFileNative } from "../../src/native/index.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(60_000);

const LAYER = "base";
/** Eight times the limit: without one, a walk this deep overflowed the stack or took minutes. */
const DEEP = 8000;

/** `open` and `close` written `n` times around `inner`. */
const nested = (open: string, inner: string, close: string) => (n: number) => open.repeat(n) + inner + close.repeat(n);

interface DeepCase {
  language: string;
  file: string;
  text: (n: number) => string;
  /** The most repeats within the limit: one syntax tree level of the file is not one repeat. */
  most: number;
}
const deep = (language: string, file: string, most: number, text: (n: number) => string): DeepCase => ({ language, file, text, most });

const CASES: DeepCase[] = [
  deep("typescript", "deep/sum.ts", 997, (n) => `const a = 1${" && 1".repeat(n)};\n`),
  deep("typescript", "deep/broken.ts", 996, (n) => `const a = ${nested("(", "1 1", ")")(n)};\n`),
  deep("tsx", "deep/view.tsx", 996, (n) => `const a = ${nested("<b>", "", "</b>")(n)};\n`),
  deep("javascript", "deep/list.js", 997, (n) => `const a = ${nested("[\n", "", "]\n")(n)};\n`),
  deep("python", "deep/target.py", 992, (n) => `class A:\n def f(self):\n  ${nested("[", "self.a", "]")(n)} = b\n`),
  deep("python", "deep/choice.py", 998, (n) => `a${" if b else a".repeat(n)}\n`),
  deep("rust", "deep/paren.rs", 996, (n) => `fn f() { let a = ${nested("(", "1", ")")(n)}; }\n`),
  deep("go", "deep/paren.go", 996, (n) => `package a\nvar a = ${nested("(", "1", ")")(n)}\n`),
  deep("java", "deep/Paren.java", 995, (n) => `class A { int a = ${nested("(", "1", ")")(n)}; }\n`),
  deep("bash", "deep/run.sh", 332, (n) => `a=${nested("$(", "b", ")")(n)}\n`),
  deep("c", "deep/struct.c", 332, (n) => `struct A {${nested("struct {", "int a;", "};")(n)}};\n`),
  deep("cpp", "deep/name.cpp", 997, (n) => `void a${"::b".repeat(n)}() {}\n`),
  deep("json", "deep/data.json", 499, (n) => `${nested('{"a":', "1", "}")(n)}\n`),
  deep("yaml", "deep/data.yaml", 332, (n) => `${nested("{a: ", "1", "}")(n)}\n`),
  deep("toml", "deep/data.toml", 499, (n) => `a = ${nested("{a = ", "1", "}")(n)}\n`),
];

/** Imports through a tsconfig's paths and a call that needs them resolved. */
const GOOD = {
  ".gitignore": RECORD_IGNORE,
  "src/shelf.ts": "export function helper() { return 1; }\n",
  "src/checkout.ts": 'import { helper } from "./shelf";\nexport function caller() { return helper(); }\n',
};

const projects: string[] = [];
afterAll(() => {
  for (const dir of projects) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): { dir: string; sha: string } {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-deep-files-")));
  projects.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return { dir, sha: commitFiles(dir, { ...GOOD, ...files }) };
}

type Db = ReturnType<typeof openGraphDb>;
const callsOfCaller = (db: Db): unknown[] =>
  db
    .query(
      "SELECT t.path AS path, t.name AS name FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols t ON t.id = e.dst_id WHERE e.layer = ? AND e.kind = 'calls' AND s.name = 'caller'",
    )
    .all(LAYER);
const HELPER = [{ path: "src/shelf.ts", name: "helper" }];
const deepRows = (db: Db): unknown[] => db.query("SELECT path, parse_error AS error FROM files WHERE layer = ? AND path LIKE 'deep/%' ORDER BY path").all(LAYER);
const symbolsBelow = (db: Db, folder: string): unknown =>
  db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path LIKE ? AND kind <> 'file'").get(LAYER, `${folder}/%`);

describe("a file nested deeper than the limit", () => {
  test("in every language: kept with no symbol, the other files keep their graph, and the note names one, also from cached parses", async () => {
    const paths = CASES.map((c) => c.file).sort();
    const { dir, sha } = repo(Object.fromEntries(CASES.map((c) => [c.file, c.text(DEEP)])));
    const db = openGraphDb(dir, null);
    try {
      const note = `${CASES.length} files are nested deeper than 1000 levels; not parsed, such as ${paths[0]}`;
      const built = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "name-based" });
      expect(built).toMatchObject({ notParsed: CASES.length, strategyNote: note, actionableNote: null });
      expect(deepRows(db)).toEqual(paths.map((file) => ({ path: file, error: TOO_DEEP })));
      expect(symbolsBelow(db, "deep")).toEqual({ n: 0 });
      expect(callsOfCaller(db)).toEqual(HELPER);

      const again = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "name-based" });
      expect(again).toMatchObject({ parsed: 0, strategyNote: note });
      expect(layerNoteParts(layerRow(db, LAYER)!.strategy_note)).toEqual([note]);
    } finally {
      db.close();
    }
  });

  test("with the TypeScript compiler: one deep file is named alone, and the other files' calls resolve by type", async () => {
    const { dir, sha } = repo({ "deep/sum.ts": CASES[0]!.text(DEEP) });
    const db = openGraphDb(dir, null);
    try {
      const built = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "type-based" });
      expect(built.strategyNote).toContain("1 file is nested deeper than 1000 levels; not parsed: deep/sum.ts");
      expect(built.actionableNote ?? "").not.toContain("nested deeper");
      expect(callsOfCaller(db)).toEqual(HELPER);
    } finally {
      db.close();
    }
  });
});

describe("a file just under the limit", () => {
  for (const { language, file, text, most } of CASES) {
    test(`${file} (${language}) is read by the addon, and refused one level deeper`, () => {
      expect(extractFileNative(language, file, text(most)).symbols.length).toBeGreaterThan(0);
      expect(() => extractFileNative(language, file, text(most + 1))).toThrow(TOO_DEEP);
    });
  }

  test("a repo of them is read whole, with no note", async () => {
    const { dir, sha } = repo(Object.fromEntries(CASES.map((c) => [c.file, c.text(c.most)])));
    const db = openGraphDb(dir, null);
    try {
      const built = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "name-based" });
      expect(built).toMatchObject({ notParsed: 0, strategyNote: null });
      expect(callsOfCaller(db)).toEqual(HELPER);
    } finally {
      db.close();
    }
  });
});

describe("a reader without a syntax tree", () => {
  test("a deep tsconfig.json and package.json end no index: the build goes on without what they say", async () => {
    const { dir, sha } = repo({
      "tsconfig.json": `${nested('{"a":', "1", "}")(DEEP)}\n`,
      "package.json": `{"name":"shop","exports":${nested('{"import":', '"./a.js"', "}")(DEEP)}}\n`,
      "deep/list/package.json": `{"name":"list","exports":${nested("[", "", "]")(DEEP)}}\n`,
    });
    const db = openGraphDb(dir, null);
    try {
      const built = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "name-based" });
      expect(built.strategyNote).toBe("3 files are nested deeper than 1000 levels; not parsed, such as deep/list/package.json");
      expect(callsOfCaller(db)).toEqual(HELPER);
    } finally {
      db.close();
    }
  });

  test("a long chain of SQL operands leaves its own statement out, in an .sql file and in a string", async () => {
    const chain = `SELECT 1 FROM long WHERE a = 1${" OR a = 1".repeat(DEEP)}`;
    const { dir, sha } = repo({
      "db/report.sql": `SELECT * FROM before_it;\n${chain};\nSELECT * FROM after_it;\n`,
      "src/report.ts": `export function report(db: any) { db.query("${chain}"); return db.query("SELECT * FROM named"); }\n`,
    });
    const db = openGraphDb(dir, null);
    try {
      const built = await buildLayer(db, dir, sha, LAYER, { force: true, strategy: "name-based" });
      expect(built.notParsed).toBe(0);
      const tables = db.query("SELECT DISTINCT dst_name AS name FROM edges WHERE layer = ? AND kind = 'reads_data' ORDER BY name").all(LAYER);
      expect(tables).toEqual([{ name: "after_it" }, { name: "before_it" }, { name: "named" }]);
      expect(callsOfCaller(db)).toEqual(HELPER);
    } finally {
      db.close();
    }
  });

  test("the data of a COPY in a SQL dump is no chain, and a long chain beside it leaves out its own statement alone", () => {
    const rows = Array.from({ length: 1500 }, (_, i) => `${i}\t2020-01-${String((i % 28) + 1).padStart(2, "0")}\t-${i}\tit's\n`).join("");
    const copy = (table: string) => `COPY ${table} (a, b, c, d) FROM stdin;\n${rows}\\.\n\n`;
    const after = "CREATE TABLE last (a int);\nCREATE VIEW v AS SELECT * FROM last;\n";
    const read = (text: string) => {
      const { edges, statementsNotRead = 0 } = extractFileNative("sql", "db/dump.sql", text);
      return { tables: edges.map((e) => e.dst_name), statementsNotRead };
    };
    const dumped = (between: string) => read(`${copy("first")}${between}${copy("second")}${after}`);
    const tables = ["first", "second", "last", "last", "v"];
    expect(dumped("")).toEqual({ tables, statementsNotRead: 0 });
    expect(dumped(`SELECT 1 FROM long WHERE a = 1${" OR a = 'it''s;'".repeat(DEEP)};\n`)).toEqual({ tables, statementsNotRead: 1 });
  });
});
