// The parity of a native lookup with its TypeScript twin (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): each lookup moves to Rust one at a time, and its test asserts that the addon answers what
// the TypeScript lookup answers on the same graph.db and layer.
import { expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openGraphFileReadOnly } from "../../../src/database/db.ts";
import { nativeAddonIsStale } from "../../../scripts/build-native.ts";
import { asJson, FREEZING } from "../../lib/frozen.ts";

/** This repo's root folder. */
export const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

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

// The helpers of the build's parity tests (docs/RUST_MIGRATION.md, "Step 2: the build, by name").

/** A file's lines, each ended by a newline, as the language unit tests write their fixtures. */
export const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** The git-tracked files of this repo with one of the endings. */
export function trackedFiles(...endings: string[]): string[] {
  const run = spawnSync("git", ["ls-files", "-z", ...endings.map((e) => `*${e}`)], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return run.stdout.split("\0").filter((f) => f !== "");
}

/** The index after the bracket that closes the one at `open`, past strings and comments; -1 when it does not close. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) return -1;
      i++;
    } else if (pairs[c]) {
      stack.push(pairs[c]!);
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

// The source texts a test file writes as `lines(…)` or `[…].join("\n")` of string literals alone,
// the two forms the language unit tests write their fixtures in. A form that names anything but
// `lines`, such as a constant or a template's value, is left out.
export function fixturesOf(testFile: string): string[] {
  const text = readFileSync(path.join(ROOT, testFile), "utf8");
  const found = new Set<string>();
  const evaluate = (expression: string): void => {
    try {
      const value: unknown = new Function("lines", `"use strict"; return (${expression});`)(lines);
      if (typeof value === "string") found.add(value);
    } catch {
      // Not a fixture of literals alone.
    }
  };
  for (const m of text.matchAll(/\blines\(/g)) {
    const end = closing(text, m.index + "lines".length);
    if (end > 0) evaluate(text.slice(m.index, end));
  }
  for (let open = text.indexOf("["); open >= 0; open = text.indexOf("[", open + 1)) {
    const end = closing(text, open);
    if (end > 0 && text.startsWith('.join("\\n")', end)) evaluate(text.slice(open, end + '.join("\\n")'.length));
  }
  return [...found];
}

// The cases the extraction parity tests read, saved with the TypeScript twins' answers before the
// TypeScript was deleted (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): the fixtures
// of the language unit tests and this repo's own files, which the delete removed or changes later.

/** Where the saved case inputs live. */
export const CORPUS_DIR = path.join(ROOT, "tests", "fixtures", "extraction");

/**
 * The case inputs saved as tests/fixtures/extraction/<name>.json. With CODE_GRAPH_FREEZE=1 and a
 * `collect`, it gives them and they are written first; otherwise the saved ones are read.
 */
export function corpus<T>(name: string, collect?: () => T): T {
  const file = path.join(CORPUS_DIR, `${name}.json`);
  if (FREEZING && collect) {
    const value = collect();
    mkdirSync(CORPUS_DIR, { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);
    return value;
  }
  if (!existsSync(file)) throw new Error(`no saved corpus ${file}`);
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** A short digest of an answer's JSON, key order included: what a bulk case freezes instead of the answer. */
export function digestOf(answer: unknown): string {
  return createHash("sha256").update(JSON.stringify(asJson(answer))).digest("hex").slice(0, 16);
}

/** What a bulk case freezes of an extraction: its digest and its counts, which name the size of a difference. */
export function extractionSummary(extraction: { symbols: unknown[]; edges: unknown[] }): { digest: string; symbols: number; edges: number } {
  return { digest: digestOf(extraction), symbols: extraction.symbols.length, edges: extraction.edges.length };
}
