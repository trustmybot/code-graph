// The contract of the may edge rules of type-based resolution for TypeScript, TSX and JavaScript
// (README.md beside the TypeScript rules, "May edges"), and the context the tool gives every rule.
// A may edge rule reads one call and the answer the compiler gave it, and names its candidates. The
// tool walks the registry's list (registry.ts) and names no rule; a rule names no other rule. The
// must edges stay the tool's own (tool.ts): this folder holds only may edge rules.
import type TS from "typescript5";
import type { MayEdgeRule as MayEdgeRuleName, ToolAnswer, ToolInput } from "../../contract.ts";
import type { TypeScriptModule } from "../compiler.ts";

/** A call the graph holds, as the compiler's syntax tree writes it, with the checker of the program that reads its file. */
export type CallSite = { node: TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression; checker: TS.TypeChecker };

/**
 * A node a may edge rule names for a call. `runs` is whether the call runs the node itself with the
 * arguments written at it, as it runs a function passed by name: what makes the call a caller of the
 * node. The named symbol around an arrow function passed as a value is no node the call runs: the
 * arrow is, so it comes with `runs` false.
 */
export type MayCandidate = { node: number; runs: boolean };

/**
 * A call the graph holds, with the answer the compiler and every may edge rule of the call pass
 * gave it, and `called`, the candidates the "every call" pass named for it that the call runs.
 */
export type Answered = { call: CallSite; answer: ToolAnswer; called: readonly MayCandidate[] };

/**
 * A may edge rule, by the name its may edges carry (MayEdgeRule in languages/contract.ts): a
 * constant of its file; the registry refuses a name that is empty or that another rule has.
 * `candidates` reads a call and the answer so far and names the nodes it may call; none leaves the
 * answer as it was. Its pass says when it runs: on "each call", once the compiler has answered every
 * call, with `answered` empty; or on "every call", given `answered`, every call the graph holds with
 * its answer, in the graph's order.
 * The "every call" pass is a least fixed point: a may edge whose candidate the call runs makes the
 * call a caller of the candidate, which another call's candidates may follow. The tool asks the pass
 * in rounds, each given `answered` as the round before left it, until a round adds nothing; so a rule
 * of the pass must name no fewer candidates when `answered` holds more, and its outcome may not hang
 * on the order of `answered`. `soFar` is the call's answer before the pass, with what the rules before
 * it in the pass named in the same round.
 */
export type MayEdgeRule = {
  name: MayEdgeRuleName;
  pass: "each call" | "every call";
  candidates(call: CallSite, soFar: ToolAnswer, ctx: RuleContext, answered: readonly Answered[]): readonly MayCandidate[];
};

/** What every rule is given: the compiler's module, the tool's input, and the questions about the graph's nodes only the tool can answer. */
export type RuleContext = {
  ts: TypeScriptModule;
  /** The graph's files, nodes and calls, as the tool was given them. */
  input: ToolInput;
  /**
   * The one node of the repo a name written at a place resolves to, by the reading a call of that
   * name there gets, when that node is a function, a method or a class: declared by a function,
   * method or constructor with a body (or a method that has only declarations), a class, or a
   * variable, field or property whose value is a function or a class written there. Null for
   * anything else: no node, several, an accessor, a variable holding any other value.
   */
  callableAt(checker: TS.TypeChecker, name: TS.Identifier | TS.PrivateIdentifier): number | null;
  /**
   * The graph's node of a name whose lines overlap `anchor`'s, in `anchor`'s file: the one such
   * node, or, of several, the one that starts on `anchor`'s first line; null when there is no one.
   */
  nodeNamed(name: string, anchor: TS.Node): number | null;
  /** Whether a file the compiler read is one of the repo's, not of its library or an installed package. */
  inRepo(file: TS.SourceFile): boolean;
  /**
   * Each file of the repo the programs read, once, with the checker of the program that owns it, else
   * of the first program that reads it; read on first ask.
   */
  repoFiles(): readonly { file: TS.SourceFile; checker: TS.TypeChecker }[];
  /** Whether the compiler failed before at a place a rule reads beside its own call: the rule leaves the place out. */
  failedAt(place: TS.Node): boolean;
  /**
   * Records that the compiler threw `error` at such a place. The rule then throws the error on, since
   * the checker cannot be trusted after it, and the tool asks the rule's question again of new
   * programs, with a new context, the place left out.
   */
  failed(place: TS.Node, error: unknown): void;
};
