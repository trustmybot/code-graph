/**
 * The construction rule: a call that resolves to one class of the repo, written as only the class's
 * own name can be, also runs the `__init__` Python's lookup proves the construction runs; that def
 * is appended after the class, which stays the call's target. The called-value rule asks it through
 * the context (RuleContext.constructionInit).
 *
 * Example: `class Store:` with `def __init__(self)`, then `Store()`, reaches `Store` and
 * `Store.__init__`.
 *
 * Rule: README.md, "Calls".
 */
import type { ClassNode } from "../overrides.ts";
import { childrenOf, FIXTURE_NODE, lastNameAt, NODE, type ParseNode, scopeBindingNames, scopeOf, SIMPLE_ARGUMENT, writtenTo } from "../syntax.ts";
import type { Uri } from "../facts.ts";
import type { ToolAnswer } from "../../contract.ts";
import { type MustEdgeRule, NOT_MINE, type RuleContext } from "./contract.ts";
import { namedFunctionNode, writtenAsClass } from "./shared.ts";

/**
 * A call's answer with the `__init__` a construction runs appended as a must edge (README.md,
 * "Calls"): only for an answer of exactly one class C of the repo. Python's `C(...)` runs the
 * `__init__` of the first class in C's method resolution order (orderOf) whose body binds it;
 * the rule adds that def only when Python's lookup proves it runs (constructionRunsInit), and
 * the class stays the call's target. Anything else leaves the answer as it was. The caller asks
 * only for a class proven as one class: its own name written at the call, by import or through a
 * module's attribute, or a module-level variable bound to it so (writtenAsClass, Bound's `written`).
 */
const constructionInit = (ctx: RuleContext, answer: ToolAnswer): ToolAnswer => {
  if (!("nodes" in answer) || answer.nodes.length !== 1) return answer;
  const init = constructionRunsInit(ctx, answer.nodes[0]!);
  return init === null || init === answer.nodes[0] ? answer : { ...answer, nodes: [answer.nodes[0]!, init] };
};
/**
 * The node of the one `__init__` def a construction of a class of the repo runs, proven from the
 * class's method resolution order, or null. Walking the order, every class before the deciding
 * one is a class of the repo whose body and methods bind no `__init__` in any way
 * (classBindingsOfRepo); the deciding class, the first that binds it, binds it exactly once, as
 * an undecorated `def` written directly in its body, not under `if` or `try`, and no method binds
 * `self.__init__`. No class up to and including the deciding one has a class decorator, which may
 * give the class another `__init__` than the source shows, binds `__new__`, names a metaclass
 * other than `type`, or has its `__init__` rebound after its body anywhere in the repo, no class
 * anywhere in the order has a rebinding that may land on it or any class below it, a metaclass's
 * rebinding leaves only classes of plain `type`, and no
 * rebinding of an `__init__` anywhere has a receiver that names no one class (initRebindings).
 * The class gets `__new__` from `object`, or from the standard library's `BaseException`, which
 * returns an instance of the class and leaves its `__init__` to run; no other builtin `__new__`,
 * such as `tuple`'s or `str`'s, whose classes read their arguments there. Its metaclass gets
 * `__call__` from `type`, as calledConstruction requires. An order that cannot be built, or a
 * class outside the repo before the deciding one, is null: `object.__init__` or a library's runs.
 * The def is a node no function holds (namedFunctionNode), so a class written in a function adds none.
 */
const constructionRunsInit = (ctx: RuleContext, cls: ClassNode): number | null => {
  const { facts } = ctx;
  facts.classesOfRepo();
  const syntax = facts.classSyntax(cls);
  const order = syntax === undefined ? null : facts.orderOf(cls);
  if (order === null || syntax === undefined) return null;
  const type = facts.typeOf(syntax.node.d.name);
  if (type === undefined || !facts.isClassType(type)) return null;
  if (!facts.newFromObjectOrBaseException(type, syntax.node)) return null;
  if (!facts.metaclassCallFromType(type)) return null;
  const rebound = initRebindings(ctx);
  if (rebound.unknown) return null;
  // A rebinding through a metaclass's method may land on any class whose metaclass is not plain `type`.
  if (rebound.metaclass && !facts.metaclassIsType(type)) return null;
  // A rebinding that may land on a class or any class below it reaches every class whose order holds that class.
  if (order.some((key) => typeof key !== "string" && rebound.below.has(key))) return null;
  for (const key of order) {
    if (typeof key === "string") return null;
    const at = facts.classSyntax(key);
    const bound = facts.classBindingsOfRepo().get(key);
    if (at === undefined || bound === undefined || bound.has("__new__") || rebound.classes.has(key)) return null;
    if (((at.node.d.decorators as ParseNode[] | undefined) ?? []).length > 0 || namesMetaclass(ctx, at.uri, at.node)) return null;
    if (!bound.has("__init__")) continue;
    const bindings = scopeBindingNames(at.node).filter((b) => b.name.d.value === "__init__");
    const def = bindings.length === 1 ? bindings[0]!.node : null;
    if (def?.nodeType !== NODE.Function || def.parent !== at.node.d.suite || ((def.d.decorators as ParseNode[] | undefined) ?? []).length > 0) return null;
    if (facts.selfBound(at.node).includes("__init__")) return null;
    const fn = namedFunctionNode(ctx, [facts.declOf(at.uri, def.d.name as ParseNode)]);
    return "nodes" in fn ? fn.nodes[0]! : null;
  }
  return null;
};
/** Whether a class statement names a metaclass, `metaclass=M`, other than the standard library's `type`. */
const namesMetaclass = (ctx: RuleContext, uri: Uri, cls: ParseNode): boolean =>
  (cls.d.arguments as ParseNode[]).some((arg) => arg.d.name?.d.value === "metaclass" && !ctx.facts.isStandard(ctx.facts.fileOf(uri), arg.d.valueExpr as ParseNode, "builtins.type"));

