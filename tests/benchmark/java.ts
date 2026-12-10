// The benchmark's measure of a Java repo (trustmybot/tmb#353): each strategy's graph against Java's own
// tools. javac's parser is the ground truth for the functions and the calls; javac itself, run by the
// adapter type-based resolution carries (languages/java/tool.ts), is the ground truth for the edges. Type-based resolution's edges are
// made by that same compiler, so its edge precision is no proof of type-based resolution. javac reads no class path, so
// the scores do not depend on what the machine has: a call into a library is unresolved.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildOptions } from "../../src/build.ts";
import { BASE_LAYER } from "../../src/database/db.ts";
import type { SourceLanguage } from "../../src/extract.ts";
import { type AdapterCall, type AdapterOutput, runAdapter } from "../../src/languages/java/tool.ts";
import { graphCallCounts, graphFunctionLines, languageTexts, parsedFiles, withGraph } from "./graph.ts";
import { classifiedCallSites, functionRecall, type GraphCall, edgeRecall, resolvedCallSites, type GroundTruthCall, type Strategy, type StrategyScores } from "./score.ts";
import type { Measured } from "./typescript.ts";

const LANGUAGES: ReadonlySet<SourceLanguage> = new Set(["java"]);

/**
 * The version of the Java ground truth, raised when the ground truth changes what it counts.
 * 2: edges are judged against javac.
 * 3: each file gives its classes' fields (trustmybot/tmb#312).
 */
export const GROUND_TRUTH_VERSION = 3;

/** How each resolution builds the graph, as the program builds it. */
const BUILD: Record<Strategy, BuildOptions> = {
  nameBased: { strategy: "name-based" },
  typeBased: { strategy: "type-based" },
};

/** Type-based resolution's edges are made by the very tool that judges them. */
export const SAME_TOOL = "same tool as the ground truth";

const PROGRAM = path.join(import.meta.dir, "java_ground_truth.java");

