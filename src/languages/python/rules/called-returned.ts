/**
 * The called-returned rule, for a call of what a call returns and for a decorator line, which run
 * the same proof: a call `f(…)(x)` runs what `f(…)` returned, and resolves to the named symbol
 * around the def `f` is proven to return; a decorator line `@g(args)` runs, with the decorated def,
 * what `g(args)` is proven to return, which is appended after the line's own answer.
 *
 * Example: `def make(): def run(): ...; return run`, then `make()()`, resolves to `make`, the
 * named symbol around `run`; `@register("x")` with `register` returning a nested def reaches it too.
 *
 * Rule: README.md, "What a call returns" and "A call of a decorated def".
 */
import { factoryReturned } from "../decorators.ts";
import { FIXTURE_NODE, NODE, type ParseNode } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { innerCallOf, UNRESOLVED, usedNode } from "./shared.ts";

/**
 * The answer for a call whose callee is a call of a function, `f(…)(x)` or `m.f(…)(x)` (README.md,
 * "Calls"): Python runs what `f(…)` returned. Only when the inner callee resolves to one def G of
 * the repo (DecoratorFacts.calledDef) that is proven to return a def nested in a function, or a
 * lambda (factoryReturned): a must edge to the named symbol around it (usedNode). A step on G's
 * `self` or `cls` is looked up from the class of the instance `m` is (DecoratorFacts.receiverClass).
 * When that class is known, G must also be what Python's lookup of `f` finds on it
 * (DecoratorFacts.attributeDef), since the class may bind `f` nearer than the def pyright names.
 * Unresolved for anything else.
 */
const calledReturned = (ctx: RuleContext, file: string, callee: ParseNode): ToolAnswer => {
  const { facts } = ctx;
  const receiver = facts.receiverClass(file, callee);
  const named = facts.calledDef(file, callee);
  const g = named !== null && receiver !== null && facts.attributeDef(receiver, callee.d.member.d.value as string)?.def !== named.def ? null : named;
  const w = g === null ? null : factoryReturned(g, facts, receiver);
  const node = w === null ? null : usedNode(ctx, w);
  return node === null ? UNRESOLVED : { nodes: [node] };
};
/**
 * A decorator line's call `@g(args)` with the named symbol around the def `g` is proven to return
 * appended as a must edge (README.md, "A call of a decorated def"): Python runs `g(args)`, then
 * its result with the decorated def, so the line runs that def too. Only for a resolved call
 * whose callee resolves to one def G of the repo (DecoratorFacts.calledDef) proven to return a
 * def nested in a function, or a lambda (factoryReturned), by usedNode, so the line written in
 * that same named symbol adds nothing; nothing is added twice.
 */
const decoratorCallRun = (ctx: RuleContext, file: string, callee: ParseNode, answer: ToolAnswer): ToolAnswer => {
  const site = callee.parent;
  if (!("nodes" in answer) || site?.nodeType !== NODE.Call || site.parent?.nodeType !== FIXTURE_NODE.Decorator || site.parent.d.expr !== site) return answer;
  const run = calledReturned(ctx, file, callee);
  if (!("nodes" in run) || answer.nodes.includes(run.nodes[0]!)) return answer;
  return { ...answer, nodes: [...answer.nodes, run.nodes[0]!] };
};

export const calledReturnedRule: MustEdgeRule = {
  name: "what a call returns, and a decorator line",
  final: false,
  answer: (call, soFar, ctx) => {
    // A decorator line `@g(args)` also runs, with the decorated def, what `g(args)` is proven to return.
    if (call.kind === "named") return decoratorCallRun(ctx, call.file, call.callee, soFar);
    const chained = innerCallOf(ctx.facts.text(call.uri) as string, call.name, call.recorded);
    return chained === null ? NOT_MINE : calledReturned(ctx, call.file, chained.callee);
  },
};
