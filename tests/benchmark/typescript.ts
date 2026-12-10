// The benchmark's measure of a TypeScript and JavaScript repo (trustmybot/tmb#244): each strategy's graph
// against the TypeScript compiler, which is the ground truth for functions and for edges. The checks
// are the graph's own: coverage.ts lists the compiler's functions, typescript_edges.ts judges an edge and each
// call state; this file hands it every edge, in the same file or across files, and counts.
import type { Database } from "bun:sqlite";
import ts from "typescript5";
import type { BuildOptions } from "../../src/build.ts";
import { BASE_LAYER } from "../../src/database/db.ts";
import type { SourceLanguage } from "../../src/extract.ts";
import { isBodilessMethod } from "../../src/languages/typescript/compiler.ts";
import { compilerFunctions, coveredLanguage, scriptKind, valueDeclaration } from "../../src/languages/typescript/coverage.ts";
import { checkLayer, type CompilerCall, type CompilerLookup, compilerProgram, commitTexts, type GraphEdge, graphEdges, judge } from "./typescript_edges.ts";
import { graphFileNodes, graphFunctionLines, graphTypeLines, languageTexts, parsedFiles, withGraph } from "./graph.ts";
import { classifiedCallSites, fileRecall, functionRecall, typeRecall, sortCauses, type Causes, type GraphCall, edgeRecall, resolvedCallSites, type GroundTruthCall, type Strategy, type StrategyScores } from "./score.ts";

const LANGUAGES: ReadonlySet<SourceLanguage> = new Set(["typescript", "tsx", "javascript"]);

export const GROUND_TRUTH = `TypeScript compiler ${ts.version}`;

/**
 * The version of the TypeScript ground truth, raised when the ground truth changes what it counts.
 * 2: each file is resolved under the program of the config that owns it, as type-based resolution resolves it.
 * 3: a method that has only a declaration is a function, and a call to it an edge (trustmybot/tmb#367).
 * 4: a function that is a field's or a file-level name's value is paired with that declaration (trustmybot/tmb#321).
 */
export const GROUND_TRUTH_VERSION = 4;

/**
 * How each resolution builds the graph, as the program builds it: type-based resolution uses the compiler code-graph carries,
 * the one the program uses, and nothing is passed in.
 */
const BUILD: Record<Strategy, BuildOptions> = {
  nameBased: { strategy: "name-based" },
  typeBased: { strategy: "type-based" },
};

/**
 * Type-based resolution's edges are made by the very tool that judges them: edge precision is shown, and it is no
 * proof of type-based resolution.
 */
export const SAME_TOOL = "same tool as the ground truth";

/**
 * The kind of code a call is, by its syntax, for the false negatives by cause: how its callee is written,
 * and for a name, how that name is declared. Each kind is a class of the language's syntax; none
 * names a repo or a symbol.
 */
export const CAUSES = {
  direct: "a function's name called directly",
  destructured: "a name bound by destructuring (`const { f } = …`), called",
  data: "a name of data whose value is no function written there, called",
  construct: "a construction by a class's name",
  self: "a method on the object itself (`this`)",
  parent: "a call on the parent (`super`)",
  moduleOrClass: "a method on a module's or class's name",
  written: "a method on a name whose type is written",
  made: "a method on a name made by `new`, its type not written",
  notWritten: "a method on a name whose type is not written",
  otherName: "a method on a name of another kind (a function, an enum member)",
  chain: "a method on an expression (a chain, a call's result, an index)",
  tag: "a tagged template",
} as const;

/** The symbol a name means, through an import to what it imports. */
function symbolOf(name: ts.Node, checker: ts.TypeChecker): ts.Symbol | undefined {
  const sym = checker.getSymbolAtLocation(name);
  if (sym === undefined || (sym.flags & ts.SymbolFlags.Alias) === 0) return sym;
  try {
    return checker.getAliasedSymbol(sym);
  } catch {
    return undefined;
  }
}

