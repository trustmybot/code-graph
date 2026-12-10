// The registry of the Python code graph's rules (README.md, "Layout"): the lists the tool walks, and
// the context's answers one rule asks of another. Adding a rule is one file in this folder and one
// line here. The tool imports this file alone of the folder. The modules' rules (modules/contract.ts)
// are given to the lists as an argument, so this folder imports nothing of the modules.
import { attributeRule } from "./attribute.ts";
import { calledConstructionRule } from "./called-construction.ts";
import { calledReturnedRule } from "./called-returned.ts";
import { calledValueRule } from "./called-value.ts";
import { constructionInitRule } from "./construction-init.ts";
import type { MayEdgeRule, MustEdgeRule, RuleContext, ToolContext } from "./contract.ts";
import { definitionRule } from "./definition.ts";
import { heldByVariableRule } from "./held-by-variable.ts";
import { instanceRule } from "./instance.ts";
import { lookupOrderRule } from "./lookup-order.ts";
import { overrideRule } from "./override.ts";
import { parameterRule } from "./parameter.ts";
import { unseenBindingRule } from "./unseen-binding.ts";
import { wrapperRunRule } from "./wrapper-run.ts";

export { type Answered, type MayCandidate, type MayEdgeRule, type MustEdgeRule, type NamedCall, NOT_MINE, type PythonCall, type RuleContext, type ToolContext } from "./contract.ts";
/** The inner call of a call of a call's result, `f(…)(x)`, as the rules read it: the tool lists that call site for the "every call" pass by it. */
export { innerCallOf } from "./shared.ts";

/**
 * The must edge rules, in the order the tool asks them, with the modules' must edge rules in their
 * place: the order of precedence the tool's checks had before they were rules, kept as it was. A
 * call recorded by its callee's text, `C(…)(x)` or `f(…)(x)`, is read by two rules alone: the
 * construction's `__call__` first, then, for what that leaves, what the call returns, last in the
 * list; every rule between is not its rule. Every other call starts from the definition pyright
 * names, which every later rule reads. Then the final rules, each replacing that answer and ending
 * the walk: Python's attribute lookup, where a class nearer in the receiver's order than the def
 * pyright names binds the attribute; a class name the syntax binds more than pyright gives; then
 * the module place, such as the pytest module's called fixture parameter; then, for a callee that
 * is a value, the called value. The module place is there because a module answers what its
 * framework decides at run time, which the code alone does not say: a call the definition, the
 * lookup order and the syntax's bindings have answered is the code's own answer, and no module
 * replaces it; a callee that is a value the called-value rule would otherwise answer from its type,
 * as pyright sees it without the framework, and a module's rule may answer it first. Last the rules
 * that add to the answer, each reading what the one before it gave: what a module-level variable
 * holds, then the `__init__` a construction runs, then the wrapper a decorated def's name holds,
 * then what a decorator line's call returns. No may edge rule of the "each call" pass runs after a
 * final rule.
 */
export function mustEdgeRules(moduleRules: readonly MustEdgeRule[]): readonly MustEdgeRule[] {
  return [
    calledConstructionRule,
    definitionRule,
    lookupOrderRule,
    unseenBindingRule,
    // The module place.
    ...moduleRules,
    calledValueRule,
    heldByVariableRule,
    constructionInitRule,
    wrapperRunRule,
    calledReturnedRule,
  ];
}

/**
 * The may edge rules, in the order the tool asks them: dispatch to an override as each call is
 * answered, after its must edges, which name the method overridden; then a call of a parameter,
 * once every call has its answer, since its candidates are what the callers of the parameter's def
 * pass, and a caller is a call with a must edge, or an override's may edge, to that def; then a
 * call of an attribute, on the same pass, since a stored parameter's candidates are read the same
 * way; then a call of a value typed as an instance, on the same pass, after both, so a call
 * either names candidates for keeps them and gets no `__call__` of the type besides. The modules'
 * may edge rules come after these, each run on its own pass. Each rule's name is the label
 * its may edges carry, so it must say which rule made them: a name that is empty, or that two rules
 * share, is refused before any call is asked.
 */
export function mayEdgeRules(moduleRules: readonly MayEdgeRule[]): readonly MayEdgeRule[] {
  const rules = [overrideRule, parameterRule, attributeRule, instanceRule, ...moduleRules];
  const seen = new Set<string>();
  for (const { name } of rules) {
    if (name.trim() === "") throw new Error("a may edge rule's name is empty: give each may edge rule the name its may edges carry");
    if (seen.has(name)) throw new Error(`two may edge rules are named ${JSON.stringify(name)}: give each may edge rule a name of its own`);
    seen.add(name);
  }
  return rules;
}

/** The rule context: what the tool gives, and the answers one rule asks of another, each from the rule that gives it. */
export function ruleContext(given: ToolContext): RuleContext {
  const ctx: RuleContext = {
    ...given,
    calledValue: (file, callee, decls) => calledValueRule.valueOf(ctx, file, callee, decls),
    constructionInit: (answer) => constructionInitRule.initOf(ctx, answer),
    overridesOf: (file, receiver, decls, must) => overrideRule.overridesOf(ctx, file, receiver, decls, must),
  };
  return ctx;
}
