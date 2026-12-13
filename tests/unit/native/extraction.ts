// What the parity tests of the Rust build's languages share (docs/RUST_MIGRATION.md, "Step 2: the
// build, by name"): the TypeScript extraction of a file as the build stores it, the fixtures a unit
// test writes in its text, and the git-tracked files of this repo with given endings.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import type { Extraction } from "../../../src/languages/contract.ts";
import type { Parsers } from "../../../src/loader.ts";

export const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** `lines(…)` as the unit tests write it: the lines, each ended by a newline. */
export const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** The TypeScript extraction of a file, as the build stores it (parseOne in src/build.ts). */
export function typeScriptExtraction(parsers: Parsers, language: string, file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, file, language, text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** The files of this repo git tracks with one of the endings. */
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

// The source texts a test file writes as `lines(…)` or `[…].join("\n")` of string literals alone. A
// form that names anything but `lines`, such as a constant or a template's value, is left out.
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

/** The unit tests of a language, by the start of their file names: `<prefix>.test.ts` and `<prefix>-….test.ts`. */
export const unitTests = (prefix: string): string[] =>
  readdirSync(path.join(ROOT, "tests", "unit"))
    .filter((f) => (f === `${prefix}.test.ts` || f.startsWith(`${prefix}-`)) && f.endsWith(".test.ts"))
    .map((f) => `tests/unit/${f}`)
    .sort();
