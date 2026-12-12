// What two or more rules of the Python code graph share (README.md, "Layout"): the tool's own
// definition turned into nodes, the node a call proven to run a def is a use of, where every binding
// of a called value leads, the `__call__` a called instance runs, the parameter a called name is,
// the candidates a value written as an argument gives, which the parameter rule and a module's may
// edge rule both read, and the walk from a parameter to what its def's callers pass, which the
// parameter rule and the attribute rule both read. Each takes the rule context first. It imports no rule file, no module and
// never the tool.
import { passedThrough, valueDef } from "../decorators.ts";
import type { Declaration, Def, PyType, Range, Uri } from "../facts.ts";
import { type ClassNode, overridesBelow } from "../overrides.ts";
import { bodyNamedDef, CALLEE_TEXT_MAX, childrenOf, enclosingNamedDef, FIXTURE_NODE, lastNameAt, nestedInFunction, NODE, type ParseNode, scopeBindingNames, scopeOf, SIMPLE_ARGUMENT } from "../syntax.ts";
import type { ToolAnswer } from "../../contract.ts";
import { oneLine } from "../../kit.ts";
import type { Answered, MayCandidate, RuleContext } from "./contract.ts";

export const UNRESOLVED: ToolAnswer = { state: "unresolved" };
export const EXTERNAL: ToolAnswer = { state: "external" };
/** The rule of the may edges of dispatch to an override (CODE_GRAPH.md, "Edges on proof"). */
export const OVERRIDE_RULE = "override";

/** The tool's own definition turned into nodes: unresolved for none, external when every declaration is outside the repo, else the one node the repo's declarations are. */
export const answerFrom = (ctx: RuleContext, decls: readonly Declaration[]): ToolAnswer => {
  const { facts } = ctx;
  if (decls.length === 0) return UNRESOLVED;
  const own = decls.filter((d) => facts.inRepo(d.uri));
  if (own.length === 0) return EXTERNAL;
  const nodes = new Set(own.flatMap((d) => facts.nodesOf(d.uri, d.range)));
  return nodes.size === 1 ? { nodes: [[...nodes][0]!] } : UNRESOLVED;
};

/**
 * The one node a function's declarations are as a named symbol: exactly one declaration, in the
 * repo, of a def held by classes alone up to its file's top, that is a node of the graph. A nested
 * function or a lambda (nestedInFunction) is none, as is anything that is not a function.
 */
export const namedFunctionNode = (ctx: RuleContext, decls: readonly Declaration[]): ToolAnswer => {
  const { facts } = ctx;
  if (decls.length !== 1 || !facts.inRepo(decls[0]!.uri)) return UNRESOLVED;
  const declared = facts.declaredAt(decls[0]!.uri, decls[0]!.range);
  if (declared === null || declared.nodeType !== NODE.Function || nestedInFunction(declared)) return UNRESOLVED;
  const indexes = facts.nodesOf(decls[0]!.uri, decls[0]!.range);
  return indexes.length === 1 ? { nodes: [indexes[0]!] } : UNRESOLVED;
};

/**
 * The named symbol one def or lambda of the repo stands for (CODE_GRAPH.md, "Granularity"): the
 * def's own node when it is a named symbol; else the named symbol around it (enclosingNamedDef),
 * since a nested function reaches other code only through it. Null when there is none.
 */
export const namedSymbolOf = (ctx: RuleContext, d: Def): number | null => {
  const named = nestedInFunction(d.def) ? enclosingNamedDef(d.def) : d.def;
  if (named === null || named.nodeType !== NODE.Function) return null;
  return ctx.facts.nodeNamed(ctx.facts.uriOf(d.file), named.d.name as ParseNode);
};

/**
 * The node a call proven to run one def or lambda of the repo is a use of: its named symbol
 * (namedSymbolOf). Null when there is none, or when a nested def's or lambda's named symbol is the
 * one the call itself is written in (callOwner): a function's call of its own local helper is no edge.
 */
export const usedNode = (ctx: RuleContext, d: Def): number | null => {
  const node = namedSymbolOf(ctx, d);
  return node !== null && nestedInFunction(d.def) && node === ctx.callOwner() ? null : node;
};

/**
 * The one node a function's declarations are: exactly one declaration, in the repo, of a def,
 * as the node a call of it is a use of (usedNode): a named symbol's own node, or the named symbol
 * around a nested def. Anything that is not a def is none.
 */
export const functionNode = (ctx: RuleContext, decls: readonly Declaration[]): ToolAnswer => {
  const { facts } = ctx;
  if (decls.length !== 1 || !facts.inRepo(decls[0]!.uri)) return UNRESOLVED;
  const declared = facts.declaredAt(decls[0]!.uri, decls[0]!.range);
  if (declared === null || declared.nodeType !== NODE.Function) return UNRESOLVED;
  if (!nestedInFunction(declared)) return namedFunctionNode(ctx, decls);
  const node = usedNode(ctx, { file: facts.fileOf(decls[0]!.uri), def: declared });
  return node === null ? UNRESOLVED : { nodes: [node] };
};

/** Whether a callee's declarations are the repo's and name no node, such as a variable, a parameter or an attribute: a value, whose type is asked. */
export const calleeIsValue = (ctx: RuleContext, decls: readonly Declaration[]): boolean => {
  const own = decls.filter((d) => ctx.facts.inRepo(d.uri));
  return own.length > 0 && own.every((d) => ctx.facts.nodesOf(d.uri, d.range).length === 0);
};

/** How many aliases, `f = g` then `h = f`, the bindings of a called value are followed through before it stays unresolved. */
export const MAX_ALIAS_STEPS = 4;

/** An alias step `f = recv.m` of a called value's bindings: where it is written, its receiver, and the declarations pyright's definition gives `m` there. */
type AliasStep = { uri: Uri; receiver: ParseNode; decls: { uri: Uri; range: Range }[] };
/**
 * Where the bindings of a called value lead (boundFunction): one function node, one class declaration, or outside the repo.
 * A class is `written` when every alias step to it binds a module-level variable to the class's name as a call may write
 * it (writtenAsClass), so no subclass or caller can bind another class there: only then may its construction add the
 * `__init__` it runs (constructionInit). A function is `byValue` when every binding reaches it through a call read to give one
 * def or lambda (valueDef), never through a declaration of the def itself.
 */
export type Bound =
  | { kind: "function"; node: number; reachedBy: (AliasStep | null | "declared")[]; byValue: boolean }
  | { kind: "class"; key: string; decl: { uri: Uri; range: Range }; written: boolean }
  | { kind: "external" };

/**
 * The value a declaration binds when it is a plain assignment of a single target, `x = <expr>`,
 * `self.x = <expr>` or `x: T = <expr>`, whose right-hand side is a name or a member access; null
 * for any other declaration: a parameter, a `for` or `with` target, an unpacking, an augmented
 * assignment, a declaration with no value, or a value of another shape. A variable declaration's
 * range is its target's name, the member's name for `self.x` (pyright's binder).
 */
const aliasedValue = (ctx: RuleContext, uri: Uri, range: Range): ParseNode | null => {
  const value = ctx.facts.assignedValue(uri, range);
  return value !== null && (value.nodeType === NODE.Name || value.nodeType === NODE.MemberAccess) ? value : null;
};

