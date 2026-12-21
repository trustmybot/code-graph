// The reasons name-based resolution gives an unresolved call (trustmybot/code-graph#69): a method of
// a built-in type called on a parameter typed as it, or on a literal of it, goes to the runtime, so
// its call is external, as a call of a global such as JSON.parse is; a method on a value of an imported package is
// outside-produced; a name no symbol of the repo has is no-declaration; any other miss states none.
// Builds a TypeScript repo by name with the package's buildLayer and reads it back through
// unresolvedCalls and stats. Runs against a real git repository.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, graphDbPath, openGraphDb, unresolvedCalls, type UnresolvedReasonGroup } from "../../../src/index.ts";
import { statsNative } from "../../../src/native/index.ts";
import { gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...text: string[]): string => `${text.join("\n")}\n`;

let project: string;
let db: Database;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-name-based-reasons-")));
  const sha = gitRepo(project, {
    ".gitignore": RECORD_IGNORE,
    "src/store.ts": lines(
      'import { Database } from "bun:sqlite";',
      "export class Store {",
      "  put(key: string): void {}",
      "}",
      "export function load(db: Database, seen: Map<string, number>): number {",
      '  db.query("SELECT 1");',
      '  const n = seen.get("a") ?? 0;',
      '  "a,b".split(",");',
      "  [seen, seen][0].map(String);",
      '  "a,b".split(",")[0].trim();',
      "  frobnicate();",
      "  helper.put(\"c\");",
      "  return n;",
      "}",
    ),
    "src/other.ts": lines("export function helper(): void {}"),
  });
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, BASE_LAYER, { force: true, strategy: "name-based" });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Each call's state and reason, by the name it calls. */
function calls(): Record<string, { state: string; reason: string | null }> {
  const rows = db.query("SELECT dst_name, call_state, reason FROM edges WHERE layer = ? AND kind = 'calls' AND call_state IS NOT NULL").all(BASE_LAYER) as {
    dst_name: string;
    call_state: string;
    reason: string | null;
  }[];
  return Object.fromEntries(rows.map((row) => [row.dst_name, { state: row.call_state, reason: row.reason }]));
}

describe("name-based reasons for an unresolved call", () => {
  test("a built-in type's method on a parameter of that type, or on a literal, is external, as a global's is", () => {
    const states = calls();
    expect(states.get).toEqual({ state: "external", reason: null });
    expect(states.split).toEqual({ state: "external", reason: null });
  });

  test("a member, an index or a call after a literal is a value of no known type, so its call is not external", () => {
    const states = calls();
    // `[seen, seen][0]` is an element, and `"a,b".split(",")[0]` a part: no rule says what they are.
    expect(states.map).toEqual({ state: "unresolved", reason: "no-declaration" });
    expect(states.trim).toEqual({ state: "unresolved", reason: "no-declaration" });
  });

  test("a method on a value of a package is outside-produced, a name the repo lacks no-declaration, any other miss none", () => {
    const states = calls();
    expect(states.query).toEqual({ state: "unresolved", reason: "outside-produced" });
    expect(states.frobnicate).toEqual({ state: "unresolved", reason: "no-declaration" });
    // `put` is a method of the repo, which a receiver it has no type for may or may not reach.
    expect(states.put).toEqual({ state: "unresolved", reason: null });
  });

  test("unresolved groups them by those reasons, and stats counts them", () => {
    const groups = unresolvedCalls(db, BASE_LAYER, {}).groups as UnresolvedReasonGroup[];
    expect(groups.map((g) => [g.reason, g.calls])).toEqual([
      ["no-declaration", 3],
      ["not-stated", 1],
      ["outside-produced", 1],
    ]);
    expect(statsNative(graphDbPath(project), BASE_LAYER).unresolvedCalls).toEqual([
      { reason: "no-declaration", calls: 3 },
      { reason: "not-stated", calls: 1 },
      { reason: "outside-produced", calls: 1 },
    ]);
  });
});
