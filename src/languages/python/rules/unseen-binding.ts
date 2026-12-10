/**
 * The unseen-binding rule: a call of a name that pyright's definition names as a class of the repo
 * is unresolved when the syntax shows a binding of the name pyright did not give, as the called-value
 * rule leaves such a class; nothing else is asked.
 *
 * Example: `from .testing import Runner as cls` beside `cls = self.runner_class` in one scope, then
 * `cls()`, stays unresolved though pyright names `Runner`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * the bindings read from the syntax, reachable or not).
 */
import type { Declaration } from "../facts.ts";
import { NODE, type ParseNode } from "../syntax.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { boundFunction, classOrImportBinding, MAX_ALIAS_STEPS, UNRESOLVED } from "./shared.ts";

/**
 * Whether a called name pyright's definition names as a class of the repo has a binding pyright
 * did not give: of every binding the syntax shows in the scopes its declarations live in and the
 * scope the name is looked up in, reachable or not (syntaxBindings), one that is none of
 * pyright's declarations, or one no declaration stands for. An import beside other bindings is
 * always such a binding, since pyright gives the class the import brings in; it is no unseen one
 * when every binding read is a class statement or an import and all lead to the same class
 * (bindingsAgreeOnClass).
 */
const boundUnseen = (ctx: RuleContext, file: string, name: ParseNode, decls: readonly Declaration[]): boolean => {
  const { facts } = ctx;
  if (!decls.some((d) => facts.inRepo(d.uri) && facts.declaredAt(d.uri, d.range)?.nodeType === NODE.Class)) return false;
  const use = { uri: facts.uriOf(file), node: name };
  const read = facts.syntaxBindings(decls, use);
  const given = new Set(decls.map(facts.declKey));
  if (read.complete && read.decls.every((d) => given.has(facts.declKey(d)))) return false;
  if (!read.complete || !read.decls.every((d) => classOrImportBinding(ctx, d.uri, d.range))) return true;
  const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
  return bound?.kind !== "class";
};

export const unseenBindingRule: MustEdgeRule = {
  name: "a class name bound where pyright does not see",
  final: true,
  answer: (call, soFar, ctx) =>
    // A class named by a name the syntax binds more than pyright says is unresolved, as the called-value rule leaves it.
    call.kind === "named" && call.callee === call.name && "nodes" in soFar && boundUnseen(ctx, call.file, call.name, call.decls) ? UNRESOLVED : NOT_MINE,
};
