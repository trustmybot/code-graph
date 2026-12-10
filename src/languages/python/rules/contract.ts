// The two contracts of the Python code graph's rules (README.md, "Layout"), and the context the tool
// gives every rule. A must edge rule reads one call and answers it, or says it is not its call; a
// may edge rule reads one call and the answer the must edge rules gave, and names its candidates.
// The tool walks the registry's lists (registry.ts) and names no rule; a rule names no other rule
// and reaches another rule's answer only through the context. A module's rule (modules/contract.ts)
// meets the same contracts and holds the module's own reading itself: the context names no module.
import type { Declaration, PythonFacts, Uri } from "../facts.ts";
import type { ParseNode } from "../syntax.ts";
import type { MayEdgeRule as MayEdgeRuleName, ToolAnswer, ToolInput } from "../../contract.ts";

/** What a must edge rule says of a call that is not its own: the walk goes on with the answer as it was. */
export const NOT_MINE: unique symbol = Symbol("not mine");
export type NotMine = typeof NOT_MINE;

/**
 * A call of a name, or of an attribute ending in it, written where it is in a file: `name` is the
 * name written at the call's position, `callee` the name or the attribute it ends, and `decls` the
 * declarations pyright's definition gives the name there. `site` is the call written, or the bare
 * decorator `@expr` Python calls with the def or class below; null for an expression read as if it
 * were called there (RuleContext.answerAt).
 */
export type NamedCall = { kind: "named"; file: string; uri: Uri; name: ParseNode; callee: ParseNode; decls: readonly Declaration[]; site: ParseNode | null };

/**
 * A call whose recorded name is not the name written at its position: a call whose callee is no
 * name, which the built-in parser records at its callee's start by its callee's text (`recorded`),
 * such as `f(…)(x)` or `C(…)(x)`.
 */
export type TextCall = { kind: "text"; file: string; uri: Uri; name: ParseNode; recorded: string };

/** A call the rules answer, as the tool read it from the graph's call and pyright's syntax tree. */
export type PythonCall = NamedCall | TextCall;

/**
 * A call site as the "every call" pass lists it: where it is written, what it calls, and `site`,
 * the call written or the bare decorator `@expr`. `callee` is the name or the attribute it ends,
 * as in NamedCall, or, for a call whose callee is a call, `f(…)(x)` or `C(…)(x)`, that inner call.
 */
export type CallSite = Pick<NamedCall, "file" | "uri" | "callee"> & { site: ParseNode };

/**
 * The value a call runs a candidate by, when it runs it itself with the arguments written at the
 * call: `value`, the expression written in `file` that named the candidate, decides the receiver
 * those arguments bind after (a method read through an instance, through its class, a class, an
 * instance); `init` is the `__init__` or `__new__` a class's construction runs, null for none.
 */
export type CalledValue = { file: string; uri: Uri; value: ParseNode; init: number | null };

/**
 * A node a may edge rule names for a call. `called` is the value the call runs it by (CalledValue),
 * or null when the call does not run the node itself with its arguments: the named symbol around a
 * lambda or a nested def passed as a value, which the lambda's or def's own call runs. A node may
 * come more than once, once per value that named it; it is one may edge.
 */
export type MayCandidate = { node: number; called: CalledValue | null };

/**
 * A call the graph recorded at a call site, with the answer every must edge rule and every may edge
 * rule of the call pass gave it, and `called`, the candidates the "every call" pass named for it
 * with the value the call runs each by: what makes the call a caller of that candidate.
 */
export type Answered = { call: CallSite; answer: ToolAnswer; called: readonly MayCandidate[] };

/**
 * A must edge rule. `answer` reads a call, with the answer the rules before it gave (`soFar`,
 * unresolved before any), and gives its own answer or NOT_MINE. A `final` rule's answer is the
 * call's: no rule after it runs, and no may edge rule of the "each call" pass. Any other rule's
 * answer is the answer so far the rules after it read, as a rule that appends a node to it does.
 */
export type MustEdgeRule = {
  /** What it answers, for a reader. */
  name: string;
  final: boolean;
  answer(call: PythonCall, soFar: ToolAnswer, ctx: RuleContext): ToolAnswer | NotMine;
};

