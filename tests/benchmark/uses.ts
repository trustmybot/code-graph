// H3's outcome measure (CODE_GRAPH.md, "Outcome measures"): the same "what uses X" question asked
// of two text searches, one for the name as a whole word and one for the name written as a call,
// and of the code graph, each answer scored for precision and recall against an answer key. For
// TypeScript and JavaScript the key is the compiler's calls and constructions, rolled up to named
// symbols. For Python it is the calls seen while the repo's own tests run, for every arm, and
// precision is judged on the lines the tests ran, with the graph built by each resolution.
//
//   bun tests/benchmark/uses.ts [repo]   every TypeScript repo of the set that is present, or the
//                                        TypeScript or Python repo named
//
// Shown, not enforced: nothing here is stored in scores.json.
import type { Database } from "bun:sqlite";
import { type BuildOptions, NAME_BASED_FALLBACK } from "../../src/build.ts";
import { BASE_LAYER, layerNoteParts, layerRow } from "../../src/database/db.ts";
import type { SourceLanguage } from "../../src/extract.ts";
import { resolveCommit } from "../../src/git-source.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import { coveredLanguage } from "../../src/languages/typescript/coverage.ts";
import { typescriptCompiler } from "../../src/languages/typescript/tool.ts";
import { findCopy, machinePlaces } from "../../src/tooling/tool-copy.ts";
import { languageTexts, parsedFiles, withGraph } from "./graph.ts";
import { CONSTRUCTORS as PYTHON_CONSTRUCTORS, type RuntimeNode, runtimeCallee, runtimeEndNode, runtimeNodes } from "./python.ts";
import { seededSample } from "./python-extras.ts";
import { type RuntimeEdge, type RuntimeFile, readRuntime } from "./python_runtime.ts";
import { BENCH_REPOS, type BenchRepo, locate } from "./repos.ts";
import { format, type Language, type Ratio, STRATEGIES, type Strategy } from "./score.ts";
import { compilerProgram, commitTexts } from "./typescript_edges.ts";
import { declaresANode, GROUND_TRUTH } from "./typescript.ts";

/**
 * A node of the graph, as plain data: what the roll-up and the line lookup need. `named` is the
 * named symbol the graph stores for an unnamed function (CODE_GRAPH.md, "Who owns a call"), null on
 * every other node.
 */
export type SymbolRow = { id: number; path: string; kind: string; name: string; parent: number | null; named: number | null; unnamed: boolean; start: number; end: number };

/** The labels a relation may hold at the named-symbol level; any other node counts for the named symbol around it. */
const NAMED: ReadonlySet<string> = new Set([NODE_LABELS.file, NODE_LABELS.type, NODE_LABELS.function, NODE_LABELS.method, NODE_LABELS.globalVariable]);
/** The function labels whose nesting in one another is rolled up. */
const FUNCTIONS: ReadonlySet<string> = new Set([NODE_LABELS.function, NODE_LABELS.method]);
/** The labels X may have: something called or constructed. */
const CALLABLE: ReadonlySet<string> = new Set([NODE_LABELS.function, NODE_LABELS.method, NODE_LABELS.type]);
/** TypeScript's constructor, which a construction runs: it counts for its class. */
export const TS_CONSTRUCTORS: ReadonlySet<string> = new Set(["constructor"]);

/**
 * Each node's named symbol (CODE_GRAPH.md, "Named-symbol level"): an unnamed function, a function
 * nested in another, a node of a label that is no named symbol (a field), and a class's constructor
 * count for the nearest node around them that is a top-level function, a method, a type, a global
 * variable or the file. A node with a stored named symbol goes to it first, so a call in an unnamed
 * function in a global variable's value, `const found = xs.find((x) => f(x))`, counts for the
 * variable, whose node is no parent of the function; any other node walks its parents.
 */
export function rollUp(rows: readonly SymbolRow[], constructors: ReadonlySet<string>): Map<number, number> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const fileOf = new Map(rows.filter((r) => r.kind === NODE_LABELS.file).map((r) => [r.path, r.id]));
  const held = (r: SymbolRow): boolean => {
    if (r.kind === NODE_LABELS.file) return false;
    if (r.unnamed || !NAMED.has(r.kind)) return true;
    const parent = r.parent === null ? undefined : byId.get(r.parent);
    if (parent === undefined) return false;
    if (r.kind === NODE_LABELS.method && parent.kind === NODE_LABELS.type && constructors.has(r.name)) return true;
    return FUNCTIONS.has(r.kind) && FUNCTIONS.has(parent.kind);
  };
  const out = new Map<number, number>();
  for (const r of rows) {
    let at = r;
    while (held(at)) {
      const named = at.named === null ? undefined : byId.get(at.named);
      const up = named ?? (at.parent === null ? undefined : byId.get(at.parent)) ?? byId.get(fileOf.get(at.path) ?? -1);
      if (up === undefined || up.id === at.id) break;
      at = up;
    }
    out.set(r.id, at.id);
  }
  return out;
}

/**
 * The named symbol around a line of a file: the innermost node whose lines hold it, rolled up, else
 * the file; undefined when the file has no node. Global variables one statement binds together,
 * `const { a, b } = make()`, are passed over, as such a statement's calls belong to the file
 * (CODE_GRAPH.md, "Who owns a call").
 */
export type Locator = (file: string, line: number) => number | undefined;

export function locator(rows: readonly SymbolRow[], rolled: ReadonlyMap<number, number>): Locator {
  const byFile = new Map<string, SymbolRow[]>();
  const fileNode = new Map<string, number>();
  for (const r of rows) {
    if (r.kind === NODE_LABELS.file) fileNode.set(r.path, r.id);
    else byFile.set(r.path, [...(byFile.get(r.path) ?? []), r]);
  }
  for (const [file, list] of byFile) {
    const globals = list.filter((r) => r.kind === NODE_LABELS.globalVariable);
    const together = (r: SymbolRow) => r.kind === NODE_LABELS.globalVariable && globals.some((g) => g.id !== r.id && g.start === r.start && g.end === r.end);
    byFile.set(file, list.filter((r) => !together(r)));
  }
  return (file, line) => {
    let inner: SymbolRow | undefined;
    for (const r of byFile.get(file) ?? []) {
      if (r.start > line || r.end < line) continue;
      if (inner === undefined || r.end - r.start < inner.end - inner.start || (r.end - r.start === inner.end - inner.start && r.start > inner.start)) inner = r;
    }
    const id = inner?.id ?? fileNode.get(file);
    return id === undefined ? undefined : (rolled.get(id) ?? id);
  };
}

/** A word character, as `grep -w` reads one. */
const WORD = "A-Za-z0-9_";
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The 1-based lines of a text that `grep -w` matches for a name, case-sensitive: the name with no word character on either side. */
export function wordLines(text: string, name: string): number[] {
  if (name === "") return [];
  const re = new RegExp(`(?<![${WORD}])${escaped(name)}(?![${WORD}])`);
  const out: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (re.test(line)) out.push(i + 1);
  });
  return out;
}