/** Whether a declaration binds a plain name of its module's own scope, `K = ...` at the top of a file, not an attribute or a name of a def or class. */
const moduleLevelName = (ctx: RuleContext, d: { uri: Uri; range: Range }): boolean => {
  const name = ctx.facts.nameAt(d.uri, d.range);
  if (name === null || (name.parent?.nodeType === NODE.MemberAccess && name.parent.d.member === name)) return false;
  return scopeOf(name)?.nodeType === NODE.Module;
};
/**
 * Whether an expression names what it calls as only a class's own name can: an attribute of a
 * module, `m.C` (pyright's type of `m` is a module), or a name whose one binding in the scope
 * Python looks it up in, reachable or not (onlyBinding), is a class statement, an import, or an
 * assignment at module level, a variable the called-value rule proves bound to the class; or a
 * name whose several bindings there all lead to the same class (bindingsAgreeOnClass). A name
 * bound there also another way, such as `cls = self.runner_class` beside `from .testing import
 * Runner as cls`, a parameter or a local variable, and an attribute of anything else, an instance,
 * a class, `self` or `cls`, is a place a subclass or a caller may bind another class.
 */
export const writtenAsClass = (ctx: RuleContext, uri: Uri, e: ParseNode): boolean => {
  const { facts } = ctx;
  if (e.nodeType === NODE.Name) {
    const binding = facts.onlyBinding(e);
    if (binding === null) return bindingsAgreeOnClass(ctx, uri, facts.lookedUpBindings(e) ?? []);
    if (binding.nodeType === NODE.Class || binding.nodeType === FIXTURE_NODE.ImportAs || binding.nodeType === FIXTURE_NODE.ImportFromAs) return true;
    return binding.nodeType === FIXTURE_NODE.Assignment && scopeOf(binding)?.nodeType === NODE.Module;
  }
  if (e.nodeType !== NODE.MemberAccess) return false;
  const type = facts.typeOf(e.d.leftExpr as ParseNode);
  return type !== undefined && facts.isModuleType(type);
};
/**
 * Whether a declaration binds a name as a class's own name may be bound: a class statement or an
 * import, `class C`, `from m import C`, `from m import X as C`, `import m as C`, or a rebinding
 * through a call that gives its argument back unchanged, `C = decorate(C)` (passedThroughValue).
 */
export const classBinding = (ctx: RuleContext, uri: Uri, range: Range): boolean =>
  ctx.facts.declaredAt(uri, range)?.nodeType === NODE.Class || importBinding(ctx, uri, range) || passedThroughValue(ctx, uri, range) !== null;
/**
 * The value a declaration binds when it is a plain assignment `x = g(v, …)` of a call proven to
 * give its first argument back unchanged (passedThrough), as a class decorator called by hand
 * does: `v`, written as a name or a member access. Null for any other declaration.
 */
const passedThroughValue = (ctx: RuleContext, uri: Uri, range: Range): ParseNode | null => {
  const assigned = ctx.facts.assignedValue(uri, range);
  const value = assigned?.nodeType === NODE.Call ? passedThrough(ctx.facts.fileOf(uri), assigned, ctx.facts) : null;
  return value !== null && (value.nodeType === NODE.Name || value.nodeType === NODE.MemberAccess) ? value : null;
};
/** Whether a declaration is the name an import binds: `from m import C`, `from m import X as C`, `import m as C`. */
const importBinding = (ctx: RuleContext, uri: Uri, range: Range): boolean => {
  const name = ctx.facts.nameAt(uri, range);
  const statement = name?.parent;
  if (statement?.nodeType === FIXTURE_NODE.ImportFromAs) return (statement.d.alias ?? statement.d.name) === name;
  return statement?.nodeType === FIXTURE_NODE.ImportAs && statement.d.alias === name;
};
/**
 * Whether several bindings of a name in one scope (lookedUpBindings) all lead to the same class:
 * each a class statement, an import or a rebinding `C = decorate(C)` (classBinding), and every one leading, by pyright's
 * definition followed as the called-value rule follows aliases (boundFunction), to one class of
 * the repo, through a binding a call may write as the class's own name (Bound's `written`), as
 * `from .console import Console` under `if TYPE_CHECKING:` and again under `if __name__ ==
 * "__main__":`. Two imports of different classes, as under `try:` and `except ImportError:`,
 * do not.
 */
const bindingsAgreeOnClass = (ctx: RuleContext, uri: Uri, entries: readonly { name: ParseNode }[]): boolean => {
  if (entries.length < 2) return false;
  const decls = entries.map((e) => ctx.facts.declOf(uri, e.name));
  if (!decls.every((d) => classBinding(ctx, d.uri, d.range))) return false;
  const bound = boundFunction(ctx, decls, MAX_ALIAS_STEPS, null);
  return bound?.kind === "class" && bound.written;
};
/**
 * Where every binding of a called value leads: each declaration pyright's definition provider
 * names, and every binding the syntax shows in the scopes they live in and the scope the use is
 * looked up in (syntaxBindings), reachable or not. A declaration of a function that functionNode
 * takes is that function node; a declaration of a class is that class; a declaration outside the
 * repo is external; a plain alias (aliasedValue) leads where the definition of its right-hand side
 * leads, each step proven the same way, for at most `steps` aliases; so does a rebinding through a
 * call that gives its argument back unchanged, `C = decorate(C)` (passedThroughValue), when it
 * leads to a class, whose own binding, met again while its argument is followed, adds nothing. Null when any binding is of
 * another shape, one no declaration stands for, or the bindings lead to different places. A
 * function binding carries, per declaration, the alias step that reached the function: a member
 * access `recv.m` as its receiver and that step's declarations, null for a plain name, and
 * "declared" for a declaration that is the function itself.
 */
