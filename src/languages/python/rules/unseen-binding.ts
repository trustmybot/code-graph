/**
 * The unseen-binding rule: a call of a name that pyright's definition names as a class of the repo
 * is unresolved when the syntax shows a binding of the name pyright did not give, as the called-value
 * rule leaves such a class; nothing else is asked. A rebinding through a call that gives its
 * argument back unchanged, `C = decorate(C)`, is no such binding: the name still holds the class,
 * and a call of it is answered with the class, from pyright's definition or, when pyright gives the
 * rebinding beside the class, from the bindings.
 *
 * Example: `from .testing import Runner as cls` beside `cls = self.runner_class` in one scope, then
 * `cls()`, stays unresolved though pyright names `Runner`; `class C: ...` then `C = register(C)`,
 * with `def register(cls): ...; return cls`, then `C()`, resolves to `C`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * the bindings read from the syntax, reachable or not; "A class rebound by a decorator call").
 */
import type { Declaration } from "../facts.ts";
import { NODE, type ParseNode } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type NotMine, type RuleContext } from "./contract.ts";
import { answerFrom, boundFunction, classBinding, MAX_ALIAS_STEPS, UNRESOLVED, writtenAsClass } from "./shared.ts";

/** Whether one of a name's declarations is a class statement of the repo. */
const namesRepoClass = (ctx: RuleContext, decls: readonly Declaration[]): boolean =>
  decls.some((d) => ctx.facts.inRepo(d.uri) && ctx.facts.declaredAt(d.uri, d.range)?.nodeType === NODE.Class);

/**
 * Whether a called name pyright's definition names as a class of the repo has a binding pyright
 * did not give: of every binding the syntax shows in the scopes its declarations live in and the
 * scope the name is looked up in, reachable or not (syntaxBindings), one that is none of
 * pyright's declarations, or one no declaration stands for. An import beside other bindings is
 * always such a binding, since pyright gives the class the import brings in; it is no unseen one
 * when every binding read is a class statement, an import or a rebinding `C = decorate(C)`
 * (classBinding) and all lead to the same class (bindingsAgreeOnClass).
 */
const boundUnseen = (ctx: RuleContext, file: string, name: ParseNode, decls: readonly Declaration[]): boolean => {
  const { facts } = ctx;
  if (!namesRepoClass(ctx, decls)) return false;
  const use = { uri: facts.uriOf(file), node: name };
  const read = facts.syntaxBindings(decls, use);
  const given = new Set(decls.map(facts.declKey));
  if (read.complete && read.decls.every((d) => given.has(facts.declKey(d)))) return false;
  if (!read.complete || !read.decls.every((d) => classBinding(ctx, d.uri, d.range))) return true;
  const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
  return bound?.kind !== "class";
};

/**
 * The class a called name holds when pyright gives, beside a class of the repo, a rebinding of the
 * name through a call that gives its argument back unchanged, `C = decorate(C)` written after
 * `class C` in one module, which the definition rule leaves unresolved as two nodes: every
 * declaration and every binding the syntax shows is a class statement, an import or such a
 * rebinding (classBinding), and all lead to one class (boundFunction). Its answer is what a call of
 * the class gets: the class, and the `__init__` its construction runs when the name is written as
 * only the class's own name can be (Bound's `written`, writtenAsClass). NOT_MINE for anything else.
 */
const reboundClass = (ctx: RuleContext, file: string, callee: ParseNode, decls: readonly Declaration[]): ToolAnswer | NotMine => {
  const { facts } = ctx;
  if (!namesRepoClass(ctx, decls) || !decls.every((d) => facts.inRepo(d.uri) && classBinding(ctx, d.uri, d.range))) return NOT_MINE;
  const use = { uri: facts.uriOf(file), node: callee };
  const read = facts.syntaxBindings(decls, use);
  if (!read.complete || !read.decls.every((d) => classBinding(ctx, d.uri, d.range))) return NOT_MINE;
  const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
  if (bound?.kind !== "class") return NOT_MINE;
  const cls = answerFrom(ctx, [bound.decl]);
  return bound.written && writtenAsClass(ctx, use.uri, callee) ? ctx.constructionInit(cls) : cls;
};

export const unseenBindingRule: MustEdgeRule = {
  name: "a class name bound where pyright does not see",
  final: true,
  answer: (call, soFar, ctx) => {
    if (call.kind !== "named" || call.callee !== call.name) return NOT_MINE;
    // A class named by a name the syntax binds more than pyright says is unresolved, as the called-value rule leaves it.
    if ("nodes" in soFar) return boundUnseen(ctx, call.file, call.name, call.decls) ? UNRESOLVED : NOT_MINE;
    // A class pyright gives beside its rebinding `C = decorate(C)` is the class the name still holds.
    return soFar === UNRESOLVED ? reboundClass(ctx, call.file, call.callee, call.decls) : NOT_MINE;
  },
};
