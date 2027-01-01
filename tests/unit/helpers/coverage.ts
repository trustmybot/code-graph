// A copy, for the unit tests, of src/languages/typescript/coverage.ts as the TypeScript build was
// deleted (docs/RUST_MIGRATION.md, step 4): its graph half now reads the Rust core's extraction.
// The coverage check of trustmybot/tmb#140: every function a second, independent parser finds
// must be one function of the code graph, matched by file and lines, and the graph must hold
// no other. The second parser is the TypeScript 5.9 compiler, at the version code-graph pins for type-based resolution, a
// development dependency of code-graph. The check runs in the tests and the benchmark, never in code-graph's commands.
import ts from "typescript5";
import { bodilessMethods } from "../../../src/languages/typescript/compiler.ts";
import { extractFile, type Parsers } from "./extract-native.ts";

type SourceLanguage = "typescript" | "tsx" | "javascript";

const COVERED: Record<string, SourceLanguage> = { ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript" };

const SCRIPT_KIND: Record<string, ts.ScriptKind> = {
  ts: ts.ScriptKind.TS,
  mts: ts.ScriptKind.TS,
  cts: ts.ScriptKind.TS,
  tsx: ts.ScriptKind.TSX,
  js: ts.ScriptKind.JSX,
  mjs: ts.ScriptKind.JS,
  cjs: ts.ScriptKind.JS,
  jsx: ts.ScriptKind.JSX,
};

/** How the compiler reads a file, by its extension. */
export function scriptKind(relPath: string): ts.ScriptKind {
  return SCRIPT_KIND[relPath.slice(relPath.lastIndexOf(".") + 1).toLowerCase()] ?? ts.ScriptKind.TS;
}

/** The languages this check covers: TypeScript, TSX and JavaScript. */
export function coveredLanguage(relPath: string): SourceLanguage | null {
  return COVERED[relPath.slice(relPath.lastIndexOf(".") + 1).toLowerCase()] ?? null;
}

/** Whether a `var` is scoped to the file: no function, static block or namespace holds it. */
function varOfFile(node: ts.Node): boolean {
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if (ts.isSourceFile(p)) return true;
    if (ts.isFunctionLike(p) || ts.isClassStaticBlockDeclaration(p) || ts.isModuleDeclaration(p)) return false;
  }
  return false;
}

/**
 * The declaration a function is the value of, when the graph makes the two one node: a class
 * field, or a name the whole file sees. The compiler lists the function alone, from its arrow or
 * its `function`; the graph's node starts where the declaration starts (CODE_GRAPH.md, "Kinds of
 * symbol: cases"), so the function is paired with that declaration. Null for any other function.
 */
export function valueDeclaration(fn: ts.Node): ts.Node | null {
  let at: ts.Node = fn;
  let p = fn.parent;
  while (p !== undefined && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p))) {
    at = p;
    p = p.parent;
  }
  if (p === undefined) return null;
  if (ts.isPropertyDeclaration(p) && p.initializer === at) return p;
  if (!ts.isVariableDeclaration(p) || p.initializer !== at || !ts.isIdentifier(p.name) || !ts.isVariableDeclarationList(p.parent)) return null;
  const list = p.parent;
  const stmt = ts.isVariableStatement(list.parent) ? list.parent : null;
  const isVar = (list.flags & ts.NodeFlags.BlockScoped) === 0;
  const ofFile = stmt !== null && ts.isSourceFile(stmt.parent) ? true : isVar && varOfFile(list);
  return ofFile ? (stmt ?? list) : null;
}

/** The line a function starts on as the graph counts it: its paired declaration's, else its own. */
export function functionStartLine(file: ts.SourceFile, fn: ts.Node): number {
  return file.getLineAndCharacterOfPosition((valueDeclaration(fn) ?? fn).getStart(file)).line + 1;
}

/**
 * Each function the TypeScript compiler finds, as `start-end` lines: each with a body, and each
 * method that has only a declaration, an overload set of them once, from its first signature to
 * its last (compiler.ts, bodilessMethods). A function that is a field's or a file-level name's
 * value starts at that declaration ({@link valueDeclaration}).
 */