/** Declarations that bind a name to a value and may write its type. */
type Typed = ts.ParameterDeclaration | ts.VariableDeclaration | ts.PropertyDeclaration | ts.PropertySignature;
const isTyped = (d: ts.Node): d is Typed => ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertySignature(d);

/** A function or a class written as a value, which is a node of the graph whatever binds it. */
const isFunctionValue = (e: ts.Expression | undefined): boolean => e !== undefined && (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e));

/**
 * Whether a variable, or a name a destructuring binds, is one the whole file can see, exported or
 * not: declared by a statement of the file itself, or a `var` no function holds, in whatever block
 * or loop it is written. A `let` or `const` bound by a loop or a block, a catch's name, and any
 * name bound in a function is a local.
 */
function fileLevel(d: ts.VariableDeclaration | ts.BindingElement): boolean {
  let n: ts.Node = d;
  while (ts.isBindingElement(n) || ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) n = n.parent;
  if (!ts.isVariableDeclaration(n)) return false;
  // A `var` is scoped to the function, static block or namespace around it, else to the file,
  // whatever block or loop it is written in; a `let` or `const` to its own block or loop, and a
  // catch's name to its catch.
  if (ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.BlockScoped) === 0) {
    let scope: ts.Node = n.parent;
    while (!ts.isSourceFile(scope) && !ts.isFunctionLike(scope) && !ts.isClassStaticBlockDeclaration(scope) && !ts.isModuleBlock(scope)) scope = scope.parent;
    return ts.isSourceFile(scope);
  }
  const statement = n.parent.parent;
  return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent);
}

/** How a name a method is called on is declared. */
function receiverCause(name: ts.Identifier, checker: ts.TypeChecker): string {
  const sym = symbolOf(name, checker);
  if (sym === undefined) return CAUSES.notWritten;
  if (sym.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) return CAUSES.moduleOrClass;
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (decl === undefined || ts.isBindingElement(decl) || ts.isShorthandPropertyAssignment(decl)) return CAUSES.notWritten;
  if (!isTyped(decl)) return CAUSES.otherName;
  if (decl.type !== undefined) return CAUSES.written;
  const value = ts.isPropertySignature(decl) ? undefined : decl.initializer;
  return value !== undefined && ts.isNewExpression(value) ? CAUSES.made : CAUSES.notWritten;
}

/** How a name called directly is declared. */
function nameCause(name: ts.Identifier, checker: ts.TypeChecker): string {
  const decl = symbolOf(name, checker)?.declarations?.[0];
  if (decl !== undefined && ts.isBindingElement(decl)) return CAUSES.destructured;
  if (decl !== undefined && ts.isVariableDeclaration(decl) && !isFunctionValue(decl.initializer)) return CAUSES.data;
  return CAUSES.direct;
}

/** The kind of code one call is, by its syntax. Only calls whose callee is a name reach here ({@link declaresANode}). */
export function causeOf(call: CompilerCall, checker: ts.TypeChecker): string {
  const { node } = call;
  if (ts.isTaggedTemplateExpression(node)) return CAUSES.tag;
  let callee: ts.Expression = node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (ts.isIdentifier(callee)) return ts.isNewExpression(node) ? CAUSES.construct : nameCause(callee, checker);
  if (!ts.isPropertyAccessExpression(callee)) return CAUSES.chain;
  const receiver = callee.expression;
  if (receiver.kind === ts.SyntaxKind.ThisKeyword) return CAUSES.self;
  if (receiver.kind === ts.SyntaxKind.SuperKeyword) return CAUSES.parent;
  if (ts.isIdentifier(receiver)) return receiverCause(receiver, checker);
  return CAUSES.chain;
}

/**
 * Whether the compiler declares a call's callee as a node of the graph, by "Node labels" in
 * CODE_GRAPH.md, so an edge could reach it: a callable with a body (a function written as a
 * variable's, a field's or a property's value included), a method that has only a declaration
 * (trustmybot/tmb#367), a type, or a global variable, a name a statement of the file declares, each
 * name a destructuring binds included, and a `var` no function holds. A local is no node: a
 * parameter, or a variable whose value is no function written there, bound inside a callable, or
 * by a `let` or `const` of a loop or a block, or a catch, at the top of the file. Nor is any other signature with no body, a field (Planned), or a property of an
 * object written by a name alone (`{ f }`).
 */
