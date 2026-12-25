// A call through a holder whose default value names a function of the repo, a class field, a
// constructor's parameter property or a function's parameter (README.md beside the TypeScript rules,
// "May edges"): the call stays unresolved, since the holder can be given another value, and gets a
// may edge to that function, by name and by type alike. Each line marked `// site:<name>` is the
// call a test names.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb } from "../../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  "tsconfig.json": '{ "compilerOptions": { "strict": true, "allowJs": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler" }, "include": ["src"] }\n',
  "src/targets.ts": lines(
    "export function alpha(): void {}",
    "export function beta(): void {}",
    "export class Cart {}",
    "export const limit = 3;",
    "export default function gamma(): void {}",
  ),
  "src/holders.ts": lines(
    'import gamma, { alpha, beta as renamed, Cart, limit } from "./targets";',
    'import * as targets from "./targets";',
    "function own(): void {}",
    "export class Client {",
    "  private step = own;",
    "  #hidden = alpha;",
    "  static shared = renamed;",
    "  private typed: typeof alpha;",
    "  private count = limit;",
    "  constructor(private readonly run: typeof alpha = alpha, public next = gamma, readonly bare: typeof alpha, other = own) {",
    "    this.typed = null!;",
    "  }",
    "  send() {",
    "    this.run(); // site:property",
    "    this.next(); // site:defaultImport",
    "    this.step(); // site:field",
    "    this.#hidden(); // site:privateField",
    "    this.typed(); // site:typedField",
    "    this.bare(); // site:typedProperty",
    "    return () => this.run(); // site:insideArrow",
    "  }",
    "  static all() {",
    "    this.shared(); // site:static",
    "  }",
    "}",
    "export class Own {",
    "  private step = this.base;",
    "  constructor(readonly made = Client.all) {}",
    "  base() {}",
    "  go() {",
    "    this.step(); // site:ownMethod",
    "    this.made(); // site:classMember",
    "  }",
    "}",
    "export function viaParameter(run = alpha) {",
    "  run(); // site:parameter",
    "  [1].forEach(() => run()); // site:closure",
    "}",
    "export function viaWrapped(run = (renamed as () => void)) {",
    "  run(); // site:wrapped",
    "}",
    "export function viaNamespace(run = targets.alpha) {",
    "  run(); // site:namespace",
    "}",
    "export const viaArrow = (run: () => void = alpha) => run(); // site:arrow",
    "export function viaClass(Made = Cart) {",
    "  return new Made(); // site:class",
    "}",
    "export function noDefault(run: typeof alpha) {",
    "  run(); // site:typedParameter",
    "}",
    "export function rebound(run = alpha) {",
    "  run = renamed;",
    "  run(); // site:rebound",
    "}",
    "export function shadowed(run = alpha) {",
    "  return (run: () => void) => run(); // site:shadowed",
    "}",
    "export function ofParameter(alpha: () => void, run = alpha) {",
    "  run(); // site:ofParameter",
    "}",
    "export function data(n: any = limit) {",
    "  n(); // site:data",
    "}",
  ),
  "src/plain.js": lines(
    'import { alpha } from "./targets";',
    "export class Plain {",
    "  act = alpha;",
    "  go() {",
    "    this.act(); // site:field",
    "  }",
    "}",
    "export function viaParameter(run = alpha) {",
    "  run(); // site:parameter",
    "}",
  ),
};

const strategies = ["name-based", "type-based"] as const;
let project: string;
let db: Database;

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-holder-defaults-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "holders");
  db = openGraphDb(project, null);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const siteLine = (file: string, marker: string): number => {
  const at = FILES[file]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at < 0) throw new Error(`no line of ${file} is marked site:${marker}`);
  return at + 1;
};

/** The may edges of the calls on a marked line, each as `<rule> <target> (<candidates>)`. */
const mayAt = (layer: string, file: string, marker: string): string[] =>
  (
    db
      .query("SELECT e.rule, d.qualified_name AS name, e.candidates FROM may_edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.line = ? ORDER BY name")
      .all(layer, file, siteLine(file, marker)) as { rule: string; name: string; candidates: number }[]
  ).map((r) => `${r.rule} ${r.name} (${r.candidates})`);