/**
 * The 1-based lines of a text where a name is written as a call: the name as a whole word, as
 * `wordLines` reads one, then optional spaces or tabs and `(` on the same line. Nothing cleverer, so
 * `f<T>(x)`, a tagged template and a `(` on the next line are missed, and a declaration
 * `function f(` or a call in a comment is matched.
 */
export function callLines(text: string, name: string): number[] {
  if (name === "") return [];
  const re = new RegExp(`(?<![${WORD}])${escaped(name)}[ \\t]*\\(`);
  const out: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (re.test(line)) out.push(i + 1);
  });
  return out;
}

/** The named symbol around each line `lines` finds for a name, in every file given, the line where X is declared left out. */
function lineAnswers(lines: (text: string, name: string) => number[], name: string, texts: ReadonlyMap<string, string>, at: Locator, declaration: { file: string; line: number }): Set<number> {
  const out = new Set<number>();
  for (const [file, text] of texts) {
    for (const line of lines(text, name)) {
      if (file === declaration.file && line === declaration.line) continue;
      const id = at(file, line);
      if (id !== undefined) out.add(id);
    }
  }
  return out;
}

/**
 * The whole-word text search's answer: the named symbol around each line that matches X's simple
 * name as a whole word, the line where X is declared left out. No ranking, no reading of the hit.
 */
export function textAnswers(name: string, texts: ReadonlyMap<string, string>, at: Locator, declaration: { file: string; line: number }): Set<number> {
  return lineAnswers(wordLines, name, texts, at, declaration);
}

/**
 * The call-shaped text search's answer: the named symbol around each line where X's simple name is
 * written as a call (`callLines`), the line where X is declared left out. No ranking, no reading of
 * the hit.
 */
export function callAnswers(name: string, texts: ReadonlyMap<string, string>, at: Locator, declaration: { file: string; line: number }): Set<number> {
  return lineAnswers(callLines, name, texts, at, declaration);
}

/** A call of the answer key: where it is written, and the nodes it reaches. */
export type KeyCall = { file: string; line: number; callees: readonly number[] };

/** The answer key: for each named symbol called, the named symbols around its calls. */
export function keyUses(calls: readonly KeyCall[], at: Locator, rolled: ReadonlyMap<number, number>): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const c of calls) {
    const caller = at(c.file, c.line);
    if (caller === undefined) continue;
    for (const id of c.callees) {
      const callee = rolled.get(id) ?? id;
      out.set(callee, (out.get(callee) ?? new Set()).add(caller));
    }
  }
  return out;
}

/** The graph arm's answer: for each named symbol, the named symbols its edges come from. */
export function graphUses(links: readonly { src: number; dst: number }[], rolled: ReadonlyMap<number, number>): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const l of links) {
    const [src, dst] = [rolled.get(l.src) ?? l.src, rolled.get(l.dst) ?? l.dst];
    out.set(dst, (out.get(dst) ?? new Set()).add(src));
  }
  return out;
}

/** How many named symbols, files aside, bear each simple name. */
export function nameSharing(rows: readonly SymbolRow[], rolled: ReadonlyMap<number, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.kind === NODE_LABELS.file || rolled.get(r.id) !== r.id) continue;
    out.set(r.name, (out.get(r.name) ?? 0) + 1);
  }
  return out;
}

/**
 * The node a declaration is, among one file's nodes: the one with the same lines, the one bearing
 * one of the names the call may be recorded by first, as a type and its method may share one line;
 * else one of those names that starts on its first line.
 */
export function nodeOfSpan(fileRows: readonly SymbolRow[], span: { start: number; end: number }, names: readonly string[]): number | undefined {
  const here = fileRows.filter((r) => r.kind !== NODE_LABELS.file);
  const same = here.filter((r) => r.start === span.start && r.end === span.end);
  const named = same.find((r) => names.includes(r.name)) ?? same[0];
  if (named !== undefined) return named.id;
  return here.filter((r) => r.start === span.start && names.includes(r.name)).sort((a, b) => a.end - b.end)[0]?.id;
}

/** The arms that answer a question, in the order they are shown. */
export const ARMS = ["text-word", "text-call", "graph"] as const;
export type Arm = (typeof ARMS)[number];
/** What each arm is, for a reader. */
export const ARM_LABELS: Record<Arm, string> = { "text-word": "text search, whole word", "text-call": "text search, call-shaped", graph: "code graph" };

/** One "what uses X" question: X, how many named symbols share its simple name, the key, and each arm's answer. */
export type UsesQuestion<K = number> = { symbol: K; sharing: number; key: ReadonlySet<K>; answers: Record<Arm, ReadonlySet<K>> };

/**
 * The questions of a repo: one per callable named symbol the key says another named symbol calls.
 * Each arm answers with named symbols: the text searches by line, the graph by its edges.
 */
export function usesQuestions(input: {
  rows: readonly SymbolRow[];
  rolled: ReadonlyMap<number, number>;
  key: ReadonlyMap<number, ReadonlySet<number>>;
  graph: ReadonlyMap<number, ReadonlySet<number>>;
  texts: ReadonlyMap<string, string>;
  at: Locator;
}): (UsesQuestion & { name: string })[] {
  const byId = new Map(input.rows.map((r) => [r.id, r]));
  const sharing = nameSharing(input.rows, input.rolled);
  const out: (UsesQuestion & { name: string })[] = [];
  for (const [symbol, callers] of input.key) {
    const x = byId.get(symbol);
    if (x === undefined || !CALLABLE.has(x.kind) || ![...callers].some((c) => c !== symbol)) continue;
    const declaration = { file: x.path, line: x.start };
    out.push({
      symbol,
      name: x.name,
      sharing: sharing.get(x.name) ?? 1,
      key: callers,
      answers: {
        "text-word": textAnswers(x.name, input.texts, input.at, declaration),
        "text-call": callAnswers(x.name, input.texts, input.at, declaration),
        graph: input.graph.get(symbol) ?? new Set(),
      },
    });
  }
  return out;
}

/** The splits by how many named symbols share X's simple name. */
export const SPLITS = [
  { label: "1", min: 1, max: 1 },
  { label: "2 to 4", min: 2, max: 4 },
  { label: "5 or more", min: 5, max: Number.POSITIVE_INFINITY },
] as const;
export type SplitLabel = (typeof SPLITS)[number]["label"];

/** One arm's scores over a set of questions. */
export type ArmScores = { precision: Ratio; recall: Ratio };
/** The scores over a set of questions: how many, and each arm's. */
export type UsesGroup = { questions: number; arms: Record<Arm, ArmScores> };
export type UsesScores = { pooled: UsesGroup; bySharing: Record<SplitLabel, UsesGroup> };

