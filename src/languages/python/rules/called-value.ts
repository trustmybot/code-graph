/**
 * The called-value rule: a call whose callee is a value, a variable, a parameter or an attribute of
 * the repo that is no node, is answered from the type pyright gives the callee at the call and from
 * every binding of it: one function, an instance's `__call__`, what a direct call of a class gets,
 * or external, each only when the bindings prove it. Other rules ask it through the context
 * (RuleContext.calledValue).
 *
 * Example: `handler = on_save` in a function, then `handler()`, resolves to `on_save`: every
 * binding of `handler` leads there.
 *
 * `cls(…)` in a classmethod of C, `self.__class__(…)` in an instance method of C, and a value
 * declared `type[C]` or `type[Self]` call C or a class below it: must edges to C and the `__init__`
 * its construction runs, may edges to each class below's own `__init__`.
 *
 * Rule: CODE_GRAPH.md, "Type-based resolution per language" ("A called value resolves by its type",
 * "A call of a class object that may be a subclass").
 */
import type { Declaration, Uri } from "../facts.ts";
import { FIXTURE_NODE, NODE, type ParseNode, SIMPLE_ARGUMENT } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { answerFrom, boundAnswer, boundFunction, calleeIsValue, classObjectConstruction, EXTERNAL, functionNode, instanceCall, MAX_ALIAS_STEPS, receiverClassObject, UNRESOLVED, writtenAsClass } from "./shared.ts";

/**
 * The answer for a call whose callee is a value, from the type pyright's evaluator gives the
 * callee where the call is, as it narrows it there, and from the callee's bindings (CODE_GRAPH.md,
 * "A called value resolves by its type"): one function or bound method, the function's node; an
 * instance, the `__call__` its class gives through its method resolution order; a class object,
 * what a direct call of the class gets; external when every declaration the type gives is outside
 * the repo. Unresolved for anything else: a union, Unknown or Any, an overloaded function in the
 * repo, a declaration that is no node. pyright compares functions by signature, so two functions
 * of one signature may come back as one type, and a declared type such as `type[Base]` stands for
 * any subclass: a function or a class is the answer only when every one of the callee's
 * bindings, the declarations the definition provider gives and every binding the syntax shows
 * in their scopes, reachable or not (syntaxBindings), leads through plain aliases to that same
 * function or class (boundFunction). A class leads outside the repo only as external. Any called
 * attribute `recv.attr` the rule answers stays unresolved when a class before the receiver's class
 * in the method resolution order of a class below it binds `attr` (reboundBelow). A function
 * reached by an alias whose last step is `recv.m` gets the may edges the direct call `recv.m()`
 * gets there (overridesOf).
 *
 * External needs the same proof as a must edge. An instance or an overloaded function whose
 * bindings lead through plain aliases to one function of the repo is that function, as an alias
 * of a function a library decorator wrapped in an instance of its own class: never external. A
 * type outside the repo is external only when pyright gave every binding the syntax shows, and an
 * instance only when no binding builds it by a call passed a value not proven outside the repo
 * (builtFromRepoCallable). An instance whose `__call__` comes from a class any callable satisfies
 * (anyCallableSatisfies), such as a value typed `type`, `types.FunctionType` or a Protocol, stays
 * unresolved: neither outside the repo nor the Protocol's own `__call__` is proven.
 */
