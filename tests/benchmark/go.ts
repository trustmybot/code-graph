// The benchmark's measure of a Go repo (trustmybot/tmb#352): each strategy's graph against Go's own
// tools. Go's parser, go/parser, is the ground truth for the functions, the calls and the fields; Go's type
// checker, go/types, run by the helper type-based resolution carries (go_types.ts), is the ground truth for
// the edges. Type-based resolution's edges are made by that same type checker, so its edge precision is no proof of
// type-based resolution. The type checker is run with an empty module cache unless one is given, so the scores do
// not depend on what the machine has downloaded: a call into a module is then unresolved.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, type BuildOptions } from "../../src/index.ts";
import type { SourceLanguage } from "../../src/languages/contract.ts";
import { fileLanguages } from "./addon.ts";
import { commitReader, listTree, readBlobs } from "./git-tree.ts";
import { type HelperCall, type HelperOutput, NODE_DECLARATIONS, runHelper } from "./go_types.ts";
import { graphCallCounts, graphFunctionLines, languageTexts, MAX_PARSE_BYTES, parsedFiles, withGraph } from "./graph.ts";
import { classifiedCallSites, functionRecall, type GraphCall, edgeRecall, resolvedCallSites, type GroundTruthCall, type Strategy, type StrategyScores } from "./score.ts";
import type { Measured } from "./typescript.ts";

const LANGUAGES: ReadonlySet<SourceLanguage> = new Set(["go"]);

/**
 * The version of the Go ground truth, raised when the ground truth changes what it counts.
 * 2: edges are judged against Go's type checker.
 * 3: each file gives its struct types' fields (trustmybot/tmb#312).
 */
export const GROUND_TRUTH_VERSION = 3;

/** How each resolution builds the graph, as the program builds it. */
const BUILD: Record<Strategy, BuildOptions> = {
  nameBased: { strategy: "name-based" },
  typeBased: { strategy: "type-based" },
};

/** Type-based resolution's edges are made by the very tool that judges them. */
export const SAME_TOOL = "same tool as the ground truth";

const PROGRAM = path.join(import.meta.dir, "go_ground_truth.go");