/**
 * Precision and recall of each arm, pooled over the questions and split by how many named symbols
 * share X's simple name. Precision: the answers in the key, of all answers; recall: the key's
 * entries answered, of all of them. X with itself is left out of the key and of every answer; a
 * question whose key is then empty is no question.
 */
export function scoreUses<K>(questions: readonly UsesQuestion<K>[]): UsesScores {
  const empty = (): UsesGroup => ({ questions: 0, arms: Object.fromEntries(ARMS.map((a) => [a, { precision: { n: 0, of: 0 }, recall: { n: 0, of: 0 } }])) as Record<Arm, ArmScores> });
  const pooled = empty();
  const bySharing = Object.fromEntries(SPLITS.map((s) => [s.label, empty()])) as Record<SplitLabel, UsesGroup>;
  for (const q of questions) {
    const key = new Set([...q.key].filter((k) => k !== q.symbol));
    if (key.size === 0) continue;
    const split = SPLITS.find((s) => q.sharing >= s.min && q.sharing <= s.max);
    const groups = split === undefined ? [pooled] : [pooled, bySharing[split.label]];
    for (const g of groups) g.questions++;
    for (const arm of ARMS) {
      const answers = [...q.answers[arm]].filter((a) => a !== q.symbol);
      const right = answers.filter((a) => key.has(a)).length;
      for (const g of groups) {
        const s = g.arms[arm];
        s.precision = { n: s.precision.n + right, of: s.precision.of + answers.length };
        s.recall = { n: s.recall.n + right, of: s.recall.of + key.size };
      }
    }
  }
  return { pooled, bySharing };
}

/** One repo's scores as a table for a reader, with a line naming what each arm is. */
export function usesTable(title: string, scores: UsesScores): string {
  const rows: [string, UsesGroup][] = [["all", scores.pooled], ...SPLITS.map((s): [string, UsesGroup] => [`name shared by ${s.label}`, scores.bySharing[s.label]])];
  const head = ["questions", ...ARMS.flatMap((a) => [`${a} precision`, `${a} recall`])];
  const cells = rows.map(([label, g]) => [label, String(g.questions), ...ARMS.flatMap((a) => [format(g.arms[a].precision), format(g.arms[a].recall)])]);
  return [title, ARM_LEGEND, ...columns([["", ...head], ...cells])].join("\n");
}

/** What each arm is, on one line. */
const ARM_LEGEND = ARMS.map((a) => `${a}: ${ARM_LABELS[a]}`).join("; ");

/** Rows of cells as lines of aligned columns, two spaces apart. */
function columns(rows: readonly string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((c) => c[i]!.length)));
  return rows.map((c) => c.map((v, i) => v.padEnd(widths[i]!)).join("  ").trimEnd());
}

const LANGUAGES: ReadonlySet<SourceLanguage> = new Set(["typescript", "tsx", "javascript"]);

/** The graph's nodes as plain data. */
export function symbolRows(db: Database): SymbolRow[] {
  const rows = db.query("SELECT id, path, kind, name, parent_id AS parent, named_id AS named, unnamed, start_line AS start, end_line AS end FROM symbols WHERE layer = ?").all(BASE_LAYER) as {
    id: number;
    path: string;
    kind: string;
    name: string;
    parent: number | null;
    named: number | null;
    unnamed: number;
    start: number | null;
    end: number | null;
  }[];
  return rows.map((r) => ({ ...r, unnamed: r.unnamed === 1, start: r.start ?? 0, end: r.end ?? r.start ?? 0 }));
}

/** A `calls` or `instantiates` edge of the graph that reaches a node, with the file it is in and its call state. */
export type EdgeRow = { src: number; dst: number; path: string; callState: string | null };

/**
 * The edges that are calls, from the given files: a call state is set, whatever its value. The graph
 * also keeps a use that is no call as such an edge, with no call state (a function passed as a value,
 * a parent class, a JSX element: CODE_GRAPH.md, "Not a call"); the key holds calls alone, so those
 * are left out.
 */
export function callLinks(edges: readonly EdgeRow[], files: ReadonlySet<string>): { src: number; dst: number }[] {
  return edges.filter((e) => e.callState !== null && files.has(e.path)).map((e) => ({ src: e.src, dst: e.dst }));
}

/**
 * The graph's calls and constructions that reach a node, from the given files: only edges that are
 * calls are read, whatever their resolution, and uses that are no calls are left out (`callLinks`).
 */
function graphLinks(db: Database, files: ReadonlySet<string>): { src: number; dst: number }[] {
  const edges = db
    .query(
      `SELECT e.src_id AS src, e.dst_id AS dst, s.path AS path, e.call_state AS callState FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.kind IN ('calls', 'instantiates') AND e.dst_id IS NOT NULL`,
    )
    .all(BASE_LAYER) as EdgeRow[];
  return callLinks(edges, files);
}

export type UsesMeasure = { scores: UsesScores; questions: (UsesQuestion & { name: string })[]; rows: SymbolRow[]; keyCalls: number; unmapped: number };

/**
 * Measures one TypeScript or JavaScript repo at `sha`: the graph as code-graph builds it by default, by
 * type-based resolution, against the compiler's calls and constructions of a node, rolled up.
 */
export async function measureUses(repoDir: string, sha: string): Promise<UsesMeasure> {
  return withGraph(repoDir, sha, { strategy: "type-based" }, (db) => {
    const note = layerNoteParts(layerRow(db, BASE_LAYER)?.strategy_note ?? null)
      .find((part) => part.endsWith(NAME_BASED_FALLBACK) && part.split(":")[0]!.split(", ").some((lang) => LANGUAGES.has(lang as SourceLanguage)));
    if (note !== undefined) throw new Error(`type-based resolution was not built: ${note}`);
    const rows = symbolRows(db);
    const rolled = rollUp(rows, TS_CONSTRUCTORS);
    const at = locator(rows, rolled);
    const texts = languageTexts(repoDir, sha, LANGUAGES);
    const read = new Set([...parsedFiles(db)].filter((f) => texts.has(f) && coveredLanguage(f) !== null));

    const rowsOf = new Map<string, SymbolRow[]>();
    for (const r of rows) rowsOf.set(r.path, [...(rowsOf.get(r.path) ?? []), r]);
    const program = compilerProgram(repoDir, sha, commitTexts(repoDir, sha));
    const calls: KeyCall[] = [];
    let unmapped = 0;
    for (const file of read) {
      const checker = program.checkerOf(file);
      for (const call of program.calls(file)) {
        if (call.answer.kind !== "declared" || !declaresANode(call, checker)) continue;
        const callees = new Set<number>();
        for (const d of call.answer.decls) for (const span of d.spans) {
          const id = nodeOfSpan(rowsOf.get(d.file) ?? [], span, call.names);
          if (id !== undefined) callees.add(id);
        }
        if (callees.size === 0) unmapped++;
        else calls.push({ file, line: call.line, callees: [...callees] });
      }
    }
    const key = keyUses(calls, at, rolled);
    const graph = graphUses(graphLinks(db, read), rolled);
    const inScope = rows.filter((r) => texts.has(r.path));
    const questions = usesQuestions({ rows: inScope, rolled, key, graph, texts, at });
    return { scores: scoreUses(questions), questions, rows, keyCalls: calls.length + unmapped, unmapped };
  });
}