const calledValue = (ctx: RuleContext, file: string, callee: ParseNode, decls: readonly Declaration[]): ToolAnswer => {
  const answer = calledValueByType(ctx, file, callee, decls);
  if (answer === UNRESOLVED || callee.nodeType !== NODE.MemberAccess) return answer;
  return ctx.facts.reboundBelow(file, callee, decls) ? UNRESOLVED : answer;
};
/** calledValue's answer from the callee's type and bindings, before a class below may rebind a called attribute. */
const calledValueByType = (ctx: RuleContext, file: string, callee: ParseNode, decls: readonly Declaration[]): ToolAnswer => {
  const { facts } = ctx;
  const type = facts.typeOf(callee);
  if (type === undefined || facts.isUnknownType(type)) return UNRESOLVED;
  const use = { uri: facts.uriOf(file), node: callee };
  const declarationsOf = (decls: readonly (Declaration | undefined)[]): Declaration[] | null =>
    decls.length > 0 && decls.every((d) => d !== undefined) ? decls.flatMap((d) => facts.sourcesOf(d!)) : null;
  const outside = (decls: readonly Declaration[] | null): boolean => decls !== null && decls.length > 0 && decls.every((d) => !facts.inRepo(d.uri));
  // A type outside the repo is the answer only when pyright saw every binding the syntax shows.
  const given = new Set(decls.map(facts.declKey));
  const unseen = (): boolean => {
    const read = facts.syntaxBindings(decls, use);
    return !read.complete || read.decls.some((d) => !given.has(facts.declKey(d)));
  };
  if (facts.isFunctionType(type)) {
    const typed = declarationsOf([facts.functionDeclaration(type)]);
    if (typed === null) {
      // A lambda, or a callable type pyright writes with no def, such as `typing.cast`'s: only a value every binding is read to hold.
      const bound = facts.functionDeclaration(type) === undefined ? boundFunction(ctx, decls, MAX_ALIAS_STEPS, use) : null;
      return bound?.kind === "function" && bound.byValue ? boundAnswer(ctx, bound) : UNRESOLVED;
    }
    if (outside(typed)) return unseen() ? UNRESOLVED : EXTERNAL;
    const fn = functionNode(ctx, typed);
    const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
    if (!("nodes" in fn) || bound?.kind !== "function" || bound.node !== fn.nodes[0]) return UNRESOLVED;
    return boundAnswer(ctx, bound);
  }
  if (facts.isOverloadedType(type) || facts.isInstanceType(type)) {
    const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
    if (bound?.kind === "function") return boundAnswer(ctx, bound);
  }
  if (facts.isOverloadedType(type)) {
    return outside(declarationsOf(facts.overloadDeclarations(type))) && !unseen() ? EXTERNAL : UNRESOLVED;
  }
  if (facts.isInstanceType(type)) {
    const runs = instanceCall(ctx, type);
    if (runs !== "outside") return runs;
    return unseen() || builtFromRepoCallable(ctx, decls, use) ? UNRESOLVED : EXTERNAL;
  }
  if (facts.isClassType(type)) {
    const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, use);
    if (bound?.kind === "external") return EXTERNAL;
    if (bound?.kind !== "class") return typedClassObject(ctx, callee, decls);
    // What `C()` gets: the class, and the `__init__` it runs when the class is proven as one class.
    const cls = answerFrom(ctx, [bound.decl]);
    return bound.written && writtenAsClass(ctx, use.uri, callee) ? ctx.constructionInit(cls) : cls;
  }
  // `type[Self]` is a type variable pyright reads as the class it stands for.
  return typedClassObject(ctx, callee, decls);
};

/**
 * The answer for a called value declared as a class object, `k: type[C]` or `k: type[Self]`,
 * whose bindings prove no one class (CODE_GRAPH.md, "A call of a class object that may be a
 * subclass"): the declared type stands for C or any class below it, so the call has must edges to
 * C and the `__init__` its construction runs, and may edges to each class below's own `__init__`
 * (classObjectConstruction). C is the class of the repo pyright's type of the callee is at the
 * call, as it narrows it there, a type variable such as Self read as the class it stands for
 * (valueClass). Only when a declaration of the callee in the repo is written with an annotation
 * (annotated): a type pyright infers from a value, such as an unannotated parameter's default or a
 * call's result, proves nothing. Unresolved for anything else: a union, a class outside the repo.
 */
