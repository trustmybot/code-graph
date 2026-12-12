/**
 * The override rule, a may edge rule: a call `recv.m(...)` whose must edge goes to a method `B.m`
 * of the repo may run, by dispatch, each method `m` a class below the receiver's class defines.
 * Those methods are its candidates. The called-value rule asks it through the context
 * (RuleContext.overridesOf) for an alias of a bound method.
 *
 * Example: `class Base: def run(self)` and `class Fast(Base): def run(self)`, then `base.run()`
 * with `base: Base` has a must edge to `Base.run` and a may edge to `Fast.run`.
 *
 * A call pyright answers with a method declared outside the repo, which stays external, may run a
 * repo class's own method of that name the same way: `class Worker(Thread): def run(self)`, then
 * `t.run()` with `t: Thread` has no must edge and a may edge to `Worker.run`.
 *
 * Rule: CODE_GRAPH.md, "Edges on proof".
 */
import type { Declaration } from "../facts.ts";
import { nameMangled, overridesBelow } from "../overrides.ts";
import { lastNameAt, NODE, type ParseNode } from "../syntax.ts";
import type { MayEdgeRule, RuleContext } from "./contract.ts";
import { answerFrom, OVERRIDE_RULE } from "./shared.ts";

/** Whether the receiver of a call `recv.m(...)` picks no subclass: `super()`, a receiver whose declaration is a class, or a name pyright defines nowhere. */
const picksNoSubclass = (ctx: RuleContext, file: string, receiver: ParseNode): boolean => {
  const { facts } = ctx;
  if (receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super") return true;
  const at = lastNameAt(receiver);
  if (at === null) return false;
  const defined = facts.declarationsAt(file, at, "definition");
  return defined.length === 0 || defined.some(facts.isClassDeclaration);
};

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
  if (picksNoSubclass(ctx, file, receiver)) return [];
  return overridesBelow(facts.classesOfRepo(), facts.valueClass(receiver) ?? owner, name, must, facts.classChildrenOfRepo());
};

/** Whether every declaration pyright gives a call's name is a def written directly in a class body: a method. */
const declaredAsMethod = (ctx: RuleContext, decls: readonly Declaration[]): boolean =>
  decls.length > 0 &&
  decls.every((d) => {
    const fn = ctx.facts.declaredAt(d.uri, d.range);
    const cls = fn?.nodeType === NODE.Function ? fn.parent?.parent : undefined;
    return cls !== undefined && cls.nodeType === NODE.Class && cls.d.suite === fn!.parent;
  });

/**
 * The may edges of an external call `recv.m(...)`, whose declarations pyright gives are a method `m`
 * a class outside the repo declares, such as `Thread.run` or `Mapping.__getitem__` (CODE_GRAPH.md,
 * "Edges on proof", edge case 6): when pyright types `recv` as a class S of the repo, each method
 * named `m` defined directly in a class of the repo below S (overridesBelow); else, when it types
 * `recv` as one class O outside the repo, each method named `m` defined directly in a class of the
 * repo whose method resolution order holds O, as orderOf names a class outside the repo by the key
 * of its declarations. Only bases written count, so a `Protocol` counts when a class subclasses it
 * explicitly, never by its structure. None for a name Python mangles, `super().m()`, a receiver
 * whose declaration is a class, or a receiver pyright types as neither. A name no class of the repo
 * defines a method of has no candidate, so pyright is asked nothing for it.
 */
const outsideOverridesOf = (ctx: RuleContext, file: string, receiver: ParseNode, decls: readonly Declaration[], name: string): number[] => {
  const { facts } = ctx;
  if (!facts.methodNamesOfRepo().has(name)) return [];
  if (nameMangled(name) || !declaredAsMethod(ctx, decls) || picksNoSubclass(ctx, file, receiver)) return [];
  const repoClass = facts.valueClass(receiver);
  // No node is the must edge: an external call has none.
  if (repoClass !== null) return overridesBelow(facts.classesOfRepo(), repoClass, name, -1, facts.classChildrenOfRepo());
  const at = lastNameAt(receiver);
  const typed = at === null ? [] : facts.declarationsAt(file, at, "type");
  if (typed.length === 0 || typed.some((d) => facts.inRepo(d.uri)) || !typed.every(facts.isClassDeclaration)) return [];
  const outside = facts.declsKey(typed);
  const candidates = new Set<number>();
  for (const [cls, own] of facts.classesOfRepo()) {
    const methods = own.methods.get(name);
    if (methods !== undefined && facts.orderOf(cls)?.includes(outside)) for (const method of methods) candidates.add(method);
  }
  return [...candidates];
};

/** The override rule, and its may edges for any call `recv.m(...)`, which the called-value rule asks through the context. */
export const overrideRule: MayEdgeRule & { overridesOf: typeof overridesOf } = {
  name: OVERRIDE_RULE,
  pass: "each call",
  // A call of an attribute whose definition is one node: the definition's answer, not what the must edge rules appended to it.
  // Or a call of an attribute that is external, by its definition and by the must edge rules alike.
  candidates: (call, soFar, ctx) => {
    if (call.kind !== "named" || call.callee.nodeType !== NODE.MemberAccess) return [];
    const answer = answerFrom(ctx, call.decls);
    const receiver = call.callee.d.leftExpr as ParseNode;
    if ("state" in answer && answer.state === "external" && "state" in soFar && soFar.state === "external") {
      return outsideOverridesOf(ctx, call.file, receiver, call.decls, call.callee.d.member.d.value as string).map((node) => ({ node, called: null }));
    }
    if (!("nodes" in answer) || answer.nodes.length !== 1) return [];
    // The parameter rule reads this rule's callers itself, by the callee written at the call (parameter.ts, callersOf).
    return overridesOf(ctx, call.file, receiver, call.decls, answer.nodes[0]).map((node) => ({ node, called: null }));
  },
  overridesOf,
};
