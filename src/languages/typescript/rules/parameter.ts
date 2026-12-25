/**
 * The parameter rule, a may edge rule: a call of a parameter `p` of a function F that no proof
 * resolves may run each function, method or class the repo's callers of F pass for `p`. It runs once
 * every call has its must edges, since F's callers are known only then; the call stays unresolved.
 *
 * Example: `function run(callback) { return callback(); }` with callers `run(alpha)` and
 * `run(beta)`: `callback()` has may edges to `alpha` and `beta`, each "possible, 1 of 2".
 * A call whose may edge runs F is a caller too: `function apply(cb, fn) { cb(fn); }` called as
 * `apply(each, save)` makes `cb(fn)` a caller of `each`, so `fn()` in `each` gets `save`.
 *
 * Rule: CODE_GRAPH.md, "Edges on proof", read for JavaScript in README.md beside the TypeScript
 * rules, "May edges".
 */
import type TS from "typescript5";
import type { CallSite, MayEdgeRule, RuleContext } from "./contract.ts";
import { type Parameter, parameterAt, parameterCandidates } from "./value.ts";

// GitHub Linguist reads a .ts file holding a "<" right before "TS" as a Qt translation file (XML), so a type
// argument never starts with the compiler's namespace here: this name stands in for it.
type AnyNode = TS.Node;

/** The rule of the may edges of a call of a parameter (CODE_GRAPH.md, "Edges on proof"). */
const PARAMETER_RULE = "parameter";

export const parameterRule: MayEdgeRule = {
  name: PARAMETER_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx, answered) => {
    if (!("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    const p = calledParameter(ctx, call);
    return p === null ? [] : parameterCandidates(ctx, p, answered);
  },
};

/** The bare name a call calls, `p(…)`, `(p)(…)`, `new p(…)` or a tag `p\`…\``; null for any other callee. */
function bareCallee(ts: RuleContext["ts"], node: CallSite["node"]): TS.Identifier | null {
  let callee: TS.Expression = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  return ts.isIdentifier(callee) ? callee : null;
}

/** The parameter each call calls, read once per call. */
const parametersRead = new WeakMap<RuleContext, Map<AnyNode, Parameter | null>>();
function calledParameter(ctx: RuleContext, call: CallSite): Parameter | null {
  const known = parametersRead.get(ctx) ?? new Map<AnyNode, Parameter | null>();
  parametersRead.set(ctx, known);
  if (known.has(call.node)) return known.get(call.node)!;
  const id = bareCallee(ctx.ts, call.node);
  const p = id === null ? null : parameterAt(ctx, call.checker, id, call.node);
  known.set(call.node, p);
  return p;
}
