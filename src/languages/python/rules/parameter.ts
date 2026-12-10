/**
 * The parameter rule, a may edge rule: a call of a parameter `p` of a def F that no proof resolves
 * may run each function, method or class the repo's callers of F pass for `p`. It runs once every
 * call has its must edges, since F's callers are known only then; the call stays unresolved.
 *
 * Example: `def apply(fn): fn()` with callers `apply(save)` and `apply(load)`: `fn()` has may
 * edges to `save` and `load`. `p` bound again only after the call, `def f(value): value =
 * value()`, keeps them; bound before it, or in a loop that holds the call too, it gives none.
 * A call with a may edge to F that runs F itself is a caller too: `def run(cb, fn): cb(fn)` called
 * as `run(each, save)` makes `cb(fn)` a caller of `each`, so `fn()` in `each` gets `save`.
 * The walk from `p` to what F's callers pass is shared with the attribute rule (shared.ts,
 * parameterCandidates).
 *
 * Rule: CODE_GRAPH.md, "Edges on proof".
 */
import type { MayEdgeRule } from "./contract.ts";
import { parameterCandidates, parameterOf } from "./shared.ts";

/** The rule of the may edges of a call of a parameter (CODE_GRAPH.md, "Edges on proof"). */
const PARAMETER_RULE = "parameter";

export const parameterRule: MayEdgeRule = {
  name: PARAMETER_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx, answered) => {
    if (call.kind !== "named" || call.site === null || call.callee !== call.name || !("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    const p = parameterOf(ctx, call.uri, call.name, call.site);
    return p === null ? [] : parameterCandidates(ctx, p, answered);
  },
};
