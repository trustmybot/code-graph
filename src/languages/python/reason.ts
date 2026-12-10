// Why a Python call the rules left unresolved has no target (README.md, "Why a call is unresolved";
// CODE_GRAPH.md, "The three states of a call site"), read from pyright's own facts at the call, never
// from text. tool.ts asks it once every rule has answered, so no rule reads a reason. It imports the
// facts, the syntax helpers and the contracts, never tool.ts or a rule.
import type { PythonFacts } from "./facts.ts";
import { NODE, type ParseNode } from "./syntax.ts";
import type { PythonCall } from "./rules/registry.ts";
import type { UnresolvedReason } from "../contract.ts";

/**
 * Why an unresolved call has no target, by what pyright gives at it:
 * - a callee that is no name, as `f()(x)` or `h[k]()`: the value it is, a call's result or an
 *   element, is what is called, so indirect;
 * - no declaration for the callee's name: untyped-receiver when it is an attribute of a value whose
 *   type pyright does not know (Unknown or Any, as a module it could not resolve), else
 *   no-declaration;
 * - several declarations of the repo that are nodes, which no proof picks: ambiguous;
 * - declarations of the repo that are no node and no def or class, a variable, a parameter or an
 *   attribute: the call is of the value it holds, so indirect.
 * Undefined, no reason stated, for anything else: a call pyright gives no call for, declarations
 * outside the repo only, or one node a rule refused.
 */
export function unresolvedReason(facts: PythonFacts, call: PythonCall | undefined): UnresolvedReason | undefined {
  if (call === undefined) return undefined;
  if (call.kind === "text") return "indirect";
  const { decls, callee } = call;
  if (decls.length === 0) {
    if (callee.nodeType !== NODE.MemberAccess) return "no-declaration";
    const type = facts.typeOf(callee.d.leftExpr as ParseNode);
    return type !== undefined && facts.isUnknownType(type) ? "untyped-receiver" : "no-declaration";
  }
  const own = decls.filter((d) => facts.inRepo(d.uri));
  if (own.length === 0) return undefined;
  const nodes = new Set(own.flatMap((d) => facts.nodesOf(d.uri, d.range)));
  if (nodes.size > 1) return "ambiguous";
  if (nodes.size === 0 && own.every((d) => facts.declaredAt(d.uri, d.range) === null)) return "indirect";
  return undefined;
}