export function declaresANode(call: CompilerCall, checker: ts.TypeChecker): boolean {
  if (call.callee === null) return false;
  return (symbolOf(call.callee, checker)?.declarations ?? []).some((d) => {
    if (ts.isFunctionLike(d)) return ("body" in d && d.body !== undefined) || isBodilessMethod(ts, d);
    if (ts.isClassLike(d)) return true;
    if (ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) return isFunctionValue(d.initializer);
    if (ts.isVariableDeclaration(d)) return isFunctionValue(d.initializer) || fileLevel(d);
    if (ts.isBindingElement(d)) return fileLevel(d);
    return false;
  });
}

/**
 * The TypeScript constructs that are a type, by "Node labels" and its cases in CODE_GRAPH.md:
 * a named shape that holds members. A union, an intersection or a mapped type an alias names, a
 * `declare module "name"` or `declare global` block, and a class with no name are left out.
 */
export const TYPE_CONSTRUCTS = {
  classDeclaration: "a class declaration with a name",
  classExpression: "a class expression bound to a name",
  interface: "an interface",
  enum: "an enum",
  objectAlias: "a type alias of an object literal type",
  namespace: "a namespace (`namespace A`, `module A`), each name of `A.B` its own",
} as const;
export type TypeConstruct = (typeof TYPE_CONSTRUCTS)[keyof typeof TYPE_CONSTRUCTS];

/** A type the compiler finds: its `start-end` lines and the construct that declares it. */
export type CompilerType = { lines: string; construct: TypeConstruct };

/** Whether a class expression is bound to a name: it has its own, or it is a variable's, a field's or a property's value. */
function boundToName(node: ts.ClassExpression): boolean {
  if (node.name !== undefined) return true;
  let at: ts.Node = node;
  let p = node.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) {
    at = p;
    p = p.parent;
  }
  if (ts.isVariableDeclaration(p)) return p.initializer === at && ts.isIdentifier(p.name);
  return (ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.initializer === at;
}

/** Whether an alias names an object literal type, through parentheses. */
function namesObjectType(type: ts.TypeNode): boolean {
  let t = type;
  while (ts.isParenthesizedTypeNode(t)) t = t.type;
  return ts.isTypeLiteralNode(t);
}

/**
 * Each type the TypeScript compiler finds in a file, as `start-end` lines with its construct
 * ({@link TYPE_CONSTRUCTS}), by start line and then end line. A class expression that is a field's or a file-level name's value
 * starts where that declaration starts, as a function written there does.
 */
export function compilerTypes(relPath: string, text: string): CompilerType[] {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind(relPath));
  const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line + 1;
  const out: CompilerType[] = [];
  const add = (from: ts.Node, node: ts.Node, construct: TypeConstruct) => out.push({ lines: `${line(from.getStart(file))}-${line(node.getEnd())}`, construct });
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name !== undefined) add(node, node, TYPE_CONSTRUCTS.classDeclaration);
    else if (ts.isClassExpression(node) && boundToName(node)) add(valueDeclaration(node) ?? node, node, TYPE_CONSTRUCTS.classExpression);
    else if (ts.isInterfaceDeclaration(node)) add(node, node, TYPE_CONSTRUCTS.interface);
    else if (ts.isEnumDeclaration(node)) add(node, node, TYPE_CONSTRUCTS.enum);
    else if (ts.isTypeAliasDeclaration(node) && namesObjectType(node.type)) add(node, node, TYPE_CONSTRUCTS.objectAlias);
    else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name) && (node.flags & ts.NodeFlags.GlobalAugmentation) === 0) add(node, node, TYPE_CONSTRUCTS.namespace);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const span = (t: CompilerType) => t.lines.split("-").map(Number) as [number, number];
  return out.sort((a, b) => span(a)[0] - span(b)[0] || span(a)[1] - span(b)[1]);
}