/** The languages "what uses X" measures. */
const MEASURED: ReadonlySet<string> = new Set(["typescript", "python"]);

/** The repos to measure: the TypeScript or Python repo named, or every TypeScript one of the set; or why the name is no such repo. */
export function usesRepos(name: string | undefined): BenchRepo[] | { error: string } {
  if (name === undefined) return BENCH_REPOS.filter((r) => r.language === "typescript");
  const measured = BENCH_REPOS.filter((r) => MEASURED.has(r.language));
  const found = measured.find((r) => r.repo === name);
  return found === undefined ? { error: `no TypeScript or Python repo of the benchmark is named '${name}'; one of ${measured.map((r) => r.repo).join(", ")}` } : [found];
}

/**
 * Where each repo to measure is, at its pinned commit; a repo that is not there is named with why
 * and the command that fetches it, and is never fetched.
 */
export function usesTargets(repos: readonly BenchRepo[]): { present: { repo: string; language: Language; folder: string; sha: string }[]; missing: string[] } {
  const present: { repo: string; language: Language; folder: string; sha: string }[] = [];
  const missing: string[] = [];
  for (const r of repos) {
    const where = locate(r);
    if ("error" in where) {
      missing.push(`${r.repo}: ${where.error}`);
      continue;
    }
    const sha = resolveCommit(where.folder, where.ref);
    if (sha === null) missing.push(`${r.repo}: ${where.folder} has no commit ${where.ref}`);
    else present.push({ repo: r.repo, language: r.language, folder: where.folder, sha });
  }
  return { present, missing };
}

// Python (CODE_GRAPH.md, "H3 for Python judges precision too against the calls seen at runtime,
// only on call lines the tests ran"): the answer key of every arm is the calls the repo's own tests
// made (python_runtime.ts), never pyright, whose answers would be agreement with the graph's own
// source. Each arm answers with uses, a file and a line; a use is judged on its line alone.

/** A use of X: the file and line it is written at, and, for a call that spans lines, its first and last. */
export type Use = { file: string; line: number; lines?: readonly [first: number, last: number] };

/**
 * A call seen at runtime, mapped to the graph: where it is written, whether it was written as a
 * call, the nodes it reached (none when its callee maps to no node), when its caller maps to one,
 * the node that made it, and the nodes it may have reached, which the runtime cannot tell apart
 * (`throughDecorators`).
 */
export type SeenCall = Use & { explicit: boolean; callees: readonly number[]; caller?: number; unsure?: readonly number[] };

/**
 * Every call the runtime answer holds, explicit and implicit, mapped to the graph's nodes. The callee
 * is mapped on its own, the way runtime edge recall maps one (`runtimeCallee`), so a call whose
 * caller maps to no node, such as one from a comprehension's caller that has none, still reaches its
 * callee on its line. A call whose callee maps to no node keeps its line, with no node reached: its
 * line was still run.
 *
 * A construction counts for the class constructed on its line: the `__init__` or `__new__` it starts
 * is replaced by that class, so a subclass that inherits its parent's `__init__` is what the line
 * reached, and the parent is not. When the class constructed maps to no node, the method started is
 * kept if its own class is the one constructed, and dropped otherwise, as no node stands for the
 * class constructed.
 */
export function seenCalls(edges: readonly RuntimeEdge[], nodes: ReadonlyMap<string, readonly RuntimeNode[]>): SeenCall[] {
  const calleeOf = runtimeCallee(nodes);
  return edges.map((e) => {
    const caller = runtimeEndNode(e.caller, "caller", nodes);
    const callee = calleeOf(e);
    return {
      file: e.caller[0],
      line: e.line,
      ...(e.lines === undefined ? {} : { lines: e.lines }),
      explicit: e.kind === "explicit",
      callees: "unmapped" in callee ? [] : constructionCallees(e, callee),
      ...("unmapped" in caller ? {} : { caller: caller.id }),
    };
  });
}

/** The nodes a call reached, a construction's method replaced by the class constructed (`seenCalls`). */
function constructionCallees(e: RuntimeEdge, callee: { started: RuntimeNode; constructed?: RuntimeNode }): number[] {
  const { started, constructed } = callee;
  if (e.class === undefined || !PYTHON_CONSTRUCTORS.has(started.name)) return constructed === undefined ? [started.id] : [started.id, constructed.id];
  if (constructed !== undefined) return [constructed.id];
  const [file, qualname] = e.class;
  const ownClass = e.callee[2].slice(0, Math.max(0, e.callee[2].lastIndexOf(".")));
  return ownClass === qualname && (file === null || file === e.callee[0]) ? [started.id] : [];
}

/** A decorator written above a definition: the last name of its expression, `d` for `@pkg.d(...)`, and its first and last lines. */
export type Decorator = { name: string; first: number; last: number };

/**
 * The decorators written above the definition whose lines start at `start` (1-based) of a text, as
 * a decorated node's lines start at its first decorator: each line starting with `@` begins one,
 * which runs until the next one or the `def` or `class` line. A decorator that is no dotted name,
 * `@(lambda f: f)`, has no name and is left out.
 */
export function decoratorsAt(text: string, start: number): Decorator[] {
  const lines = text.split("\n");
  const out: Decorator[] = [];
  let current: Decorator | undefined;
  for (let n = start; n <= lines.length; n++) {
    const s = lines[n - 1]!.trim();
    if (/^(async\s+def|def|class)\b/.test(s)) break;
    if (s.startsWith("@")) {
      const name = /^@\s*([A-Za-z_][\w.]*)/.exec(s)?.[1];
      current = name === undefined ? undefined : { name: name.slice(name.lastIndexOf(".") + 1), first: n, last: n };
      if (current !== undefined) out.push(current);
    } else if (n === start) break;
    else if (current !== undefined) current.last = n;
  }
  return out;
}

/** The prefixes a Python string literal may carry, any case: `r"..."`, `rb'...'`, `f"""..."""`. */
const STRING_PREFIX = /^(r|u|b|f|br|rb|fr|rf)$/i;
const NAME_CHAR = /[\p{L}\p{N}_]/u;

/**
 * The 1-based lines of a Python text that are a bare decorator: a line that starts a statement
 * with `@` and a name or a dotted name, and nothing else, as `@cache` or `@obj.x`, a comment after
 * it allowed (CODE_GRAPH.md, "What a call site is": `@cache` is a call of `cache` on its line, as
 * `cache(f)` would be). Read from the tokens, so a line inside a string, such as a docstring's
 * `@app.x` example, or text in a comment, is never one. A decorator of any other shape, `@d(...)`,
 * `@items[0].x` or `@(lambda f: f)`, is none, nor is a line ended by a backslash. The nested quotes
 * Python 3.12 allows inside an f-string's braces are not read.
 */
