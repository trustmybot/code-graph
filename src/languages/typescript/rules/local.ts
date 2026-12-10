/**
 * The local rule, a may edge rule: a call of a local bound once to a value, `const f = v; f()`, that
 * no proof resolves may run each function, method or class the value reading (value.ts) gives for
 * `v`. It runs once every call has its must edges, since a value may be a call's result, read
 * through the call's proven target, or a parameter followed to its function's callers; the call stays
 * unresolved.
 *
 * Example: `const textOf = reader(opts); textOf(x)`, where `reader` returns an arrow function:
 * `textOf(x)` has a may edge to `reader`, the named symbol that holds that arrow function, "may, 1 of
 * 1". `const log = opts.log ?? print; log(x)` has one to `print`.
 *
 * Rule: CODE_GRAPH.md, "Edges on proof", read for JavaScript in README.md beside the TypeScript
 * rules, "May edges".
 */
import type TS from "typescript5";
import type { CallSite, MayEdgeRule, RuleContext } from "./contract.ts";
import { bindingsOf, valueSymbol, writtenValueCandidates } from "./value.ts";

// GitHub Linguist reads a .ts file holding a "<" right before "TS" as a Qt translation file (XML), so a type
// argument never starts with the compiler's namespace here: this name stands in for it.
type AnyNode = TS.Node;

/** The rule of the may edges of a call of a local that holds a callable (CODE_GRAPH.md, "Edges on proof"). */
const LOCAL_RULE = "local";

/** The value a called local is bound to, with the checker that reads it. */
type BoundValue = { checker: TS.TypeChecker; value: TS.Expression };

export const localRule: MayEdgeRule = {
  name: LOCAL_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx, answered) => {
    if (!("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    const bound = boundValue(ctx, call);
    return bound === null ? [] : writtenValueCandidates(ctx, bound.checker, bound.value, answered);
  },
};

/** The code a declaration's name is bound in: the function, class static block or class field around it, else its file. */
function scopeOf(ts: RuleContext["ts"], n: TS.Node): TS.Node {
  for (let at = n.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionLike(at) && "body" in at && at.body !== undefined) || ts.isClassStaticBlockDeclaration(at) || ts.isPropertyDeclaration(at) || ts.isSourceFile(at)) return at;
  }
  return n.getSourceFile();
}

/**
 * The value the local a call calls is bound to, when it is bound once: the callee is a plain name,
 * `f(…)`, `(f)(…)`, `new f(…)` or a tag ``f`…` ``, declared once by a statement, with no destructuring:
 * - by a `const` with an initializer, that initializer;
 * - by a `let` or `var` with no initializer that is assigned exactly once, `f = v`, in the code that
 *   declares it (not in a function inside it), that assignment's value. Before it the local holds
 *   `undefined`, whose call runs nothing.
 * Null for anything else: a parameter, a destructured name, a loop's or a catch's name, a `let` or
 * `var` with an initializer, one assigned more than once, by a compound assignment, a destructuring
 * or a loop, or in a function inside the declaring code.
 */
function readBoundValue(ctx: RuleContext, call: CallSite): BoundValue | null {
  const { ts } = ctx;
  const { checker, node } = call;
  let callee: TS.Expression = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (!ts.isIdentifier(callee)) return null;
  return onceBoundValue(ctx, checker, callee);
}

/** The value a plain name is bound to when it is bound once, by the rules readBoundValue states; null for anything else. */
export function onceBoundValue(ctx: RuleContext, checker: TS.TypeChecker, callee: TS.Identifier): BoundValue | null {
  const { ts } = ctx;
  const sym = valueSymbol(ts, checker, callee);
  const decls = sym?.declarations ?? [];
  const decl = decls[0];
  if (sym === undefined || decls.length !== 1 || decl === undefined || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return null;
  const list = decl.parent;
  if (!ts.isVariableDeclarationList(list) || !ts.isVariableStatement(list.parent)) return null;
  const kind = list.flags & ts.NodeFlags.BlockScoped;
  if (kind === ts.NodeFlags.Const) return decl.initializer === undefined ? null : { checker, value: decl.initializer };
  if ((kind !== ts.NodeFlags.Let && kind !== 0) || decl.initializer !== undefined) return null;
  const scope = scopeOf(ts, decl);
  const bindings = bindingsOf(ts, checker, decl, sym, scope);
  const only = bindings[0];
  if (bindings.length !== 1 || only === undefined || scopeOf(ts, only.name) !== scope) return null;
  const { binding } = only;
  if (!ts.isBinaryExpression(binding) || binding.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
  let target: TS.Expression = binding.left;
  while (ts.isParenthesizedExpression(target)) target = target.expression;
  return target === only.name ? { checker, value: binding.right } : null;
}

/** The value each call's local is bound to, read once per call. */
const boundRead = new WeakMap<RuleContext, Map<AnyNode, BoundValue | null>>();
function boundValue(ctx: RuleContext, call: CallSite): BoundValue | null {
  const known = boundRead.get(ctx) ?? new Map<AnyNode, BoundValue | null>();
  boundRead.set(ctx, known);
  if (known.has(call.node)) return known.get(call.node)!;
  let bound: BoundValue | null = null;
  try {
    bound = readBoundValue(ctx, call);
  } catch {
    bound = null;
  }
  known.set(call.node, bound);
  return bound;
}