const typedClassObject = (ctx: RuleContext, callee: ParseNode, decls: readonly Declaration[]): ToolAnswer => {
  const { facts } = ctx;
  if (!decls.some((d) => facts.inRepo(d.uri) && annotated(facts.nameAt(d.uri, d.range)))) return UNRESOLVED;
  if (!facts.isClassObject(callee)) return UNRESOLVED;
  const cls = facts.valueClass(callee);
  return cls === null ? UNRESOLVED : classObjectConstruction(ctx, cls);
};
/** Whether a declared name is written with a type annotation: a parameter `k: T`, a name `k: T` or an attribute `self.k: T`, with a value or without. */
const annotated = (name: ParseNode | null): boolean => {
  if (name === null) return false;
  const parent = name.parent;
  if (parent?.nodeType === FIXTURE_NODE.Parameter) return parent.d.name === name && (parent.d.annotation !== undefined || parent.d.annotationComment !== undefined);
  const target = parent?.nodeType === NODE.MemberAccess && parent.d.member === name ? parent : name;
  return target.parent?.nodeType === FIXTURE_NODE.TypeAnnotation && target.parent.d.valueExpr === target;
};

/**
 * Whether a binding of a called value builds it by a call that is passed a value not proven
 * outside the repo, at any call of a chained call such as `wrap(...)(f)`: a library object built
 * so may run that value, a function or class of the repo among them, when called, so it is not
 * proven outside the repo. Read from the syntax of every binding (syntaxBindings) and pyright's
 * definition of each argument (provenArgument).
 */
const builtFromRepoCallable = (ctx: RuleContext, decls: readonly Declaration[], use: { uri: Uri; node: ParseNode }): boolean => {
  const { facts } = ctx;
  const read = facts.syntaxBindings(decls, use);
  return [...decls, ...read.decls].some((d) => {
    if (!facts.inRepo(d.uri)) return false;
    const value = facts.assignedValue(d.uri, d.range);
    return value !== null && value.nodeType === NODE.Call && !chainArgumentsProven(ctx, facts.fileOf(d.uri), value);
  });
};
/** Whether every argument of a call, and of every call its callee is chained from, is written as a plain or keyword argument that provenArgument takes; a starred argument or a keyword-argument unpacking is not. */
const chainArgumentsProven = (ctx: RuleContext, file: string, expression: ParseNode): boolean => {
  for (let e: ParseNode | undefined = expression; e !== undefined && (e.nodeType === NODE.Call || e.nodeType === NODE.MemberAccess); e = e.d.leftExpr as ParseNode | undefined) {
    if (e.nodeType !== NODE.Call) continue;
    for (const arg of e.d.args as ParseNode[]) {
      if (arg.d.argCategory !== SIMPLE_ARGUMENT || !ctx.facts.provenArgument(file, arg.d.valueExpr as ParseNode)) return false;
    }
  }
  return true;
};

/** The called-value rule, and its answer for any callee, which other rules ask through the context. */
export const calledValueRule: MustEdgeRule & { valueOf: typeof calledValue } = {
  name: "a called value",
  final: true,
  // A callee whose declarations are the repo's and name no node, such as a variable, a parameter or
  // an attribute, is a value: its type is asked, and only then, so a call that resolves asks nothing more.
  answer: (call, soFar, ctx) => {
    if (call.kind !== "named") return NOT_MINE;
    // `self.__class__` is declared on `object` outside the repo, so the rules before answer it external.
    const isClassAttribute = call.callee.nodeType === NODE.MemberAccess && call.callee.d.member.d.value === "__class__";
    if (soFar !== UNRESOLVED && !isClassAttribute) return NOT_MINE;
    // A method's own class object, `cls` in a classmethod or `self.__class__`, proven from the syntax.
    const own = receiverClassObject(ctx, call.file, call.callee);
    if (own !== null) return classObjectConstruction(ctx, own);
    return soFar === UNRESOLVED && calleeIsValue(ctx, call.decls) ? calledValue(ctx, call.file, call.callee, call.decls) : NOT_MINE;
  },
  valueOf: calledValue,
};