/** The answer of go_ground_truth.go for each file. */
type FileAnswer = { functions: string[]; calls: Record<string, number>; fields: string[] } | { error: string };
export type GoGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** Go's own parser's functions, calls and fields for the given files, run with the `go` on PATH. */
export function goGroundTruth(texts: ReadonlyMap<string, string>, go = "go"): GoGroundTruth {
  const run = spawnSync(go, ["run", PROGRAM], { input: JSON.stringify({ files: Object.fromEntries(texts) }), encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) throw new Error(`${go} run ${PROGRAM} failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout) as GoGroundTruth;
}

/** The ground truth's functions by file and its calls by function, `file:start-end`, or for the file, `file:`; and the files it cannot parse. */
export function groundTruthCounts(ref: GoGroundTruth): { functions: Map<string, string[]>; calls: Map<string, number>; errors: string[] } {
  const functions = new Map<string, string[]>();
  const calls = new Map<string, number>();
  const errors: string[] = [];
  for (const [file, answer] of Object.entries(ref.files)) {
    if ("error" in answer) {
      errors.push(`${file}: ${answer.error}`);
      continue;
    }
    functions.set(file, answer.functions);
    for (const [owner, n] of Object.entries(answer.calls)) calls.set(`${file}:${owner}`, n);
  }
  return { functions, calls, errors };
}

/** Go's type checker's answer for every call of the repo at `sha`, given the files type-based resolution's tool is given, with the module cache `modules`. */
export function typeCheckerGroundTruth(repoDir: string, sha: string, modules: string): HelperOutput {
  const tree = listTree(repoDir, sha);
  // Type-based resolution's tool is given every Go file by its name, but those under node_modules/,
  // the first rule that leaves a path out being that one (dist/ comes before it), and those larger than the graph parses.
  const inNodeModules = (file: string) => /(^|\/)node_modules\//.test(file) && !/(^|\/)dist\//.test(file);
  const sized = tree.filter((e) => e.size <= MAX_PARSE_BYTES && !inNodeModules(e.path));
  const named = fileLanguages(sized.map((e) => [e.path, null]));
  const entries = sized.filter((_, i) => named[i]!.includes("Go") && (named[i]!.length === 1 || sized[i]!.path.endsWith(".go")));
  const blobs = readBlobs(
    repoDir,
    entries.map((e) => e.blob),
  );
  const files = new Map<string, string>();
  for (const e of entries) {
    const text = blobs.get(e.blob);
    if (text !== undefined) files.set(e.path, text);
  }
  const restore = useModules(modules);
  try {
    return runHelper({ files, read: commitReader(repoDir, tree) });
  } finally {
    restore();
  }
}

/** Sets GOMODCACHE to `modules`, and returns how to put it back. */
function useModules(modules: string): () => void {
  const before = process.env.GOMODCACHE;
  process.env.GOMODCACHE = modules;
  return () => {
    if (before === undefined) delete process.env.GOMODCACHE;
    else process.env.GOMODCACHE = before;
  };
}

/** The kind of code a call is, by how its callee is written and what it names: a class of Go's syntax, naming no repo. */
export const CAUSES = {
  func: "a function of the package, called by its name",
  imported: "a function of another package, called through its import",
  method: "a method, called on a value",
  interfaceMethod: "a method of an interface, called on a value",
  conversion: "a conversion to a type",
  data: "a package-level variable, called",
} as const;

function causeOf(c: HelperCall): string {
  const what = c.answer.repo?.what;
  if (c.kind === "conversion") return CAUSES.conversion;
  if (what === "method") return CAUSES.method;
  if (what === "interface method") return CAUSES.interfaceMethod;
  if (what === "var" || what === "const") return CAUSES.data;
  return c.callee === "pkgname" ? CAUSES.imported : CAUSES.func;
}

/** The type checker's calls that declare a node of the graph in the repo: the ground truth's edges. */
function groundTruthCalls(out: HelperOutput, files: ReadonlySet<string>): GroundTruthCall[] {
  const refs: GroundTruthCall[] = [];
  for (const c of out.calls) {
    const repo = c.answer.repo;
    if (!files.has(c.file) || repo === undefined || !NODE_DECLARATIONS.has(repo.what)) continue;
    refs.push({ file: c.file, line: c.line, pos: c.pos, names: [c.name], decls: [{ file: repo.file, spans: [{ start: repo.line, end: repo.line }] }], cause: causeOf(c) });
  }
  return refs;
}

/** The graph's resolved calls in the given files. */
function graphCalls(db: Database, files: ReadonlySet<string>): (GraphCall & { dstName: string })[] {
  const rows = db
    .query(
      `SELECT s.path AS file, e.line AS line, e.pos AS pos, e.dst_name AS name, d.path AS dst, d.qualified_name AS dstName, d.start_line AS start, d.end_line AS end
         FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.call_state = 'resolved'`,
    )
    .all(BASE_LAYER) as (GraphCall & { dstName: string })[];
  return rows.filter((r) => files.has(r.file));
}

/** The graph's named nodes in Go files, by file: each one's own name and lines. */
function namedNodes(db: Database): Map<string, { name: string; start: number; end: number }[]> {
  const rows = db
    .query("SELECT path, qualified_name AS qualified, start_line AS start, end_line AS end FROM symbols WHERE layer = ? AND kind != 'file' AND unnamed = 0")
    .all(BASE_LAYER) as { path: string; qualified: string; start: number; end: number }[];
  const out = new Map<string, { name: string; start: number; end: number }[]>();
  for (const r of rows) out.set(r.path, [...(out.get(r.path) ?? []), { name: r.qualified.slice(r.qualified.lastIndexOf(".") + 1), start: r.start, end: r.end }]);
  return out;
}

/**
 * Edge precision: every edge of the graph, judged against the type checker's answer for the call at
 * the edge's position, of its name. Right when the type checker names a declaration that is a node
 * of the target node's name, in its file, and the target node is the innermost of that name holding
 * the declaration's line: an interface's method, not the type around it. An edge the type checker
 * has no call for, in a file it does not load, is counted and not judged.
 */
function edgePrecision(out: HelperOutput, graph: readonly (GraphCall & { dstName: string })[], nodes: ReadonlyMap<string, { name: string; start: number; end: number }[]>): { right: number; wrong: string[]; notJudged: number } {
  const byPlace = new Map(out.calls.map((c) => [`${c.file}:${c.pos}:${c.name}`, c]));
  const result = { right: 0, wrong: [] as string[], notJudged: 0 };
  for (const g of graph) {
    const c = byPlace.get(`${g.file}:${g.pos}:${g.name}`);
    if (c === undefined) {
      result.notJudged++;
      continue;
    }
    const repo = c.answer.repo;
    const own = g.dstName.slice(g.dstName.lastIndexOf(".") + 1);
    const holds = (n: { start: number; end: number }) => repo !== undefined && n.start <= repo.line && n.end >= repo.line;
    const inner = (nodes.get(g.dst) ?? []).some((n) => n.name === own && holds(n) && n.end - n.start < g.end - g.start);
    if (repo !== undefined && NODE_DECLARATIONS.has(repo.what) && repo.file === g.dst && repo.name === own && holds(g) && !inner) result.right++;
    else result.wrong.push(`${g.file}:${g.line} \`${g.name}\` -> ${g.dst}:${g.start}-${g.end}; the type checker: ${JSON.stringify(c.answer)}`);
  }
  return result;
}