/**
 * A may edge rule, by the name its may edges carry (MayEdgeRule in languages/contract.ts): a core
 * rule's name is a constant of its file, a module's rule declares its own, and the registry refuses
 * a name that is empty or that another rule has (registry.ts, mayEdgeRules).
 * `candidates` reads a call and the answer so far and names the nodes it may call; none leaves the
 * answer as it was. Its pass says when it runs: on "each call", as the call is answered, after its
 * must edges; or on "every call", once every call of the graph has its answer, which `answered`
 * then lists, every call site in the graph's order with its answer, a call of a call's result
 * included (empty on the "each call" pass).
 * The "every call" pass is a least fixed point: a may edge a rule of it names makes the call a
 * caller of the candidate, which another call's candidates may follow. The tool asks the pass in
 * rounds, each given `answered` as the round before left it, with the may edges and the called
 * values (Answered's `called`) of every rule of the pass, until a round adds nothing; so a rule of
 * the pass must name no fewer candidates when `answered` holds more, and its outcome may not hang
 * on the order of `answered`. `soFar` is the call's answer before the pass, with the candidates the
 * rules before it in the pass named in the same round. The parameter rule and the attribute rule
 * read `soFar`'s may edges, to name none for a call that already has some, and still name no fewer
 * when `answered` holds more, because no rule before either in the pass names a candidate for a call
 * it reads: the parameter rule reads only a call of a bare name, the attribute rule only a call of
 * an attribute, and the modules' rules run after both (registry.ts, mayEdgeRules). So for them a
 * call's `soFar` holds the same may edges every round, the answer before the pass, and neither the
 * order of the rules nor what a round adds changes what their guard sees. A rule placed before them,
 * or a module's rule, that reads `soFar`'s may edges would have to show the same.
 * The instance rule, after both, reads `soFar`'s may edges too, which then hold what the parameter
 * or the attribute rule named for the call in the same round, and those may grow in a later round.
 * It keeps the fixed point all the same: its candidates depend on the call alone, never on
 * `answered`, and the tool keeps every may edge and called value a round named. Since the two
 * rules before it name no fewer candidates each round, the round it sees none of theirs is the
 * first or none; so whether it names its candidates is decided by the answers before the pass,
 * whatever the order of `answered`, and no later round takes them away or adds others.
 * The tool adds the candidates to the answer's may edges, labelled with the rule's name.
 */
export type MayEdgeRule = {
  name: MayEdgeRuleName;
  pass: "each call" | "every call";
  candidates(call: PythonCall, soFar: ToolAnswer, ctx: RuleContext, answered: readonly Answered[]): readonly MayCandidate[];
};

/**
 * What every rule is given: the facts, the tool's input, and what rules share without naming each
 * other. The tool gives the first part (ToolContext); the registry adds what one rule asks of another.
 */
export type RuleContext = {
  /** Every question a rule asks about the code. */
  facts: PythonFacts;
  /** The graph's files, nodes and calls, as the tool was given them. */
  input: ToolInput;
  /** The named symbol the call being answered is written in (enclosingNamedDef), by its node; null when it is written in none. */
  callOwner(): number | null;
  /**
   * What a call of `callee`, the name `name` or an attribute ending in it, written where it is in
   * a file, resolves to, by every must edge rule and every may edge rule of the "each call" pass:
   * the reading the parameter rule gives an argument as if it were called there.
   */
  answerAt(file: string, uri: Uri, name: ParseNode, callee: ParseNode): ToolAnswer;
  /** The called-value rule's answer for a callee with these declarations (called-value.ts). */
  calledValue(file: string, callee: ParseNode, decls: readonly Declaration[]): ToolAnswer;
  /** An answer with the `__init__` a construction runs appended, by the construction rule (construction-init.ts). */
  constructionInit(answer: ToolAnswer): ToolAnswer;
  /** The override rule's may edges of a call `recv.m(...)` whose must edge goes to `must` (override.ts). */
  overridesOf(file: string, receiver: ParseNode, decls: readonly Declaration[], must: number): number[];
};

/** The part of the context the tool gives: the rest is what rules ask of each other, which the registry adds. */
export type ToolContext = Pick<RuleContext, "facts" | "input" | "callOwner" | "answerAt">;

