/**
 * The definition rule: a call of a name or an attribute is what pyright's definition provider names
 * at it, turned into nodes (answerFrom): resolved when the declarations are exactly one node of the
 * graph, external when every one is outside the repo, unresolved otherwise. Its answer is the answer
 * so far every later rule reads or adds to.
 *
 * Example: `from app.db import connect` then `connect()` resolves to the node of `connect`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("The tool's answer stands").
 */
import { type MustEdgeRule, NOT_MINE } from "./contract.ts";
import { answerFrom } from "./shared.ts";

export const definitionRule: MustEdgeRule = {
  name: "the definition pyright names",
  final: false,
  answer: (call, _soFar, ctx) => (call.kind === "named" ? answerFrom(ctx, call.decls) : NOT_MINE),
};