export function bareDecoratorLines(text: string): Set<number> {
  const out = new Set<number>();
  let line = 1;
  let depth = 0;
  let quote: string | null = null;
  let continued = false;
  let lineStart = true;
  let prev: "atom" | "op" = "op";
  let deco: { line: number; plain: boolean; named: boolean } | undefined;
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        if (text[i + 1] === "\n") line++;
        i += 2;
      } else if (text.startsWith(quote, i)) {
        i += quote.length;
        quote = null;
        prev = "atom";
      } else {
        // A newline ends a one-quote string, written or not; a triple-quoted one runs on.
        if (ch === "\n") {
          if (quote.length === 1) quote = null;
          line++;
        }
        i++;
      }
      continue;
    }
    if (ch === "\n") {
      if (deco !== undefined && deco.line === line && depth === 0 && deco.plain && deco.named) out.add(line);
      deco = undefined;
      line++;
      lineStart = depth === 0 && !continued;
      continued = false;
      prev = "op";
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "\\" && text[i + 1] === "\n") {
      continued = true;
      if (deco !== undefined) deco.plain = false;
      line++;
      i += 2;
      continue;
    }
    const startsStatement = lineStart;
    lineStart = false;
    if (startsStatement && ch === "@") {
      deco = { line, plain: true, named: false };
      prev = "op";
      i++;
      continue;
    }
    if (NAME_CHAR.test(ch)) {
      let end = i;
      while (end < text.length && NAME_CHAR.test(text[end]!)) end++;
      const word = text.slice(i, end);
      if ((text[end] === '"' || text[end] === "'") && STRING_PREFIX.test(word)) {
        i = end;
        continue;
      }
      // A name after a name, `@a b`, is no dotted name.
      if (deco !== undefined) {
        if (prev === "atom") deco.plain = false;
        deco.named = true;
      }
      prev = "atom";
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (deco !== undefined) deco.plain = false;
      quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      continue;
    }
    // Only a dot keeps a decorator a dotted name: a bracket or any other operator ends that.
    if (deco !== undefined && ch !== ".") deco.plain = false;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      prev = "op";
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      prev = "atom";
    } else prev = "op";
    i++;
  }
  if (deco !== undefined && depth === 0 && deco.plain && deco.named) out.add(deco.line);
  return out;
}

/**
 * Calls of a decorated symbol, followed through its decorator's closure. `@d` above `def x` makes
 * the name `x` the closure `d` returns, so a call `x()` starts that closure, nested in `d`, which
 * calls the original `x`; the runtime records the call as reaching the closure, which rolls up to
 * `d`. A call that reached a function W nested in a function D (at any depth, so the closure of a
 * decorator factory `@d(...)` counts) reaches X instead, and not D, when:
 *
 * - X is written under a decorator of D's name, resolved to D by a call the tests ran on that
 *   decorator's lines reaching D (applying `@d`, or calling the factory `@d(...)`);
 * - the runtime records W calling X;
 * - X's name is written as called on the call's line, or a line of its span: `x(` or `obj.x (`,
 *   or the line is a bare decorator whose last name is X's, `@obj.x`, a call of `obj.x` there
 *   (`bareDecoratorLines`). The runtime keeps edges summed over the run, with no
 *   call stack, so a closure that forwarded to several decorated symbols cannot say which one this
 *   call reached; the name written is how `x()` reaches the closure.
 *
 * When several symbols the closure forwarded to pass those tests with one name, such as two
 * classes' methods of one name under the same decorator, the call may have reached any of them: each
 * is unsure, and the line is neither a use of it in the key nor judged for it (`lineJudge`); the
 * closure call still counts for no D. A closure call these tests do not follow keeps its roll-up to D.
 *
 * The key and the judge both read the calls this returns, so precision and recall agree. This is an
 * approximation: the closure is known to have called X at some time in the run, not from this call.
 */
export function throughDecorators(seen: readonly SeenCall[], rows: readonly SymbolRow[], rolled: ReadonlyMap<number, number>, texts: ReadonlyMap<string, string>): SeenCall[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const reachedAt = new Map<string, Set<number>>();
  const forwards = new Map<number, Set<number>>();
  for (const c of seen) {
    for (const l of linesOf(c)) {
      const at = `${c.file}:${l}`;
      reachedAt.set(at, new Set([...(reachedAt.get(at) ?? []), ...c.callees]));
    }
    if (c.caller !== undefined) forwards.set(c.caller, new Set([...(forwards.get(c.caller) ?? []), ...c.callees.map((id) => rolled.get(id) ?? id)]));
  }
  const decoratedBy = new Map<number, Set<number>>();
  /** The functions X's decorators resolve to: of each decorator's name, reached by a run call on its lines. */
  const resolved = (x: SymbolRow): Set<number> => {
    const known = decoratedBy.get(x.id);
    if (known !== undefined) return known;
    const out = new Set<number>();
    const text = texts.get(x.path);
    for (const d of text === undefined ? [] : decoratorsAt(text, x.start)) {
      for (let l = d.first; l <= d.last; l++) {
        for (const id of reachedAt.get(`${x.path}:${l}`) ?? []) {
          const r = byId.get(id);
          if (r !== undefined && FUNCTIONS.has(r.kind) && r.name === d.name) out.add(id);
        }
      }
    }
    decoratedBy.set(x.id, out);
    return out;
  };
  const wraps = new Map<number, SymbolRow[]>();
  for (const [w, xs] of forwards) {
    const enclosing = new Set<number>();
    for (let up = byId.get(w)?.parent; up != null; up = byId.get(up)?.parent) {
      const r = byId.get(up);
      if (r === undefined || !FUNCTIONS.has(r.kind)) break;
      enclosing.add(r.id);
    }
    if (enclosing.size === 0 || !FUNCTIONS.has(byId.get(w)?.kind ?? "")) continue;
    const found = [...xs].flatMap((id) => {
      const x = byId.get(id);
      return x !== undefined && [...resolved(x)].some((d) => enclosing.has(d)) ? [x] : [];
    });
    if (found.length > 0) wraps.set(w, found);
  }
  if (wraps.size === 0) return [...seen];
  const linesOfFile = new Map<string, { lines: string[]; bare: Set<number> }>();
  const says = (c: SeenCall, name: string): boolean => {
    let file = linesOfFile.get(c.file);
    if (file === undefined) {
      const text = texts.get(c.file) ?? "";
      file = { lines: text.split("\n"), bare: bareDecoratorLines(text) };
      linesOfFile.set(c.file, file);
    }
    const called = new RegExp(`(?<![${WORD}])${escaped(name)}[ \\t]*\\(`);
    const decorated = new RegExp(`(?<![${WORD}])${escaped(name)}[ \\t]*(#.*)?$`);
    return linesOf(c).some((l) => called.test(file.lines[l - 1] ?? "") || (file.bare.has(l) && decorated.test(file.lines[l - 1] ?? "")));
  };
  return seen.map((c) => {
    const named = new Map<string, Set<number>>();
    const followed = new Set<number>();
    for (const id of c.callees) {
      for (const x of wraps.get(id) ?? []) {
        if (c.callees.includes(x.id) || !says(c, x.name)) continue;
        named.set(x.name, (named.get(x.name) ?? new Set()).add(x.id));
        followed.add(id);
      }
    }
    if (followed.size === 0) return c;
    const groups = [...named.values()];
    const reached = groups.filter((g) => g.size === 1).flatMap((g) => [...g]);
    const unsure = groups.filter((g) => g.size > 1).flatMap((g) => [...g]);
    // The closure call counts for X alone, never for the decorator it rolls up to, even when X is unsure.
    return { ...c, callees: [...c.callees.filter((id) => !followed.has(id)), ...reached], ...(unsure.length === 0 ? {} : { unsure }) };
  });
}

