/**
 * Whether an unresolved call calls a value that code outside the repo produced, the reason
 * `outside-produced` (CODE_GRAPH.md, "The three states of a call site"; README.md beside the
 * TypeScript rules, "Why a call is unresolved"). Read from syntax and the compiler's types alone,
 * never from a name: the callee is
 * 1. the result of a call or a `new` whose callee is declared outside the repo, called in place
 *    (`outside(x)(…)`) or through a name bound once to it, plainly (`const f = outside(x); f()`) or by
 *    destructuring with no default (`const [v, set] = outside(0); set(1)`); or
 * 2. a parameter, never bound again, of an arrow function or a function expression written in place
 *    as an argument of such a call or `new` (`new Outside((done) => done())`).
 * Every signature of the called value is declared outside the repo, and the producing call is handed
 * no argument the compiler has no type for: a signature declared in the repo, or an argument that may
 * hold anything, says the repo may have handed the value in at this call. The call stays unresolved
 * either way, never external: outside code can hand back a function the repo gave it at another call.
 */
import type TS from "typescript5";
import { bindingsOf, type CallSite, onceBoundValue, type RuleContext, unwrapped, valueSymbol } from "./rules/registry.ts";

type Producer = TS.CallExpression | TS.NewExpression;

export function outsideProduced(ctx: RuleContext, site: CallSite): boolean {
  const { ts } = ctx;
  const { checker, node } = site;
  const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  const kind = ts.isNewExpression(node) ? ts.SignatureKind.Construct : ts.SignatureKind.Call;
  if (!signaturesOutside(ctx, checker, callee, kind)) return false;
  const value = unwrapped(ts, callee);
  if (ts.isCallExpression(value) || ts.isNewExpression(value)) return producedOutside(ctx, checker, value);
  if (!ts.isIdentifier(value)) return false;
  const bound = onceBoundValue(ctx, checker, value);
  if (bound !== null) return producedValue(ctx, checker, bound.value);
  const sym = valueSymbol(ts, checker, value);
  const decls = sym?.declarations ?? [];
  const decl = decls[0];
  if (sym === undefined || decls.length !== 1 || decl === undefined) return false;
  if (!ts.isBindingElement(decl) && !ts.isParameter(decl)) return false;
  // A destructured name, or a parameter: the declaration that binds it, through each pattern, none with a default.
  let root: TS.Node = decl;
  while (ts.isBindingElement(root) || ts.isObjectBindingPattern(root) || ts.isArrayBindingPattern(root)) {
    if (ts.isBindingElement(root) && root.initializer !== undefined) return false;
    root = root.parent;
  }
  if (ts.isVariableDeclaration(root)) {
    const initializer = constValue(ts, root);
    return initializer !== null && producedValue(ctx, checker, initializer);
  }
  if (!ts.isParameter(root) || root.initializer !== undefined || root.dotDotDotToken !== undefined) return false;
  return passedParameter(ctx, checker, root, decl as TS.ParameterDeclaration | TS.BindingElement, sym);
}

/** The value of a `const` declared by a statement, a name a `const` cannot bind again; null for anything else. */
function constValue(ts: RuleContext["ts"], decl: TS.VariableDeclaration): TS.Expression | null {
  const list = decl.parent;
  if (!ts.isVariableDeclarationList(list) || !ts.isVariableStatement(list.parent) || (list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) return null;
  return decl.initializer ?? null;
}

/** Whether a value a name is bound to is the result of a call or a `new` of code outside the repo. */
function producedValue(ctx: RuleContext, checker: TS.TypeChecker, bound: TS.Expression): boolean {
  const value = unwrapped(ctx.ts, bound);
  return (ctx.ts.isCallExpression(value) || ctx.ts.isNewExpression(value)) && producedOutside(ctx, checker, value);
}

/**
 * Whether a parameter receives what outside code chooses: one of an arrow function or a function
 * expression written, through parentheses alone, as an argument of a call or a `new` of code outside
 * the repo, and never bound again in that function.
 */
function passedParameter(ctx: RuleContext, checker: TS.TypeChecker, param: TS.ParameterDeclaration, decl: TS.ParameterDeclaration | TS.BindingElement, sym: TS.Symbol): boolean {
  const { ts } = ctx;
  const fn = param.parent;
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
  let written: TS.Node = fn;
  while (ts.isParenthesizedExpression(written.parent)) written = written.parent;
  const call = written.parent;
  if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || !(call.arguments ?? []).some((a) => a === written)) return false;
  return producedOutside(ctx, checker, call) && bindingsOf(ts, checker, decl, sym, fn).length === 0;
}

/** Whether a call or a `new` is of code declared outside the repo, handed no argument the compiler has no type for. */
function producedOutside(ctx: RuleContext, checker: TS.TypeChecker, producer: Producer): boolean {
  const { ts } = ctx;
  const untyped = (e: TS.Expression): boolean => (checker.getTypeAtLocation(e).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
  if ((producer.arguments ?? []).some(untyped)) return false;
  const kind = ts.isNewExpression(producer) ? ts.SignatureKind.Construct : ts.SignatureKind.Call;
  return declaredOutside(ctx, checker, producer.expression, kind);
}

/**
 * Whether a callee is declared outside the repo: a name, a member or a member read by a string key
 * whose symbol's every declaration is outside the repo; or the result of a call that is itself a
 * value outside code produced, as the middle call of `outside(a)(b)(c)`.
 */
function declaredOutside(ctx: RuleContext, checker: TS.TypeChecker, callee: TS.Expression, kind: TS.SignatureKind): boolean {
  const { ts } = ctx;
  const value = unwrapped(ts, callee);
  if (ts.isCallExpression(value) || ts.isNewExpression(value)) return signaturesOutside(ctx, checker, value, kind) && producedOutside(ctx, checker, value);
  const name = ts.isPropertyAccessExpression(value)
    ? value.name
    : ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)
      ? value.argumentExpression
      : ts.isIdentifier(value)
        ? value
        : null;
  if (name === null) return false;
  let sym = checker.getSymbolAtLocation(name);
  if (sym === undefined) return false;
  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const roots = checker.getRootSymbols(sym);
  return roots.length > 0 && roots.every((root) => (root.declarations ?? []).length > 0 && root.declarations!.every((d) => !ctx.inRepo(d.getSourceFile())));
}

/** Whether a value has signatures of the kind, and each is declared outside the repo. */
function signaturesOutside(ctx: RuleContext, checker: TS.TypeChecker, value: TS.Expression, kind: TS.SignatureKind): boolean {
  const signatures = checker.getSignaturesOfType(checker.getTypeAtLocation(value), kind);
  return signatures.length > 0 && signatures.every((s) => s.declaration !== undefined && !ctx.inRepo(s.declaration.getSourceFile()));
}