/** How many calls on a marked line are unresolved, and how many must edges they have to a holder's default. */
const mustAt = (layer: string, file: string, marker: string): number =>
  db
    .query("SELECT e.src_id FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL AND d.kind IN ('function', 'type')")
    .all(layer, file, siteLine(file, marker)).length;

for (const strategy of strategies) {
  describe(`${strategy} resolution: a call through a holder with a function as its default`, () => {
    const given: [file: string, marker: string, expected: string][] = [
      ["src/holders.ts", "property", "member alpha (1)"],
      ["src/holders.ts", "defaultImport", "member gamma (1)"],
      ["src/holders.ts", "insideArrow", "member alpha (1)"],
      ["src/holders.ts", "field", "member own (1)"],
      ["src/holders.ts", "privateField", "member alpha (1)"],
      ["src/holders.ts", "static", "member beta (1)"],
      ["src/holders.ts", "parameter", "parameter alpha (1)"],
      ["src/holders.ts", "closure", "parameter alpha (1)"],
      ["src/holders.ts", "wrapped", "parameter beta (1)"],
      ["src/holders.ts", "ownMethod", "member Own.base (1)"],
      ["src/holders.ts", "classMember", "member Client.all (1)"],
      ["src/holders.ts", "arrow", "parameter alpha (1)"],
      ["src/holders.ts", "class", "parameter Cart (1)"],
      ["src/plain.js", "field", "member alpha (1)"],
      ["src/plain.js", "parameter", "parameter alpha (1)"],
    ];
    for (const [file, marker, expected] of given) {
      test(`${file} ${marker}: a may edge to the default and no must edge`, () => {
        expect(mayAt(strategy, file, marker)).toEqual([expected]);
        expect(mustAt(strategy, file, marker)).toBe(0);
      });
    }

    test("the function's card lists the calling method among its possible callers", () => {
      const card = lookupSymbol(db, strategy, "alpha", "src/targets.ts").cards[0]!;
      const callers = card.possibleCallers.map((r) => [r.qualifiedName, r.label]);
      expect(callers).toContainEqual(["Client.send", "possible, 1 of 1"]);
      expect(callers).toContainEqual(["viaParameter", "possible, 1 of 1"]);
    });

    // A type alone, a rebound parameter, a nearer name, a parameter as the default, and data.
    for (const marker of ["typedField", "typedProperty", "typedParameter", "rebound", "shadowed", "ofParameter", "data"]) {
      test(`${marker}: no edge`, () => {
        expect(mayAt(strategy, "src/holders.ts", marker)).toEqual([]);
        expect(mustAt(strategy, "src/holders.ts", marker)).toBe(0);
      });
    }
  });
}

test("a member of a namespace import is a default by either strategy, as a call of one is resolved by either", () => {
  expect(mayAt("type-based", "src/holders.ts", "namespace")).toEqual(["parameter alpha (1)"]);
  expect(mayAt("name-based", "src/holders.ts", "namespace")).toEqual(["parameter alpha (1)"]);
});

test("by type, a parameter property holds what the constructions pass too", async () => {
  const files = {
    "tsconfig.json": FILES["tsconfig.json"]!,
    "src/a.ts": lines(
      "function alpha(): void {}",
      "function beta(): void {}",
      "interface Sender { send: () => void }",
      "class Client implements Sender {",
      "  constructor(readonly send: () => void = alpha) {}",
      "}",
      "export function go(sender: Sender) {",
      "  sender.send();",
      "}",
      "go(new Client(beta));",
    ),
  };
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-holder-passed-")));
  git(repo, "init", "-q");
  const sha = commitFiles(repo, { ".gitignore": RECORD_IGNORE, ...files }, "passed");
  const graph = openGraphDb(repo, null);
  try {
    await buildLayer(graph, repo, sha, "b", { force: true, strategy: "type-based" });
    const card = lookupSymbol(graph, "b", "go", "src/a.ts").cards[0]!;
    expect(card.possibleCallees.map((r) => [r.qualifiedName, r.label])).toEqual([
      ["alpha", "possible, 1 of 2"],
      ["beta", "possible, 1 of 2"],
    ]);
  } finally {
    graph.close();
    rmSync(repo, { recursive: true, force: true });
  }
}, 120_000);