/** How many missed calls of each cause the output shows. */
const EXAMPLES_PER_CAUSE = 3;

function examples(missed: readonly GroundTruthCall[]): string[] {
  const shown = new Map<string, string[]>();
  for (const m of missed) {
    const here = shown.get(m.cause) ?? [];
    if (here.length < EXAMPLES_PER_CAUSE) here.push(`${m.file}:${m.line} \`${m.names[0] ?? ""}\``);
    shown.set(m.cause, here);
  }
  return [...shown].map(([cause, list]) => `missed, ${cause}: ${list.join(", ")}`);
}

/**
 * Measures one strategy on the repo at `sha`. `modules` is the module cache the type checker reads, for
 * type-based resolution and the ground truth alike; without one it is empty, as on a machine that downloaded nothing.
 */
export async function measureGo(repoDir: string, sha: string, strategy: Strategy, modules?: string): Promise<Measured & { groundTruth: string }> {
  const empty = modules === undefined ? mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-gomods-")) : undefined;
  const cache = modules ?? empty!;
  const restore = useModules(cache);
  try {
    return await withGraph(repoDir, sha, BUILD[strategy], (db, graphMs) => {
        const t = performance.now();
        const texts = languageTexts(repoDir, sha, LANGUAGES);
        const ref = goGroundTruth(texts);
        const { functions, calls, errors } = groundTruthCounts(ref);
        const checker = typeCheckerGroundTruth(repoDir, sha, cache);
        const read = new Set([...parsedFiles(db)].filter((f) => texts.has(f)));
        const graph = graphCallCounts(db, read);
        // A call in a file Go's parser cannot read has no ground truth to be classified against.
        const scored = new Set([...read].filter((f) => functions.has(f)));
        const scoredGraph = graphCallCounts(db, scored);
        const edges = graphCalls(db, read);
        const precision = edgePrecision(checker, edges, namedNodes(db));
        const byGroundTruth = edgeRecall(groundTruthCalls(checker, read), edges);
        const loaded = new Set(checker.loaded);
        const scores: StrategyScores = {
          functionRecall: functionRecall(functions, graphFunctionLines(db, functions.keys(), LANGUAGES)),
          edgePrecision: { n: precision.right, of: precision.right + precision.wrong.length, ...(strategy === "typeBased" ? { note: SAME_TOOL } : {}) },
          resolvedCallSites: resolvedCallSites(graph),
          edgeRecall: { n: byGroundTruth.n, of: byGroundTruth.of },
          classifiedCallSites: classifiedCallSites(calls, scoredGraph.byFunction),
          falseNegativesByCause: byGroundTruth.misses,
        };
        const detail = [
          `edge precision: ${edges.length} edges, ${precision.right} right, ${precision.wrong.length} wrong, ${precision.notJudged} in files the type checker does not load`,
          `calls: ${graph.resolved + graph.external + graph.unresolved} with a state, ${graph.resolved} resolved, ${graph.external} external, ${graph.unresolved} unresolved`,
          `files: ${texts.size} Go files read by the page's rules, ${read.size} parsed by the graph, ${errors.length} Go's parser cannot read, ${[...read].filter((f) => !loaded.has(f)).length} the type checker does not load`,
          `the type checker: ${checker.go}, modules ${modules === undefined ? "none on disk" : "from the given module cache"}, ${checker.errors} errors${checker.firstErrors.length > 0 ? `, first: ${checker.firstErrors[0]}` : ""}`,
          ...errors.map((e) => `not read by ${ref.version}: ${e}`),
          ...precision.wrong.map((w) => `wrong edge: ${w}`),
          ...examples(byGroundTruth.missed),
        ];
        return { scores, ms: { graph: graphMs, groundTruth: Math.round(performance.now() - t) }, detail, groundTruth: `${ref.version} go/parser and go/types` };
    });
  } finally {
    restore();
    if (empty !== undefined) rmSync(empty, { recursive: true, force: true });
  }
}