export function compilerFunctions(relPath: string, text: string): string[] {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind(relPath));
  const out: string[] = [];
  const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && "body" in node && node.body !== undefined) {
      out.push(`${functionStartLine(file, node)}-${line(node.getEnd())}`);
    }
    for (const set of bodilessMethods(ts, node)) out.push(`${line(set[0]!.getStart(file))}-${line(set[set.length - 1]!.getEnd())}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out.sort();
}

/**
 * Each field the TypeScript compiler finds, as `start-end` lines (CODE_GRAPH.md, "Kinds of
 * symbol": Field): each property declaration of a class whose value is no function, each
 * parameter property of a constructor, each property of an interface or of an alias of an object
 * type, once for the declarations of one interface and none for one its class declares too, and each
 * variable of a namespace that holds no function. A property declaration whose value is a function is a
 * function, listed by {@link compilerFunctions} instead.
 */
export function compilerFields(relPath: string, text: string): string[] {
  const file = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind(relPath));
  const out: string[] = [];
  const lines = (node: ts.Node) => `${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}-${file.getLineAndCharacterOfPosition(node.getEnd()).line + 1}`;
  const isFunction = (value: ts.Expression | undefined): boolean => {
    let v = value;
    while (v !== undefined && (ts.isParenthesizedExpression(v) || ts.isAsExpression(v) || ts.isSatisfiesExpression(v) || ts.isNonNullExpression(v) || ts.isTypeAssertionExpression(v))) v = v.expression;
    return v !== undefined && (ts.isArrowFunction(v) || ts.isFunctionExpression(v));
  };
  /** The names of the properties a class or an interface of this name declares in the same scope. */
  const seen = new Set<string>();
  const ownedByClass = (holder: ts.InterfaceDeclaration, name: string): boolean =>
    (ts.isSourceFile(holder.parent) || ts.isBlock(holder.parent) || ts.isModuleBlock(holder.parent)) &&
    holder.parent.statements.some((s) => ts.isClassDeclaration(s) && s.name?.text === holder.name.text && s.members.some((m) => m.name?.getText(file) === name));
  const property = (node: ts.PropertySignature): void => {
    const holder = ts.isInterfaceDeclaration(node.parent) ? node.parent : ts.isTypeAliasDeclaration(node.parent.parent) ? node.parent.parent : undefined;
    if (holder === undefined) return;
    const name = node.name.getText(file);
    const key = `${holder.parent.pos} ${holder.name.text} ${name}`;
    if (seen.has(key) || (ts.isInterfaceDeclaration(holder) && ownedByClass(holder, name))) return;
    seen.add(key);
    out.push(lines(node));
  };
  /** The names a variable's own name or pattern binds. */
  const bound = (name: ts.BindingName): number => (ts.isIdentifier(name) ? 1 : name.elements.reduce((n, e) => n + (ts.isBindingElement(e) ? bound(e.name) : 0), 0));
  const variable = (node: ts.VariableDeclaration): void => {
    if (!ts.isVariableDeclarationList(node.parent) || (ts.isIdentifier(node.name) && isFunction(node.initializer))) return;
    const statement = ts.isVariableStatement(node.parent.parent) ? node.parent.parent : node.parent;
    let scope: ts.Node = statement.parent;
    if ((node.parent.flags & ts.NodeFlags.BlockScoped) === 0) while (!ts.isSourceFile(scope) && !ts.isFunctionLike(scope) && !ts.isClassStaticBlockDeclaration(scope) && !ts.isModuleBlock(scope)) scope = scope.parent;
    if (!ts.isModuleBlock(scope) || !ts.isIdentifier(scope.parent.name) || (scope.parent.flags & ts.NodeFlags.GlobalAugmentation) !== 0) return;
    for (let n = bound(node.name); n > 0; n--) out.push(lines(statement));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node)) property(node);
    if (ts.isVariableDeclaration(node)) variable(node);
    if (ts.isPropertyDeclaration(node) && ts.isClassLike(node.parent) && !isFunction(node.initializer)) out.push(lines(node));
    if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) out.push(lines(node));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out.sort();
}

/** Each TypeScript or JavaScript field the code graph's extractor finds, as `start-end` lines. */
export function graphFields(parsers: Parsers, relPath: string, text: string): string[] {
  const lang = coveredLanguage(relPath);
  if (lang === null) throw new Error(`${relPath} is not TypeScript or JavaScript`);
  return extractFile(parsers, relPath, lang, text)
    .symbols.filter((s) => s.kind === "field" && s.lang === undefined)
    .map((s) => `${s.start_line}-${s.end_line}`)
    .sort();
}

/**
 * Each TypeScript or JavaScript function the code graph's extractor finds, as `start-end` lines: the
 * nodes in the file's own language. A node of another language found inside a string, such as an
 * SQL trigger, is not counted: the compiler does not read it (CODE_GRAPH.md, "Benchmark").
 */
export function graphFunctions(parsers: Parsers, relPath: string, text: string): string[] {
  const lang = coveredLanguage(relPath);
  if (lang === null) throw new Error(`${relPath} is not TypeScript or JavaScript`);
  return extractFile(parsers, relPath, lang, text)
    .symbols.filter((s) => (s.kind === "function" || s.kind === "method") && s.lang === undefined)
    .map((s) => `${s.start_line}-${s.end_line}`)
    .sort();
}

/** What one list holds more often than the other, each entry once per extra occurrence. */
export function surplus(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of a) {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    else out.push(x);
  }
  return out;
}