export const boundFunction = (ctx: RuleContext, given: readonly { uri: Uri; range: Range }[], steps: number, use: { uri: Uri; node: ParseNode } | null, following: ReadonlySet<string> = new Set()): Bound | null => {
  const { facts } = ctx;
  const read = facts.syntaxBindings(given, use);
  if (!read.complete) return null;
  // An import being followed, met again, gives only what the other bindings give: it adds nothing.
  const seen = new Set<string>(following);
  const decls = [...given, ...read.decls].filter((d) => {
    const key = facts.declKey(d);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let found: Bound | null = null;
  for (const d of decls) {
    const bound = boundBy(ctx, d, steps, following);
    found = bound === null ? null : found === null ? bound : sameBound(found, bound);
    if (found === null) return null;
  }
  return found;
};
/** Two bindings of one called value as one: the same function, with both its alias steps; the same class; or both external. Null when they differ. */
const sameBound = (a: Bound, b: Bound): Bound | null => {
  if (a.kind === "function") return b.kind === "function" && a.node === b.node ? { kind: "function", node: a.node, reachedBy: [...a.reachedBy, ...b.reachedBy], byValue: a.byValue && b.byValue } : null;
  if (a.kind === "class") return b.kind === "class" && a.key === b.key ? { ...a, written: a.written && b.written } : null;
  return b.kind === "external" ? a : null;
};
const boundBy = (ctx: RuleContext, d: { uri: Uri; range: Range }, steps: number, following: ReadonlySet<string>): Bound | null => {
  const { facts } = ctx;
  if (!facts.inRepo(d.uri)) return { kind: "external" };
  const declared = facts.declaredAt(d.uri, d.range);
  if (declared?.nodeType === NODE.Class) return { kind: "class", key: `${d.uri.getFilePath()}:${declared.start}`, decl: d, written: true };
  if (declared !== null) {
    const fn = functionNode(ctx, [d]);
    return "nodes" in fn ? { kind: "function", node: fn.nodes[0]!, reachedBy: ["declared"], byValue: false } : null;
  }
  // A variable bound to a call that gives its argument back unchanged holds what the argument holds.
  const passed = passedThroughValue(ctx, d.uri, d.range);
  // A variable bound to a call proven to give one def or lambda of the repo (valueDef) holds it.
  const assigned = facts.assignedValue(d.uri, d.range);
  if (passed === null && assigned?.nodeType === NODE.Call) {
    const owner = scopeOf(assigned);
    const held = owner === undefined ? null : valueDef({ file: facts.fileOf(d.uri), def: owner }, assigned, facts);
    const node = held === null ? null : usedNode(ctx, held);
    return node === null ? null : { kind: "function", node, reachedBy: ["declared"], byValue: true };
  }
  if (steps === 0) return null;
  // An import leads where pyright's definition of the name it binds leads; only a class is taken so.
  if (importBinding(ctx, d.uri, d.range)) {
    const bound = boundFunction(ctx, facts.definitionsAt(d.uri, d.range.start), steps - 1, null, new Set([...following, facts.declKey(d)]));
    return bound?.kind === "class" ? bound : null;
  }
  const value = passed ?? aliasedValue(ctx, d.uri, d.range);
  const at = value === null ? null : lastNameAt(value);
  if (at === null) return null;
  const position = facts.positionAt(d.uri, at);
  const stepDecls = facts.definitionsAt(d.uri, position);
  const bound = boundFunction(ctx, stepDecls, steps - 1, { uri: d.uri, node: value! }, passed === null ? new Set() : new Set([...following, facts.declKey(d)]));
  if (bound?.kind === "class") return { ...bound, written: bound.written && moduleLevelName(ctx, d) && (passedAsModuleName(passed) || writtenAsClass(ctx, d.uri, value!)) };
  // A rebinding through a call is read for a class alone: a function held so is out of this rule's reach (README.md, "A class rebound by a decorator call").
  if (passed !== null) return null;
  if (bound?.kind !== "function") return bound;
  // The step that reached the function itself is this one: a member access is its receiver here.
  const here: AliasStep | null = value!.nodeType === NODE.MemberAccess ? { uri: d.uri, receiver: value!.d.leftExpr as ParseNode, decls: stepDecls } : null;
  return { ...bound, reachedBy: bound.reachedBy.map((by) => (by === "declared" ? here : by)) };
};

/**
 * Whether the argument of a rebinding `C = decorate(C)` is a name looked up at module level, whose
 * every binding there the step's boundFunction has just proven to lead to the class: as written as
 * the class's own name as the rebinding's target, without asking writtenAsClass, which would read
 * the same bindings again through this one.
 */
const passedAsModuleName = (passed: ParseNode | null): boolean => passed?.nodeType === NODE.Name && scopeOf(passed)?.nodeType === NODE.Module;

/** A function node reached by a called value's bindings, with the may edges each alias step `recv.m` gets there, as the direct call `recv.m()` gets them (overridesOf). */
export const boundAnswer = (ctx: RuleContext, bound: Extract<Bound, { kind: "function" }>): ToolAnswer => {
  const may = new Set<number>();
  for (const step of bound.reachedBy) {
    if (step === null || step === "declared") continue;
    for (const node of ctx.overridesOf(ctx.facts.fileOf(step.uri), step.receiver, step.decls, bound.node)) may.add(node);
  }
  const [first, ...more] = [...may];
  return first === undefined ? { nodes: [bound.node] } : { nodes: [bound.node], may: [{ rule: OVERRIDE_RULE, nodes: [first, ...more] }] };
};

/**
 * What a call of a class object that is the class `cls` of the repo or any class of the repo below
 * it runs (CODE_GRAPH.md, "A call of a class object that may be a subclass"): must edges to the
 * class and to the `__init__` a construction of it runs, as a direct call `C()` reaches them
 * (RuleContext.constructionInit), so a class with no `__init__` of its own reaches the inherited
 * one; and a may edge to each `__init__` a class of the repo below it defines in its own body, as
 * dispatch to an override gives a method call (overridesBelow).
 */
export const classObjectConstruction = (ctx: RuleContext, cls: ClassNode): ToolAnswer => {
  const { facts } = ctx;
  const answer = ctx.constructionInit({ nodes: [cls] });
  const init = "nodes" in answer && answer.nodes.length > 1 ? answer.nodes[1]! : null;
  const [first, ...more] = overridesBelow(facts.classesOfRepo(), cls, "__init__", init ?? -1, facts.classChildrenOfRepo());
  return first === undefined ? answer : { ...answer, may: [{ rule: OVERRIDE_RULE, nodes: [first, ...more] }] };
};

/** The decorators that leave a method's first parameter what it is: the class for a classmethod, else the instance. */
const RECEIVER_KEEPING_DECORATORS = ["builtins.classmethod", "builtins.property", "abc.abstractmethod", "typing.override", "typing_extensions.override"];

/**
 * The class of the repo a method's own receiver stands for, read from the syntax alone, and
 * whether it holds that class or an instance of it: `name` is read in a def `m` written directly
 * in the body of a class C of the repo that is a node, Python's lookup from `name` reaches one
 * binding of it (lookedUpBindings), and that binding is `m`'s first parameter, a plain one. `m` is
 * a classmethod, by `@classmethod` or as `__init_subclass__` or `__class_getitem__`, and `name`
 * holds C or a class below it; or `m` is an instance method and `name` holds an instance of C or
 * of a class below it. Null for anything else: a static method, `__new__`, a method with any other
 * decorator, which may pass another first parameter, a method of a metaclass, whose receiver is any
 * class it makes, and a name bound again in `m`.
 */
const receiverOf = (ctx: RuleContext, file: string, name: ParseNode): { cls: ClassNode; holds: "class" | "instance" } | null => {
  const { facts } = ctx;
  if (name.nodeType !== NODE.Name) return null;
  const bindings = facts.lookedUpBindings(name);
  const param = bindings !== null && bindings.length === 1 ? bindings[0]!.node : null;
  const fn = param?.parent;
  if (param?.nodeType !== FIXTURE_NODE.Parameter || param.d.category !== SIMPLE_PARAMETER || fn?.nodeType !== NODE.Function || (fn.d.params as ParseNode[])[0] !== param) return null;
  const cls = scopeOf(fn);
  if (cls?.nodeType !== NODE.Class) return null;
  // `__new__` is a static method whose first parameter a caller passes.
  if (fn.d.name.d.value === "__new__") return null;
  const decorators = ((fn.d.decorators as ParseNode[] | undefined) ?? []).map((d) => d.d.expr as ParseNode);
  if (!decorators.every((d) => RECEIVER_KEEPING_DECORATORS.some((standard) => facts.isStandard(file, d, standard)))) return null;
  const type = facts.typeOf(cls.d.name as ParseNode);
  if (type === undefined || facts.derivesFromType(type)) return null;
  const own = facts.nodeNamed(facts.uriOf(file), cls.d.name as ParseNode);
  if (own === null) return null;
  return { cls: own, holds: takesClass(ctx, file, fn) ? "class" : "instance" };
};

/**
 * Whether the class an instance of `cls` or of a class of the repo below it reports may be other
 * than its own: a class of the repo in `cls`'s class tree binds `__class__`, in its body or on
 * `self` (classBindingsOfRepo), or a class outside the repo in one of their orders gives one
 * (outsideBinds). True when an order cannot be built.
 */
const classAttributeRebound = (ctx: RuleContext, cls: ClassNode): boolean => {
  const { facts } = ctx;
  const bound = facts.classBindingsOfRepo();
  return facts.classTree(cls).some((k) => {
    if (bound.get(k)?.has("__class__") !== false) return true;
    const order = facts.orderOf(k);
    return order === null || order.some((key) => typeof key === "string" && facts.outsideBinds(key, "__class__"));
  });
};

/**
 * The class of the repo an expression stands for when it is a method's own class object, proven
 * from the syntax (CODE_GRAPH.md, "A call of a class object that may be a subclass"): `cls` in a
 * classmethod of C, and `self.__class__` or `type(self)` in an instance method of C, `type` being
 * the builtin, each C or a class below it (receiverOf). `self.__class__` and `type(self)` also need
 * no class around C to rebind `__class__` (classAttributeRebound). Null for anything else.
 */
export const receiverClassObject = (ctx: RuleContext, file: string, expression: ParseNode): ClassNode | null => {
  if (expression.nodeType === NODE.Name) {
    const receiver = receiverOf(ctx, file, expression);
    return receiver?.holds === "class" ? receiver.cls : null;
  }
  let instance: ParseNode | null = null;
  if (expression.nodeType === NODE.MemberAccess && expression.d.member.d.value === "__class__") instance = expression.d.leftExpr as ParseNode;
  if (expression.nodeType === NODE.Call) {
    const args = expression.d.args as ParseNode[];
    const only = args.length === 1 && args[0]!.d.argCategory === SIMPLE_ARGUMENT && args[0]!.d.name === undefined ? (args[0]!.d.valueExpr as ParseNode) : null;
    if (only !== null && ctx.facts.isStandard(file, expression.d.leftExpr as ParseNode, "builtins.type")) instance = only;
  }
  const receiver = instance === null ? null : receiverOf(ctx, file, instance);
  return receiver?.holds === "instance" && !classAttributeRebound(ctx, receiver.cls) ? receiver.cls : null;
};

/**
 * What a called instance of a type runs, the `__call__` its class gives through its method
 * resolution order, as a must edge: a function node of the repo (functionNode), its `@overload`
 * stubs read as the one implementation after them (heldCall); "outside" when every declaration
 * of it is outside the repo, for the caller to prove external. Unresolved when no class gives it,
 * when a class any callable satisfies gives it (anyCallableSatisfies), or for any other declaration.
 */
export const instanceCall = (ctx: RuleContext, type: PyType): ToolAnswer | "outside" => {
  const { facts } = ctx;
  const declared = facts.callDeclarations(type);
  if (declared === null) return UNRESOLVED;
  if (declared.length === 0 || declared.some((d) => d === undefined)) return UNRESOLVED;
  const called = declared.flatMap((d) => facts.sourcesOf(d!));
  if (called.length > 0 && called.every((d) => !facts.inRepo(d.uri))) return "outside";
  return functionNode(ctx, heldCall(ctx, called));
};
/**
 * A class's `__call__` declarations as the one function a call of its instance runs: of several,
 * the one heldDeclaration takes, the implementation that comes last after `@overload` stubs of
 * the same class body, when every binding of `__call__` the syntax shows there is one of them
 * (syntaxBindings); else the declarations as given, which functionNode refuses when they are more than one.
 */
const heldCall = (ctx: RuleContext, called: { uri: Uri; range: Range }[]): { uri: Uri; range: Range }[] => {
  if (called.length <= 1) return called;
  const read = ctx.facts.syntaxBindings(called, null);
  const held = read.complete ? ctx.facts.heldDeclaration([...called, ...read.decls]) : null;
  return held === null ? called : [held];
};

/**
 * The inner call of a call whose callee is a call, `f(…)(x)` or `m.f(…)(x)`, with the inner
 * call's callee, a name or a dotted name ending in `name`; null for any other shape. `row` is the
 * call's name as the built-in parser recorded it, its callee's text on one line, and must be the
 * inner call's whole text, never cut short, so the answer is this outer call's.
 */
export const innerCallOf = (text: string, name: ParseNode, row: string): { callee: ParseNode; inner: ParseNode } | null => {
  let callee = name;
  while (callee.parent?.nodeType === NODE.MemberAccess && callee.parent.d.leftExpr === callee) callee = callee.parent;
  const inner = callee.parent;
  if (inner?.nodeType !== NODE.Call || inner.d.leftExpr !== callee) return null;
  const outer = inner.parent;
  if (outer?.nodeType !== NODE.Call || outer.d.leftExpr !== inner) return null;
  const written = oneLine(text.slice(inner.start, inner.start + inner.length));
  return written.length > CALLEE_TEXT_MAX || written !== row ? null : { callee, inner };
};

/** pyright's category of a plain parameter (`ParamCategory.Simple`), as pyright 1.1.414 numbers it. */
export const SIMPLE_PARAMETER = 0;
/** A parameter a call of a bare name reads (parameterOf): its def and the def's node, its syntax and place, and its name. */
export type Parameter = { file: string; uri: Uri; fn: ParseNode; node: number; param: ParseNode; index: number; name: string };

/** Each node of the repo that is a def or a class, by "Node labels", not a variable: what a parameter's may edge may go to. Read once per context, on the first call of a parameter. */
const defNodesRead = new WeakMap<RuleContext, Set<number>>();
export const isDefNode = (ctx: RuleContext, index: number): boolean => {
  let defNodes = defNodesRead.get(ctx);
  if (defNodes === undefined) {
    const { facts } = ctx;
    const found = new Set<number>();
    defNodes = found;
    for (const file of ctx.input.files.keys()) {
      const uri = facts.uriOf(file);
      const tree = facts.tree(file);
      if (tree === undefined) continue;
      const visit = (n: ParseNode): void => {
        if (n.nodeType === NODE.Function || n.nodeType === NODE.Class) {
          const node = facts.nodeNamed(uri, n.d.name as ParseNode);
          if (node !== null) found.add(node);
        }
        for (const child of childrenOf(n)) visit(child);
      };
      visit(tree);
    }
    defNodesRead.set(ctx, defNodes);
  }
  return defNodes.has(index);
};

/** The methods a construction `C(...)` runs with what it builds first: the new instance, or the class. */
const CONSTRUCTORS: ReadonlySet<string> = new Set(["__init__", "__new__"]);
/**
 * What an answer's nodes run when called: the def or class they name, first after a variable that
 * holds it, and for a class the `__init__` or `__new__` the construction rule put after it (null
 * for none). Null when they name no def or class.
 */
export const calledDef = (ctx: RuleContext, nodes: readonly number[]): { node: number; init: number | null } | null => {
  const node = nodes.find((n) => isDefNode(ctx, n));
  if (node === undefined) return null;
  const init = nodes[nodes.indexOf(node) + 1];
  return { node, init: init !== undefined && CONSTRUCTORS.has(ctx.input.nodes[init]!.name) && isDefNode(ctx, init) ? init : null };
};

/** Whether a def is a method that takes its receiver: a def in a class body, not a `staticmethod`. */
export const takesReceiver = (ctx: RuleContext, file: string, fn: ParseNode): boolean =>
  scopeOf(fn)?.nodeType === NODE.Class &&
  !((fn.d.decorators as ParseNode[] | undefined) ?? []).some((d) => ctx.facts.isStandard(file, d.d.expr as ParseNode, "builtins.staticmethod"));

/**
 * The parameter a called name is, for the parameter rule (CODE_GRAPH.md, "Edges on proof"): the
 * one declaration pyright gives for the name is a plain parameter `p` of a def F of the repo that
 * is a node, never `*args` or `**kwargs`, never the receiver of a method; no `global` or
 * `nonlocal` in F or a def inside it names `p`; and `use`, the call or the call site the name is
 * read at, still reads the value F was given (givenAtUse). Null for anything else.
 */
export const parameterOf = (ctx: RuleContext, uri: Uri, name: ParseNode, use: ParseNode): Parameter | null => {
  const { facts } = ctx;
  // pyright's definition gives every binding of the name in its scope; one is the parameter.
  const decls = facts.definitionsAt(uri, facts.positionAt(uri, name.start));
  if (decls.length === 0 || !decls.every((d) => facts.inRepo(d.uri) && d.uri.getFilePath() === decls[0]!.uri.getFilePath())) return null;
  const declUri = decls[0]!.uri;
  const names = decls.map((d) => facts.nameAt(declUri, d.range));
  const declared = names.find((n) => n?.parent?.nodeType === FIXTURE_NODE.Parameter) ?? null;
  const param = declared?.parent;
  const fn = param?.parent;
  if (param?.nodeType !== FIXTURE_NODE.Parameter || param.d.name !== declared || param.d.category !== SIMPLE_PARAMETER || fn?.nodeType !== NODE.Function) return null;
  const params = fn.d.params as ParseNode[];
  const index = params.indexOf(param);
  const file = facts.fileOf(declUri);
  if (index === 0 && takesReceiver(ctx, file, fn)) return null;
  const written = declared!.d.value as string;
  const others = scopeBindingNames(fn).filter((b) => b.name.d.value === written && b.node !== param);
  if (!names.every((n) => n === declared || others.some((b) => b.name === n))) return null;
  if (facts.declaredOutside(fn, written) || !givenAtUse(fn, others, use)) return null;
  const node = facts.nodeNamed(declUri, fn.d.name as ParseNode);
  return node === null ? null : { file, uri: declUri, fn, node, param, index, name: written };
};

/**
 * Whether a use of a parameter `p` of F reads the value F was given, by F's other bindings of `p`
 * in its own scope (`others`): none; or each a binding, never `del p`, made after the use ends
 * (boundAfter), while the use runs where F's body reaches it, not in a def, lambda, class or
 * generator expression that may run later, and no loop around the use in F's body, a `for`, a
 * `while` or a list, set or dict comprehension, holds one of them. `def f(value): value =
 * value()` reads the value given; `cb = wrap(cb); cb()` and `while True: p(); p = other` do not.
 */
const givenAtUse = (fn: ParseNode, others: readonly { name: ParseNode; node: ParseNode | null }[], use: ParseNode): boolean => {
  if (others.length === 0) return true;
  if (!others.every((b) => boundAfter(b, use))) return false;
  const loops: ParseNode[] = [];
  for (let n = use.parent; n !== fn; n = n.parent) {
    if (n === undefined || n.nodeType === NODE.Function || n.nodeType === NODE.Lambda || n.nodeType === NODE.Class) return false;
    if (n.nodeType === NODE.Comprehension) {
      // Only a comprehension written in brackets runs at once; a generator expression runs when it is read.
      const eager = n.parent?.nodeType === FIXTURE_NODE.List || n.parent?.nodeType === FIXTURE_NODE.Set || n.parent?.nodeType === FIXTURE_NODE.Dictionary;
      if (!eager) return false;
      loops.push(n);
    }
    if (n.nodeType === FIXTURE_NODE.For || n.nodeType === FIXTURE_NODE.While) loops.push(n);
  }
  return !loops.some((loop) => others.some((b) => b.name.start >= loop.start && b.name.start < loop.start + loop.length));
};

/** Whether `a` holds `b`, by their places in one file. */
const holds = (a: ParseNode, b: ParseNode): boolean => b.start >= a.start && b.start + b.length <= a.start + a.length;
/**
 * Whether a binding of a name is made after a use ends: written after it, or the binding of an
 * assignment, a walrus or a `with ... as` whose value holds the use, since Python binds the
 * target once the value is computed (`value = value()`). `del` is no binding made after.
 */
const boundAfter = (b: { name: ParseNode; node: ParseNode | null }, use: ParseNode): boolean => {
  if (b.node === null) return false;
  if (b.name.start >= use.start + use.length) return true;
  const value = b.node.nodeType === FIXTURE_NODE.WithItem ? b.node.d.expr : b.node.d.rightExpr;
  const valueFirst = b.node.nodeType === FIXTURE_NODE.Assignment || b.node.nodeType === FIXTURE_NODE.AugmentedAssignment || b.node.nodeType === FIXTURE_NODE.AssignmentExpression || b.node.nodeType === FIXTURE_NODE.WithItem;
  return valueFirst && value !== undefined && holds(value as ParseNode, use);
};

/** A def nested in a function that a name is, by the one declaration pyright's definition gives it there; null for anything else. */
const nestedDefNamed = (ctx: RuleContext, uri: Uri, name: ParseNode): Def | null => {
  const { facts } = ctx;
  const decls = facts.definitionsAt(uri, facts.positionAt(uri, name.start));
  if (decls.length !== 1 || !facts.inRepo(decls[0]!.uri)) return null;
  const declared = facts.declaredAt(decls[0]!.uri, decls[0]!.range);
  return declared?.nodeType === NODE.Function && nestedInFunction(declared) ? { file: facts.fileOf(decls[0]!.uri), def: declared } : null;
};


/** pyright's kinds of a binary operation and of a conditional expression (`ParseNodeType`), and its number of the operator `or` (`OperatorType`), as pyright 1.1.414 numbers them. */
export const BINARY_OPERATION_NODE = 7;
export const TERNARY_NODE = 51;
export const OR_OPERATOR = 37;

/**
 * The may edge candidates a value written in the code gives, as the parameter rule reads an
 * argument (CODE_GRAPH.md, "Edges on proof"): a def or class written by its name below a bare
 * decorator gives itself; a lambda, or the name of a def nested in a function, gives the named
 * symbol whose body evaluates it (valueSymbolOf), none at a module's top; a name or an attribute gives the first
 * def or class of the repo that answerAt reads it to, as if it were called where it is written, so a
 * variable bound to a function gives the function and a class gives itself, not its `__init__`.
 * `a or b` and `a if c else b` give the candidates of both branches, since either is the value.
 * Any other value, or one of those that names no def or class, gives the `__call__` of each class of
 * the repo pyright types it as an instance of (instanceCalls); anything else gives nothing: a
 * function-typed call, `functools.partial(...)`, a literal, a subscript of no such type. A name
 * `parameterValue` takes, a parameter the caller follows its own way, gives what it returns; it
 * returns null for a name it does not take.
 * A call of the value runs the def or class it names itself, so that candidate comes with the value
 * as its CalledValue, a class with the `__init__` or `__new__` its construction runs; the named
 * symbol around a lambda or a nested def is not what the call runs, and comes with none.
 */
export const valueCandidates = (ctx: RuleContext, file: string, uri: Uri, value: ParseNode, parameterValue: (name: ParseNode) => readonly MayCandidate[] | null): readonly MayCandidate[] => {
  const declared = value.parent;
  if (value.nodeType === NODE.Name && (declared?.nodeType === NODE.Function || declared?.nodeType === NODE.Class) && declared.d.name === value) {
    const node = ctx.facts.nodeNamed(uri, value);
    const answer = node === null ? null : ctx.constructionInit({ nodes: [node] });
    const ran = answer !== null && "nodes" in answer ? calledDef(ctx, answer.nodes) : null;
    return ran === null ? [] : [{ node: ran.node, called: { file, uri, value, init: ran.init } }];
  }
  if (value.nodeType === BINARY_OPERATION_NODE && value.d.operator === OR_OPERATOR) {
    return [...valueCandidates(ctx, file, uri, value.d.leftExpr as ParseNode, parameterValue), ...valueCandidates(ctx, file, uri, value.d.rightExpr as ParseNode, parameterValue)];
  }
  if (value.nodeType === TERNARY_NODE) {
    return [...valueCandidates(ctx, file, uri, value.d.ifExpr as ParseNode, parameterValue), ...valueCandidates(ctx, file, uri, value.d.elseExpr as ParseNode, parameterValue)];
  }
  // A lambda is the named symbol around it, the graph's node for what it runs.
  if (value.nodeType === NODE.Lambda) return rolledUp(valueSymbolOf(ctx, { file, def: value }));
  if (value.nodeType !== NODE.Name && value.nodeType !== NODE.MemberAccess) return instanceCalls(ctx, file, uri, value);
  if (value.nodeType === NODE.Name) {
    const followed = parameterValue(value);
    if (followed !== null) return followed;
    const nested = nestedDefNamed(ctx, uri, value);
    if (nested !== null) return rolledUp(valueSymbolOf(ctx, nested));
  }
  // answerAt reads it by the named symbol it is written in, the one around `value`.
  const name = value.nodeType === NODE.MemberAccess ? (value.d.member as ParseNode) : value;
  const answer = ctx.answerAt(file, uri, name, value);
  const ran = "nodes" in answer ? calledDef(ctx, answer.nodes) : null;
  return ran === null ? instanceCalls(ctx, file, uri, value) : [{ node: ran.node, called: { file, uri, value, init: ran.init } }];
};
/**
 * The `__call__` a value runs when it is called as an instance (Python's Data model, "Emulating
 * callable objects"), for a value the reading above names no def or class by: for each class of
 * the repo pyright types the value as an instance of (calledInstanceClasses), each member of a
 * union, the def Python's attribute lookup finds for `__call__` on its instance (attributeDef),
 * one def of a class body that is a named symbol. The value comes with it: a call of the value
 * runs it with the instance first (receiverOffset). A construction `C(...)`, a name or an attribute
 * typed as an instance and a call whose return type pyright knows all read so. The instance rule
 * reads a call's callee so, as the value the call runs it by.
 */
export const instanceCalls = (ctx: RuleContext, file: string, uri: Uri, value: ParseNode): MayCandidate[] => {
  const found: MayCandidate[] = [];
  for (const cls of ctx.facts.calledInstanceClasses(value)) {
    const call = ctx.facts.attributeDef(cls, "__call__");
    const node = call === null || nestedInFunction(call.def) ? null : namedSymbolOf(ctx, call);
    if (node !== null && !found.some((c) => c.node === node)) found.push({ node, called: { file, uri, value, init: null } });
  }
  return found;
};
/** The named symbol around a lambda or a nested def as a candidate: a call of the value runs the lambda or the def, not it. */
const rolledUp = (node: number | null): MayCandidate[] => (node === null ? [] : [{ node, called: null }]);
/**
 * The named symbol a lambda or nested def written as a value stands for as a may edge candidate:
 * the one whose body evaluates it (bodyNamedDef), so one written in a def's decorator, default or
 * annotation, or a class's decorator or bases, is the scope around that def or class's. Null when
 * there is none. Only the value reading takes it; who owns a call stays namedSymbolOf's and callOwner's.
 */
const valueSymbolOf = (ctx: RuleContext, d: Def): number | null => {
  const named = bodyNamedDef(d.def);
  return named === null ? null : ctx.facts.nodeNamed(ctx.facts.uriOf(d.file), named.d.name as ParseNode);
};

/** How many times the parameter rule follows an argument that is itself a parameter to its own def's callers, in one round of the pass. */
const MAX_PARAMETER_STEPS = 4;
/** pyright's categories of a parameter and of an argument (`ParamCategory`, `ArgCategory`), as pyright 1.1.414 numbers them. */
const ARGS_PARAMETER = 1;
const UNPACKED_LIST = 1;
const UNPACKED_DICTIONARY = 2;
/** The methods Python makes classmethods without a decorator (Data model, "Customizing class creation"). */
const IMPLICIT_CLASSMETHODS: ReadonlySet<string> = new Set(["__init_subclass__", "__class_getitem__"]);
/**
 * A call site that runs a def, with whether it constructs the def's class, and `namedBy`, the
 * expression that names the def as the call runs it: the callee written at a call with a must edge,
 * or, at a call with a may edge, the value that gave the def (CalledValue), since the callee there,
 * a parameter's name, says nothing of the receiver; `namedIn` is the file it is written in.
 */
type Caller = { call: Answered["call"]; construction: boolean; namedBy: ParseNode; namedIn: string };

/** Whether a method takes its class as its receiver however it is called: a `classmethod`, or one Python makes so. */
export const takesClass = (ctx: RuleContext, file: string, fn: ParseNode): boolean =>
  IMPLICIT_CLASSMETHODS.has(fn.d.name.d.value as string) ||
  ((fn.d.decorators as ParseNode[] | undefined) ?? []).some((d) => ctx.facts.isStandard(file, d.d.expr as ParseNode, "builtins.classmethod"));

/**
 * Where a call site binds a parameter, by Python's rule (Language Reference, "Calls"): the
 * argument written for it by keyword, or by position after the receiver the call binds; the def
 * or class below a bare decorator `@f`, which Python passes first. Null when no argument is
 * written for it, when a `*` or `**` argument could fill it, or when its place cannot be told.
 * `construction` is true when the call constructs F's class, so F, its `__init__` or `__new__`,
 * gets the new instance or the class first.
 */
const boundArgument = (ctx: RuleContext, { call: site, construction, namedBy, namedIn }: Caller, p: Parameter): ParseNode | null => {
  const params = p.fn.d.params as ParseNode[];
  // A bare `/` ends the positional-only parameters; `*` or `*args` starts the keyword-only ones.
  const slash = params.findIndex((q) => q.d.category === SIMPLE_PARAMETER && q.d.name === undefined);
  const star = params.findIndex((q) => q.d.category === ARGS_PARAMETER);
  const positional = star === -1 || p.index < star;
  const byKeyword = p.index > slash;
  const offset = receiverOffset(ctx, p.file, namedBy, namedIn, p.fn, construction);
  if (site.site.nodeType === FIXTURE_NODE.Decorator) {
    const decorated = site.site.parent;
    return positional && offset !== null && p.index - offset === 0 && decorated !== undefined ? (decorated.d.name as ParseNode) : null;
  }
  const args = site.site.d.args as ParseNode[];
  if (positional && args.some((a) => a.d.argCategory === UNPACKED_LIST)) return null;
  if (byKeyword && args.some((a) => a.d.argCategory === UNPACKED_DICTIONARY)) return null;
  const keyword = byKeyword ? args.find((a) => a.d.name?.d.value === p.name) : undefined;
  if (keyword !== undefined) return keyword.d.valueExpr as ParseNode;
  if (!positional || offset === null) return null;
  const written = args.filter((a) => a.d.argCategory === SIMPLE_ARGUMENT && a.d.name === undefined);
  const at = p.index - (slash !== -1 && slash < p.index ? 1 : 0) - offset;
  return at >= 0 && at < written.length ? (written[at]!.d.valueExpr as ParseNode) : null;
};
/**
 * How many of F's first parameters a call fills before its written arguments: for a plain function
 * or a `staticmethod`, as storedFunctionOffset reads it; one for a construction, a `classmethod`, or
 * a method called through an instance, `super()` included; one for `__call__` run by calling an
 * instance, `obj(x)`, `r.x(save)` with `r.x` typed as an instance whatever `r` is, `C()(x)` or a
 * bare decorator `@obj`, which the caller lists only when its must edge, or a candidate's value,
 * goes to `__call__`; none for a method called through its class, as `C.m(obj, x)`, or
 * `__new__` called by its name. Null when it cannot be told: a method called by a bare name that is
 * no instance, or through a receiver of no known type. `file` is F's own file, where its decorators
 * are written; `calleeFile` the one `callee` is written in.
 */
const receiverOffset = (ctx: RuleContext, file: string, callee: ParseNode, calleeFile: string, fn: ParseNode, construction: boolean): number | null => {
  if (!takesReceiver(ctx, file, fn)) return storedFunctionOffset(ctx, callee, calleeFile, fn);
  if (construction) return 1;
  if (fn.d.name.d.value === "__new__") return 0;
  if (takesClass(ctx, file, fn)) return 1;
  if (fn.d.name.d.value === "__call__" && calledInstance(ctx, callee)) return 1;
  if (callee.nodeType !== NODE.MemberAccess) return null;
  const receiver = callee.d.leftExpr as ParseNode;
  if (isSuperCall(receiver)) return 1;
  const type = ctx.facts.typeOf(receiver);
  if (type === undefined || ctx.facts.isUnknownType(type)) return null;
  return ctx.facts.isClassType(type) ? 0 : 1;
};

/** Whether a receiver is a call of `super`, `super()` or `super(C, self)`: the instance the method runs on, looked up from the class after C. */
const isSuperCall = (receiver: ParseNode): boolean => receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super";

/**
 * How many of a plain function's or a `staticmethod`'s first parameters a call fills before its
 * written arguments, by Python's descriptor rule (Data model, "Implementing Descriptors"), read from
 * the value that reaches the call, not the path it is read through, and only on proof; null, so
 * only keyword arguments bind, for any callee no proof below reads.
 * None, the function unbound: a bare name, an attribute of a module, or an attribute of a class
 * object, `K.h(x)` or `cls.h(x)` in a classmethod, every binding of which holds F unbound
 * (holdsUnbound); or, read through an instance, an attribute whose def Python's lookup finds is F
 * itself, a `staticmethod`, or every store of which in the class tree is on the instance or wraps
 * its value in `staticmethod(...)`, each value holding F unbound. A class object whose metaclass, a
 * class of the repo, binds the attribute is none: Python may pass the class first.
 * One, the function bound to the instance: read through an instance of one class K of the repo
 * (receiverClass), or through `super()` of a class whose base pyright names as K (valueClass),
 * every store to the attribute in K's class tree (attributeStores) is on the class and unwrapped,
 * its value holding F unbound.
 * Null for the rest: a binding or a store of any other value, a bound method `K().h`, a call
 * result, a parameter; a receiver of unknown or union type; an attribute both kinds of store
 * reach, or one no store binds. `steps` bounds the aliases followed, as MAX_ALIAS_STEPS does.
 */
const storedFunctionOffset = (ctx: RuleContext, callee: ParseNode, calleeFile: string, fn: ParseNode, steps = MAX_ALIAS_STEPS): number | null => {
  const { facts } = ctx;
  if (callee.nodeType === NODE.Name) return holdsUnbound(ctx, calleeFile, callee, fn, steps) ? 0 : null;
  if (callee.nodeType !== NODE.MemberAccess) return null;
  const receiver = callee.d.leftExpr as ParseNode;
  const type = facts.typeOf(receiver);
  if (type === undefined || facts.isUnknownType(type)) return null;
  const name = callee.d.member.d.value as string;
  if (facts.isModuleType(type)) return holdsUnbound(ctx, calleeFile, callee, fn, steps) ? 0 : null;
  if (facts.isClassObject(receiver)) {
    const meta = facts.metaclassOf(receiver);
    if (meta !== null && facts.classTree(meta).some((c) => facts.classBindingsOfRepo().get(c)?.has(name))) return null;
    return holdsUnbound(ctx, calleeFile, callee, fn, steps) ? 0 : null;
  }
  // receiverClass reads `self` typed as Self as the class it stands for, and is null for `super()`.
  const cls = isSuperCall(receiver) ? facts.valueClass(receiver) : facts.receiverClass(calleeFile, callee);
  if (cls === null) return null;
  if (facts.attributeDef(cls, name)?.def === fn) return 0;
  let bound = false;
  let unbound = false;
  for (const each of facts.classTree(cls)) {
    for (const store of facts.attributeStores(each, name)) {
      const file = facts.fileOf(store.uri);
      const wrapped = staticmethodArgument(ctx, file, store.value);
      if (steps === 0 || storedFunctionOffset(ctx, wrapped ?? store.value, file, fn, steps - 1) !== 0) return null;
      if (store.onClass && wrapped === null) bound = true;
      else unbound = true;
    }
  }
  if (bound === unbound) return null;
  return bound ? 1 : 0;
};

/**
 * Whether every binding of a name or attribute written in `file` holds F unbound: pyright's
 * declarations of it, all in the repo, and every binding the syntax shows in their scopes and the
 * scope the use is looked up in (syntaxBindings), with no class below the receiver's that may bind
 * it again (reboundBelow). See bindingsHoldUnbound for what each binding must be.
 */
const holdsUnbound = (ctx: RuleContext, file: string, expr: ParseNode, fn: ParseNode, steps: number): boolean => {
  const { facts } = ctx;
  const at = lastNameAt(expr);
  if (at === null) return false;
  const decls = facts.declarationsAt(file, at, "definition");
  return bindingsHoldUnbound(ctx, decls, { uri: facts.uriOf(file), node: expr }, fn, steps) && !facts.reboundBelow(file, expr, decls);
};
/**
 * Whether declarations, and every binding the syntax shows beside them, each hold F unbound: F's
 * own def, `@overload` stubs before it read as it (heldDeclaration); an import that leads, by
 * pyright's definition of the name it binds, to bindings that hold F unbound; or an assignment
 * whose value is a name or attribute that storedFunctionOffset reads as F unbound, or such a value
 * in `staticmethod(...)`. Any other binding, a declaration outside the repo, or one no declaration
 * stands for, holds no proof.
 */
const bindingsHoldUnbound = (ctx: RuleContext, decls: readonly Declaration[], use: { uri: Uri; node: ParseNode } | null, fn: ParseNode, steps: number): boolean => {
  const { facts } = ctx;
  if (decls.length === 0 || decls.some((d) => !facts.inRepo(d.uri))) return false;
  const read = facts.syntaxBindings(decls, use);
  if (!read.complete) return false;
  const all = [...new Map([...decls, ...read.decls].map((d) => [facts.declKey(d), d])).values()];
  const held = facts.heldDeclaration(all);
  if (held !== null && facts.declaredAt(held.uri, held.range) === fn) return true;
  return all.every((d) => {
    if (!facts.inRepo(d.uri)) return false;
    const declared = facts.declaredAt(d.uri, d.range);
    if (declared !== null) return declared === fn;
    if (steps === 0) return false;
    if (importBinding(ctx, d.uri, d.range)) return bindingsHoldUnbound(ctx, facts.definitionsAt(d.uri, d.range.start), null, fn, steps - 1);
    const value = facts.assignedValue(d.uri, d.range);
    if (value === null) return false;
    const file = facts.fileOf(d.uri);
    return storedFunctionOffset(ctx, staticmethodArgument(ctx, file, value) ?? value, file, fn, steps - 1) === 0;
  });
};
/** The one value a call `staticmethod(v)` wraps, `staticmethod` proven the standard library's where it is written; null for any other value. */
const staticmethodArgument = (ctx: RuleContext, file: string, value: ParseNode): ParseNode | null => {
  if (value.nodeType !== NODE.Call || !ctx.facts.isStandard(file, value.d.leftExpr as ParseNode, "builtins.staticmethod")) return null;
  const args = value.d.args as ParseNode[];
  return args.length === 1 && args[0]!.d.argCategory === SIMPLE_ARGUMENT && args[0]!.d.name === undefined ? (args[0]!.d.valueExpr as ParseNode) : null;
};

/**
 * Whether pyright types a callee as an instance of a class, which Python calls through its class's
 * `__call__`, or as a union with a member that is an instance of a class of the repo with
 * `__call__` (calledInstanceClasses); a function or bound method is none, as `f = obj.__call__`.
 */
const calledInstance = (ctx: RuleContext, callee: ParseNode): boolean => {
  const type = ctx.facts.typeOf(callee);
  if (type === undefined || ctx.facts.isUnknownType(type)) return false;
  return ctx.facts.isInstanceType(type) || ctx.facts.calledInstanceClasses(callee).length > 0;
};

/**
 * The calls that run each def, with whether each constructs the def's class and what names the def
 * there: read once per round of the pass, from every call's answer. A call runs the def or class its
 * must edges name, a class's `__init__` or `__new__` after it, and each override its may edges by
 * dispatch name, each named by the callee written at the call; and each candidate the "every call"
 * pass named for it with a value the call runs it by (Answered's `called`), whatever rule named it,
 * a module's included, named by that value. A candidate that comes with no value, the named symbol
 * around a lambda or a nested def passed, is not run by the call: it gives no caller.
 */
const callersRead = new WeakMap<readonly Answered[], Map<number, Caller[]>>();
const callersOf = (ctx: RuleContext, answered: readonly Answered[]): Map<number, Caller[]> => {
  const known = callersRead.get(answered);
  if (known !== undefined) return known;
  const callers = new Map<number, Caller[]>();
  const runs = (node: number, caller: Caller): void => {
    const each = callers.get(node) ?? [];
    each.push(caller);
    callers.set(node, each);
  };
  for (const { call, answer, called } of answered) {
    const ran = "nodes" in answer ? calledDef(ctx, answer.nodes) : null;
    if (ran !== null) {
      runs(ran.node, { call, construction: false, namedBy: call.callee, namedIn: call.file });
      if (ran.init !== null) runs(ran.init, { call, construction: true, namedBy: call.callee, namedIn: call.file });
    }
    if ("may" in answer) for (const node of answer.may?.find((g) => g.rule === OVERRIDE_RULE)?.nodes ?? []) runs(node, { call, construction: false, namedBy: call.callee, namedIn: call.file });
    for (const { node, called: by } of called) {
      if (by === null) continue;
      runs(node, { call, construction: false, namedBy: by.value, namedIn: by.file });
      if (by.init !== null) runs(by.init, { call, construction: true, namedBy: by.value, namedIn: by.file });
    }
  }
  callersRead.set(answered, callers);
  return callers;
};

/**
 * The candidates a parameter `p` of a def F (parameterOf) may hold, as the parameter rule reads a
 * call of `p` and the attribute rule a stored `p` (CODE_GRAPH.md, "Edges on proof"): each function,
 * method or class the repo's callers pass for `p`. The callers are the calls that run F (callersOf): by a
 * must edge, by a may edge to an override, or by a may edge the "every call" pass named with the
 * value the call runs F by; each binds its argument by Python's rule (boundArgument), after the
 * receiver that the callee, or that value, binds.
 * An argument, and `p`'s default, is a candidate when it is a name or an attribute that answerAt
 * reads, as if it were called there, to a def or a class of the repo: the first such node of its
 * answer, so a variable bound to a function gives the function and a class gives itself, not its
 * `__init__`. A lambda, or the name of a def nested in a function, gives the named symbol around
 * it, the def the call is written in included, since it may recurse; at a module's top it gives
 * nothing (valueCandidates). An argument that is a parameter of its own def by the same test
 * is followed to that def's callers, at most MAX_PARAMETER_STEPS steps; a parameter reached again
 * in no fewer steps than before ends the walk there, so the candidates are those of every path of
 * at most that many steps, whatever order the callers are listed in. A value pyright types as an
 * instance of a class of the repo with `__call__` gives that `__call__` (valueCandidates); anything
 * else gives nothing: a literal, a call or a subscript of no such type. Each candidate comes with the value it was named by, as the call
 * runs it (MayCandidate). The call stays unresolved; its may edges are labelled with the number of
 * candidates.
 */
export const parameterCandidates = (ctx: RuleContext, p: Parameter, answered: readonly Answered[]): MayCandidate[] => {
  const callers = callersOf(ctx, answered);
  const found: MayCandidate[] = [];
  const add = (candidate: MayCandidate): void => {
    if (!found.some((c) => c.node === candidate.node && c.called?.value === candidate.called?.value)) found.push(candidate);
  };
  // The fewest steps each parameter was walked from: one reached again in no fewer adds nothing.
  const walked = new Map<string, number>();
  const walk = (p: Parameter, steps: number): void => {
    const key = `${p.node}:${p.name}`;
    const before = walked.get(key);
    if (before !== undefined && before <= steps) return;
    walked.set(key, steps);
    const take = (file: string, uri: Uri, value: ParseNode, use: ParseNode): void => {
      // An argument that is a parameter of its own def is followed to that def's callers.
      const candidates = valueCandidates(ctx, file, uri, value, (name) => {
        const passedOn = parameterOf(ctx, uri, name, use);
        if (passedOn === null) return null;
        if (steps < MAX_PARAMETER_STEPS) walk(passedOn, steps + 1);
        return [];
      });
      for (const candidate of candidates) add(candidate);
    };
    const defaultValue = p.param.d.defaultValue as ParseNode | undefined;
    if (defaultValue !== undefined) take(p.file, p.uri, defaultValue, defaultValue);
    for (const caller of callers.get(p.node) ?? []) {
      const value = boundArgument(ctx, caller, p);
      if (value !== null) take(caller.call.file, caller.call.uri, value, caller.call.site);
    }
  };
  walk(p, 0);
  return found;
};
