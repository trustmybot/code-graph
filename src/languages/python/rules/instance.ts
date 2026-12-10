/**
 * The instance rule, a may edge rule: a call that no proof resolves and that has no may edge yet,
 * whose callee pyright types where the call is written as an instance of a class of the repo with
 * `__call__`, may run the `__call__` Python's attribute lookup finds on that class, since calling an
 * instance runs its class's `__call__` (Data model, "Emulating callable objects"). The type names
 * the class where no proof over every binding does; a subclass instance may run its own `__call__`,
 * so the edge is a may edge, and the call stays unresolved.
 *
 * Example: `class Step: def __call__(self, fn): fn()` and `def run(steps: list[Step]): for step in
 * steps: step(save)`: `step(save)` has a may edge to `Step.__call__`, and is its caller, so `fn()`
 * gets a may edge, rule `parameter`, to `save`. Each member of a union that is such an instance
 * gives its class's `__call__`; a value of unknown type or `Any`, an instance of a class outside the
 * repo or with no `__call__`, one whose `__call__` comes from outside the repo or a `Protocol`, and
 * a function or bound method give nothing (shared.ts, instanceCalls).
 *
 * Rule: CODE_GRAPH.md, "Edges on proof".
 */
import type { MayEdgeRule } from "./contract.ts";
import { instanceCalls } from "./shared.ts";

/** The rule of the may edges of a call of a value typed as an instance (CODE_GRAPH.md, "Edges on proof"). */
const INSTANCE_RULE = "instance";

export const instanceRule: MayEdgeRule = {
  name: INSTANCE_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx) => {
    if (call.kind !== "named" || call.site === null || !("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    return instanceCalls(ctx, call.file, call.uri, call.callee);
  },
};