/** The lines a use stands on: its line and, for a call that spans lines, every line of its span. */
function linesOf(u: Use): number[] {
  if (u.lines === undefined) return [u.line];
  const out = new Set([u.line]);
  for (let l = u.lines[0]; l <= u.lines[1]; l++) out.add(l);
  return [...out];
}

/** A use's verdict: a call the tests ran on its line reached X, none did, or no test ran a call on its line. */
export type Verdict = "right" | "wrong" | "unjudged";

/**
 * Judges a use of X on its line, against every call seen there, explicit or implicit: a call
 * Python makes with no call written, such as a property's getter, counts as a call on that line,
 * and so does applying a bare decorator `@d`, a call of `d` on its line. Right when any call reached
 * X, after the roll-up; unjudged when none did but one may have (a call's `unsure` nodes) or when
 * no test ran a call there; wrong when the tests ran calls there and none reached X.
 */
export function lineJudge(calls: readonly SeenCall[], rolled: ReadonlyMap<number, number>): (use: Use, x: number) => Verdict {
  const reached = new Map<string, Set<number>>();
  const unsure = new Set<string>();
  for (const c of calls) {
    for (const l of linesOf(c)) {
      const at = `${c.file}:${l}`;
      const here = reached.get(at) ?? new Set<number>();
      for (const id of c.callees) here.add(rolled.get(id) ?? id);
      reached.set(at, here);
      for (const id of c.unsure ?? []) unsure.add(`${at}:${rolled.get(id) ?? id}`);
    }
  }
  return (use, x) => {
    const at = `${use.file}:${use.line}`;
    const here = reached.get(at);
    if (here === undefined) return "unjudged";
    if (here.has(x)) return "right";
    return unsure.has(`${at}:${x}`) ? "unjudged" : "wrong";
  };
}

/** The lines of every file that `lines` finds for a name, as uses, the line where X is declared left out. */
function textUses(lines: (text: string, name: string) => number[], name: string, texts: ReadonlyMap<string, string>, declaration: Use): Use[] {
  const out: Use[] = [];
  for (const [file, text] of texts) for (const line of lines(text, name)) if (file !== declaration.file || line !== declaration.line) out.push({ file, line });
  return out;
}

/** A call of the graph as a use: the file and line it is written at, and the node it reaches. */
export type GraphUse = Use & { dst: number };

/**
 * One Python "what uses X" question: X, its file, how many named symbols share its name, the
 * runtime's uses of X, each arm's, and the graph's uses of X by may edge, which the arm of must and
 * may edges adds to the graph's own (`pythonArmAnswers`).
 */
export type PythonQuestion = { symbol: number; name: string; file: string; sharing: number; key: readonly Use[]; answers: Record<Arm, readonly Use[]>; may?: readonly Use[] };

/**
 * The Python arms: those of every language, the code graph by must edges alone, and the code graph
 * by must and may edges together (CODE_GRAPH.md, Benchmark detail, "Must edges and may edges are
 * scored apart"). TypeScript has no may edges, so its arms stay `ARMS`.
 */
export const PYTHON_ARMS = [...ARMS, "graph-may"] as const;
export type PythonArm = (typeof PYTHON_ARMS)[number];
/** What each Python arm is, for a reader. */
export const PYTHON_ARM_LABELS: Record<PythonArm, string> = { ...ARM_LABELS, "graph-may": "code graph, must and may edges" };

/** An arm's answer to a Python question: the arm of must and may edges answers the graph's uses and its may edge uses. */
export function pythonArmAnswers(q: PythonQuestion, arm: PythonArm): readonly Use[] {
  return arm === "graph-may" ? [...q.answers.graph, ...(q.may ?? [])] : q.answers[arm];
}

/** How many questions of each split the sample takes, and the seed it is drawn with. */
export const PYTHON_SAMPLE = { perSplit: 50, seed: 3 } as const;

/**
 * The questions of a Python repo, sampled. The candidates are the callable named symbols (a
 * function, a method or a class) that an explicit call seen at runtime reaches from another named
 * symbol; the runtime's uses of X are those calls. They are ordered by file, first line and name,
 * split by how many named symbols share X's simple name (`SPLITS`), and `sample.perSplit` of each
 * split are drawn with `sample.seed`, so names many symbols share are always asked. Applying a bare
 * decorator is such a call, on the decorator's line.
 */
export function pythonQuestions(input: {
  rows: readonly SymbolRow[];
  rolled: ReadonlyMap<number, number>;
  at: Locator;
  seen: readonly SeenCall[];
  graph: readonly GraphUse[];
  /** The graph's uses by may edge, which only the arm of must and may edges answers. */
  may?: readonly GraphUse[];
  texts: ReadonlyMap<string, string>;
  sample?: { perSplit: number; seed: number };
}): { questions: PythonQuestion[]; candidates: number } {
  const sample = input.sample ?? PYTHON_SAMPLE;
  const byId = new Map(input.rows.map((r) => [r.id, r]));
  const sharing = nameSharing(
    input.rows.filter((r) => input.texts.has(r.path)),
    input.rolled,
  );
  const key = new Map<number, Use[]>();
  for (const c of input.seen) {
    if (!c.explicit) continue;
    const use: Use = { file: c.file, line: c.line, ...(c.lines === undefined ? {} : { lines: c.lines }) };
    for (const x of new Set(c.callees.map((id) => input.rolled.get(id) ?? id))) key.set(x, [...(key.get(x) ?? []), use]);
  }
  const candidates = [...key]
    .flatMap(([symbol, uses]) => {
      const x = byId.get(symbol);
      if (x === undefined || !CALLABLE.has(x.kind) || !input.texts.has(x.path) || input.rolled.get(symbol) !== symbol) return [];
      if (!uses.some((u) => ![undefined, symbol].includes(input.at(u.file, u.line)))) return [];
      return [{ x, uses }];
    })
    .sort((a, b) => (a.x.path < b.x.path ? -1 : a.x.path > b.x.path ? 1 : a.x.start - b.x.start || (a.x.name < b.x.name ? -1 : a.x.name > b.x.name ? 1 : 0)));
  const drawn = SPLITS.flatMap((split) => {
    const inSplit = candidates.filter((c) => {
      const n = sharing.get(c.x.name) ?? 1;
      return n >= split.min && n <= split.max;
    });
    return seededSample(inSplit, sample.perSplit, sample.seed);
  });
  const usesOf = (graph: readonly GraphUse[]): Map<number, Use[]> => {
    const out = new Map<number, Use[]>();
    for (const g of graph) {
      const dst = input.rolled.get(g.dst) ?? g.dst;
      out.set(dst, [...(out.get(dst) ?? []), { file: g.file, line: g.line }]);
    }
    return out;
  };
  const graphOf = usesOf(input.graph);
  const mayOf = usesOf(input.may ?? []);
  const questions = drawn.map(({ x, uses }): PythonQuestion => {
    const declaration = { file: x.path, line: x.start };
    return {
      symbol: x.id,
      name: x.name,
      file: x.path,
      sharing: sharing.get(x.name) ?? 1,
      key: uses,
      answers: { "text-word": textUses(wordLines, x.name, input.texts, declaration), "text-call": textUses(callLines, x.name, input.texts, declaration), graph: graphOf.get(x.id) ?? [] },
      may: mayOf.get(x.id) ?? [],
    };
  });
  return { questions, candidates: candidates.length };
}

