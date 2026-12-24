// A top-level variable that holds functions, read in the file that declares it
// (trustmybot/code-graph#80): the read is a `references` edge to the variable, as one from another
// file is, so impact and dead code go on from a function held there to the code that reads the table.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { buildLayer, deadCode, impact, openGraphDb } from "../../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

/** Each function that reads a table of its own file, with the table it reads. */
const READERS: Record<string, string> = {
  fire: "HOOKS",
  member: "HOOKS",
  argument: "CHECKS",
  loop: "CHECKS",
  element: "CHECKS",
  method: "CHECKS",
  mapped: "BY_NAME",
  unique: "UNIQUE",
  wrapped: "FROZEN",
};

const TABLES = lines(
  "function alpha() { return 1; }",
  "function beta() { return 2; }",
  "function gamma() { return 3; }",
  "function delta() { return 4; }",
  "const HOOKS = { start: () => 3 };",
  "const CHECKS = [alpha];",
  'const BY_NAME = new Map([["b", beta]]);',
  "const UNIQUE = new Set([gamma]);",
  "const FROZEN = Object.freeze({ run: delta });",
  "const ORPHANS = { lost: () => 5 };",
  "function take(list) { return list.length; }",
  "export function fire(n) { return HOOKS[n](); }",
  "export function member() { return HOOKS.start; }",
  "export function argument() { return take(CHECKS); }",
  "export function loop() { let n = 0; for (const c of CHECKS) n += c(); return n; }",
  "export function element() { return CHECKS[0](); }",
  "export function method() { return CHECKS.map((c) => c()); }",
  'export function mapped() { return BY_NAME.get("b")(); }',
  "export function unique() { return [...UNIQUE]; }",
  "export function wrapped() { return FROZEN.run(); }",
  "export function localTable() { const CHECKS = [() => 1]; return CHECKS[0](); }",
  "export function parameter(CHECKS) { return CHECKS.map((c) => c()); }",
  "export function loopName(all) { for (const CHECKS of all) take(CHECKS); }",
  "export function caught() { try { take([]); } catch (CHECKS) { take(CHECKS); } }",
);

const FILES: Record<string, string> = {
  "tsconfig.json": '{ "compilerOptions": { "allowJs": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler", "allowImportingTsExtensions": true, "noEmit": true }, "include": ["src", "tests"] }\n',
  "src/typed.ts": TABLES,
  "src/plain.js": TABLES,
  "tests/typed.test.ts": lines('import { fire } from "../src/typed.ts";', 'fire("start");'),
  "tests/plain.test.js": lines('import { fire } from "../src/plain.js";', 'fire("start");'),
};

const strategies = ["name-based", "type-based"] as const;
const sources = ["src/typed.ts", "src/plain.js"] as const;
let project: string;
let db: Database;

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-same-file-holders-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "tables");
  db = openGraphDb(project, null);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The tables of the file each function of it references, by the function's name. */
function readsOf(layer: string, file: string): Record<string, string> {
  const rows = db
    .query(
      `SELECT s.qualified_name AS reader, d.qualified_name AS held FROM edges e
       JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND e.kind = 'references' AND s.path = ? AND d.path = s.path AND s.kind = 'function' AND d.kind = 'global_variable'
       ORDER BY e.line`,
    )
    .all(layer, file) as { reader: string; held: string }[];
  expect(rows.length).toBe(new Set(rows.map((r) => `${r.reader} ${r.held}`)).size);
  return Object.fromEntries(rows.map((r) => [r.reader, r.held]));
}

for (const strategy of strategies) {
  for (const file of sources) {
    describe(`${strategy} resolution, ${file}`, () => {
      test("each read of a table of functions references it, and a nearer binding of its name does not", () => {
        expect(readsOf(strategy, file)).toEqual(READERS);
      });

      test("impact on a function held in a table reaches the functions that read the table", () => {
        const answer = impact(db, strategy, "alpha", { path: file }) as Extract<ReturnType<typeof impact>, { callers: unknown }>;
        const readers = answer.callers.filter((c) => c.held === `held in CHECKS, referenced by ${c.qualifiedName}`);
        expect(readers.map((c) => c.qualifiedName).sort()).toEqual(["argument", "element", "loop", "method"]);
      });

      test("a function written in a table a test's call path reads is not listed as dead code; one in a table nothing reads is unused", () => {
        const rows = deadCode(db, strategy, {}).rows.filter((r) => r.path === file);
        expect(rows.map((r) => r.qualifiedName)).not.toContain("start");
        expect(rows.filter((r) => r.category === "unused").map((r) => r.qualifiedName)).toContain("lost");
      });
    });
  }
}
