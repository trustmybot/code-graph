// The registry of the may edge rules of type-based resolution for TypeScript, TSX and JavaScript
// (README.md beside the TypeScript rules, "May edges"): the list the tool walks. Adding a rule is one
// file in this folder and one line here. The tool imports this file alone of the folder.
import type { MayEdgeRule } from "./contract.ts";
import { localRule } from "./local.ts";
import { memberRule } from "./member.ts";
import { parameterRule } from "./parameter.ts";

export type { Answered, CallSite, MayCandidate, MayEdgeRule, RuleContext } from "./contract.ts";
// What the tool's answer for a function called on the spot reads (tool.ts): the wrappers that pass a value on unchanged, a function's own node, and the named symbol around a node.
export { callerAround, namedSymbolAround, ownNode, unwrapped } from "./value.ts";
// What the reason `outside-produced` reads (produced.ts): a name bound once, the places a name is bound again, and the value a name reads.
export { onceBoundValue } from "./local.ts";
export { bindingsOf, valueSymbol } from "./value.ts";

/**
 * The may edge rules, in the order the tool asks them: a call of a parameter, once every call has
 * its answer, since its candidates are what the callers of the parameter's function pass, and a
 * caller is a call with a must edge to that function, or one whose may edge runs it; then a call of a
 * member that holds a callable, in the same pass, since a stored parameter is followed the same way;
 * then a call of a local bound once, in the same pass, since its value may be a call's result read
 * through the call's must edge, or a parameter followed the same way. The three read calls of
 * different callees, a bare parameter, a member, and a bare name a variable declares. Each rule's
 * name is the label its may edges carry, so it must say which rule made them: a name that is empty,
 * or that two rules share, is refused before any call is asked.
 */
export function mayEdgeRules(): readonly MayEdgeRule[] {
  const rules = [parameterRule, memberRule, localRule];
  const seen = new Set<string>();
  for (const { name } of rules) {
    if (name.trim() === "") throw new Error("a may edge rule's name is empty: give each may edge rule the name its may edges carry");
    if (seen.has(name)) throw new Error(`two may edge rules are named ${JSON.stringify(name)}: give each may edge rule a name of its own`);
    seen.add(name);
  }
  return rules;
}