/** One arm's scores where precision is judged on run lines: precision, recall and the answers left unjudged. */
export type JudgedScores = ArmScores & { unjudged: number };
export type JudgedGroup = { questions: number; arms: Record<PythonArm, JudgedScores> };
/**
 * A Python repo's scores: at the named-symbol level, pooled and split by how many symbols share X's
 * name; at the file level, pooled; and the runtime uses the graph misses at the named-symbol level,
 * those it reported as unresolved at that caller, and those neither returned nor reported.
 */
export type PythonScores = { symbols: { pooled: JudgedGroup; bySharing: Record<SplitLabel, JudgedGroup> }; files: JudgedGroup; missed: { n: number; reported: number; silent: number } };

/**
 * Scores the Python questions. At each level a use counts for a unit, the named symbol around its
 * line (`at`) or its file, and X's own unit is left out of the key and of every answer. An answer
 * is right when any of its uses is right (`judge`), wrong when none is right and one is wrong, and
 * unjudged, out of precision and counted apart, when none is right or wrong and one stands on a
 * line no test ran a call on.
 * Recall: the key's units an arm answers, of all of them. A question whose key at the named-symbol
 * level is empty is no question. A runtime use the graph misses is reported when one of its lines
 * is an unresolved call site of the graph (`unresolved`) inside that same caller.
 */
export function scorePython(questions: readonly PythonQuestion[], at: Locator, judge: (use: Use, x: number) => Verdict, unresolved: (file: string, line: number) => boolean): PythonScores {
  const empty = (): JudgedGroup => ({ questions: 0, arms: Object.fromEntries(PYTHON_ARMS.map((a) => [a, { precision: { n: 0, of: 0 }, recall: { n: 0, of: 0 }, unjudged: 0 }])) as Record<PythonArm, JudgedScores> });
  const scores: PythonScores = { symbols: { pooled: empty(), bySharing: Object.fromEntries(SPLITS.map((s) => [s.label, empty()])) as Record<SplitLabel, JudgedGroup> }, files: empty(), missed: { n: 0, reported: 0, silent: 0 } };
  const symbolOf = (u: Use): string | undefined => at(u.file, u.line)?.toString();
  const fileOf = (u: Use): string => u.file;
  /** The uses of a list grouped by unit, X's own unit and a use in no unit left out. */
  const byUnit = (uses: readonly Use[], unit: (u: Use) => string | undefined, own: string): Map<string, Use[]> => {
    const out = new Map<string, Use[]>();
    for (const u of uses) {
      const k = unit(u);
      if (k !== undefined && k !== own) out.set(k, [...(out.get(k) ?? []), u]);
    }
    return out;
  };
  const add = (groups: readonly JudgedGroup[], q: PythonQuestion, unit: (u: Use) => string | undefined, own: string): Map<string, Use[]> => {
    const key = byUnit(q.key, unit, own);
    for (const g of groups) g.questions++;
    for (const arm of PYTHON_ARMS) {
      const answers = byUnit(pythonArmAnswers(q, arm), unit, own);
      let right = 0;
      let wrong = 0;
      for (const uses of answers.values()) {
        const verdicts = uses.map((u) => judge(u, q.symbol));
        if (verdicts.includes("right")) right++;
        else if (verdicts.includes("wrong")) wrong++;
      }
      const found = [...key.keys()].filter((k) => answers.has(k)).length;
      for (const g of groups) {
        const s = g.arms[arm];
        s.precision = { n: s.precision.n + right, of: s.precision.of + right + wrong };
        s.recall = { n: s.recall.n + found, of: s.recall.of + key.size };
        s.unjudged += answers.size - right - wrong;
      }
    }
    return key;
  };
  for (const q of questions) {
    const own = String(q.symbol);
    if (byUnit(q.key, symbolOf, own).size === 0) continue;
    const split = SPLITS.find((s) => q.sharing >= s.min && q.sharing <= s.max);
    const key = add(split === undefined ? [scores.symbols.pooled] : [scores.symbols.pooled, scores.symbols.bySharing[split.label]], q, symbolOf, own);
    add([scores.files], q, fileOf, q.file);
    const answered = new Set([...byUnit(q.answers.graph, symbolOf, own).keys()]);
    for (const [caller, uses] of key) {
      if (answered.has(caller)) continue;
      scores.missed.n++;
      if (uses.some((u) => linesOf(u).some((l) => unresolved(u.file, l) && symbolOf({ file: u.file, line: l }) === caller))) scores.missed.reported++;
      else scores.missed.silent++;
    }
  }
  return scores;
}

/** What each Python arm is, on one line. */
const PYTHON_ARM_LEGEND = PYTHON_ARMS.map((a) => `${a}: ${PYTHON_ARM_LABELS[a]}`).join("; ");

/** A Python repo's scores as a table for a reader, with a line naming what each arm is and one for the graph's misses. */
export function pythonTable(title: string, scores: PythonScores): string {
  const rows: [string, JudgedGroup][] = [
    ["named symbols, all", scores.symbols.pooled],
    ...SPLITS.map((s): [string, JudgedGroup] => [`named symbols, name shared by ${s.label}`, scores.symbols.bySharing[s.label]]),
    ["files, all", scores.files],
  ];
  const head = ["questions", ...PYTHON_ARMS.flatMap((a) => [`${a} precision`, `${a} recall`, `${a} unjudged`])];
  const cells = rows.map(([label, g]) => [label, String(g.questions), ...PYTHON_ARMS.flatMap((a) => [format(g.arms[a].precision), format(g.arms[a].recall), String(g.arms[a].unjudged)])]);
  const m = scores.missed;
  const misses = `graph, named symbols: ${m.n} runtime uses missed, reported as unresolved ${format({ n: m.reported, of: m.n })}, neither returned nor reported ${m.silent}`;
  return [title, PYTHON_ARM_LEGEND, "unjudged: answers on lines where no test ran a call, left out of precision", ...columns([["", ...head], ...cells]), misses].join("\n");
}

