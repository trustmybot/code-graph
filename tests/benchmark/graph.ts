// What both languages' measures share: the graph of a repo at a commit, built the way code-graph builds
// it, and the files of one language the graph reads by the page's rules, which the ground truth reads
// too ("Every function" in CODE_GRAPH.md).
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BuildOptions, buildLayer, commitAttributes, FUNCTION_KINDS, MAX_PARSE_BYTES } from "../../src/build.ts";
import { BASE_LAYER, openGraphDb } from "../../src/database/db.ts";
import { inSymbolScope, languageOf, type SourceLanguage } from "../../src/extract.ts";
import { listTree, readBlobs } from "../../src/git-source.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import { languageNamed } from "../../src/languages/registry.ts";

/** Builds the graph of the repo at `sha` in a scratch folder, the way `options` asks, runs `use` on it, and throws the folder away. */
export async function withGraph<T>(repoDir: string, sha: string, options: BuildOptions, use: (db: Database, graphMs: number) => T | Promise<T>): Promise<T> {
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-"));
  try {
    const db = openGraphDb(scratch);
    try {
      const t = performance.now();
      await buildLayer(db, repoDir, sha, BASE_LAYER, { ...options, force: true });
      return await use(db, Math.round(performance.now() - t));
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The text of every file at `sha` in one of `languages` that the graph parses by the page's rules:
 * not left out by path or by the repo's `.gitattributes`, in a language Linguist's rules and the
 * `.gitattributes` settle, not larger than the graph parses, and not minified. A file that fails to
 * parse stays in: its functions are the graph's to find.
 */
export function languageTexts(repoDir: string, sha: string, languages: ReadonlySet<SourceLanguage>): Map<string, string> {
  const tree = listTree(repoDir, sha);
  const attributes = commitAttributes(repoDir, tree);
  const entries = tree.filter((e) => inSymbolScope(e.path, attributes.of(e.path)) && e.size <= MAX_PARSE_BYTES);
  const blobs = readBlobs(
    repoDir,
    entries.map((e) => e.blob),
  );
  const out = new Map<string, string>();
  for (const e of entries) {
    const text = blobs.get(e.blob);
    if (text === undefined) continue;
    const lang = languageOf(e.path, () => text, attributes.of(e.path));
    if (lang === null || !languages.has(lang)) continue;
    if (languageNamed(lang)?.minified?.(text) === true) continue;
    out.set(e.path, text);
  }
  return out;
}

/**
 * The base layer's symbols of the given kinds in the given files that are in one of `languages`,
 * as `start-end` lines, by file. A symbol's language is its own when it records one, as a node of
 * another language found inside a string does, and its file's otherwise; a node of another
 * language is left out of the score (CODE_GRAPH.md, Benchmark).
 */
function graphLinesOfKinds(db: Database, files: Iterable<string>, languages: ReadonlySet<SourceLanguage>, kinds: readonly string[]): Map<string, string[]> {
  const wanted = new Set(files);
  const out = new Map<string, string[]>();
  const rows = db
    .query(
      `SELECT s.path AS path, s.start_line AS start, s.end_line AS end, CASE WHEN s.lang <> '' THEN s.lang ELSE f.lang END AS lang
         FROM symbols s LEFT JOIN files f ON f.layer = s.layer AND f.path = s.path
        WHERE s.layer = ? AND s.kind IN (${kinds.map(() => "?").join(", ")})`,
    )
    .all(BASE_LAYER, ...kinds) as { path: string; start: number; end: number; lang: string | null }[];
  for (const r of rows) {
    if (!wanted.has(r.path) || r.lang === null || !languages.has(r.lang as SourceLanguage)) continue;
    out.set(r.path, [...(out.get(r.path) ?? []), `${r.start}-${r.end}`]);
  }
  return out;
}

/** The graph's functions in the given files that are in one of `languages`, as `start-end` lines, by file. */
export function graphFunctionLines(db: Database, files: Iterable<string>, languages: ReadonlySet<SourceLanguage>): Map<string, string[]> {
  return graphLinesOfKinds(db, files, languages, [...FUNCTION_KINDS]);
}

/** The files the graph has a file node for, at the base layer. */
export function graphFileNodes(db: Database): Set<string> {
  const rows = db.query("SELECT DISTINCT path FROM symbols WHERE layer = ? AND kind = ?").all(BASE_LAYER, NODE_LABELS.file) as { path: string }[];
  return new Set(rows.map((r) => r.path));
}

/** The graph's types in the given files that are in one of `languages`, as `start-end` lines, by file. */
export function graphTypeLines(db: Database, files: Iterable<string>, languages: ReadonlySet<SourceLanguage>): Map<string, string[]> {
  return graphLinesOfKinds(db, files, languages, [NODE_LABELS.type]);
}

/** The graph's calls with a state in the given files: how many in each function, `file:start-end`, or else for the file, `file:`, and how many in each state. */
export function graphCallCounts(db: Database, files: ReadonlySet<string>): { byFunction: Map<string, number>; resolved: number; external: number; unresolved: number } {
  const rows = db
    .query(
      `SELECT s.path AS path, s.kind AS kind, s.start_line AS start, s.end_line AS end, e.call_state AS state
         FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.call_state IS NOT NULL`,
    )
    .all(BASE_LAYER) as { path: string; kind: string; start: number; end: number; state: string }[];
  const byFunction = new Map<string, number>();
  const states = { resolved: 0, external: 0, unresolved: 0 };
  for (const r of rows) {
    if (!files.has(r.path)) continue;
    const key = `${r.path}:${FUNCTION_KINDS.has(r.kind) ? `${r.start}-${r.end}` : ""}`;
    byFunction.set(key, (byFunction.get(key) ?? 0) + 1);
    if (r.state === "resolved") states.resolved++;
    else if (r.state === "external") states.external++;
    else states.unresolved++;
  }
  return { byFunction, ...states };
}

/** The files of the layer the graph parsed without an error. */
export function parsedFiles(db: Database): Set<string> {
  return new Set((db.query("SELECT path FROM files WHERE layer = ? AND parse_error IS NULL").all(BASE_LAYER) as { path: string }[]).map((r) => r.path));
}