/** The ground truth's types the graph misses, each with its file and construct, paired back from the missed lines one to one. */
export function missedTypes(groundTruth: ReadonlyMap<string, readonly CompilerType[]>, missed: ReadonlyMap<string, readonly string[]>): (CompilerType & { file: string })[] {
  const out: (CompilerType & { file: string })[] = [];
  for (const [file, lines] of missed) {
    const left = [...(groundTruth.get(file) ?? [])];
    for (const l of lines) {
      const at = left.findIndex((t) => t.lines === l);
      if (at >= 0) out.push({ file, ...left.splice(at, 1)[0]! });
    }
  }
  return out;
}

/** Missed types counted by the construct that declares them, largest first. */
export function typeMissesByConstruct(missed: readonly CompilerType[]): Causes {
  const out: Causes = {};
  for (const t of missed) out[t.construct] = (out[t.construct] ?? 0) + 1;
  return sortCauses(out);
}

/** Every call the graph resolves, in the given files, with the declaration it resolves to. */
function graphCalls(db: Database, files: ReadonlySet<string>): GraphCall[] {
  const rows = db
    .query(
      `SELECT s.path AS file, e.line AS line, e.pos AS pos, e.dst_name AS name, d.path AS dst, d.start_line AS start, d.end_line AS end
         FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.call_state = 'resolved'`,
    )
    .all(BASE_LAYER) as { file: string; line: number; pos: number; name: string; dst: string; start: number | null; end: number | null }[];
  return rows.filter((r) => files.has(r.file)).map((r) => ({ ...r, start: r.start ?? 0, end: r.end ?? r.start ?? 0 }));
}

/** Edge precision's counts: every edge judged, those in the same file apart, and each wrong one with the compiler's answer. */
export type EdgePrecision = { edges: number; sameFile: number; right: number; wrong: string[]; notJudged: { unknown: number; noGroundTruth: number } };

/**
 * Edge precision: every edge of the graph, in the same file or across files, judged against the
 * compiler's answer for the call at the edge's position, the place where the name it calls is
 * written (CODE_GRAPH.md, "Name-based and type-based resolution"). An edge the compiler gives no answer for is
 * counted and not judged.
 */
export function edgePrecision(db: Database, lookup: CompilerLookup): EdgePrecision {
  const edges = graphEdges(db);
  const out: EdgePrecision = { edges: edges.length, sameFile: 0, right: 0, wrong: [], notJudged: { unknown: 0, noGroundTruth: 0 } };
  for (const edge of edges) {
    if (edge.src === edge.dst) out.sameFile++;
    const { verdict, compiler } = judge(edge, lookup);
    if (verdict === "right") out.right++;
    else if (verdict === "wrong") out.wrong.push(`${edge.src}:${edge.line} ${edge.kind} \`${edge.name}\` -> ${edge.dst}:${edge.start}-${edge.end}; the compiler: ${compiler}`);
    else if (verdict === "unknown") out.notJudged.unknown++;
    else out.notJudged.noGroundTruth++;
  }
  return out;
}

/** How many missed calls of each cause the output shows, so a reader can see the kind of code. */
const EXAMPLES_PER_CAUSE = 3;

/** A few missed calls of each cause, `file:line name`. */
function examples(missed: readonly GroundTruthCall[]): string[] {
  const shown = new Map<string, string[]>();
  for (const m of missed) {
    const here = shown.get(m.cause) ?? [];
    if (here.length < EXAMPLES_PER_CAUSE) here.push(`${m.file}:${m.line} \`${m.names[0] ?? ""}\``);
    shown.set(m.cause, here);
  }
  return [...shown].map(([cause, list]) => `missed, ${cause}: ${list.join(", ")}`);
}

/** A few missed types of each construct, `file:start-end`. */
function typeExamples(missed: readonly (CompilerType & { file: string })[]): string[] {
  const shown = new Map<string, string[]>();
  for (const t of missed) {
    const here = shown.get(t.construct) ?? [];
    if (here.length < EXAMPLES_PER_CAUSE) here.push(`${t.file}:${t.lines}`);
    shown.set(t.construct, here);
  }
  return [...shown].map(([construct, list]) => `missed type, ${construct}: ${list.join(", ")}`);
}

