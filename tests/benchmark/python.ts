// The benchmark's measure of a Python repo (trustmybot/tmb#244): each strategy's graph against Python's
// own parser for the functions and the calls, and against a type checker, pyright, for the edges
// (trustmybot/tmb#399): its answer where it gives one; a call it gives no answer for is counted and
// not judged. Type-based resolution is pyright too, code-graph's pinned copy (trustmybot/tmb#347), built as the
// program builds it; the ground truth asks pyright itself (python_checker.ts), not type-based resolution's graph.
// pyright cannot judge the edges it makes, so type-based resolution's edge precision is judged by a second tool,
// Jedi (python_judge.ts, trustmybot/tmb#427), by the same rule: its answer where it gives one.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { BASE_LAYER, type BuildOptions, layerNoteParts, layerRow, NODE_LABELS, resolveCommit } from "../../src/index.ts";
import type { SourceLanguage } from "../../src/languages/contract.ts";
import { listTree } from "./git-tree.ts";
import { graphCallCounts, graphFileNodes, graphFunctionLines, graphTypeLines, languageTexts, NAME_BASED_FALLBACK, parsedFiles, withGraph } from "./graph.ts";
import { CHECKER_VERSION, checkerDeclarations, type Declaration, type LspPosition } from "./python_checker.ts";
import { JUDGE, judgeDeclarations, NOT_WRITTEN, type NotWritten } from "./python_judge.ts";
import type { RuntimeEdge, RuntimeEnd, RuntimeFile } from "./python_runtime.ts";
import { type Causes, classifiedCallSites, fileRecall, functionRecall, type GraphCall, type GraphLink, edgeRecall, resolvedCallSites, type GroundTruthCall, type RelationNode, type RuntimeCall, runtimeEdgeRecall, runtimeRelationRecall, sortCauses, format, typeRecall, type Strategy, type StrategyScores } from "./score.ts";
import type { Measured } from "./typescript.ts";
import { rollUp, seenCalls, symbolRows, throughDecorators } from "./uses.ts";

const LANGUAGES: ReadonlySet<SourceLanguage> = new Set(["python"]);

/** Type-based resolution's edge precision is judged by the second judge, not by pyright, which made them. */
export const JUDGED_BY = `judged by ${JUDGE}`;

/** How each resolution builds the graph, as the program builds it: type-based resolution uses code-graph's pinned copy of pyright. */
const BUILD: Record<Strategy, BuildOptions> = {
  nameBased: { strategy: "name-based" },
  typeBased: { strategy: "type-based" },
};

/**
 * The version of the Python ground truth, raised when the ground truth changes what it counts.
 * 3: edges are judged against pyright's answer (trustmybot/tmb#399).
 * 4: type-based resolution's edge precision is judged by Jedi, a tool that is not type-based resolution's (trustmybot/tmb#427).
 * 5: each file gives its classes' fields (trustmybot/tmb#312).
 * 6: each file gives its classes, every `class` statement, for file and type recall.
 * 7: the ground truth runs on Python 3.14, whose parser places a call inside an f-string where it is
 *    written (PEP 701, Python 3.12), so those calls are judged rather than counted as misplaced.
 */
export const GROUND_TRUTH_VERSION = 7;

const SCRIPT = path.join(import.meta.dir, "python_ground_truth.py");

/** The answer of python_ground_truth.py for each file. */
type FileAnswer = { functions: string[]; calls: Record<string, number>; fields: string[]; classes: [string, ClassPlace][]; sites: Site[]; declarations: Record<string, [string, DeclaredKind, number]> } | { error: string };
/** A call whose callee is a name: its offset, line and character where the name is written, the names it may be recorded by, and how the callee is written. */
type Site = [number, number, number, string[], Shape];
type Shape = "name" | "self" | "parent" | "attribute" | "chain";
type DeclaredKind = "class" | "function" | "data";
/** Where python_ground_truth.py finds a class: the scope it is written in. */
type ClassPlace = keyof typeof TYPE_CAUSES;

/**
 * Where a class is written, for the false negatives by cause of type recall: the innermost scope around its
 * `class` statement. Each is a place in Python's syntax; none names a repo or a symbol.
 */
export const TYPE_CAUSES = {
  file: "a class at file level",
  block: "a class in a block at file level (`if`, `try`, `with`, a loop)",
  class: "a class inside a class",
  function: "a class inside a function",
} as const;
export type TypeCause = (typeof TYPE_CAUSES)[ClassPlace];

