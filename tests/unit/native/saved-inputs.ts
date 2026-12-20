// The inputs the type-based tool tests once read from the TypeScript unit tests' text and from
// src/ files that the TypeScript delete removed (docs/RUST_MIGRATION.md, "Step 4: the rest, and the
// switch"): saved whole in tests/fixtures/saved-inputs/<name>.json, so each case keeps its input.
// No code gives them anymore, so every run, a refreeze too, only reads them.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Where the saved inputs live. */
export const SAVED_INPUTS = path.resolve(import.meta.dir, "..", "..", "fixtures", "saved-inputs");

/** The input saved as `name`. */
export function savedInput<T>(name: string): T {
  const file = path.join(SAVED_INPUTS, `${name}.json`);
  if (!existsSync(file)) throw new Error(`no saved input ${name} at ${file}`);
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/**
 * `value` with each of `places` written as its placeholder, for an answer that names a scratch folder
 * or a program of this machine: the frozen answers name the placeholders.
 */
export function scrubbed<T>(value: T, places: Record<string, string>): T {
  let text = JSON.stringify(value);
  if (text === undefined) return value;
  const pairs = Object.entries(places).filter(([, place]) => place !== "").sort((a, b) => b[1].length - a[1].length);
  for (const [placeholder, place] of pairs) text = text.split(JSON.stringify(place).slice(1, -1)).join(`<${placeholder}>`);
  return JSON.parse(text) as T;
}