/**
 * Whether an expression is proven a value an import of a library brings in: a name, or an
 * attribute chain rooted at one (`lib.sub.C`), whose one binding Python's lookup reaches from
 * there (onlyBinding) is an `import` or `from … import` statement, `as` included, of an absolute
 * module that pyright's own import resolution for that statement leads to no file the graph
 * reads: unresolved, or resolved outside the repo only. A relative import, a module of the
 * repo, a part of the module found as a folder alone (a namespace package, which may be the
 * repo's), and a name bound any other way as well prove nothing.
 */
const importedFromLibrary = (ctx: RuleContext, uri: Uri, e: ParseNode): boolean => {
  let root = e;
  while (root.nodeType === NODE.MemberAccess) root = root.d.leftExpr as ParseNode;
  if (root.nodeType !== NODE.Name) return false;
  const binding = ctx.facts.onlyBinding(root);
  const statement = binding?.nodeType === FIXTURE_NODE.ImportAs ? binding : binding?.nodeType === FIXTURE_NODE.ImportFromAs ? binding.parent : undefined;
  const module = statement?.d.module as ParseNode | undefined;
  if (module === undefined || module.d.leadingDots !== 0) return false;
  return ctx.facts.importResolvesOutside(uri, module);
};
/** The rebindings of `__init__` initRebindings read, once per context. */
type Rebindings = { classes: ReadonlySet<ClassNode>; below: ReadonlySet<ClassNode>; metaclass: boolean; unknown: boolean };
const rebindingsRead = new WeakMap<RuleContext, Rebindings>();
/**
 * The rebindings of `__init__` after a class body, which replace what a construction runs, read
 * from every file the graph reads, tests and plugins included: an assignment, annotated or
 * augmented, or a `del` of `<recv>.__init__`, and a call `setattr(<recv>, "__init__", ...)` or
 * `delattr(<recv>, "__init__")`, under any receiver, `monkeypatch.setattr` too, with the name a
 * plain string. Each receiver is the class of the repo pyright's definition at it names, or the
 * class whose instance method has it as its first parameter (`self`, as selfBound reads it); a receiver
 * every declaration of which is outside the repo is left out, since a library class in the order
 * already stops the rule, and so is one an import of a library brings in (importedFromLibrary),
 * which the library being installed or not must not change; any other receiver names no one
 * class, and `unknown` is then true. A receiver that may be the class it is written in or any
 * class below it, the first parameter of a classmethod, of `__init_subclass__` or of
 * `__class_getitem__`, or `self.__class__` in an instance method, puts that class in `below`, which
 * stands for it and every class of the repo below it; the first parameter of a method of a
 * metaclass, a class deriving from `type`, may be any class that metaclass makes, and sets
 * `metaclass`. Read once, with one walk of every file, on the first construction that needs it; pyright is
 * asked only at each rebinding found.
 */
