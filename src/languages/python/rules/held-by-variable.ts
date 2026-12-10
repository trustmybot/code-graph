/**
 * The held-by-variable rule: a call that resolves to a module-level variable also runs what the
 * variable holds, which the called-value rule proves for the same callee; those nodes are appended
 * after the variable's node, which stays the call's target.
 *
 * Example: `marker = Marker("x")` at module level, then `@marker` on a def, reaches `marker` and
 * `Marker.__call__`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * a module-level variable); README.md, "Calls".
 */
import type { Declaration, Uri } from "../facts.ts";
import { lastNameAt, NODE, type ParseNode } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { boundFunction, MAX_ALIAS_STEPS } from "./shared.ts";

/**
 * A call's answer with the nodes a module-level variable's value runs, appended as must edges
 * (README.md, "Calls"): only for an answer of exactly one node that every declaration pyright
 * gives for it names as a global variable, not as a def or class. The called-value rule
 * (calledValue) is asked for the same callee and declarations, with its proof over every binding
 * of the name in the module unchanged; when it proves nodes of the repo, the variable's node stays
 * the call's target and those nodes follow it, with the may edges the rule gives. An instance's
 * `__call__` is taken only when every binding of the variable constructs it, `x = C(...)`, from
 * the class pyright's type of the callee is, so a value a factory returns or a subclass's
 * instance held under a base class's type adds nothing. Anything else, the value external or
 * unresolved, leaves the answer as it was.
 */
const heldByVariable = (ctx: RuleContext, file: string, callee: ParseNode, decls: readonly Declaration[], answer: ToolAnswer): ToolAnswer => {
  const { facts } = ctx;
  if (!("nodes" in answer) || answer.nodes.length !== 1) return answer;
  const variable = answer.nodes[0];
  const naming = decls.filter((d) => facts.inRepo(d.uri) && facts.nodesOf(d.uri, d.range).includes(variable));
  if (naming.length === 0 || naming.some((d) => facts.declaredAt(d.uri, d.range) !== null)) return answer;
  const held = ctx.calledValue(file, callee, decls);
  if (!("nodes" in held)) return answer;
  const type = facts.typeOf(callee);
  const use = { uri: facts.uriOf(file), node: callee };
  if (type !== undefined && facts.isInstanceType(type) && boundFunction(ctx, decls, MAX_ALIAS_STEPS, use)?.kind !== "function" && !constructedAsTyped(ctx, callee, decls, use)) return answer;
  const added = held.nodes.filter((n) => n !== variable);
  if (added.length === 0) return answer;
  return held.may !== undefined && held.may.length > 0 ? { nodes: [variable, ...added], may: held.may } : { nodes: [variable, ...added] };
};
/** Whether every binding of a called value, each declaration and every binding the syntax shows (syntaxBindings), is `x = C(...)` with `C` pyright's definition names as one class of the repo, the class pyright's type of the callee is. */
const constructedAsTyped = (ctx: RuleContext, callee: ParseNode, decls: readonly Declaration[], use: { uri: Uri; node: ParseNode }): boolean => {
  const { facts } = ctx;
  const typed = facts.valueClass(callee);
  if (typed === null) return false;
  const read = facts.syntaxBindings(decls, use);
  if (!read.complete) return false;
  return [...decls, ...read.decls].every((d) => {
    if (!facts.inRepo(d.uri)) return false;
    const value = facts.assignedValue(d.uri, d.range);
    if (value?.nodeType !== NODE.Call) return false;
    const at = lastNameAt(value.d.leftExpr as ParseNode);
    return at !== null && facts.classDeclared(facts.declarationsAt(facts.fileOf(d.uri), at, "definition"))?.index === typed;
  });
};

export const heldByVariableRule: MustEdgeRule = {
  name: "what a module-level variable holds",
  final: false,
  answer: (call, soFar, ctx) => (call.kind === "named" ? heldByVariable(ctx, call.file, call.callee, call.decls, soFar) : NOT_MINE),
};