/** A class Python's parser finds: its `start-end` lines and where it is written. */
export type GroundTruthType = { lines: string; cause: TypeCause };
export type PythonGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** Python's own parser's functions and calls for the given files, run with the Python on PATH in isolated mode. */
export function pythonGroundTruth(texts: ReadonlyMap<string, string>, python = "python3"): PythonGroundTruth {
  const run = spawnSync(python, ["-I", SCRIPT], { input: JSON.stringify({ files: Object.fromEntries(texts) }), encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) throw new Error(`${python} ${SCRIPT} failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout) as PythonGroundTruth;
}

/**
 * The ground truth's functions by file and its calls by function, `file:start-end`, or for the file,
 * `file:`; its types (every class) by file; and the files it cannot parse. The files it parses are
 * the keys of `functions` and of `types`.
 */
export function groundTruthCounts(ref: PythonGroundTruth): { functions: Map<string, string[]>; types: Map<string, GroundTruthType[]>; calls: Map<string, number>; errors: string[] } {
  const functions = new Map<string, string[]>();
  const types = new Map<string, GroundTruthType[]>();
  const calls = new Map<string, number>();
  const errors: string[] = [];
  for (const [file, answer] of Object.entries(ref.files)) {
    if ("error" in answer) {
      errors.push(`${file}: ${answer.error}`);
      continue;
    }
    functions.set(file, answer.functions);
    types.set(
      file,
      answer.classes.map(([lines, place]) => ({ lines, cause: TYPE_CAUSES[place] })),
    );
    for (const [owner, n] of Object.entries(answer.calls)) calls.set(`${file}:${owner}`, n);
  }
  return { functions, types, calls, errors };
}

/** The ground truth's types the graph misses, each with its file and cause, paired back from the missed lines one to one. */
export function missedTypes(groundTruth: ReadonlyMap<string, readonly GroundTruthType[]>, missed: ReadonlyMap<string, readonly string[]>): (GroundTruthType & { file: string })[] {
  const out: (GroundTruthType & { file: string })[] = [];
  for (const [file, lines] of missed) {
    const left = [...(groundTruth.get(file) ?? [])];
    for (const l of lines) {
      const at = left.findIndex((t) => t.lines === l);
      if (at >= 0) out.push({ file, ...left.splice(at, 1)[0]! });
    }
  }
  return out;
}

/** Missed types counted by cause, largest first. */
export function typeFalseNegativesByCause(missed: readonly GroundTruthType[]): Causes {
  const out: Causes = {};
  for (const t of missed) out[t.cause] = (out[t.cause] ?? 0) + 1;
  return sortCauses(out);
}

/**
 * The kind of code a call is, by how its callee is written and what pyright declares it as, for the
 * false negatives by cause. Each kind is a class of Python's syntax; none names a repo or a symbol.
 */
export const EDGE_CAUSES = {
  direct: "a function's name called directly",
  construct: "a construction by a class's name",
  data: "a global variable's name, called",
  self: "a method on the method's first parameter (`self`, `cls`)",
  parent: "a method on `super()`",
  attribute: "a method on a name",
  chain: "a method on an expression (a chain, a call's result, an index)",
} as const;

/** A declaration pyright gives that is a node of the graph: its file, its name, what it is, and the line of the node. */
type NodeDeclaration = { file: string; name: string; kind: DeclaredKind; line: number; sameVariable?: boolean };
/**
 * A tool's answer at one place: none, or the declarations it gives, those that are nodes apart.
 * `nameMismatch` counts the declarations in the repo that are nodes of another name than the one
 * called, which are no declaration for that name and so not among `nodes`; `inRepo` counts them too.
 * `places` gives the file and the line, from 1, of each declaration in the repo, a node or not.
 */
export type CheckerAnswer = { answered: false; notWritten?: boolean } | { answered: true; nodes: NodeDeclaration[]; nameMismatch: number; outside: number; inRepo: number; places?: DeclarationPlace[] };
/** Where a declaration a tool gives is written: its file and the line, from 1, its name starts on. */
export type DeclarationPlace = { file: string; line: number };

const placeKey = (file: string, pos: number) => `${file}:${pos}`;

type ParsedFile = Exclude<FileAnswer, { error: string }>;

/**
 * The name of the innermost class around a line of a file, by its `class` statements: each class's
 * name is declared at its `class` line, inside its own span, the one of largest start that holds it.
 */
function classAround(answer: ParsedFile, line: number): string | undefined {
  const spans = answer.classes.map(([lines]) => {
    const [start, end] = lines.split("-").map(Number) as [number, number];
    return { start, end };
  });
  let around: { name: string; start: number } | undefined;
  for (const [name, kind, at] of Object.values(answer.declarations)) {
    if (kind !== "class" || at >= line) continue;
    const own = spans.filter((s) => s.start <= at && s.end >= at).reduce<{ start: number; end: number } | undefined>((best, s) => (best === undefined || s.start > best.start ? s : best), undefined);
    if (own === undefined || own.end < line) continue;
    if (around === undefined || own.start > around.start) around = { name, start: own.start };
  }
  return around?.name;
}

/**
 * Whether a node a tool gives is a declaration for a name the call is written by: a node of that
 * name, or, for a construction, the `__init__` or `__new__` of the innermost class around it when
 * that class is of that name.
 */
function declaresName(answer: ParsedFile, node: NodeDeclaration, names: readonly string[]): boolean {
  if (names.includes(node.name)) return true;
  if (!CONSTRUCTORS.has(node.name)) return false;
  const owner = classAround(answer, node.line);
  return owner !== undefined && names.includes(owner);
}

/** The line from 0 and the character, in UTF-16 units, at an offset of a text, with Python's line breaks. */
function lspPosition(text: string, pos: number): { line: number; character: number } {
  let line = 0;
  let start = 0;
  for (let i = 0; i < pos; i++) {
    const c = text[i];
    if (c === "\r" && text[i + 1] === "\n") continue;
    if (c === "\n" || c === "\r") {
      line++;
      start = i + 1;
    }
  }
  return { line, character: pos - start };
}

/** A tool that names the declarations of the name written at each place asked: pyright, or the second judge. */
export type Declarations = (root: string, files: ReadonlyMap<string, string>, asked: readonly { file: string; at: LspPosition }[]) => Promise<(Declaration[] | null | NotWritten)[]>;

/**
 * A tool's answer, pyright's unless `tool` names another, at each place of the repo at `sha`:
 * every call site Python's parser finds, unless `sites` is false, and each place in `extra`, by
 * `file:pos`. The working tree must be at `sha`: the tool reads the project's config from it. A
 * declaration is in the repo when its file is a file of the commit; it is a node when Python's
 * parser declares a node at that place, of that name. A node is a declaration for the call only when
 * it declares a name the call is written by (a site's `names`, any of them) or is the `__init__` or
 * `__new__` of a class of that name; a node of another name is counted apart, as `nameMismatch`. A
 * place in `extra` is checked so only when it gives `names` or is a call site too; otherwise, as
 * the ground truth records no name for it, every node the tool gives there counts.
 */
export async function checkerAnswers(
  repoDir: string,
  sha: string,
  texts: ReadonlyMap<string, string>,
  ref: PythonGroundTruth,
  extra: readonly { file: string; pos: number; names?: readonly string[] }[],
  { tool = checkerDeclarations, sites = true }: { tool?: Declarations; sites?: boolean } = {},
): Promise<Map<string, CheckerAnswer>> {
  const root = path.resolve(repoDir);
  const head = resolveCommit(root, "HEAD");
  if (head !== sha) throw new Error(`the Python ground truth reads the project's config from the working tree, which is at ${head ?? "no commit"}, not ${sha}`);
  const tracked = new Set(listTree(root, sha).map((e) => e.path));
  const places = new Map<string, { file: string; pos: number; names?: readonly string[] }>();
  // A site is asked about where its name is written. Python's parser places a call inside an
  // f-string by an approximate column before Python 3.12; a site whose name is not written where it
  // is placed is not asked about, and is counted apart.
  for (const [file, answer] of sites ? Object.entries(ref.files) : []) {
    if ("error" in answer) continue;
    const text = texts.get(file);
    for (const [pos, , , names] of answer.sites) if (text?.startsWith(names[0]!, pos) === true) places.set(placeKey(file, pos), { file, pos, names });
  }
  for (const e of extra) {
    const key = placeKey(e.file, e.pos);
    const names = e.names ?? places.get(key)?.names;
    places.set(key, { file: e.file, pos: e.pos, ...(names === undefined ? {} : { names }) });
  }
  const asked = [...places.values()].filter((p) => texts.has(p.file));
  const found = await tool(
    root,
    texts,
    asked.map((p) => ({ file: p.file, at: lspPosition(texts.get(p.file)!, p.pos) })),
  );
  const nodeOf = (d: Declaration): NodeDeclaration | null => {
    const file = path.relative(root, d.file).split(path.sep).join("/");
    const answer = ref.files[file];
    if (answer === undefined || "error" in answer || d.start.line !== d.end.line) return null;
    const declared = answer.declarations[`${d.start.line}:${d.start.character}`];
    if (declared === undefined) return null;
    const [name, kind, line] = declared;
    // The range is the name's own: a module's range is empty, and never a name's.
    if (d.end.character - d.start.character !== name.length) return null;
    return { file, name, kind, line, ...(d.sameVariable === true ? { sameVariable: true } : {}) };
  };
  const out = new Map<string, CheckerAnswer>();
  asked.forEach((p, i) => {
    const decls = found[i];
    if (decls === null || decls === undefined || decls === NOT_WRITTEN) {
      out.set(placeKey(p.file, p.pos), decls === NOT_WRITTEN ? { answered: false, notWritten: true } : { answered: false });
      return;
    }
    const isOwn = (d: Declaration) => {
      if (!path.isAbsolute(d.file)) return false;
      const rel = path.relative(root, d.file);
      return !rel.startsWith("..") && !path.isAbsolute(rel) && tracked.has(rel.split(path.sep).join("/"));
    };
    const own = decls.filter(isOwn);
    const nodes: NodeDeclaration[] = [];
    let nameMismatch = 0;
    for (const n of own.map(nodeOf)) {
      if (n === null) continue;
      const answer = ref.files[n.file] as ParsedFile;
      if (p.names === undefined || declaresName(answer, n, p.names)) nodes.push(n);
      else nameMismatch++;
    }
    const places = own.map((d) => ({ file: path.relative(root, d.file).split(path.sep).join("/"), line: d.start.line + 1 }));
    out.set(placeKey(p.file, p.pos), { answered: true, nodes, nameMismatch, outside: decls.length - own.length, inRepo: own.length, places });
  });
  return out;
}

function causeOf(shape: Shape, nodes: readonly NodeDeclaration[]): string {
  if (shape !== "name") return EDGE_CAUSES[shape];
  if (nodes.some((n) => n.kind === "class")) return EDGE_CAUSES.construct;
  if (nodes.every((n) => n.kind === "data")) return EDGE_CAUSES.data;
  return EDGE_CAUSES.direct;
}

/**
 * The ground truth's edges: every call site in the files `read` that pyright declares as a node of the
 * graph, with each such declaration; and the sites counted, those pyright gives no answer for, those
 * it places only outside the repo, and those it declares in the repo as no node. `nameMismatch`
 * counts apart the sites, none of them an edge, where the only nodes it gives are of another name
 * than the one called.
 */
export function groundTruthEdges(
  ref: PythonGroundTruth,
  answers: ReadonlyMap<string, CheckerAnswer>,
  read: ReadonlySet<string>,
): { calls: GroundTruthCall[]; counts: { sites: number; misplaced: number; noAnswer: number; outside: number; noNode: number }; nameMismatch: number } {
  const calls: GroundTruthCall[] = [];
  const counts = { sites: 0, misplaced: 0, noAnswer: 0, outside: 0, noNode: 0 };
  let nameMismatch = 0;
  for (const [file, answer] of Object.entries(ref.files)) {
    if ("error" in answer || !read.has(file)) continue;
    for (const [pos, line, , names, shape] of answer.sites) {
      counts.sites++;
      const a = answers.get(placeKey(file, pos));
      if (a === undefined) {
        counts.misplaced++;
        continue;
      }
      if (!a.answered) {
        counts.noAnswer++;
        continue;
      }
      if (a.nodes.length === 0) {
        if (a.nameMismatch > 0) nameMismatch++;
        else if (a.inRepo === 0) counts.outside++;
        else counts.noNode++;
        continue;
      }
      const byFile = new Map<string, number[]>();
      for (const n of a.nodes) byFile.set(n.file, [...(byFile.get(n.file) ?? []), n.line]);
      const decls = [...byFile].map(([f, lines]) => ({ file: f, spans: [...new Set(lines)].map((l) => ({ start: l, end: l })) }));
      calls.push({ file, line, pos, names, decls, cause: causeOf(shape, a.nodes) });
    }
  }
  return { calls, counts, nameMismatch };
}

/**
 * One edge of the graph: where it is, and the node it resolves to, by its own name and lines.
 * `calledValueAdded` marks a target the called-value rule added
 * beside a module-level variable's node: a further target row of a resolved call whose own row
 * goes to a global variable (`graphEdges`). `constructionRuns` marks a target that is what a
 * construction runs, not the class the references name: a further target row of a resolved call
 * whose own row goes to a class (the `__init__` the construction runs), and the `__call__` a call
 * of a construction's result reaches, `C()(x)`, a resolved call whose name is the inner call's text.
 */
/**
 * An edge of the graph to judge. `namedFunction` is set when its target is a named symbol of the
 * function kinds: a function or a method no function holds, so every def, lambda or name written in
 * its lines has it as the nearest named def around it.
 */
export type PythonEdge = { file: string; pos: number; dst: string; dstName: string; start: number; end: number; calledValueAdded?: boolean; constructionRuns?: boolean; namedFunction?: boolean; besideFunction?: boolean };
/**
 * The graph's named nodes, by file: each one's own name and lines, and, for a def written with
 * decorators, the last name of each decorator's callee, `g` for `@g`, `@a.g` or `@g(…)`, top one first.
 */
export type NamedNodes = ReadonlyMap<string, readonly { name: string; start: number; end: number; decorators?: readonly string[] }[]>;

/**
 * The verdict on an edge whose callee is a value: every reference answer for it is a declaration in
 * the repo that is no node, a variable, a parameter or an attribute. The references name the
 * variable, not what it holds, so they cannot judge the edge; the runtime calls do.
 */
export const CALLED_VALUE = "not judged: a called value (the references name the variable, not what it holds)";

/**
 * The verdict on an edge to what a construction runs, the `__init__` beside the class or the
 * `__call__` of `C()(x)`: the references name the class at the call, never what it runs, so they
 * cannot judge the edge; the runtime calls do.
 */
export const CONSTRUCTION_RUNS = "not judged: what a construction runs (the references name the class, not the __init__ or __call__ that runs)";

/**
 * The verdict on an edge of type-based resolution to the named def around what the references
 * name: a call proven to run a def nested in a function, or a lambda, ends at the named symbol
 * around it (CODE_GRAPH.md, "Granularity"), while the references name that nested def, or the
 * variable or parameter that holds it, all written inside the target's lines. Decided from the
 * syntax alone: the target is a function or a method no function holds (PythonEdge's
 * `namedFunction`) and every declaration a reference gives there is in the repo, inside its lines.
 */
export const ENCLOSING_DEF = "not judged: a use of the named def around a nested one (the references name the nested def, or the variable or parameter that holds it, not the named def around it)";

/**
 * The verdict on a further target of type-based resolution beside a call's own target, a def, that
 * is the decorator whose wrapper the def's name holds: a call of a decorated def runs the wrapper,
 * a def nested in the decorator, and gains the named symbol around it (CODE_GRAPH.md, "A decorator's
 * calls"), while the references name the decorated def. Decided from the syntax alone: the edge is a
 * further target beside a call whose own target is a function or a method (PythonEdge's
 * `besideFunction`), the target is a function or a method no function holds (`namedFunction`) that
 * holds a node nested in its lines, and a decorator written above a def the references name calls
 * the target's name.
 */
export const DECORATOR_WRAPPER = "not judged: the decorator whose wrapper a decorated def's name holds (the references name the decorated def, not the decorator around the wrapper that runs)";

/**
 * The resolution that made the edge being judged. Only type-based resolution resolves a call of a
 * variable by what the variable holds, so only its edges can be called values; `other` is the
 * reference asked beside the judging one, such as pyright beside the second judge.
 */
export type JudgedResolution = { resolution: "nameBased" } | { resolution: "typeBased"; other?: ReadonlyMap<string, CheckerAnswer> };
const NAME_BASED: JudgedResolution = { resolution: "nameBased" };

/** Whether an answer gives only declarations in the repo that are no node: the callee is a value. */
const namesOnlyNoNode = (a: CheckerAnswer): boolean => a.answered && a.nodes.length === 0 && a.nameMismatch === 0 && a.outside === 0 && a.inRepo > 0;

/**
 * The verdict on one edge (CODE_GRAPH.md, Benchmark): right when the judging tool, at the edge's
 * position, gives a declaration that is the target node: in its file, of its name, on a line it
 * holds, and no smaller node of that name holds that line. Wrong when the tool gives declarations
 * and none is, those outside the repo included. Not judged when the tool gives none. For an edge of
 * type-based resolution, a called value ({@link CALLED_VALUE}) when every declaration it gives, and
 * every one `by.other` gives there, another reference such as pyright beside the second judge, is in
 * the repo and no node. Name-based resolution has no rule that resolves a variable by what it holds,
 * so its edge on such a callee stays wrong. A target the
 * called-value rule added beside a module-level variable's node is {@link CALLED_VALUE}; an edge to
 * what a construction runs is {@link CONSTRUCTION_RUNS}.
 */
export function judgeEdge(edge: PythonEdge, answers: ReadonlyMap<string, CheckerAnswer>, nodes: NamedNodes, by: JudgedResolution = NAME_BASED): "right" | "wrong" | "not judged" | typeof CALLED_VALUE | typeof CONSTRUCTION_RUNS | typeof ENCLOSING_DEF | typeof DECORATOR_WRAPPER {
  const v = verdictOf(edge, answers, nodes, by);
  return v === SAME_VARIABLE ? "right" : v;
}

/** An edge right only by a declaration the second judge adds as another binding of the same variable. */
const SAME_VARIABLE = "right by the same variable";

/**
 * Whether a right edge is right only by a declaration the judge adds, not one it names: another
 * binding of the same name in the same scope as the one it names (python_judge.py).
 */
export function agreedBySameVariable(edge: PythonEdge, answers: ReadonlyMap<string, CheckerAnswer>, nodes: NamedNodes): boolean {
  return verdictOf(edge, answers, nodes) === SAME_VARIABLE;
}

function verdictOf(edge: PythonEdge, answers: ReadonlyMap<string, CheckerAnswer>, nodes: NamedNodes, by: JudgedResolution = NAME_BASED): "right" | "wrong" | "not judged" | typeof SAME_VARIABLE | typeof CALLED_VALUE | typeof CONSTRUCTION_RUNS | typeof ENCLOSING_DEF | typeof DECORATOR_WRAPPER {
  // The references name the class at a construction, never the __init__ or __call__ it runs.
  if (edge.constructionRuns === true) return CONSTRUCTION_RUNS;
  const key = placeKey(edge.file, edge.pos);
  const a = answers.get(key);
  if (by.resolution === "typeBased" && a !== undefined && namesOnlyNoNode(a)) {
    // A reference that gives no answer says nothing against the value; one that names a node or a place outside the repo does.
    const second = by.other?.get(key);
    if (second === undefined || !second.answered || namesOnlyNoNode(second)) return CALLED_VALUE;
  }
  // The references name the variable at the call, never what it holds.
  if (edge.calledValueAdded === true) return CALLED_VALUE;
  if (a === undefined || !a.answered) return "not judged";
  const holds = (n: { start: number; end: number }, line: number) => n.start <= line && n.end >= line;
  const agreeing = a.nodes.filter(
    (d) =>
      d.file === edge.dst &&
      d.name === edge.dstName &&
      holds(edge, d.line) &&
      !(nodes.get(edge.dst) ?? []).some((n) => n.name === d.name && holds(n, d.line) && n.end - n.start < edge.end - edge.start),
  );
  if (agreeing.length === 0) {
    // As for a called value: a second reference that gives no answer says nothing against it; one that names another place does.
    const second = by.resolution === "typeBased" ? by.other?.get(key) : undefined;
    const inside = by.resolution === "typeBased" && namesInside(edge, a) && (second === undefined || !second.answered || namesInside(edge, second));
    if (inside) return ENCLOSING_DEF;
    return by.resolution === "typeBased" && decoratorOfNamed(edge, a, nodes) ? DECORATOR_WRAPPER : "wrong";
  }
  return agreeing.some((d) => d.sameVariable !== true) ? "right" : SAME_VARIABLE;
}

/** Whether an edge is {@link DECORATOR_WRAPPER}'s: a further target beside a def, a named function holding a nested node, that a decorator written above a def the reference names calls. */
function decoratorOfNamed(edge: PythonEdge, a: CheckerAnswer, nodes: NamedNodes): boolean {
  if (edge.besideFunction !== true || edge.namedFunction !== true || !a.answered) return false;
  const inFile = nodes.get(edge.dst) ?? [];
  if (!inFile.some((n) => n.start > edge.start && n.end <= edge.end)) return false;
  return a.nodes.some((d) => (nodes.get(d.file) ?? []).some((n) => n.name === d.name && n.start <= d.line && n.end >= d.line && (n.decorators ?? []).includes(edge.dstName)));
}

/** Whether an edge's target is the named def around every declaration a reference gives: the target is `namedFunction` and each declaration is in the repo, in its file, on a line it holds below its own first line, so nested in it. */
function namesInside(edge: PythonEdge, a: CheckerAnswer | undefined): boolean {
  if (edge.namedFunction !== true || a === undefined || !a.answered || a.outside > 0 || a.places === undefined || a.places.length === 0) return false;
  return a.places.every((p) => p.file === edge.dst && p.line > edge.start && p.line <= edge.end);
}

/**
 * The rows of `edges e` that are a target of a resolved call: the call's own row, in the state
 * 'resolved', and each further target row of it, stored with no state at the call's place (build.ts).
 */
const TARGET_OF_RESOLVED_CALL = `(e.call_state = 'resolved' OR (e.call_state IS NULL AND EXISTS (
  SELECT 1 FROM edges r WHERE r.layer = e.layer AND r.src_id = e.src_id AND r.kind = e.kind AND r.dst_name = e.dst_name AND r.line IS e.line AND r.pos IS e.pos AND r.call_state = 'resolved')))`;

/** Every call edge of the graph from the given files: where it is, and the node it resolves to, each target of a resolved call (`TARGET_OF_RESOLVED_CALL`). */
function graphEdges(db: Database, files: ReadonlySet<string>): (PythonEdge & GraphCall)[] {
  const rows = db
    .query(
      `SELECT s.path AS file, e.line AS line, e.pos AS pos, e.dst_name AS name, e.call_state AS state, d.path AS dst, d.qualified_name AS qualified, d.start_line AS start, d.end_line AS end,
              (SELECT k.kind FROM edges r JOIN symbols k ON k.id = r.dst_id WHERE r.layer = e.layer AND r.src_id = e.src_id AND r.kind = e.kind AND r.dst_name = e.dst_name AND r.line IS e.line AND r.pos IS e.pos AND r.call_state = 'resolved') AS callKind,
              d.kind AS dstKind, (SELECT p.kind FROM symbols p WHERE p.id = d.parent_id) AS parentKind
         FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND ${TARGET_OF_RESOLVED_CALL}`,
    )
    .all(BASE_LAYER) as { file: string; line: number; pos: number | null; name: string; state: string | null; dst: string; qualified: string; start: number | null; end: number | null; callKind: string | null; dstKind: string; parentKind: string | null }[];
  return rows
    .filter((r) => files.has(r.file) && r.pos !== null)
    .map((r) => ({
      file: r.file,
      line: r.line,
      pos: r.pos!,
      name: r.name,
      dst: r.dst,
      dstName: r.qualified.slice(r.qualified.lastIndexOf(".") + 1),
      start: r.start ?? 0,
      end: r.end ?? r.start ?? 0,
      ...(r.state === null && r.callKind === NODE_LABELS.globalVariable ? { calledValueAdded: true } : {}),
      ...((r.state === null && r.callKind === NODE_LABELS.type) || (r.state === "resolved" && r.qualified.endsWith(".__call__") && r.name.endsWith(")")) ? { constructionRuns: true } : {}),
      ...(ROLLED_FUNCTIONS.has(r.dstKind) && (r.parentKind === null || !ROLLED_FUNCTIONS.has(r.parentKind)) ? { namedFunction: true } : {}),
      ...(r.state === null && r.callKind !== null && ROLLED_FUNCTIONS.has(r.callKind) ? { besideFunction: true } : {}),
    }));
}

/** The graph's named nodes, by file: each one's own name and lines, and a def's decorators read from its text (decoratorNames). */
function namedNodes(db: Database, texts: ReadonlyMap<string, string>): Map<string, { name: string; start: number; end: number; decorators?: string[] }[]> {
  const rows = db
    .query("SELECT path, kind, qualified_name AS qualified, start_line AS start, end_line AS end FROM symbols WHERE layer = ? AND kind != 'file' AND unnamed = 0")
    .all(BASE_LAYER) as { path: string; kind: string; qualified: string; start: number; end: number }[];
  const out = new Map<string, { name: string; start: number; end: number; decorators?: string[] }[]>();
  const linesOf = new Map<string, string[]>();
  for (const r of rows) {
    const name = r.qualified.slice(r.qualified.lastIndexOf(".") + 1);
    let decorators: string[] = [];
    if (ROLLED_FUNCTIONS.has(r.kind) && texts.has(r.path)) {
      if (!linesOf.has(r.path)) linesOf.set(r.path, texts.get(r.path)!.split("\n"));
      decorators = decoratorNames(linesOf.get(r.path)!, r.start, name);
    }
    out.set(r.path, [...(out.get(r.path) ?? []), { name, start: r.start, end: r.end, ...(decorators.length > 0 ? { decorators } : {}) }]);
  }
  return out;
}

/**
 * The last name of each decorator's callee written above the def `name` whose node starts at the
 * 1-based line `start`, its first decorator's (python_ground_truth.py), top one first: `g` for a line
 * `@g`, `@a.g` or `@g(…)`. Read from the text alone: the lines from `start` up to the line that
 * writes `def name` or `async def name`, each that starts with `@` once indented. None for a def
 * written with no decorator, or a line of another shape.
 */
function decoratorNames(lines: readonly string[], start: number, name: string): string[] {
  const out: string[] = [];
  const def = new RegExp(`^\\s*(async\\s+)?def\\s+${name.replace(/[^\w]/g, "\\$&")}\\b`);
  for (let i = start - 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (def.test(line)) return out;
    const decorator = /^\s*@\s*([A-Za-z_][\w.]*)/.exec(line);
    if (decorator !== null) out.push(decorator[1]!.slice(decorator[1]!.lastIndexOf(".") + 1));
  }
  return [];
}

/** A node of the graph a runtime edge's end may map to: a file, a type, a function or a method. */
export type RuntimeNode = { id: number; path: string; kind: string; name: string; start: number; end: number; unnamed: boolean; qualified: string };

/** Why a runtime edge's end maps to no node. Each is a kind of code object or a place in the graph; none names a repo or a symbol. */
export const RUNTIME_UNMAPPED = {
  file: "its file has no node in the graph",
  module: "a module's top level, which is no function",
  anonymous: "a generator expression or a comprehension, which is no node",
  none: "no node starts on its line",
  otherName: "the nodes that start on its line have other names",
  several: "several nodes of its name start on its line",
} as const;

/** The graph's file, type, function and method nodes, by file. */
export function runtimeNodes(db: Database): Map<string, RuntimeNode[]> {
  const kinds = [NODE_LABELS.file, NODE_LABELS.type, NODE_LABELS.function, NODE_LABELS.method];
  const rows = db
    .query(`SELECT id, path, kind, qualified_name AS qualified, start_line AS start, end_line AS end, unnamed FROM symbols WHERE layer = ? AND kind IN (${kinds.map(() => "?").join(", ")})`)
    .all(BASE_LAYER, ...kinds) as { id: number; path: string; kind: string; qualified: string; start: number | null; end: number | null; unnamed: number }[];
  const out = new Map<string, RuntimeNode[]>();
  for (const r of rows) {
    const node = { id: r.id, path: r.path, kind: r.kind, qualified: r.qualified, name: r.qualified.slice(r.qualified.lastIndexOf(".") + 1), start: r.start ?? 0, end: r.end ?? r.start ?? 0, unnamed: r.unnamed === 1 };
    out.set(r.path, [...(out.get(r.path) ?? []), node]);
  }
  return out;
}

/**
 * The node a runtime edge's end maps to, or why none. A code object maps by its file and its
 * co_firstlineno, which for a decorated function or class is its first decorator's line, as the
 * graph's node starts at its first decorator; among the nodes that start there, by its own name, a
 * lambda to an unnamed node. A caller may also be a class body (its type node), a module's top level
 * (its file node), or a generator expression or a comprehension, whose calls the graph gives to the
 * innermost node around them, as it does every call; a callee is a function or a method.
 */
export function runtimeEndNode(end: RuntimeEnd, role: "caller" | "callee", nodes: ReadonlyMap<string, readonly RuntimeNode[]>): RuntimeNode | { unmapped: string } {
  const [file, line, qualname] = end;
  const inFile = nodes.get(file);
  const fileNode = inFile?.find((n) => n.kind === NODE_LABELS.file);
  if (inFile === undefined || fileNode === undefined) return { unmapped: RUNTIME_UNMAPPED.file };
  const own = qualname.slice(qualname.lastIndexOf(".") + 1);
  if (own === "<module>") return role === "caller" ? fileNode : { unmapped: RUNTIME_UNMAPPED.module };
  const kinds: ReadonlySet<string> = new Set(role === "caller" ? [NODE_LABELS.type, NODE_LABELS.function, NODE_LABELS.method] : [NODE_LABELS.function, NODE_LABELS.method]);
  if (own.startsWith("<") && own !== "<lambda>") {
    if (role === "callee") return { unmapped: RUNTIME_UNMAPPED.anonymous };
    const around = inFile.filter((n) => kinds.has(n.kind) && n.start <= line && n.end >= line).sort((a, b) => a.end - a.start - (b.end - b.start));
    return around[0] ?? fileNode;
  }
  const starting = inFile.filter((n) => kinds.has(n.kind) && n.start === line);
  if (starting.length === 0) return { unmapped: RUNTIME_UNMAPPED.none };
  const named = starting.filter((n) => (own === "<lambda>" ? n.unnamed : !n.unnamed && n.name === own));
  if (named.length === 1) return named[0]!;
  return { unmapped: named.length === 0 ? RUNTIME_UNMAPPED.otherName : RUNTIME_UNMAPPED.several };
}

/**
 * Each explicit runtime edge mapped to the graph: its caller's node, its line (and for a call that
 * spans lines, its first and last), and the nodes it may be recorded to, the function started and,
 * for a construction, the class constructed, found by its file and its qualified name, else, when
 * that file holds no type of the name, by the one type of that qualified name in the repo; several
 * are no match. Implicit edges are not mapped unless `kinds` asks for them: runtime edge recall
 * reports them and does not score them. The answer holds one entry per edge of those kinds, in order.
 */
export function runtimeCalls(edges: readonly RuntimeEdge[], nodes: ReadonlyMap<string, readonly RuntimeNode[]>, kinds: ReadonlySet<RuntimeEdge["kind"]> = new Set(["explicit"])): RuntimeCall[] {
  const calleeOf = runtimeCallee(nodes);
  return edges
    .filter((e) => kinds.has(e.kind))
    .map((e) => {
      const caller = runtimeEndNode(e.caller, "caller", nodes);
      if ("unmapped" in caller) return { unmapped: `the caller: ${caller.unmapped}` };
      const callee = calleeOf(e);
      if ("unmapped" in callee) return { unmapped: `the callee: ${callee.unmapped}` };
      const { started, constructed } = callee;
      return { caller: caller.id, line: e.line, callees: constructed === undefined ? [started.id] : [started.id, constructed.id], ...(e.lines === undefined ? {} : { lines: e.lines }) };
    });
}

/** The separator Python writes in a qualified name between a function and what its body defines. */
const LOCALS = ".<locals>.";

/** The function and method nodes, the scopes whose body a runtime name marks with `<locals>`. */
const LOCAL_SCOPES: ReadonlySet<string> = new Set([NODE_LABELS.function, NODE_LABELS.method]);

/** The innermost function or method node of a file whose lines hold the node `n`, none when it is defined in no function. */
function scopeAround(n: RuntimeNode, inFile: readonly RuntimeNode[]): RuntimeNode | undefined {
  return inFile.filter((s) => s !== n && LOCAL_SCOPES.has(s.kind) && s.start <= n.start && s.end >= n.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
}

/**
 * The one node of a file, of one of `kinds`, that a runtime qualified name holding `<locals>` names,
 * none when no node or several do. The graph restarts a qualified name at a function's body: a class
 * `Foo` defined in `outer` is the type `Foo` whose innermost function around it is `outer`. So
 * `outer.<locals>.Foo` is the node of qualified name `Foo` (the part after the last `<locals>`) whose
 * innermost function or method around it is the node the part before names, read the same way, a
 * name with no `<locals>` naming a node in no function: `TestAsDict.test_retain.<locals>.Coordinates`
 * is `Coordinates` in the method `TestAsDict.test_retain`, and `deep.<locals>.mid.<locals>.Inner` is
 * `Inner` in the function `mid` nested in `deep`.
 */
function localNode(qualname: string, kinds: ReadonlySet<string>, inFile: readonly RuntimeNode[]): RuntimeNode | undefined {
  const cut = qualname.lastIndexOf(LOCALS);
  const own = cut < 0 ? qualname : qualname.slice(cut + LOCALS.length);
  const scope = cut < 0 ? undefined : localNode(qualname.slice(0, cut), LOCAL_SCOPES, inFile);
  if (cut >= 0 && scope === undefined) return undefined;
  const named = inFile.filter((n) => kinds.has(n.kind) && !n.unnamed && n.qualified === own && scopeAround(n, inFile) === scope);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * What a runtime edge started, mapped on its own, whatever its caller maps to: the function started
 * and, for a construction, the class constructed when it maps to a node, found by its file and its
 * qualified name, else, when that file holds no type of the name, by the one type of that qualified
 * name in the repo; several are no match. A class defined in a function, whose runtime name holds
 * `<locals>`, is found in its file as `localNode` reads the name. `runtimeCalls` maps an edge's
 * callee this way.
 */
export function runtimeCallee(nodes: ReadonlyMap<string, readonly RuntimeNode[]>): (e: RuntimeEdge) => { started: RuntimeNode; constructed?: RuntimeNode } | { unmapped: string } {
  const types = new Map<string, RuntimeNode[]>();
  for (const list of nodes.values()) for (const n of list) if (n.kind === NODE_LABELS.type) types.set(n.qualified, [...(types.get(n.qualified) ?? []), n]);
  const typeKinds: ReadonlySet<string> = new Set([NODE_LABELS.type]);
  const constructedClass = ([file, qualname]: [string | null, string]): RuntimeNode | undefined => {
    const fileNodes = file === null ? undefined : nodes.get(file);
    if (fileNodes !== undefined && qualname.includes(LOCALS)) return localNode(qualname, typeKinds, fileNodes);
    const inFile = fileNodes?.find((n) => n.kind === NODE_LABELS.type && n.qualified === qualname);
    if (inFile !== undefined) return inFile;
    const named = types.get(qualname) ?? [];
    return named.length === 1 ? named[0] : undefined;
  };
  return (e) => {
    const started = runtimeEndNode(e.callee, "callee", nodes);
    if ("unmapped" in started) return started;
    const constructed = e.class === undefined ? undefined : constructedClass(e.class);
    return constructed === undefined ? { started } : { started, constructed };
  };
}

/**
 * Every resolved call of the graph: the node that owns it, its line, and each of its targets, the
 * call's own row and every further target row (`TARGET_OF_RESOLVED_CALL`). A call owned
 * by a node that is no file, type, function or method, such as the variable of a module-level or
 * class-level assignment (`BIG = Box(3)`), counts as owned by the innermost such node around it, as
 * a runtime caller is a module's top level or a class body. Must edges only: a may edge is never
 * counted as a must edge (CODE_GRAPH.md, "Edges on proof").
 */
export function graphLinks(db: Database, nodes: ReadonlyMap<string, readonly RuntimeNode[]> = runtimeNodes(db)): GraphLink[] {
  return graphCallSiteLinks(db, nodes).map(({ src, line, dst }) => ({ src, line, dst }));
}

/** A link with the position of its call in its file, as the graph stores it, null when it stores none: two calls on one line differ by it. */
export type CallSiteLink = GraphLink & { pos?: number | null };

/** Every must edge as `graphLinks` gives it, with its call's position. */
export function graphCallSiteLinks(db: Database, nodes: ReadonlyMap<string, readonly RuntimeNode[]> = runtimeNodes(db)): CallSiteLink[] {
  const rows = db
    .query(
      `SELECT e.src_id AS src, e.line, e.pos, e.dst_id AS dst, s.kind, s.path, s.start_line AS start, s.end_line AS end FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND ${TARGET_OF_RESOLVED_CALL} AND e.dst_id IS NOT NULL`,
    )
    .all(BASE_LAYER) as OwnedRow[];
  return ownedLinks(rows, nodes).map(({ src, line, pos, dst }) => ({ src, line, pos, dst }));
}

/** A may edge of the graph as a link, owned as `graphLinks` owns a call, with the file its call is written in, its call's position and the rule that made it. */
export type MayLink = CallSiteLink & { file: string; rule?: string };

/** Every may edge of the graph (CODE_GRAPH.md, "Edges on proof"), owned as `graphLinks` owns a call, with its file. */
export function graphMayLinks(db: Database, nodes: ReadonlyMap<string, readonly RuntimeNode[]> = runtimeNodes(db)): MayLink[] {
  const rows = db
    .query("SELECT m.src_id AS src, m.line, m.pos, m.dst_id AS dst, m.rule, s.kind, s.path, s.start_line AS start, s.end_line AS end FROM may_edges m JOIN symbols s ON s.id = m.src_id WHERE m.layer = ? AND m.line IS NOT NULL")
    .all(BASE_LAYER) as OwnedRow[];
  return ownedLinks(rows, nodes);
}

/** A row of edges or may edges with its source node's kind, file and span, and a may edge's rule. */
type OwnedRow = GraphLink & { pos: number | null; rule?: string; kind: string; path: string; start: number | null; end: number | null };

/** Each row as a link from the file, type, function or method that owns it (`graphLinks`), with its file. */
function ownedLinks(rows: readonly OwnedRow[], nodes: ReadonlyMap<string, readonly RuntimeNode[]>): MayLink[] {
  const owners: ReadonlySet<string> = new Set([NODE_LABELS.file, NODE_LABELS.type, NODE_LABELS.function, NODE_LABELS.method]);
  const around = new Map<number, number>();
  const owner = (r: OwnedRow): number => {
    if (owners.has(r.kind)) return r.src;
    const known = around.get(r.src);
    if (known !== undefined) return known;
    const start = r.start ?? 0;
    const end = r.end ?? start;
    const inFile = nodes.get(r.path) ?? [];
    const inner = inFile.filter((n) => n.kind !== NODE_LABELS.file && n.start <= start && n.end >= end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    const id = (inner ?? inFile.find((n) => n.kind === NODE_LABELS.file))?.id ?? r.src;
    around.set(r.src, id);
    return id;
  };
  return rows.map((r) => ({ src: owner(r), line: r.line, pos: r.pos, dst: r.dst, file: r.path, ...(r.rule === undefined ? {} : { rule: r.rule }) }));
}

/** A call seen at runtime as the may edge judge reads it: where it is written and the nodes it reached. */
export type RanCall = { file: string; line: number; lines?: readonly [first: number, last: number]; callees: readonly number[] };

/**
 * Every call of a runtime answer, explicit and implicit, with the nodes it reached: the function
 * started and, for a construction, the class constructed (`runtimeCallee`), none when its callee maps
 * to no node, as its line was still run.
 */
export function ranCalls(edges: readonly RuntimeEdge[], nodes: ReadonlyMap<string, readonly RuntimeNode[]>): RanCall[] {
  const calleeOf = runtimeCallee(nodes);
  return edges.map((e) => {
    const callee = calleeOf(e);
    const callees = "unmapped" in callee ? [] : callee.constructed === undefined ? [callee.started.id] : [callee.started.id, callee.constructed.id];
    return { file: e.caller[0], line: e.line, ...(e.lines === undefined ? {} : { lines: e.lines }), callees };
  });
}

/** How the may edges stand against the runtime calls (CODE_GRAPH.md, Benchmark detail, "Must edges and may edges are scored apart"). */
export type MayVerdicts = { confirmed: number; unconfirmed: number; notJudged: number };

/**
 * Judges each may edge against the calls seen at runtime, on its call line, as the Python "what uses
 * X" benchmark judges a use (uses.ts `lineJudge`): a line the tests ran is one any call seen,
 * explicit or implicit, stands on, a call that spans lines standing on each line of its span. On such
 * a line a may edge is confirmed when a call there reached its target, and unconfirmed when none did;
 * a may edge on a line no test ran is not judged. Unconfirmed is not wrong: the tests may pass no
 * value of the class that would take it. A call reached a target when a callee of it is the target
 * or, by `around` ({@link namedAround}, the roll-up runtime edge recall reads), a nested def or a
 * lambda whose named symbol around it is the target, the node the graph gives such a value.
 */
export function mayEdgeVerdicts(may: readonly MayLink[], calls: readonly RanCall[], around?: ReadonlyMap<number, number>): MayVerdicts {
  const reached = new Map<string, Set<number>>();
  for (const c of calls) {
    const [first, last] = c.lines ?? [c.line, c.line];
    for (const l of new Set([c.line, ...Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i)])) {
      const at = `${c.file}:${l}`;
      const here = reached.get(at) ?? new Set<number>();
      for (const id of c.callees) {
        here.add(id);
        const named = around?.get(id);
        if (named !== undefined) here.add(named);
      }
      reached.set(at, here);
    }
  }
  const out: MayVerdicts = { confirmed: 0, unconfirmed: 0, notJudged: 0 };
  for (const m of may) {
    const here = reached.get(`${m.file}:${m.line}`);
    if (here === undefined) out.notJudged++;
    else if (here.has(m.dst)) out.confirmed++;
    else out.unconfirmed++;
  }
  return out;
}

/** The function labels whose nesting in one another is rolled up (CODE_GRAPH.md, "Named-symbol level"). */
const ROLLED_FUNCTIONS: ReadonlySet<string> = new Set([NODE_LABELS.function, NODE_LABELS.method]);

/**
 * The methods a construction runs: `C()` runs `C.__new__` and `C.__init__`, so a call reaching the
 * class and either method is one relation, to the class.
 */
export const CONSTRUCTORS: ReadonlySet<string> = new Set(["__init__", "__new__"]);

/**
 * Every node of the graph, with the named symbol it counts for and its file: an unnamed function, or
 * a function nested in another, counts for the nearest node around it that is neither, a top-level
 * function, a method, a type, a global variable or the file; a class's `__init__` or `__new__`, and
 * what it holds, count for the class; every other node for itself.
 */
export function relationNodes(db: Database): Map<number, RelationNode> {
  const rows = db.query("SELECT id, path, kind, name, parent_id AS parent, unnamed FROM symbols WHERE layer = ?").all(BASE_LAYER) as { id: number; path: string; kind: string; name: string; parent: number | null; unnamed: number }[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const fileOf = new Map(rows.filter((r) => r.kind === NODE_LABELS.file).map((r) => [r.path, r.id]));
  const held = (r: (typeof rows)[number]): boolean => {
    if (r.unnamed === 1) return true;
    const parent = r.parent === null ? undefined : byId.get(r.parent);
    if (parent === undefined) return false;
    if (r.kind === NODE_LABELS.method && parent.kind === NODE_LABELS.type && CONSTRUCTORS.has(r.name)) return true;
    return ROLLED_FUNCTIONS.has(r.kind) && ROLLED_FUNCTIONS.has(parent.kind);
  };
  const out = new Map<number, RelationNode>();
  for (const r of rows) {
    let at = r;
    while (held(at)) {
      const up = (at.parent === null ? undefined : byId.get(at.parent)) ?? byId.get(fileOf.get(at.path) ?? -1);
      if (up === undefined || up.id === at.id) break;
      at = up;
    }
    out.set(r.id, { symbol: at.id, file: r.path });
  }
  return out;
}

/**
 * Each function of the graph nested in another, or unnamed, by the nearest function or method around
 * it that is neither: the named symbol a call proven to run it ends at (CODE_GRAPH.md, "Granularity"),
 * as {@link relationNodes} rolls it up. A nested function with no such named symbol around it, as a
 * lambda written at a module's top level, is left out.
 */
export function namedAround(db: Database): Map<number, number> {
  const rows = db.query("SELECT id, kind, parent_id AS parent, unnamed FROM symbols WHERE layer = ?").all(BASE_LAYER) as { id: number; kind: string; parent: number | null; unnamed: number }[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parentOf = (r: (typeof rows)[number]) => (r.parent === null ? undefined : byId.get(r.parent));
  const nested = (r: (typeof rows)[number]): boolean => r.unnamed === 1 || (ROLLED_FUNCTIONS.has(r.kind) && ROLLED_FUNCTIONS.has(parentOf(r)?.kind ?? ""));
  const out = new Map<number, number>();
  for (const r of rows) {
    if (!ROLLED_FUNCTIONS.has(r.kind) || !nested(r)) continue;
    let at: (typeof rows)[number] | undefined = r;
    while (at !== undefined && (nested(at) || !ROLLED_FUNCTIONS.has(at.kind))) at = parentOf(at);
    if (at !== undefined) out.set(r.id, at.id);
  }
  return out;
}

/**
 * Why a must edge's target is never what runs, so the runtime cannot judge the edge: a must edge says
 * where the name binds (CODE_GRAPH.md, "Edges on proof"), and these bind to a declaration no call
 * ever starts. Each is decided from the graph and the syntax it stores, never from a name list.
 */
export const NOT_JUDGED_TARGETS = {
  variable: "a variable, whose value runs (`s = attrs`, then `s()`)",
  protocol: "a method of a class with Protocol among its bases, whose implementations run",
  abstract: "a method decorated with abstractmethod, whose overrides run",
  unnamedClass: "a class, or its __init__ or __new__, the runtime cannot name: a class defined inside a function that writes no __init__ or __new__ of its own, or a class defined elsewhere with no __init__ or __new__ written in its class chain in the repo",
} as const;

/** One of {@link NOT_JUDGED_TARGETS}. */
export type NotJudgedTarget = keyof typeof NOT_JUDGED_TARGETS;

/** The modules whose `Protocol` makes a class a protocol, and the module whose `abstractmethod` makes a method abstract. */
const PROTOCOL_MODULES: ReadonlySet<string> = new Set(["typing", "typing_extensions"]);
const ABSTRACT_MODULE = "abc";

/**
 * The bases written in a class's signature, `class Name(A, b.B[T], metaclass=M):` gives `A` and
 * `b.B`: each base's dotted name with its subscript dropped, keyword arguments left out. None for a
 * class written with no parentheses or a signature of another shape.
 */
export function classBases(signature: string): string[] {
  const head = /^\s*class\s+\w+\s*(\[[^\]]*\])?\s*\(/.exec(signature);
  if (head === null) return [];
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const ch of signature.slice(head[0].length)) {
    if (depth === 0 && (ch === "," || ch === ")")) {
      parts.push(part.trim());
      part = "";
      if (ch === ")") break;
      continue;
    }
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    part += ch;
  }
  return parts.filter((p) => p !== "" && !/^\*|^\w+\s*=[^=]/.test(p)).map((p) => p.split("[")[0]!.trim());
}

/**
 * Each node of the graph that is never what runs, with why ({@link NOT_JUDGED_TARGETS}), read from the
 * graph and the import aliases of its files (`importAliases`): a variable node; a method of a class
 * whose signature lists `typing.Protocol` or `typing_extensions.Protocol` where its file binds that
 * module by a plain `import typing` or `import typing_extensions`, a bare `Protocol` its file
 * imports from one of them, a name its file imports as an alias of that `Protocol`
 * (`from typing import Protocol as P`, then `P`), or `Protocol` behind an alias its file gives one of
 * those modules (`import typing as t`, then `t.Protocol[...]`); a method whose decorator call, owned
 * by its class on the method's own lines and resolved to no node of the repo, is `abc.abstractmethod`
 * where its file binds abc by a plain `import abc`, a bare `abstractmethod` its file imports from abc, a name alias of it
 * (`from abc import abstractmethod as am`), or `abstractmethod` behind an alias of abc
 * (`import abc as a`, then `@a.abstractmethod`); a class, or its `__init__` or `__new__`, defined
 * inside a function that writes no `__init__` and no `__new__` of its own, or defined elsewhere with a
 * class chain, its bases the graph links to classes of the repo, that writes no `__init__` and no
 * `__new__`. A class or a decorator of the repo merely named or aliased like one of these, imported
 * from a repo module or by a relative import (`from pkg import typing`, `from . import abc`), is none
 * of them.
 */
export function targetsThatCannotRun(db: Database, texts: ReadonlyMap<string, string>): Map<number, NotJudgedTarget> {
  const symbols = db.query("SELECT id, path, kind, name, signature, start_line AS start, end_line AS end, parent_id AS parent FROM symbols WHERE layer = ?").all(BASE_LAYER) as {
    id: number;
    path: string;
    kind: string;
    name: string;
    signature: string;
    start: number | null;
    end: number | null;
    parent: number | null;
  }[];
  const byId = new Map(symbols.map((s) => [s.id, s]));
  const edges = db
    .query(
      `SELECT e.src_id AS src, e.dst_id AS dst, e.dst_name AS name, e.kind, e.line, e.hint, e.call_state AS state, s.path,
              EXISTS (SELECT 1 FROM edges r WHERE r.layer = e.layer AND r.src_id = e.src_id AND r.kind = e.kind AND r.dst_name = e.dst_name AND r.line IS e.line AND r.pos IS e.pos AND r.call_state = 'resolved') AS ofResolved
         FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND (e.kind IN ('imports', 'instantiates') OR (e.kind = 'calls' AND e.dst_id IS NULL))`,
    )
    .all(BASE_LAYER) as { src: number; dst: number | null; name: string; kind: string; line: number | null; hint: string | null; state: string | null; path: string; ofResolved: number }[];
  const imported = new Set(edges.filter((e) => e.kind === "imports" && e.hint !== null).map((e) => `${e.path}:${e.name}:${e.hint}`));
  const importsFrom = (file: string, name: string, modules: Iterable<string>) => [...modules].some((m) => imported.has(`${file}:${name}:${m}`));
  /** Whether a file binds `local` to the standard-library module of that name, by a plain `import local`, never an import from a repo package or a relative one. */
  const importsModule = (file: string, local: string, modules: ReadonlySet<string>) => modules.has(local) && imported.has(`${file}:${local}:${local}`);
  const aliases = importAliases(db, texts);
  /** Whether a file binds `local` to the name `name` of one of `modules`, by `from m import name as local`. */
  const aliasOfName = (file: string, local: string, name: string, modules: ReadonlySet<string>) => (aliases.get(file)?.get(local) ?? []).some((a) => a.from && a.name === name && modules.has(a.module));
  /** Whether a file binds `local` to one of `modules` itself, by `import m as local`. */
  const aliasOfModule = (file: string, local: string, modules: ReadonlySet<string>) => (aliases.get(file)?.get(local) ?? []).some((a) => !a.from && modules.has(a.module));
  // A class's bases in the repo: its own instantiates rows, with no state and of no resolved call.
  const bases = new Map<number, number[]>();
  for (const e of edges)
    if (e.kind === "instantiates" && e.state === null && e.ofResolved === 0 && e.dst !== null && byId.get(e.src)?.kind === NODE_LABELS.type && byId.get(e.dst)?.kind === NODE_LABELS.type)
      bases.set(e.src, [...(bases.get(e.src) ?? []), e.dst]);
  const children = new Map<number, string[]>();
  for (const s of symbols) if (s.parent !== null && s.kind === NODE_LABELS.method) children.set(s.parent, [...(children.get(s.parent) ?? []), s.name]);
  const isProtocol = (cls: (typeof symbols)[number]) =>
    classBases(cls.signature).some((b) => {
      const [head, ...rest] = b.split(".");
      if (rest.length === 0) return (b === "Protocol" && importsFrom(cls.path, "Protocol", PROTOCOL_MODULES)) || aliasOfName(cls.path, b, "Protocol", PROTOCOL_MODULES);
      return rest.length === 1 && rest[0] === "Protocol" && (importsModule(cls.path, head!, PROTOCOL_MODULES) || aliasOfModule(cls.path, head!, PROTOCOL_MODULES));
    });
  const abc: ReadonlySet<string> = new Set([ABSTRACT_MODULE]);
  const isAbstractCall = (e: (typeof edges)[number]) =>
    e.name === "abstractmethod"
      ? e.hint === null
        ? importsFrom(e.path, "abstractmethod", abc)
        : importsModule(e.path, e.hint, abc) || aliasOfModule(e.path, e.hint, abc)
      : e.hint === null && aliasOfName(e.path, e.name, "abstractmethod", abc);
  const abstractAt = new Set(edges.filter((e) => e.kind === "calls" && e.dst === null && e.line !== null && isAbstractCall(e)).map((e) => `${e.src}:${e.line}`));
  const isAbstract = (m: (typeof symbols)[number]) => {
    if (m.parent === null || m.start === null) return false;
    for (let line = m.start; line <= (m.end ?? m.start); line++) if (abstractAt.has(`${m.parent}:${line}`)) return true;
    return false;
  };
  const insideFunction = (cls: (typeof symbols)[number]) => {
    for (let at = cls.parent === null ? undefined : byId.get(cls.parent); at !== undefined; at = at.parent === null ? undefined : byId.get(at.parent)) if (ROLLED_FUNCTIONS.has(at.kind)) return true;
    return false;
  };
  // The runtime names the __init__ or __new__ a class defined inside a function writes itself, so that class is judged by it.
  const writesOwnConstructor = (cls: number) => (children.get(cls) ?? []).some((n) => CONSTRUCTORS.has(n));
  const writesConstructor = (cls: number) => {
    const seen = new Set<number>();
    const todo = [cls];
    while (todo.length > 0) {
      const at = todo.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      if ((children.get(at) ?? []).some((n) => CONSTRUCTORS.has(n))) return true;
      todo.push(...(bases.get(at) ?? []));
    }
    return false;
  };
  const out = new Map<number, NotJudgedTarget>();
  for (const s of symbols) {
    const parent = s.parent === null ? undefined : byId.get(s.parent);
    const cls = s.kind === NODE_LABELS.type ? s : s.kind === NODE_LABELS.method && parent?.kind === NODE_LABELS.type ? parent : undefined;
    if (s.kind === NODE_LABELS.globalVariable || s.kind === NODE_LABELS.field) out.set(s.id, "variable");
    else if (s.kind === NODE_LABELS.method && parent?.kind === NODE_LABELS.type && isProtocol(parent)) out.set(s.id, "protocol");
    else if (s.kind === NODE_LABELS.method && isAbstract(s)) out.set(s.id, "abstract");
    else if (cls !== undefined && (s === cls || CONSTRUCTORS.has(s.name)) && (insideFunction(cls) ? !writesOwnConstructor(cls.id) : !writesConstructor(cls.id))) out.set(s.id, "unnamedClass");
  }
  return out;
}

/** A name an import statement binds with `as`: the module, the name imported from it (the module itself for `import m as local`), and whether it is a `from` import. */
export type ImportAlias = { module: string; name: string; from: boolean };

/**
 * The names each file binds with `as` at an import the graph stores, by file and local name:
 * `import typing as t` binds `t` to the module typing, `from abc import abstractmethod as am` binds
 * `am` to abc's `abstractmethod`. The graph stores each import's module, the name imported and the
 * statement's first line, not the local name, so that is read from the statement's text in the
 * committed file, through its closing parenthesis or its last continued line, comments left out.
 */
export function importAliases(db: Database, texts: ReadonlyMap<string, string>): Map<string, Map<string, ImportAlias[]>> {
  const rows = db
    .query("SELECT DISTINCT s.path, e.dst_name AS name, e.hint AS module, e.line FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.kind = 'imports' AND e.hint IS NOT NULL AND e.line IS NOT NULL")
    .all(BASE_LAYER) as { path: string; name: string; module: string; line: number }[];
  const out = new Map<string, Map<string, ImportAlias[]>>();
  const lines = new Map<string, string[]>();
  for (const r of rows) {
    const text = texts.get(r.path);
    if (text === undefined) continue;
    if (!lines.has(r.path)) lines.set(r.path, text.split("\n"));
    const statement = importStatement(lines.get(r.path)!, r.line);
    const from = /^from\b/.test(statement);
    // In a `from` import, the names bound start after its `import` keyword.
    const names = from ? statement.slice(statement.search(/\bimport\b/) + "import".length) : statement.slice("import".length);
    const written = new RegExp(`(?<![\\w.])${r.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+as\\s+([A-Za-z_]\\w*)`, "g");
    for (const m of names.matchAll(written)) {
      const inFile = out.get(r.path) ?? new Map<string, ImportAlias[]>();
      inFile.set(m[1]!, [...(inFile.get(m[1]!) ?? []), { module: from ? r.module : r.name, name: r.name, from }]);
      out.set(r.path, inFile);
    }
  }
  return out;
}

/** The import statement that starts at the 1-based line `first`, its lines joined, comments left out: through its closing parenthesis, or while a line ends with a backslash. */
function importStatement(lines: readonly string[], first: number): string {
  let out = "";
  let depth = 0;
  for (let n = first; n <= lines.length; n++) {
    const line = lines[n - 1]!.replace(/#.*$/, "");
    for (const ch of line) depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
    const continued = /\\\s*$/.test(line);
    out += ` ${line.replace(/\\\s*$/, "")}`;
    if (depth <= 0 && !continued) break;
  }
  return out.trim();
}

/** How the must edges stand against the calls seen at runtime, as judged and judged with may edges and without targets that cannot run. */
export type MustVerdicts = {
  asJudged: { right: number; contradicted: number; unseen: number };
  withMay: {
    right: number;
    rightByMay: number;
    rightByConstructor: number;
    rightThroughWrapper: number;
    /** Of `rightThroughWrapper`, the edges whose target only an unsure callee reached: the runtime cannot tell it from a same-named decorated def. */
    throughWrapperUnsure: number;
    notJudged: Record<NotJudgedTarget, number>;
    contradicted: number;
    implicitConfirms: number;
    unseen: number;
  };
};

/**
 * What the second row of must-edge precision reads besides the calls and the may edges: each class's
 * own `__init__` and `__new__`, by the class (`ownConstructors`), and the calls the runtime followed
 * through a decorator's wrapper to the decorated function or method, each with the targets it was
 * followed to, and the ones among them the runtime cannot tell apart (`decoratorWrapperCalls`).
 */
export type MustEvidence = { ownConstructors?: ReadonlyMap<number, readonly number[]>; throughWrapper?: readonly WrapperCall[] };

/** A call followed through a decorator's wrapper: its callees, and of them the `unsure` ones, several same-named decorated defs any of which the wrapper may have called. */
export type WrapperCall = Exclude<RuntimeCall, { unmapped: string }> & { unsure?: readonly number[] };

/**
 * Judges each must edge (`graphLinks`) against the calls seen at runtime from its owner node on its
 * line, a call that spans lines standing on each line of its span. As judged: right when an explicit
 * call there reached its target, or a node that rolls up to the same named symbol (`around`, as
 * runtime edge recall rolls a nested callee up), or when a call there from the same owner was
 * followed through a decorator's wrapper to the target (`evidence.throughWrapper`); contradicted when
 * a call, explicit or implicit, stands there and none of those did; unseen when none stands there. Then each contradicted edge is
 * judged again, the first rule that holds deciding it: right by a may edge when a may edge of the same
 * call, the same owner, line and position, names a target a call there reached, explicit or implicit,
 * after the same roll-up, never when either edge has no position; right by the class's own constructor
 * when the target is a class and a call there, explicit or implicit, reached an `__init__` or `__new__`
 * written in that class itself, never a subclass's or a base's, or the target is such an `__init__` or
 * `__new__` and a call there reached it (`evidence.ownConstructors`); right through its decorator's wrapper when a call there from
 * the same owner was followed through a decorator's wrapper to the target (`evidence.throughWrapper`),
 * counted apart as well when only an unsure callee of those calls is the target (`throughWrapperUnsure`);
 * not judged when its target is never what runs (`cannotRun`); else still contradicted, with the
 * count an implicit call confirms.
 */
export function mustEdgeVerdicts(
  must: readonly CallSiteLink[],
  may: readonly CallSiteLink[],
  explicit: readonly RuntimeCall[],
  implicit: readonly RuntimeCall[],
  around: ReadonlyMap<number, number>,
  cannotRun: ReadonlyMap<number, NotJudgedTarget>,
  evidence: MustEvidence = {},
): MustVerdicts {
  const roll = (id: number) => around.get(id) ?? id;
  const byCaller = <C extends RuntimeCall>(calls: readonly C[]) => {
    const out = new Map<number, Exclude<C, { unmapped: string }>[]>();
    for (const c of calls) if (!("unmapped" in c)) out.set(c.caller, [...(out.get(c.caller) ?? []), c as Exclude<C, { unmapped: string }>]);
    return out;
  };
  const [explicitBy, implicitBy, wrapperBy] = [byCaller(explicit), byCaller(implicit), byCaller(evidence.throughWrapper ?? [])];
  const covers = (c: { line: number; lines?: readonly [number, number] }, line: number) => c.line === line || (c.lines !== undefined && line >= c.lines[0] && line <= c.lines[1]);
  const reaches = (calls: readonly { callees: readonly number[] }[], dst: number) => calls.some((c) => c.callees.some((id) => id === dst || roll(id) === roll(dst)));
  // A may edge pairs with the must edge of its own call: the same owner, line and position. With no position, it pairs with none.
  const site = (g: CallSiteLink) => (g.pos === undefined || g.pos === null ? undefined : `${g.src}:${g.line}:${g.pos}`);
  const mayAt = new Map<string, number[]>();
  for (const m of may) {
    const key = site(m);
    if (key !== undefined) mayAt.set(key, [...(mayAt.get(key) ?? []), m.dst]);
  }
  // Each own __init__ or __new__ is its class's own constructor too: an edge straight to it is right by it when it started.
  const ownCtors = new Set([...(evidence.ownConstructors?.values() ?? [])].flat());
  const constructorsOf = (dst: number): readonly number[] => (ownCtors.has(dst) ? [dst] : (evidence.ownConstructors?.get(dst) ?? []));
  const out: MustVerdicts = {
    asJudged: { right: 0, contradicted: 0, unseen: 0 },
    withMay: { right: 0, rightByMay: 0, rightByConstructor: 0, rightThroughWrapper: 0, throughWrapperUnsure: 0, notJudged: { variable: 0, protocol: 0, abstract: 0, unnamedClass: 0 }, contradicted: 0, implicitConfirms: 0, unseen: 0 },
  };
  for (const g of must) {
    const ex = (explicitBy.get(g.src) ?? []).filter((c) => covers(c, g.line));
    const im = (implicitBy.get(g.src) ?? []).filter((c) => covers(c, g.line));
    if (reaches(ex, g.dst)) {
      out.asJudged.right++;
      out.withMay.right++;
    } else if (ex.length + im.length === 0) {
      out.asJudged.unseen++;
      out.withMay.unseen++;
    } else {
      const through = (wrapperBy.get(g.src) ?? []).filter((c) => covers(c, g.line));
      // The runtime records a call of a decorated def as reaching the decorator's wrapper, which then calls the def: the call reached it.
      if (reaches(through, g.dst)) out.asJudged.right++;
      else out.asJudged.contradicted++;
      const why = cannotRun.get(g.dst);
      const here = [...ex, ...im];
      const key = site(g);
      if (key !== undefined && (mayAt.get(key) ?? []).some((dst) => reaches(here, dst))) out.withMay.rightByMay++;
      else if (constructorsOf(g.dst).some((ctor) => here.some((c) => c.callees.includes(ctor)))) out.withMay.rightByConstructor++;
      else if (reaches(through, g.dst)) {
        out.withMay.rightThroughWrapper++;
        if (!reaches(through.map((c) => ({ callees: c.callees.filter((id) => !(c.unsure ?? []).includes(id)) })), g.dst)) out.withMay.throughWrapperUnsure++;
      }
      else if (why !== undefined) out.withMay.notJudged[why]++;
      else {
        out.withMay.contradicted++;
        if (reaches(im, g.dst)) out.withMay.implicitConfirms++;
      }
    }
  }
  return out;
}

/** Each class's own `__init__` and `__new__`, the methods of those names whose parent is the class itself, by the class. */
export function ownConstructors(db: Database): Map<number, number[]> {
  const rows = db
    .query(`SELECT m.id, m.parent_id AS parent FROM symbols m JOIN symbols c ON c.id = m.parent_id WHERE m.layer = ? AND m.kind = ? AND c.kind = ? AND m.name IN (${[...CONSTRUCTORS].map(() => "?").join(", ")})`)
    .all(BASE_LAYER, NODE_LABELS.method, NODE_LABELS.type, ...CONSTRUCTORS) as { id: number; parent: number }[];
  const out = new Map<number, number[]>();
  for (const r of rows) out.set(r.parent, [...(out.get(r.parent) ?? []), r.id]);
  return out;
}

/**
 * The calls the runtime followed through a decorator's wrapper to a decorated function or method, as
 * the "what uses X" benchmark follows them (uses.ts `throughDecorators`, README "A call of a decorated
 * symbol"): each call seen, explicit or implicit, whose caller maps to a node and which reached a
 * function nested in a repo decorator D of X, with the runtime recording that nested function calling
 * X, given with the functions and methods it was followed to, X among them, and the ones it may have
 * reached, which are also given apart as `unsure` (uses.ts `throughDecorators`). A decorator from outside the repo resolves to no D, so no call is followed through it.
 */
export function decoratorWrapperCalls(db: Database, runtime: RuntimeFile, texts: ReadonlyMap<string, string>, nodes: ReadonlyMap<string, readonly RuntimeNode[]> = runtimeNodes(db)): WrapperCall[] {
  const rows = symbolRows(db);
  const kind = new Map(rows.map((r) => [r.id, r.kind]));
  const seen = seenCalls(runtime.edges, nodes);
  return throughDecorators(seen, rows, rollUp(rows, CONSTRUCTORS), texts).flatMap((c, i) => {
    const before = new Set(seen[i]!.callees);
    const kept = (id: number) => !before.has(id) && ROLLED_FUNCTIONS.has(kind.get(id) ?? "");
    const followed = [...c.callees, ...(c.unsure ?? [])].filter(kept);
    const unsure = (c.unsure ?? []).filter(kept);
    return c.caller === undefined || followed.length === 0 ? [] : [{ caller: c.caller, line: c.line, callees: followed, ...(c.lines === undefined ? {} : { lines: c.lines }), ...(unsure.length === 0 ? {} : { unsure }) }];
  });
}

/** Runtime edge recall of a graph against a runtime answer, per call site and per relation, with the lines that explain it; `texts`, the repo's committed Python files, give import aliases and decorators. */
export function scoreRuntime(
  db: Database,
  runtime: RuntimeFile,
  texts: ReadonlyMap<string, string>,
): { recall: ReturnType<typeof runtimeEdgeRecall>; withMay: ReturnType<typeof runtimeEdgeRecall>; may: MayVerdicts; must: MustVerdicts; relations: ReturnType<typeof runtimeRelationRecall>; detail: string[] } {
  const nodes = runtimeNodes(db);
  const calls = runtimeCalls(runtime.edges, nodes);
  const links = graphCallSiteLinks(db, nodes);
  const around = namedAround(db);
  const recall = runtimeEdgeRecall(calls, links, around);
  // Recall is given twice: by must edges alone, the score of record, and by must and may edges together.
  const mayLinks = graphMayLinks(db, nodes);
  const withMay = runtimeEdgeRecall(calls, [...links, ...mayLinks.map(({ src, line, dst }) => ({ src, line, dst }))], around);
  const ran = ranCalls(runtime.edges, nodes);
  const may = mayEdgeVerdicts(mayLinks, ran, around);
  // The same verdicts per rule that made the may edges, each rule apart.
  const mayRules = [...new Set(mayLinks.map((m) => m.rule ?? "unknown"))].sort();
  const mayByRule = mayRules.map((rule) => {
    const of = mayLinks.filter((m) => (m.rule ?? "unknown") === rule);
    const v = mayEdgeVerdicts(of, ran, around);
    return `may edges, rule ${rule}: ${of.length}; on lines the tests ran, ${v.confirmed} confirmed and ${v.unconfirmed} unconfirmed, ${format({ n: v.confirmed, of: v.confirmed + v.unconfirmed })} confirmed; ${v.notJudged} on lines no test ran, not judged`;
  });
  // Must-edge precision against the same calls, shown only: as judged, and judged with may edges and without targets that cannot run.
  const must = mustEdgeVerdicts(links, mayLinks, calls, runtimeCalls(runtime.edges, nodes, new Set(["implicit"])), around, targetsThatCannotRun(db, texts), {
    ownConstructors: ownConstructors(db),
    throughWrapper: decoratorWrapperCalls(db, runtime, texts, nodes),
  });
  const w = must.withMay;
  const rightWithMay = w.right + w.rightByMay + w.rightByConstructor + w.rightThroughWrapper;
  const relations = runtimeRelationRecall(calls, links, relationNodes(db));
  const explicit = runtime.edges.filter((e) => e.kind === "explicit");
  const implicit: Causes = {};
  for (const e of runtime.edges) if (e.kind === "implicit") implicit[e.via] = (implicit[e.via] ?? 0) + 1;
  const t = runtime.tests;
  const detail = [
    `runtime: Python ${runtime.python}, tests ${t.passed} passed, ${t.failed} failed, ${t.errored} errored, ${t.skipped} skipped; ${explicit.length} explicit edges, ${runtime.edges.length - explicit.length} implicit (not scored); ${runtime.faults} collector faults`,
    `runtime edge recall: ${recall.n} of ${recall.of} explicit edges that map to nodes, ${recall.rolledUp ?? 0} of them by the named symbol around a nested callee (${recall.n - (recall.rolledUp ?? 0)} without that roll-up), ${recall.otherLine} missed whose two nodes the graph links at another line`,
    `runtime edge recall, must and may edges: ${withMay.n} of ${withMay.of} explicit edges that map to nodes, ${withMay.rolledUp ?? 0} of them by the named symbol around a nested callee (${withMay.n - (withMay.rolledUp ?? 0)} without that roll-up)`,
    `may edges: ${mayLinks.length}; on lines the tests ran, ${may.confirmed} confirmed and ${may.unconfirmed} unconfirmed, ${format({ n: may.confirmed, of: may.confirmed + may.unconfirmed })} confirmed; ${may.notJudged} on lines no test ran, not judged`,
    ...mayByRule,
    `runtime must-edge precision, as judged: ${must.asJudged.right} right, ${must.asJudged.contradicted} contradicted, ${format({ n: must.asJudged.right, of: must.asJudged.right + must.asJudged.contradicted })} right; ${must.asJudged.unseen} unseen, on lines where no call from their node was seen, not judged`,
    `runtime must-edge precision, judged with may edges and without targets that cannot run: ${w.right} right, ${w.rightByMay} right by a may edge, ${w.rightByConstructor} right by the class's own constructor, ${w.rightThroughWrapper} right through its decorator's wrapper (${w.throughWrapperUnsure} of them where the runtime cannot tell the target from a same-named decorated def), ${w.contradicted} still contradicted (${w.implicitConfirms} of them confirmed by an implicit call), ${format({ n: rightWithMay, of: rightWithMay + w.contradicted })} right; ${Object.values(w.notJudged).reduce((a, b) => a + b, 0)} not judged, a target that is never what runs; ${w.unseen} unseen, not judged`,
    ...(Object.keys(NOT_JUDGED_TARGETS) as NotJudgedTarget[]).map((k) => `runtime must edges not judged, ${NOT_JUDGED_TARGETS[k]}: ${w.notJudged[k]}`),
    `runtime relation recall: ${relations.symbols.n} of ${relations.symbols.of} relations between named symbols, ${relations.filePairs.n} of ${relations.filePairs.of} file pairs`,
    ...Object.entries(sortCauses(implicit)).map(([via, n]) => `runtime implicit edges, by ${via}: ${n}`),
    ...Object.entries(recall.unmapped).map(([cause, n]) => `runtime edges unmapped, ${cause}: ${n}`),
  ];
  return { recall, withMay, may, must, relations, detail };
}

/** Why runtime edge recall has no value when the measure is given no runtime answer. */
const NO_RUNTIME = "no runtime calls given";

/** How many missed calls of each cause, and wrong edges, the output shows. */
const EXAMPLES = 3;

function examples(missed: readonly GroundTruthCall[]): string[] {
  const shown = new Map<string, string[]>();
  for (const m of missed) {
    const here = shown.get(m.cause) ?? [];
    if (here.length < EXAMPLES) here.push(`${m.file}:${m.line} \`${m.names[0] ?? ""}\``);
    shown.set(m.cause, here);
  }
  return [...shown].map(([cause, list]) => `missed, ${cause}: ${list.join(", ")}`);
}

/** A few missed types of each cause, `file:start-end`. */
function typeExamples(missed: readonly (GroundTruthType & { file: string })[]): string[] {
  const shown = new Map<string, string[]>();
  for (const t of missed) {
    const here = shown.get(t.cause) ?? [];
    if (here.length < EXAMPLES) here.push(`${t.file}:${t.lines}`);
    shown.set(t.cause, here);
  }
  return [...shown].map(([cause, list]) => `missed type, ${cause}: ${list.join(", ")}`);
}

/** Measures one strategy on the repo at `sha`; recall against the calls of the repo's tests too, when `runtime` holds them. */
export async function measurePython(repoDir: string, sha: string, strategy: Strategy, runtime?: RuntimeFile): Promise<Measured & { groundTruth: string }> {
  return withGraph(repoDir, sha, BUILD[strategy], async (db, graphMs) => {
    // A type-based resolution graph whose Python fell back to the built-in rules is no measure of type-based resolution. The note
    // names, per part, the languages it is about: `python, …: why`; a part about what pyright's
    // answers rest on, such as which environment it read, is no fallback.
    const note = layerNoteParts(layerRow(db, BASE_LAYER)?.strategy_note ?? null)
      .find((part) => part.endsWith(NAME_BASED_FALLBACK) && part.split(":")[0]!.split(", ").some((lang) => LANGUAGES.has(lang as SourceLanguage)));
    if (strategy === "typeBased" && note !== undefined) throw new Error(`type-based resolution was not built: ${note}`);
    const t = performance.now();
    const texts = languageTexts(repoDir, sha, LANGUAGES);
    const ref = pythonGroundTruth(texts);
    const { functions, types: typeGroundTruth, calls, errors } = groundTruthCounts(ref);
    // File and type recall: the files Python's parser reads, and every class in them.
    const files = fileRecall(functions.keys(), graphFileNodes(db));
    const types = typeRecall(new Map([...typeGroundTruth].map(([file, list]) => [file, list.map((t) => t.lines)])), graphTypeLines(db, typeGroundTruth.keys(), LANGUAGES));
    const typesMissed = missedTypes(typeGroundTruth, types.missed);
    const read = new Set([...parsedFiles(db)].filter((f) => texts.has(f)));
    const graph = graphCallCounts(db, read);
    // A call in a file Python's parser cannot read has no ground truth to be classified against.
    const scored = new Set([...read].filter((f) => functions.has(f)));
    const scoredGraph = graphCallCounts(db, scored);
    // The edges: pyright's answer at every call site, and at every edge of the graph.
    const edges = graphEdges(db, read);
    const answers = await checkerAnswers(repoDir, sha, texts, ref, edges);
    // Type-based resolution's edges are pyright's, so the second judge judges them, asked at each edge alone.
    const judging = strategy === "typeBased" ? await checkerAnswers(repoDir, sha, texts, ref, edges, { tool: judgeDeclarations, sites: false }) : answers;
    const judge = strategy === "typeBased" ? JUDGE : `pyright ${CHECKER_VERSION}`;
    const nodes = namedNodes(db, texts);
    const verdicts = { right: 0, sameVariable: [] as string[], wrong: [] as string[], notJudged: [] as string[], notWritten: [] as string[], calledValue: [] as string[], constructionRuns: [] as string[], enclosingDef: [] as string[], decoratorWrapper: [] as string[] };
    for (const edge of edges) {
      const v = verdictOf(edge, judging, nodes, strategy === "typeBased" ? { resolution: "typeBased", other: answers } : NAME_BASED);
      const at = `${edge.file}:${edge.line} \`${edge.name}\``;
      if (v === "right") verdicts.right++;
      else if (v === CALLED_VALUE) verdicts.calledValue.push(at);
      else if (v === CONSTRUCTION_RUNS) verdicts.constructionRuns.push(at);
      else if (v === ENCLOSING_DEF) verdicts.enclosingDef.push(at);
      else if (v === DECORATOR_WRAPPER) verdicts.decoratorWrapper.push(at);
      else if (v === SAME_VARIABLE) {
        verdicts.right++;
        verdicts.sameVariable.push(at);
      } else if (v === "not judged") {
        const a = judging.get(placeKey(edge.file, edge.pos));
        (a !== undefined && !a.answered && a.notWritten === true ? verdicts.notWritten : verdicts.notJudged).push(at);
      } else {
        const said = (a: CheckerAnswer | undefined) =>
          a?.answered === true ? [...a.nodes.map((n) => `${n.file}:${n.line} ${n.name}`), ...(a.nameMismatch > 0 ? [`${a.nameMismatch} node${a.nameMismatch === 1 ? "" : "s"} of another name than the one called`] : []), ...(a.inRepo > a.nodes.length + a.nameMismatch ? ["a declaration in the repo that is no node"] : []), ...(a.outside > 0 ? ["outside the repo"] : [])].join(" | ") : "no answer";
        const key = placeKey(edge.file, edge.pos);
        verdicts.wrong.push(`${at} -> ${edge.dst}:${edge.start}-${edge.end} ${edge.dstName}; ${judge}: ${said(judging.get(key))}${strategy === "typeBased" ? `; pyright: ${said(answers.get(key))}` : ""}`);
      }
    }
    const groundTruth = groundTruthEdges(ref, answers, scored);
    const byGroundTruth = edgeRecall(groundTruth.calls, edges);
    const byRuntime = runtime === undefined ? null : scoreRuntime(db, runtime, texts);
    const scores: StrategyScores = {
      fileRecall: { n: files.n, of: files.of },
      typeRecall: { n: types.n, of: types.of },
      functionRecall: functionRecall(functions, graphFunctionLines(db, functions.keys(), LANGUAGES)),
      edgePrecision: { n: verdicts.right, of: verdicts.right + verdicts.wrong.length, ...(strategy === "typeBased" ? { note: JUDGED_BY } : {}) },
      resolvedCallSites: resolvedCallSites(graph),
      edgeRecall: { n: byGroundTruth.n, of: byGroundTruth.of },
      runtimeEdgeRecall: byRuntime === null ? { notScored: NO_RUNTIME } : { n: byRuntime.recall.n, of: byRuntime.recall.of },
      runtimeSymbolRecall: byRuntime === null ? { notScored: NO_RUNTIME } : byRuntime.relations.symbols,
      runtimeFilePairRecall: byRuntime === null ? { notScored: NO_RUNTIME } : byRuntime.relations.filePairs,
      classifiedCallSites: classifiedCallSites(calls, scoredGraph.byFunction),
      falseNegativesByCause: byGroundTruth.misses,
      runtimeUnmappedByCause: byRuntime === null ? { notScored: NO_RUNTIME } : byRuntime.recall.unmapped,
    };
    const c = groundTruth.counts;
    const detail = [
      `edge precision, by ${judge}: ${edges.length} edges, ${verdicts.right} right, ${verdicts.wrong.length} wrong, ${verdicts.notJudged.length} not judged (${judge} gives no answer)${verdicts.notJudged.length > 0 ? `, such as ${verdicts.notJudged.slice(0, EXAMPLES).join(", ")}` : ""}, ${verdicts.notWritten.length} not judged (${judge}'s answer is ${NOT_WRITTEN})${verdicts.notWritten.length > 0 ? `, such as ${verdicts.notWritten.slice(0, EXAMPLES).join(", ")}` : ""}, ${verdicts.calledValue.length} ${CALLED_VALUE}${verdicts.calledValue.length > 0 ? `, such as ${verdicts.calledValue.slice(0, EXAMPLES).join(", ")}` : ""}, ${verdicts.constructionRuns.length} ${CONSTRUCTION_RUNS}${verdicts.constructionRuns.length > 0 ? `, such as ${verdicts.constructionRuns.slice(0, EXAMPLES).join(", ")}` : ""}, ${verdicts.enclosingDef.length} ${ENCLOSING_DEF}${verdicts.enclosingDef.length > 0 ? `, such as ${verdicts.enclosingDef.slice(0, EXAMPLES).join(", ")}` : ""}, ${verdicts.decoratorWrapper.length} ${DECORATOR_WRAPPER}${verdicts.decoratorWrapper.length > 0 ? `, such as ${verdicts.decoratorWrapper.slice(0, EXAMPLES).join(", ")}` : ""}`,
      ...(strategy === "typeBased" ? [`edge precision, agreed by same variable: ${verdicts.sameVariable.length} of the ${verdicts.right} right, by another binding of the name in the same scope as the one ${judge} names${verdicts.sameVariable.length > 0 ? `, such as ${verdicts.sameVariable.slice(0, EXAMPLES).join(", ")}` : ""}`] : []),
      `ground truth edges: ${c.sites} calls whose callee is a name, ${groundTruth.calls.length} declared as a node, ${c.misplaced} not where Python's parser places them (not judged), ${c.noAnswer} no answer (not judged), ${c.outside} outside the repo, ${c.noNode} declared in the repo as no node, ${groundTruth.nameMismatch} declared only as a node of another name than the one called`,
      `calls: ${graph.resolved + graph.external + graph.unresolved} with a state, ${graph.resolved} resolved, ${graph.external} external, ${graph.unresolved} unresolved`,
      `files: ${texts.size} Python files read by the page's rules, ${read.size} parsed by the graph, ${errors.length} Python's parser cannot read`,
      ...errors.map((e) => `not read by Python ${ref.version}: ${e}`),
      ...files.missed.slice(0, EXAMPLES).map((f) => `missed file: ${f}`),
      `file recall: ${files.n} of ${files.of}${files.missed.length > 0 ? `, ${files.missed.length} missed` : ""}`,
      ...Object.entries(typeFalseNegativesByCause(typesMissed)).map(([cause, n]) => `types missed, ${cause}: ${n}`),
      ...typeExamples(typesMissed),
      ...verdicts.wrong.map((w) => `wrong edge: ${w}`),
      ...examples(byGroundTruth.missed),
      ...(byRuntime?.detail ?? []),
    ];
    return { scores, ms: { graph: graphMs, groundTruth: Math.round(performance.now() - t) }, detail, groundTruth: `Python ${ref.version} ast, pyright ${CHECKER_VERSION}, type-based resolution's edge precision by ${JUDGE}${runtime === undefined ? "" : `, runtime edge recall by the calls of the repo's tests under Python ${runtime.python}`}` };
  });
}