/** The graph's calls as uses: every edge that is a call (`callLinks`), from the given files, at its line. */
function graphCallUses(db: Database, files: ReadonlySet<string>): GraphUse[] {
  const rows = db
    .query(
      `SELECT s.path AS path, e.line AS line, e.dst_id AS dst, e.call_state AS callState FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.kind IN ('calls', 'instantiates') AND e.dst_id IS NOT NULL AND e.line IS NOT NULL`,
    )
    .all(BASE_LAYER) as { path: string; line: number; dst: number; callState: string | null }[];
  return rows.filter((r) => r.callState !== null && files.has(r.path)).map((r) => ({ file: r.path, line: r.line, dst: r.dst }));
}

/** The graph's may edges as uses (CODE_GRAPH.md, "Edges on proof"), from the given files, at their line. */
function graphMayUses(db: Database, files: ReadonlySet<string>): GraphUse[] {
  const rows = db
    .query("SELECT s.path AS path, m.line AS line, m.dst_id AS dst FROM may_edges m JOIN symbols s ON s.id = m.src_id WHERE m.layer = ? AND m.line IS NOT NULL")
    .all(BASE_LAYER) as { path: string; line: number; dst: number }[];
  return rows.filter((r) => files.has(r.path)).map((r) => ({ file: r.path, line: r.line, dst: r.dst }));
}

/** The graph's unresolved call sites, `file:line`. */
function unresolvedSites(db: Database): Set<string> {
  const rows = db
    .query("SELECT s.path AS path, e.line AS line FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.call_state = 'unresolved' AND e.line IS NOT NULL")
    .all(BASE_LAYER) as { path: string; line: number }[];
  return new Set(rows.map((r) => `${r.path}:${r.line}`));
}

const PYTHON: ReadonlySet<SourceLanguage> = new Set(["python"]);
const RESOLUTIONS: Record<Strategy, { build: BuildOptions; label: string }> = {
  nameBased: { build: { strategy: "name-based" }, label: "name-based resolution" },
  typeBased: { build: { strategy: "type-based" }, label: "type-based resolution" },
};

export type PythonMeasure = { scores: PythonScores; questions: PythonQuestion[]; candidates: number; seen: number; unmapped: number };

/** Measures one Python repo at `sha`, its graph built by one resolution, against the runtime calls of its tests. */
export async function measurePythonUses(repoDir: string, sha: string, strategy: Strategy, runtime: RuntimeFile, sample: { perSplit: number; seed: number } = PYTHON_SAMPLE): Promise<PythonMeasure> {
  return withGraph(repoDir, sha, RESOLUTIONS[strategy].build, (db) => {
    const note = layerNoteParts(layerRow(db, BASE_LAYER)?.strategy_note ?? null)
      .find((part) => part.endsWith(NAME_BASED_FALLBACK) && part.split(":")[0]!.split(", ").some((lang) => PYTHON.has(lang as SourceLanguage)));
    if (strategy === "typeBased" && note !== undefined) throw new Error(`type-based resolution was not built: ${note}`);
    const rows = symbolRows(db);
    const rolled = rollUp(rows, PYTHON_CONSTRUCTORS);
    const at = locator(rows, rolled);
    const texts = languageTexts(repoDir, sha, PYTHON);
    const read = new Set([...parsedFiles(db)].filter((f) => texts.has(f)));
    const seen = throughDecorators(seenCalls(runtime.edges, runtimeNodes(db)), rows, rolled, texts);
    const { questions, candidates } = pythonQuestions({ rows, rolled, at, seen, graph: graphCallUses(db, read), may: graphMayUses(db, read), texts, sample });
    const sites = unresolvedSites(db);
    const scores = scorePython(questions, at, lineJudge(seen, rolled), (file, line) => sites.has(`${file}:${line}`));
    return { scores, questions, candidates, seen: seen.length, unmapped: seen.filter((c) => c.callees.length === 0).length };
  });
}

/** Measures a Python repo by each resolution and prints a table per resolution; false when a resolution could not be measured. */
export async function printPythonUses(r: { repo: string; folder: string; sha: string }): Promise<boolean> {
  const runtime = readRuntime(r.repo, r.sha);
  if ("error" in runtime) {
    console.error(runtime.error);
    return false;
  }
  let ok = true;
  for (const strategy of STRATEGIES) {
    try {
      const m = await measurePythonUses(r.folder, r.sha, strategy, runtime);
      const title = `${r.repo} at ${r.sha.slice(0, 7)}, ${RESOLUTIONS[strategy].label}, against the calls of its tests under Python ${runtime.python}: ${m.seen} calls seen, ${m.unmapped} of them to no node; ${m.questions.length} questions sampled of ${m.candidates} (${PYTHON_SAMPLE.perSplit} per split, seed ${PYTHON_SAMPLE.seed})`;
      console.log(pythonTable(title, m.scores));
    } catch (e) {
      console.error(`${r.repo}, ${RESOLUTIONS[strategy].label}: ${e instanceof Error ? e.message : String(e)}`);
      ok = false;
    }
    console.log("");
  }
  return ok;
}

async function main(args: string[]): Promise<number> {
  const repos = usesRepos(args[0]);
  if ("error" in repos) {
    console.error(repos.error);
    return 2;
  }
  const { present, missing } = usesTargets(repos);
  for (const m of missing) console.error(m);
  if (present.length === 0) return 1;
  let failed = false;
  for (const r of present.filter((p) => p.language === "python")) if (!(await printPythonUses(r))) failed = true;
  const typescript = present.filter((p) => p.language === "typescript");
  if (typescript.length === 0) return failed || missing.length > 0 ? 1 : 0;
  // The compiler type-based resolution loads: reported when missing, never installed here.
  const tool = findCopy(typescriptCompiler.copy, machinePlaces());
  if ("missing" in tool) {
    console.error(tool.missing);
    return 1;
  }
  for (const r of typescript) {
    const m = await measureUses(r.folder, r.sha);
    console.log(usesTable(`${r.repo} at ${r.sha.slice(0, 7)}, against the ${GROUND_TRUTH}: ${m.keyCalls} calls in the key, ${m.unmapped} of them to no node`, m.scores));
    console.log("");
  }
  // A repo named and missing fails the run; with none named, the repos present are measured.
  return failed || (missing.length > 0 && args[0] !== undefined) ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