/** The answer of java_ground_truth.java for each file. */
type FileAnswer = { functions: string[]; calls: Record<string, number>; fields: string[] } | { error: string };
export type JavaGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** javac's parser's functions, calls and fields for the given files, run with the `java` on PATH; the files are written to a scratch folder for it. */
export function javaGroundTruth(texts: ReadonlyMap<string, string>, java = "java"): JavaGroundTruth {
  const dir = mkdtempSync(path.join(tmpdir(), "code-graph-java-ground truth-"));
  try {
    for (const [file, text] of texts) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    const run = spawnSync(java, [PROGRAM, dir], { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
    if (run.error !== undefined || run.status !== 0) throw new Error(`${java} ${PROGRAM} failed: ${run.error?.message ?? run.stderr}`);
    return JSON.parse(run.stdout) as JavaGroundTruth;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The ground truth's functions by file and its calls by function, `file:start-end`, or for the file, `file:`; and the files it cannot parse. */
export function groundTruthCounts(ref: JavaGroundTruth): { functions: Map<string, string[]>; calls: Map<string, number>; errors: string[] } {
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

/** The kind of code a call is, by how it is written: a class of Java's syntax, naming no repo. */
export const CAUSES: Record<AdapterCall["callee"], string> = {
  name: "a method, called by its simple name",
  qualified: "a method, called through a value or a type",
  creation: "a construction of a class",
  this: "`this(…)`, a constructor of the class itself",
  super: "`super(…)`, a constructor of the superclass",
};

/** javac's calls that declare something in the repo: the ground truth's edges. */
function groundTruthCalls(out: AdapterOutput, files: ReadonlySet<string>): GroundTruthCall[] {
  const refs: GroundTruthCall[] = [];
  for (const c of out.calls) {
    const repo = c.answer.repo;
    if (!files.has(c.file) || repo === undefined) continue;
    refs.push({ file: c.file, line: c.line, pos: c.pos, names: [c.name], decls: [{ file: repo.file, spans: [{ start: repo.start, end: repo.end }] }], cause: CAUSES[c.callee] });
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

type Place = { name: string; start: number; end: number };

/** The graph's named nodes, by file: each one's own name and lines. */
function namedNodes(db: Database): Map<string, Place[]> {
  const rows = db
    .query("SELECT path, qualified_name AS qualified, start_line AS start, end_line AS end FROM symbols WHERE layer = ? AND kind != 'file' AND unnamed = 0")
    .all(BASE_LAYER) as { path: string; qualified: string; start: number; end: number }[];
  const out = new Map<string, Place[]>();
  for (const r of rows) out.set(r.path, [...(out.get(r.path) ?? []), { name: ownName(r.qualified), start: r.start, end: r.end }]);
  return out;
}

const ownName = (qualified: string): string => qualified.slice(qualified.lastIndexOf(".") + 1);

/**
 * Edge precision: every edge of the graph, judged against javac's answer for the call at the edge's
 * position, of its name. Right when javac names a declaration in the repo and the target node is the
 * one that fits it by place (CODE_GRAPH.md, "Name-based and type-based resolution"): of its name, in its file, over
 * its lines, and, when two fit, the one that starts on its first line. Wrong when javac names another
 * declaration, or one outside the repo. An edge javac cannot answer for, with no call there or an
 * answer that rests on an error, is counted and not judged.
 */
function edgePrecision(out: AdapterOutput, graph: readonly (GraphCall & { dstName: string })[], nodes: ReadonlyMap<string, Place[]>): { right: number; wrong: string[]; notJudged: number } {
  const byPlace = new Map(out.calls.map((c) => [`${c.file}:${c.pos}:${c.name}`, c]));
  const result = { right: 0, wrong: [] as string[], notJudged: 0 };
  for (const g of graph) {
    const c = byPlace.get(`${g.file}:${g.pos}:${g.name}`);
    if (c === undefined || c.answer.unresolved !== undefined) {
      result.notJudged++;
      continue;
    }
    const repo = c.answer.repo;
    const fits = (n: Place) => repo !== undefined && n.name === repo.name && n.start <= repo.end && n.end >= repo.start;
    const fit = repo === undefined || g.dst !== repo.file ? [] : (nodes.get(g.dst) ?? []).filter(fits);
    const own: Place = { name: ownName(g.dstName), start: g.start, end: g.end };
    if (fits(own) && g.dst === repo?.file && (fit.length === 1 || own.start === repo.start)) result.right++;
    else result.wrong.push(`${g.file}:${g.line} \`${g.name}\` -> ${g.dst}:${g.start}-${g.end}; javac: ${JSON.stringify(c.answer)}`);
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

/** Measures one strategy on the repo at `sha`. */
export async function measureJava(repoDir: string, sha: string, strategy: Strategy): Promise<Measured & { groundTruth: string }> {
  return withGraph(repoDir, sha, BUILD[strategy], (db, graphMs) => {
    const t = performance.now();
    const texts = languageTexts(repoDir, sha, LANGUAGES);
    const ref = javaGroundTruth(texts);
    const { functions, calls, errors } = groundTruthCounts(ref);
    const javac = runAdapter({ files: texts });
    const read = new Set([...parsedFiles(db)].filter((f) => texts.has(f)));
    const graph = graphCallCounts(db, read);
    // A call in a file javac's parser cannot read has no ground truth to be classified against.
    const scored = new Set([...read].filter((f) => functions.has(f)));
    const scoredGraph = graphCallCounts(db, scored);
    const edges = graphCalls(db, read);
    const precision = edgePrecision(javac, edges, namedNodes(db));
    const byGroundTruth = edgeRecall(groundTruthCalls(javac, read), edges);
    const states = { repo: 0, external: 0, unresolved: 0 };
    for (const c of javac.calls) states[c.answer.repo !== undefined ? "repo" : c.answer.external !== undefined ? "external" : "unresolved"]++;
    const scores: StrategyScores = {
      functionRecall: functionRecall(functions, graphFunctionLines(db, functions.keys(), LANGUAGES)),
      edgePrecision: { n: precision.right, of: precision.right + precision.wrong.length, ...(strategy === "typeBased" ? { note: SAME_TOOL } : {}) },
      resolvedCallSites: resolvedCallSites(graph),
      edgeRecall: { n: byGroundTruth.n, of: byGroundTruth.of },
      classifiedCallSites: classifiedCallSites(calls, scoredGraph.byFunction),
      falseNegativesByCause: byGroundTruth.misses,
    };
    const detail = [
      `edge precision: ${edges.length} edges, ${precision.right} right, ${precision.wrong.length} wrong, ${precision.notJudged} javac cannot answer for`,
      `calls: ${graph.resolved + graph.external + graph.unresolved} with a state, ${graph.resolved} resolved, ${graph.external} external, ${graph.unresolved} unresolved`,
      `files: ${texts.size} Java files read by the page's rules, ${read.size} parsed by the graph, ${errors.length} javac's parser cannot read`,
      `javac: ${javac.java}, no class path, ${javac.errors} errors${javac.firstErrors.length > 0 ? `, first: ${javac.firstErrors[0]}` : ""}; its calls: ${states.repo} in the repo, ${states.external} external, ${states.unresolved} no answer`,
      ...errors.map((e) => `not read by ${ref.version}: ${e}`),
      ...precision.wrong.map((w) => `wrong edge: ${w}`),
      ...examples(byGroundTruth.missed),
    ];
    return { scores, ms: { graph: graphMs, groundTruth: Math.round(performance.now() - t) }, detail, groundTruth: `${ref.version} parser and attribution` };
  });
}
