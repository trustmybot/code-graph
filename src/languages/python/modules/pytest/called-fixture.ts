/**
 * The called-fixture rule: a call `p(…)` of a pytest fixture parameter `p`, whose fixture's every
 * value is one def of the repo, resolves to that def, or to the named symbol around it. It reads a
 * callee that is a value, before the called-value rule does.
 *
 * Example: a fixture `def make_user(): return build_user` and a test `def test_x(make_user):
 * make_user()`: the call resolves to `build_user`.
 *
 * Rule: python/README.md, "A called fixture parameter". The pytest module (index.ts) gives the rule
 * what the fixture module read (fixtureFacts), which it holds; the registry of rules asks it in the
 * module place (rules/registry.ts, mustEdgeRules).
 */
import { type CalledFixtures, calledFixtureKey, calledFixtureValues } from "./fixtures.ts";
import type { Def } from "../../facts.ts";
import { valueDef } from "../../decorators.ts";
import { bindsInline, childrenOf, FIXTURE_NODE, NODE, type ParseNode, scopeBindingNames, scopeOf } from "../../syntax.ts";
import type { ToolAnswer } from "../../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "../../rules/contract.ts";
import { calleeIsValue, UNRESOLVED, usedNode } from "../../rules/shared.ts";

/**
 * The called-fixture rule (python/README.md, "A called fixture parameter"): a call `p(…)` of a parameter
 * `p` that the fixture module fills from a fixture F resolves, as a must edge, to the def W every
 * value of F holds (calledFixtureValues, valueDef), by W's own node, or by the named symbol around
 * W when W is nested in a function or is a lambda (usedNode). Only for a call written in the def's own scope, not in a def, lambda, class or
 * comprehension nested in it, and only when the parameter is the name's one binding there: no
 * other binding, no `global` or `nonlocal` naming it anywhere under the def, and no
 * comprehension of the def's own body that binds it. Null otherwise: the call is answered as before.
 */
const calledFixture = (ctx: RuleContext, called: CalledFixtures, file: string, name: ParseNode): ToolAnswer | null => {
  const { facts } = ctx;
  const fn = scopeOf(name);
  if (fn?.nodeType !== NODE.Function) return null;
  let up = name;
  while (up.parent !== fn) up = up.parent!;
  if (up !== fn.d.suite) return null;
  const p = name.d.value as string;
  const bindings = scopeBindingNames(fn).filter((b) => b.name.d.value === p);
  const param = bindings.length === 1 && bindings[0]!.node?.nodeType === FIXTURE_NODE.Parameter ? bindings[0]!.name : null;
  if (param === null || facts.declaredOutside(fn, p) || comprehensionBinds(fn, p)) return null;
  const fact = called.get(calledFixtureKey(file, param.start));
  if (fact === undefined) return null;
  const tree = facts.tree(fact.file);
  const at = tree === undefined ? undefined : facts.nodeAt(tree, fact.offset);
  const fixture = at?.parent;
  if (fixture?.nodeType !== NODE.Function || fixture.d.name !== at) return null;
  const values = calledFixtureValues(fixture);
  if (values === null) return null;
  let held: Def | null = null;
  for (const value of values) {
    const d = valueDef({ file: fact.file, def: fixture }, value, facts);
    if (d === null || (held !== null && (d.def !== held.def || d.file !== held.file))) return null;
    held = d;
  }
  const node = usedNode(ctx, held!);
  return node === null ? null : { nodes: [node] };
};
/** Whether a comprehension written in a def's own body, not in a def, class or lambda nested in it, binds `name` as a target. */
const comprehensionBinds = (fn: ParseNode, name: string): boolean => {
  const visit = (n: ParseNode): boolean => {
    if (n !== fn && (n.nodeType === NODE.Function || n.nodeType === NODE.Class || n.nodeType === NODE.Lambda)) return false;
    if (n.nodeType === NODE.Comprehension && bindsInline(n, name)) return true;
    return childrenOf(n).some(visit);
  };
  return visit(fn.d.suite as ParseNode);
};

/** The called-fixture rule over the fixture each parameter is filled from, as the fixture module read it for one program. */
export const calledFixtureRule = (called: CalledFixtures): MustEdgeRule => ({
  name: "a called fixture parameter",
  final: true,
  answer: (call, soFar, ctx) => {
    // A called fixture parameter is answered before the called-value rule.
    if (call.kind !== "named" || soFar !== UNRESOLVED || !calleeIsValue(ctx, call.decls) || call.callee !== call.name) return NOT_MINE;
    return calledFixture(ctx, called, call.file, call.name) ?? NOT_MINE;
  },
});