export type Measured = { scores: StrategyScores; ms: { graph: number; groundTruth: number }; detail: string[] };

/** Measures one strategy on the repo at `sha`. */
export async function measureTypescript(repoDir: string, sha: string, strategy: Strategy): Promise<Measured> {
  return withGraph(repoDir, sha, BUILD[strategy], (db, graphMs) => {
    const t = performance.now();
    const scope = languageTexts(repoDir, sha, LANGUAGES);
    const groundTruth = new Map([...scope].map(([file, text]) => [file, compilerFunctions(file, text)]));
    const functions = functionRecall(groundTruth, graphFunctionLines(db, scope.keys(), LANGUAGES));
    const files = fileRecall(scope.keys(), graphFileNodes(db));
    const typeGroundTruth = new Map([...scope].map(([file, text]) => [file, compilerTypes(file, text)]));
    const types = typeRecall(new Map([...typeGroundTruth].map(([file, list]) => [file, list.map((t) => t.lines)])), graphTypeLines(db, scope.keys(), LANGUAGES));
    const typesMissed = missedTypes(typeGroundTruth, types.missed);

    const texts = commitTexts(repoDir, sha);
    const program = compilerProgram(repoDir, sha, texts);
    const { calls } = checkLayer(db, program, texts);
    const precision = edgePrecision(db, program.lookup);

    // The ground truth's edges: every call in a file the graph read that the compiler declares in the repo.
    const read = new Set([...parsedFiles(db)].filter((f) => scope.has(f) && coveredLanguage(f) !== null));
    const refCalls: GroundTruthCall[] = [];
    for (const file of read) {
      for (const call of program.calls(file)) {
        const checker = program.checkerOf(file);
        if (call.answer.kind !== "declared" || !declaresANode(call, checker)) continue;
        refCalls.push({ file, line: call.line, pos: call.pos, names: call.names, decls: call.answer.decls, cause: causeOf(call, checker) });
      }
    }
    const byGroundTruth = edgeRecall(refCalls, graphCalls(db, read));
    const groundTruthMs = Math.round(performance.now() - t);

    const scores: StrategyScores = {
      fileRecall: { n: files.n, of: files.of },
      typeRecall: { n: types.n, of: types.of },
      functionRecall: functions,
      edgePrecision: { n: precision.right, of: precision.right + precision.wrong.length, ...(strategy === "typeBased" ? { note: SAME_TOOL } : {}) },
      resolvedCallSites: resolvedCallSites(calls),
      edgeRecall: { n: byGroundTruth.n, of: byGroundTruth.of },
      classifiedCallSites: classifiedCallSites(calls.byFunction.compiler, calls.byFunction.graph, calls.externalWrong.length),
      falseNegativesByCause: byGroundTruth.misses,
    };
    const detail = [
      `edge precision: ${precision.edges} edges, ${precision.sameFile} of them in the same file, ${precision.right} right, ${precision.wrong.length} wrong, not judged ${JSON.stringify(precision.notJudged)}`,
      `calls: ${calls.classified} of ${calls.compiler} with a state, ${calls.resolved} resolved, ${calls.external} external, ${calls.unresolved} unresolved; ${calls.differ.length} functions counted otherwise, ${calls.externalWrong.length} outside calls the compiler declares in the repo`,
      ...files.missed.slice(0, EXAMPLES_PER_CAUSE).map((f) => `missed file: ${f}`),
      `files: ${files.n} of ${files.of} found${files.missed.length > 0 ? `, ${files.missed.length} missed` : ""}`,
      ...Object.entries(typeMissesByConstruct(typesMissed)).map(([construct, n]) => `types missed, ${construct}: ${n}`),
      ...typeExamples(typesMissed),
      ...precision.wrong.map((w) => `wrong edge: ${w}`),
      ...examples(byGroundTruth.missed),
    ];
    return { scores, ms: { graph: graphMs, groundTruth: groundTruthMs }, detail };
  });
}