const initRebindings = (ctx: RuleContext): Rebindings => {
  const known = rebindingsRead.get(ctx);
  if (known !== undefined) return known;
  const { facts, input } = ctx;
  const found = { classes: new Set<ClassNode>(), below: new Set<ClassNode>(), metaclass: false, unknown: false };
  const plainString = (e: ParseNode): string | null =>
    e.nodeType === NODE.StringList && (e.d.strings as ParseNode[]).every((part) => part.nodeType === FIXTURE_NODE.String) ? (e.d.strings as ParseNode[]).map((part) => part.d.value as string).join("") : null;
  for (const file of input.files.keys()) {
    const uri = facts.uriOf(file);
    const tree = facts.tree(file);
    if (tree === undefined) continue;
    /** The method and its class when a name is the first parameter of a method it is written in, a lambda in it included. */
    const firstParameterOf = (name: ParseNode): { method: ParseNode; cls: ParseNode } | null => {
      let method = scopeOf(name);
      while (method !== undefined && method.nodeType === NODE.Lambda) method = scopeOf(method);
      const cls = method?.nodeType === NODE.Function ? scopeOf(method) : undefined;
      if (cls?.nodeType !== NODE.Class || (method!.d.params as ParseNode[])[0]?.d.name?.d.value !== name.d.value) return null;
      return { method: method!, cls };
    };
    /**
     * What a method's first parameter holds: any class a metaclass makes, in a method of a class
     * deriving from `type`; the class or any class below it, in a classmethod, `__init_subclass__`
     * or `__class_getitem__`, which Python makes classmethods; an instance otherwise.
     */
    const firstParameterHolds = (method: ParseNode, cls: ParseNode): "made class" | "class or below" | "instance" => {
      const type = facts.typeOf(cls.d.name as ParseNode);
      if (type !== undefined && facts.derivesFromType(type)) return "made class";
      const named = method.d.name.d.value as string;
      if (named === "__init_subclass__" || named === "__class_getitem__") return "class or below";
      const decorators = (method.d.decorators as ParseNode[] | undefined) ?? [];
      return decorators.some((d) => facts.isStandard(facts.fileOf(uri), d.d.expr as ParseNode, "builtins.classmethod")) ? "class or below" : "instance";
    };
    const markBelow = (cls: ParseNode): void => {
      const own = facts.nodeNamed(uri, cls.d.name as ParseNode);
      if (own !== null) found.below.add(own);
      else found.unknown = true;
    };
    const receiverClass = (receiver: ParseNode): void => {
      // `self.__class__` names the instance's own class, which may be any class below the method's.
      if (receiver.nodeType === NODE.MemberAccess && receiver.d.member.d.value === "__class__" && (receiver.d.leftExpr as ParseNode).nodeType === NODE.Name) {
        const at = firstParameterOf(receiver.d.leftExpr as ParseNode);
        if (at !== null && firstParameterHolds(at.method, at.cls) === "instance") return markBelow(at.cls);
      }
      if (receiver.nodeType === NODE.Name) {
        const at = firstParameterOf(receiver);
        if (at !== null) {
          const holds = firstParameterHolds(at.method, at.cls);
          if (holds === "made class") found.metaclass = true;
          else if (holds === "class or below") markBelow(at.cls);
          else {
            const own = facts.nodeNamed(uri, at.cls.d.name as ParseNode);
            if (own !== null) found.classes.add(own);
            else found.unknown = true;
          }
          return;
        }
      }
      const at = lastNameAt(receiver);
      const decls = at === null ? [] : facts.declarationsAt(file, at, "definition");
      const cls = facts.classDeclared(decls);
      if (cls !== null) found.classes.add(cls.index);
      else if ((decls.length === 0 || decls.some((d) => facts.inRepo(d.uri))) && !importedFromLibrary(ctx, uri, receiver)) found.unknown = true;
    };
    const visit = (n: ParseNode): void => {
      if (n.nodeType === NODE.MemberAccess && n.d.member.d.value === "__init__" && writtenTo(n)) receiverClass(n.d.leftExpr as ParseNode);
      if (n.nodeType === NODE.Call) {
        const callee = n.d.leftExpr as ParseNode;
        const named = callee.nodeType === NODE.Name ? callee.d.value : callee.nodeType === NODE.MemberAccess ? callee.d.member.d.value : null;
        const args = n.d.args as ParseNode[];
        if ((named === "setattr" || named === "delattr") && args.length >= 2 && args.slice(0, 2).every((a) => a.d.argCategory === SIMPLE_ARGUMENT && a.d.name === undefined)) {
          if (plainString(args[1]!.d.valueExpr as ParseNode) === "__init__") receiverClass(args[0]!.d.valueExpr as ParseNode);
        }
      }
      for (const child of childrenOf(n)) visit(child);
    };
    visit(tree);
  }
  rebindingsRead.set(ctx, found);
  return found;
};

/** The construction rule, and its answer for any answer, which the called-value rule asks through the context. */
export const constructionInitRule: MustEdgeRule & { initOf: typeof constructionInit } = {
  name: "the __init__ a construction runs",
  final: false,
  // A class reached through an attribute of an instance or a class may be another one at run time: it adds no `__init__`.
  answer: (call, soFar, ctx) => (call.kind === "named" && writtenAsClass(ctx, call.uri, call.callee) ? constructionInit(ctx, soFar) : NOT_MINE),
  initOf: constructionInit,
};
