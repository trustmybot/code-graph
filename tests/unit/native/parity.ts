// The parity of a native lookup with its TypeScript twin (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): each lookup moves to Rust one at a time, and its test asserts that the addon answers what
// the TypeScript lookup answers on the same graph.db and layer.
import { expect } from "bun:test";
import type { Database } from "bun:sqlite";
import path from "node:path";
import { openGraphFileReadOnly } from "../../../src/database/db.ts";
import { nativeAddonIsStale } from "../../../scripts/build-native.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** Builds the addon when it is missing or older than its Rust sources: `bun test` runs before `bun run build:native` at a task's close. */
export function ensureNativeAddon(): void {
  if (!nativeAddonIsStale()) return;
  const build = Bun.spawnSync(["bun", path.join(ROOT, "scripts", "build-native.ts")], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error(`bun run build:native failed with exit code ${build.exitCode}`);
}

/**
 * Asserts that `native` answers for `layer` of the graph at `dbFile` exactly what `typeScript` answers
 * on the same file, opened read-only, down to the key order of its JSON text, and returns that answer for the test's own checks of the case.
 */
export function expectNativeParity<T>(
  dbFile: string,
  layer: string,
  native: (dbFile: string, layer: string) => T,
  typeScript: (db: Database, layer: string) => T,
): T {
  const db = openGraphFileReadOnly(dbFile);
  let expected: T;
  try {
    expected = typeScript(db, layer);
  } finally {
    db.close();
  }
  return expectSameAnswer(native(dbFile, layer), expected);
}

/**
 * Asserts that the native answer `actual` is `expected`, the TypeScript twin's, down to the key order
 * of its JSON text, and returns it: what `expectNativeParity` checks, for a twin that reads no graph.db.
 */
export function expectSameAnswer<T>(actual: T, expected: T): T {
  expect(actual).toStrictEqual(expected);
  // The MCP tools answer with JSON.stringify of these objects, so key order is part of the answer.
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  return expected;
}

/**
 * Asserts that a Rust formatter writes exactly the lines its TypeScript twin writes for the same
 * answer, and returns those lines for the test's own checks of the branch it names.
 */
export function expectTextParity<T>(answer: T, typeScript: (answer: T) => string[], native: (answer: T) => string[]): string[] {
  const expected = typeScript(answer);
  expect(native(answer)).toEqual(expected);
  return expected;
}
