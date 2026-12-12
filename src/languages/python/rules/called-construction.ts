/**
 * The called-construction rule: a call whose callee is a construction, `C(…)(x)` or `m.C(…)(x)`,
 * runs `__call__` on the new instance, and resolves to the `__call__` a called instance of `C`
 * runs, when nothing may make the construction give another value. Not its call when that is not
 * proven: the called-returned rule then reads the call.
 *
 * Example: `class Greeter:` with `def __call__(self, name)`, then `Greeter()("Ada")` resolves to
 * `Greeter.__call__`.
 *
 * It also reads `type(self)(…)` in an instance method of a class C: a call of C or a class below
 * it, with must edges to C and the `__init__` its construction runs and may edges to each class
 * below's own `__init__` (CODE_GRAPH.md, "A call of a class object that may be a subclass").
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * a call of a construction); README.md, "Calls".
 */
import { lastNameAt, type ParseNode } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { classObjectConstruction, innerCallOf, instanceCall, receiverClassObject, UNRESOLVED } from "./shared.ts";

/**
 * The answer for a call whose callee is a construction, `C(…)(x)` or `m.C(…)(x)` (README.md,
 * "Calls"): Python runs `__call__` on the new instance. Only when the inner call's callee is a
 * name or a dotted name whose definition is exactly one class C of the repo (classDeclared),
 * pyright's type of the inner call is an instance of that same class (valueClass), and nothing
 * may make the construction give another value: C gets `__new__` from `object` and its metaclass
 * gets `__call__` from `type`. The answer is then the `__call__` a called instance of C runs
 * (instanceCall), a must edge; unresolved for anything else, a `__call__` outside the repo among
 * them, since the instance holds whatever C's own `__init__` stored. `callee` and `inner` are
 * innerCallOf's.
 */
const calledConstruction = (ctx: RuleContext, file: string, callee: ParseNode, inner: ParseNode): ToolAnswer => {
  const { facts } = ctx;
  const uri = facts.uriOf(file);
  const cls = facts.classDeclared(facts.definitionsAt(uri, facts.positionAt(uri, lastNameAt(callee)!)));
  if (cls === null) return UNRESOLVED;
  const type = facts.typeOf(inner);
  if (type === undefined || !facts.isInstanceType(type) || facts.valueClass(inner) !== cls.index) return UNRESOLVED;
  if (!facts.newFromObject(type)) return UNRESOLVED;
  if (!facts.metaclassCallFromType(type)) return UNRESOLVED;
  const runs = instanceCall(ctx, type);
  return runs === "outside" ? UNRESOLVED : runs;
};

export const calledConstructionRule: MustEdgeRule = {
  name: "a call of a construction",
  final: true,
  answer: (call, _soFar, ctx) => {
    if (call.kind !== "text") return NOT_MINE;
    const chained = innerCallOf(ctx.facts.text(call.uri) as string, call.name, call.recorded);
    if (chained === null) return NOT_MINE;
    // `type(self)(...)` in an instance method calls the method's own class object, not what `type` returns for any value.
    const own = receiverClassObject(ctx, call.file, chained.inner);
    if (own !== null) return classObjectConstruction(ctx, own);
    const constructed = calledConstruction(ctx, call.file, chained.callee, chained.inner);
    return constructed !== UNRESOLVED ? constructed : NOT_MINE;
  },
};
