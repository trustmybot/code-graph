/**
 * The wrapper rule: a call of a decorated def of the repo also runs the wrapper the def's name
 * holds, which the decorator module proves (decoratedWrapper); the named symbol around that wrapper
 * is appended after the def, which stays the call's target.
 *
 * Example: `def logged(f): def wrapper(*a): return f(*a); return wrapper`, then `@logged def
 * save(): ...` and `save()`, reaches `save` and `logged`.
 *
 * Rule: README.md, "A call of a decorated def".
 */
import { decoratedWrapper } from "../decorators.ts";
import type { Declaration } from "../facts.ts";
import { NODE } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { usedNode } from "./shared.ts";

/**
 * A call's answer with the named symbol around the wrapper a decorated def's name holds appended
 * as a must edge (README.md, "A call of a decorated def"): only for an answer of exactly one
 * node that is a def of the repo by its one declaration, so `@overload` stubs, which are several,
 * stay as they are. The wrapper is decoratedWrapper's, by usedNode, so the call written in that
 * same named symbol adds nothing; the def stays the call's target, and nothing is added twice.
 */
const wrapperRun = (ctx: RuleContext, decls: readonly Declaration[], answer: ToolAnswer): ToolAnswer => {
  const { facts } = ctx;
  if (!("nodes" in answer) || answer.nodes.length !== 1 || decls.length !== 1 || !facts.inRepo(decls[0]!.uri)) return answer;
  const declared = facts.declaredAt(decls[0]!.uri, decls[0]!.range);
  if (declared?.nodeType !== NODE.Function || !facts.nodesOf(decls[0]!.uri, decls[0]!.range).includes(answer.nodes[0]!)) return answer;
  const wrapper = decoratedWrapper({ file: facts.fileOf(decls[0]!.uri), def: declared }, facts);
  const node = wrapper === null ? null : usedNode(ctx, wrapper);
  return node === null || answer.nodes.includes(node) ? answer : { ...answer, nodes: [...answer.nodes, node] };
};

export const wrapperRunRule: MustEdgeRule = {
  name: "the wrapper a decorated def's name holds",
  final: false,
  // Every call site runs the wrapper a decorated def's name holds, a decorator line's too: the written
  // call of `@f(args)` and the bare `@g` are calls like any other (CODE_GRAPH.md, "A decorator's calls").
  answer: (call, soFar, ctx) => (call.kind === "named" ? wrapperRun(ctx, call.decls, soFar) : NOT_MINE),
};
