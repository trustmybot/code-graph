/**
 * The override rule, a may edge rule: a call `recv.m(...)` whose must edge goes to a method `B.m`
 * of the repo may run, by dispatch, each method `m` a class below the receiver's class defines.
 * Those methods are its candidates. The called-value rule asks it through the context
 * (RuleContext.overridesOf) for an alias of a bound method.
 *
 * Example: `class Base: def run(self)` and `class Fast(Base): def run(self)`, then `base.run()`
 * with `base: Base` has a must edge to `Base.run` and a may edge to `Fast.run`.
 *
 * Rule: CODE_GRAPH.md, "Edges on proof".
 */
import type { Declaration } from "../facts.ts";
import { nameMangled, overridesBelow } from "../overrides.ts";
import { lastNameAt, NODE, type ParseNode } from "../syntax.ts";
import type { MayEdgeRule, RuleContext } from "./contract.ts";
import { answerFrom, OVERRIDE_RULE } from "./shared.ts";

/**
 * The may edges of a call `recv.m(...)` whose must edge goes to `B.m`, a method a class of the
 * repo defines (CODE_GRAPH.md, "Edges on proof"): each method named `m` defined directly in a class
 * below the value's class, the class pyright's type evaluator gives as the type of `recv`, else
 * `B`. None for a call the value's class does not pick: `super().m()`, or a receiver whose
 * declaration is a class.
 */
const overridesOf = (ctx: RuleContext, file: string, receiver: ParseNode, decls: readonly Declaration[], must: number): number[] => {
  const { facts } = ctx;
  const name = ctx.input.nodes[must]!.name;
  if (nameMangled(name)) return [];
  const owner = facts.methodClass(decls, must);
  if (owner === null) return [];
  if (receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super") return [];
  const at = lastNameAt(receiver);
  if (at !== null) {
    const defined = facts.declarationsAt(file, at, "definition");
    if (defined.length === 0 || defined.some(facts.isClassDeclaration)) return [];
  }
  return overridesBelow(facts.classesOfRepo(), facts.valueClass(receiver) ?? owner, name, must, facts.classChildrenOfRepo());
};

/** The override rule, and its may edges for any call `recv.m(...)`, which the called-value rule asks through the context. */
export const overrideRule: MayEdgeRule & { overridesOf: typeof overridesOf } = {
  name: OVERRIDE_RULE,
  pass: "each call",
  // A call of an attribute whose definition is one node: the definition's answer, not what the must edge rules appended to it.
  candidates: (call, _soFar, ctx) => {
    if (call.kind !== "named") return [];
    const answer = answerFrom(ctx, call.decls);
    if (!("nodes" in answer) || answer.nodes.length !== 1 || call.callee.nodeType !== NODE.MemberAccess) return [];
    // The parameter rule reads this rule's callers itself, by the callee written at the call (parameter.ts, callersOf).
    return overridesOf(ctx, call.file, call.callee.d.leftExpr as ParseNode, call.decls, answer.nodes[0]).map((node) => ({ node, called: null }));
  },
  overridesOf,
};
