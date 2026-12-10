/**
 * The lookup-order rule: a called attribute `recv.attr` whose definition is one def of the repo that
 * a class A defines is what Python's attribute lookup finds walking the method resolution order of
 * the receiver's class, which may stop at a class before A that binds `attr` another way. When one
 * does, the call is answered from those bindings by the called-value rule, and nothing else is asked.
 *
 * Example: `class Sub(Mixin, Base)` where `Mixin` sets `handler = staticmethod(run)`; on an instance
 * of `Sub`, `obj.handler()` is answered from `Mixin`'s binding, not from `Base.handler`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * a class before the receiver's class).
 */
import type { Declaration } from "../facts.ts";
import { nameMangled } from "../overrides.ts";
import { NODE, type ParseNode, scopeBindingNames } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { boundAnswer, boundFunction, MAX_ALIAS_STEPS, UNRESOLVED } from "./shared.ts";

/**
 * Python's attribute lookup for a called attribute `recv.attr` whose answer is one def D of the
 * repo that a class A's own body defines (methodClass): the lookup walks the method resolution
 * order (orderOf) of the receiver's class R, the class pyright's type of `recv` is (valueClass),
 * and stops at the first class that binds `attr`. The bindings of `attr` in the own body of the
 * first class before A on that walk that binds it, R included, as declarations at the names they
 * bind (scopeBindingNames: an assignment, an annotated assignment with a value, an import, a def,
 * any binding the syntax shows, reachable or not); a class outside the repo binds it as
 * outsideBinds reads it, with no declarations. Null when no class before A binds it, so D is what
 * the lookup finds, and when R is no one class of the repo, its order cannot be built or holds no
 * A: the call keeps its answer. A name Python mangles is never looked up across classes.
 */
const nearerBindings = (ctx: RuleContext, callee: ParseNode, decls: readonly Declaration[], answer: ToolAnswer): Declaration[] | null => {
  const { facts } = ctx;
  if (!("nodes" in answer) || answer.nodes.length !== 1) return null;
  const name = callee.d.member.d.value as string;
  if (nameMangled(name)) return null;
  const owner = facts.methodClass(decls, answer.nodes[0]!);
  const receiverClass = owner === null ? null : facts.valueClass(callee.d.leftExpr as ParseNode);
  const order = receiverClass === null ? null : facts.orderOf(receiverClass);
  const at = order === null ? -1 : order.indexOf(owner!);
  if (at === -1) return null;
  for (const cls of order!.slice(0, at)) {
    if (typeof cls === "string") {
      if (facts.outsideBinds(cls, name)) return [];
      continue;
    }
    const syntax = facts.classSyntax(cls);
    if (syntax === undefined) return [];
    const bound = scopeBindingNames(syntax.node).filter((b) => b.name.d.value === name);
    if (bound.length > 0) return bound.map((b) => facts.declOf(syntax.uri, b.name));
  }
  return null;
};
/**
 * The answer for a called attribute from the bindings Python's lookup finds before the def
 * pyright names (nearerBindings), by the called-value rule (calledValue) with those bindings as
 * the callee's declarations. pyright's type of the callee may still be the def's, as when a
 * library types a wrapper by the function it wraps, so a value every binding is read to hold
 * (valueDef, boundFunction's `byValue`) is the answer too, unless a class below the receiver's
 * class rebinds the attribute (reboundBelow). Unresolved when neither proves anything.
 */
const lookedUp = (ctx: RuleContext, file: string, callee: ParseNode, bindings: readonly Declaration[]): ToolAnswer => {
  if (bindings.length === 0) return UNRESOLVED;
  const answer = ctx.calledValue(file, callee, bindings);
  if (answer !== UNRESOLVED) return answer;
  const bound = boundFunction(ctx, bindings, MAX_ALIAS_STEPS, null);
  return bound?.kind === "function" && bound.byValue && !ctx.facts.reboundBelow(file, callee, bindings) ? boundAnswer(ctx, bound) : UNRESOLVED;
};

export const lookupOrderRule: MustEdgeRule = {
  name: "attribute lookup in method resolution order",
  final: true,
  answer: (call, soFar, ctx) => {
    // A class before the def's class in the receiver class's order that binds the attribute another way is what Python's lookup finds.
    const nearer = call.kind === "named" && call.callee.nodeType === NODE.MemberAccess ? nearerBindings(ctx, call.callee, call.decls, soFar) : null;
    return nearer === null || call.kind !== "named" ? NOT_MINE : lookedUp(ctx, call.file, call.callee, nearer);
  },
};
