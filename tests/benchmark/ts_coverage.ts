// The coverage check of trustmybot/tmb#140: every function a second, independent parser finds
// must be one function of the code graph, matched by file and lines, and the graph must hold
// no other. The second parser is the TypeScript 5.9 compiler, at the version code-graph pins for
// type-based resolution, a development dependency of code-graph. It was
// languages/typescript/coverage.ts before the TypeScript build was deleted (docs/RUST_MIGRATION.md,
// step 4), kept as it was so the scores stay step 3's; the file's language now comes from the
// Rust build's Linguist (addon.ts).
import ts from "typescript5";
import type { SourceLanguage } from "../../src/languages/contract.ts";
import { bodilessMethods } from "../../src/languages/typescript/compiler.ts";
import { fileLanguages } from "./addon.ts";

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

/** The modules this check covers, each with its Linguist language and its endings (rust/build/src/languages.rs, LANGUAGES). */
const COVERED: readonly { name: SourceLanguage; linguist: string; endings: readonly string[] }[] = [
  { name: "typescript", linguist: "TypeScript", endings: [".ts", ".mts", ".cts"] },
  { name: "tsx", linguist: "TSX", endings: [".tsx"] },
  { name: "javascript", linguist: "JavaScript", endings: [".js", ".mjs", ".cjs", ".jsx"] },
];

/** A file name's endings, longest first, lowercased: `a.d.ts` has `.d.ts` and `.ts` (rust/linguist/src/table.rs, extensions_of). */
function endingsOf(relPath: string): string[] {
  const segments = (relPath.split(/[\\/]/).pop() ?? "").toLowerCase().split(".").slice(1);
  return segments.map((_, at) => `.${segments.slice(at).join(".")}`);
}

const covering = new Map<string, SourceLanguage | null>();

/**
 * The languages this check covers: TypeScript, TSX and JavaScript. A file is in one when Linguist,
 * reading its name and an empty text, names that language alone, or names it among others and the
 * file's ending is that module's (rust/build/src/languages.rs, module_of_languages).
 */
export function coveredLanguage(relPath: string): SourceLanguage | null {
  const known = covering.get(relPath);
  if (known !== undefined) return known;
  const languages = fileLanguages([[relPath, ""]])[0] ?? [];
  let found: SourceLanguage | null = null;
  if (languages.length === 1) found = COVERED.find((m) => m.linguist === languages[0])?.name ?? null;
  else {
    const endings = endingsOf(relPath);
    const owner = endings.map((e) => COVERED.find((m) => m.endings.includes(e))).find((m) => m !== undefined);
    found = owner !== undefined && languages.includes(owner.linguist) ? owner.name : null;
  }
  covering.set(relPath, found);
  return found;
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
