/**
 * How the may edge rules read a value for its candidates (README.md beside the TypeScript rules, "May
 * edges"): a value a caller passes for a parameter, and a value the repo stores in a member, are read
 * alike. A name or a member access is the one function, method or class of the repo it resolves to;
 * an arrow function or a function expression is its own node, else gives the named symbol around it;
 * a parameter of its own function is followed to that function's callers. The reading looks through
 * the wrappers that pass a value on unchanged, takes each side of `a ?? b`, `a || b` and `c ? a : b`,
 * reads a `const` through its initializer, and reads a call with one proven target of the repo
 * through that target's `return` expressions, each step at most MAX_VALUE_DEPTH deep and none taken
 * twice on one path, so a cycle ends. Every may edge rule of this folder reads through this file.
 */
import type TS from "typescript5";
import type { Answered, CallSite, MayCandidate, RuleContext } from "./contract.ts";

// GitHub Linguist reads a .ts file holding a "<" right before "TS" as a Qt translation file (XML), so a type
// argument never starts with the compiler's namespace here: these names stand in for it.
type AnyNode = TS.Node;
type BoundNode = TS.ParameterDeclaration | TS.BindingElement | TS.VariableDeclaration;

/** How many times an argument that is itself a parameter is followed to its own function's callers (CODE_GRAPH.md, "Edges on proof", edge case 1). */
const MAX_PARAMETER_STEPS = 4;

/**
 * How many steps one value is read through at most: a side of `??`, `||` or a conditional, a `const`
 * read through its initializer, a call read through its target's `return` expressions. It bounds the
 * work; a cycle ends earlier, as no `const` and no target is read twice on one path.
 */
const MAX_VALUE_DEPTH = 6;

/** A function with a body, whose parameters a call binds. */
export type Callable = TS.FunctionDeclaration | TS.MethodDeclaration | TS.ConstructorDeclaration | TS.ArrowFunction | TS.FunctionExpression;

/**
 * A parameter a call of it may be followed from: `decl` in `fn`, at `position` among the arguments
 * a call binds (a `this` parameter takes none). `callee` is the node whose callers
 * bind it, null for a function the graph names by its use, which no call names; `construction` when
 * only a construction binds it, as for a constructor, whose callers construct its class.
 */
export type Parameter = { checker: TS.TypeChecker; decl: TS.ParameterDeclaration; key: string; position: number; callee: number | null; construction: boolean };

/** A call that runs a node, as its callers list it: where it is written, and whether it constructs. */
type Caller = { site: CallSite; construction: boolean };

/** The expressions that pass a value on unchanged: parentheses, a type assertion, `satisfies` and `!`. */
export function unwrapped(ts: RuleContext["ts"], e: TS.Expression): TS.Expression {
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) return unwrapped(ts, e.expression);
  return e;
}

const holds = (outer: TS.Node, inner: TS.Node): boolean => inner.pos >= outer.pos && inner.end <= outer.end;

/** Whether a node is a callable with a body, the kind whose parameters a call binds. An accessor is none: a call never runs it with arguments. */
export function isCallable(ts: RuleContext["ts"], n: TS.Node): n is Callable {
  return (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.body !== undefined;
}

/**
 * The code a value written here runs in when it is evaluated later than where it is written: a
 * function with a body, a class's static block, or a class field's initial value.
 */
function laterScopeOf(ts: RuleContext["ts"], n: TS.Node): TS.Node | null {
  for (let at = n.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionLike(at) && "body" in at && at.body !== undefined) || ts.isClassStaticBlockDeclaration(at) || (ts.isPropertyDeclaration(at) && at.initializer !== undefined && holds(at.initializer, n))) return at;
  }
  return null;
}

/** A key's name as written: an identifier, a string or a number, or a computed name that is one of those. */
export function keyName(ts: RuleContext["ts"], name: TS.PropertyName | TS.BindingName): string | null {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && (ts.isStringLiteral(name.expression) || ts.isNumericLiteral(name.expression))) return name.expression.text;
  return null;
}

/**
 * The symbol a name written as a value names: for the name of a shorthand property `{ p }`, the
 * value `p` it reads, which the compiler gives apart from the property it declares; else the
 * compiler's symbol at the name.
 */
export function valueSymbol(ts: RuleContext["ts"], checker: TS.TypeChecker, id: TS.Identifier): TS.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
}

/**
 * The name the graph gives a function or a class, by the TypeScript rules' naming (README.md
 * beside them, "What counts as a function"), with the node to find it by: a method, a constructor,
 * a declared function or class by its own name; an arrow function or a function expression by the
 * name it is bound to, a variable's, a property's, a field's or an assignment's target, else by its
 * own name. "unnamed" for one the graph names by its use, such as "callback of `map`", and a class
 * expression, which is no node; null for a name the graph writes that this reading cannot, as a
 * computed key.
 */
function graphName(ts: RuleContext["ts"], fn: TS.Node): { name: string; anchor: TS.Node } | "unnamed" | null {
  if (ts.isConstructorDeclaration(fn)) return { name: "constructor", anchor: fn };
  if (ts.isMethodDeclaration(fn) || ts.isAccessor(fn)) {
    const name = keyName(ts, fn.name);
    return name === null ? null : { name, anchor: fn };
  }
  if (ts.isFunctionDeclaration(fn) || ts.isClassDeclaration(fn)) return fn.name === undefined ? "unnamed" : { name: fn.name.text, anchor: fn };
  if (ts.isClassExpression(fn)) return "unnamed";
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
  let at: TS.Node = fn;
  let p = fn.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) {
    at = p;
    p = p.parent;
  }
  if (ts.isVariableDeclaration(p) && p.initializer === at && ts.isIdentifier(p.name)) return { name: p.name.text, anchor: fn };
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === at) {
    const name = keyName(ts, p.name);
    return name === null ? null : { name, anchor: ts.isPropertyDeclaration(p) ? p : fn };
  }
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === at) {
    if (ts.isIdentifier(p.left)) return { name: p.left.text, anchor: fn };
    if (ts.isPropertyAccessExpression(p.left)) return { name: p.left.name.text, anchor: fn };
  }
  if (ts.isFunctionExpression(fn) && fn.name !== undefined) return { name: fn.name.text, anchor: fn };
  return "unnamed";
}

/** A function's or a class's own node of the graph, "unnamed" for one the graph names by its use, null when it cannot be told. */
export function ownNode(ctx: RuleContext, fn: TS.Node): number | "unnamed" | null {
  const named = graphName(ctx.ts, fn);
  if (named === null || named === "unnamed") return named;
  return ctx.nodeNamed(named.name, named.anchor);
}

/**
 * The named symbol around a node: the nearest function or class around it that the graph names,
 * past those it names by their use. Null when there is none, when that one's node cannot be told,
 * and when the way out passes a decorator or a class's `extends` or `implements` list, which run
 * outside the body of what they are written on.
 */
export function namedSymbolAround(ctx: RuleContext, n: TS.Node): number | null {
  const { ts } = ctx;
  for (let at = n.parent; at !== undefined && !ts.isSourceFile(at); at = at.parent) {
    if (ts.isDecorator(at) || ts.isHeritageClause(at)) return null;
    if (!isCallable(ts, at) && !ts.isClassLike(at) && !(ts.isAccessor(at) && at.body !== undefined)) continue;
    const own = ownNode(ctx, at);
    if (own === "unnamed") continue;
    return own;
  }
  return null;
}

/**
 * The node a call is written in, its caller in the graph: the nearest function or class around it.
 * Null when that one is a function the graph names by its use, whose node no rule names; when its
 * node cannot be told; when there is none, at a file's top; and when the way out passes a decorator
 * or a class's `extends` or `implements` list.
 */
export function callerAround(ctx: RuleContext, n: TS.Node): number | null {
  const { ts } = ctx;
  for (let at = n.parent; at !== undefined && !ts.isSourceFile(at); at = at.parent) {
    if (ts.isDecorator(at) || ts.isHeritageClause(at)) return null;
    if (!isCallable(ts, at) && !ts.isClassLike(at) && !(ts.isAccessor(at) && at.body !== undefined)) continue;
    const own = ownNode(ctx, at);
    return own === "unnamed" ? null : own;
  }
  return null;
}

/** Whether a function reads its own `arguments`, through which a sloppy-mode function can bind its parameters again. An arrow function has none of its own. */
const argumentsRead = new WeakMap<AnyNode, boolean>();
function readsArguments(ts: RuleContext["ts"], fn: Callable): boolean {
  if (ts.isArrowFunction(fn)) return false;
  const known = argumentsRead.get(fn);
  if (known !== undefined) return known;
  let found = false;
  const visit = (n: TS.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === "arguments") found = true;
    else if (!(ts.isFunctionLike(n) && !ts.isArrowFunction(n))) ts.forEachChild(n, visit);
  };
  if (fn.body !== undefined) visit(fn.body);
  argumentsRead.set(fn, found);
  return found;
}

/**
 * Where a name written here is bound again, or null when it is only read: an assignment `p = v`,
 * `p += v`, `p ??= v`, `p++` or `--p`, a destructuring assignment `[p] = v` or `({ p } = v)`, or a
 * `for (p of …)` or `for (p in …)` loop. The node returned is the expression or the loop that binds.
 */
function bindingAt(ts: RuleContext["ts"], id: TS.Identifier): TS.Node | null {
  let at: TS.Node = id;
  for (;;) {
    const p = at.parent;
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) at = p;
    else if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || (ts.isShorthandPropertyAssignment(p) && p.name === at) || (ts.isPropertyAssignment(p) && p.initializer === at)) at = p;
    else if (ts.isBinaryExpression(p) && p.left === at && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return p;
    else if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return p;
    else if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === at) return p;
    else return null;
  }
}

/**
 * Each place a name a parameter or a variable declares, plainly or by destructuring, is bound again
 * in `fn`, by the name written there: read once per declaration.
 */
const bindingsRead = new WeakMap<BoundNode, { binding: TS.Node; name: TS.Identifier }[]>();
export function bindingsOf(ts: RuleContext["ts"], checker: TS.TypeChecker, decl: BoundNode, sym: TS.Symbol, fn: TS.Node): { binding: TS.Node; name: TS.Identifier }[] {
  const known = bindingsRead.get(decl);
  if (known !== undefined) return known;
  const found: { binding: TS.Node; name: TS.Identifier }[] = [];
  const visit = (n: TS.Node): void => {
    if (ts.isIdentifier(n) && n.text === sym.name && n !== decl.name) {
      const binding = bindingAt(ts, n);
      const named = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
      if (binding !== null && named === sym) found.push({ binding, name: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  bindingsRead.set(decl, found);
  return found;
}

/**
 * Whether the value a parameter holds at `use` is the one its function was called with, by the
 * bindings of it the function writes: none; or each written in the function's own code, not in a
 * function inside it, after `use` (or as the target of an assignment whose value holds `use`, as
 * `p = p()`, which binds once the call has run), and in no loop that holds `use` too. A `use` inside a
 * function or a field nested in F may run after any binding, so any binding gives none.
 */
function holdsCalledValue(ts: RuleContext["ts"], checker: TS.TypeChecker, decl: TS.ParameterDeclaration, sym: TS.Symbol, fn: Callable, use: TS.Node): boolean {
  const bindings = bindingsOf(ts, checker, decl, sym, fn);
  if (bindings.length === 0) return true;
  if (laterScopeOf(ts, use) !== fn) return false;
  return bindings.every(({ binding, name }) => {
    if (laterScopeOf(ts, name) !== fn) return false;
    const after = binding.getStart() >= use.getEnd() || (ts.isBinaryExpression(binding) && holds(binding.right, use));
    if (!after) return false;
    for (let at: TS.Node | undefined = binding; at !== undefined && at !== fn; at = at.parent) if (ts.isIterationStatement(at, false) && holds(at, use)) return false;
    return true;
  });
}

/**
 * The parameter a name written at `use` is, when the rule may follow it: a plain parameter `p` (no
 * destructuring, no `this`, no rest parameter `...p`, which holds an array of the arguments and so
 * never runs one when called) that is the name's only declaration, of a function with a body that
 * reads no `arguments` of its own, holding at `use` the value it was called with
 * (holdsCalledValue), of a function that is a named symbol of the graph or is nested in one. For a
 * constructor, its callers are the constructions of its class. Null for anything else.
 */
export function parameterAt(ctx: RuleContext, checker: TS.TypeChecker, id: TS.Identifier, use: TS.Node): Parameter | null {
  const { ts } = ctx;
  const sym = valueSymbol(ts, checker, id);
  const decls = sym?.declarations ?? [];
  const decl = decls[0];
  if (sym === undefined || decls.length !== 1 || decl === undefined || !ts.isParameter(decl) || !ts.isIdentifier(decl.name) || decl.name.text === "this" || decl.dotDotDotToken !== undefined) return null;
  const fn = decl.parent;
  if (!isCallable(ts, fn) || readsArguments(ts, fn) || !holdsCalledValue(ts, checker, decl, sym, fn, use)) return null;
  return calledParameter(ctx, checker, decl, fn);
}

/** The parameter `decl` of `fn` as its function is called with it (parameterAt); null when `fn` is no named symbol of the graph and is nested in none. */
function calledParameter(ctx: RuleContext, checker: TS.TypeChecker, decl: TS.ParameterDeclaration, fn: Callable): Parameter | null {
  const { ts } = ctx;
  const bound = fn.parameters.filter((q) => !(ts.isIdentifier(q.name) && q.name.text === "this"));
  const base = { checker, decl, key: `${decl.getSourceFile().fileName}\u0000${decl.pos}`, position: bound.indexOf(decl) };
  const own = ownNode(ctx, fn);
  if (own === null) return null;
  if (own === "unnamed") return namedSymbolAround(ctx, fn) === null ? null : { ...base, callee: null, construction: false };
  if (!ts.isConstructorDeclaration(fn)) return { ...base, callee: own, construction: false };
  const cls = ownNode(ctx, fn.parent);
  if (cls === null) return null;
  return { ...base, callee: cls === "unnamed" ? null : cls, construction: true };
}

/**
 * The calls that run each node, read once per round of the pass, from every call's answer: each
 * node its must edges name, and each candidate the "every call" pass named for it that it runs. A
 * `new` constructs; so does `super(…)`, through its must edge to the base class.
 */
const callersRead = new WeakMap<readonly Answered[], Map<number, Caller[]>>();
function callersOf(ctx: RuleContext, answered: readonly Answered[]): Map<number, Caller[]> {
  const known = callersRead.get(answered);
  if (known !== undefined) return known;
  const { ts } = ctx;
  const callers = new Map<number, Caller[]>();
  const runs = (node: number, caller: Caller): void => {
    const each = callers.get(node) ?? [];
    each.push(caller);
    callers.set(node, each);
  };
  for (const { call, answer, called } of answered) {
    const isNew = ts.isNewExpression(call.node);
    const isSuper = ts.isCallExpression(call.node) && call.node.expression.kind === ts.SyntaxKind.SuperKeyword;
    if ("nodes" in answer) for (const node of answer.nodes) runs(node, { site: call, construction: isNew || isSuper });
    for (const candidate of called) if (candidate.runs) runs(candidate.node, { site: call, construction: isNew });
  }
  callersRead.set(answered, callers);
  return callers;
}

/**
 * The argument a call binds to a parameter, by JavaScript's rule: by position, a `this` parameter
 * taking none; a spread argument ends what can be bound, so one at or before the position binds
 * nothing. A tagged template passes its strings first, no argument written: it binds none here.
 */
function boundArgument(ctx: RuleContext, site: CallSite["node"], p: Parameter): TS.Expression | null {
  const { ts } = ctx;
  if (ts.isTaggedTemplateExpression(site)) return null;
  const args = site.arguments ?? [];
  for (let i = 0; i <= p.position && i < args.length; i++) if (ts.isSpreadElement(args[i]!)) return null;
  return args[p.position] ?? null;
}

/**
 * What a function written as a value names: its own node, which a call of the value runs, as
 * `const h = (() => {}) as F` or a named function expression; else, for one the graph names by its
 * use, the named symbol around it, which the call does not run.
 */
export function writtenFunctionCandidates(ctx: RuleContext, fn: TS.Node): MayCandidate[] {
  const own = ownNode(ctx, fn);
  if (typeof own === "number") return [{ node: own, runs: true }];
  const around = namedSymbolAround(ctx, fn);
  return around === null ? [] : [{ node: around, runs: false }];
}

/**
 * The body a call's result is read from, and the call that binds its parameters: `outer` is where
 * the call itself was read, so an argument is read there.
 */
type CallFrame = { fn: Callable; call: TS.CallExpression; checker: TS.TypeChecker; outer: CallFrame | null };

/**
 * The value a name declared once by a `const` holds: the initializer of a `const` declared by a
 * statement, with a plain name. Null for anything else: a `let` or `var`, a destructured name, a
 * loop's `const`, a `using` declaration, and a name with no initializer.
 */
function constInitializer(ctx: RuleContext, checker: TS.TypeChecker, id: TS.Identifier): { decl: TS.VariableDeclaration; value: TS.Expression } | null {
  const { ts } = ctx;
  let sym = valueSymbol(ts, checker, id);
  if (sym !== undefined && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const decls = sym?.declarations ?? [];
  const decl = decls[0];
  if (decls.length !== 1 || decl === undefined || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.initializer === undefined) return null;
  const list = decl.parent;
  if (!ts.isVariableDeclarationList(list) || !ts.isVariableStatement(list.parent) || (list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) return null;
  return { decl, value: decl.initializer };
}

/** Each call's answer, by its node, read once per round of the pass. */
const answersRead = new WeakMap<readonly Answered[], Map<AnyNode, Answered["answer"]>>();
function answerAt(answered: readonly Answered[], call: TS.Node): Answered["answer"] | undefined {
  let known = answersRead.get(answered);
  if (known === undefined) {
    known = new Map(answered.map(({ call: site, answer }) => [site.node, answer]));
    answersRead.set(answered, known);
  }
  return known.get(call);
}

/**
 * The one function or method of the repo a call is proven to run, whose result can be read: the call
 * has a must edge to exactly one node, the compiler's resolved signature is declared by a function,
 * a method, an arrow function or a function expression with a body in the repo (the body beside an
 * overload's signature), and that function is the node. None for an async function or a generator,
 * whose call returns a promise or an iterator, for a constructor, and for a call with no must edge.
 */
function provenTarget(ctx: RuleContext, checker: TS.TypeChecker, call: TS.CallExpression, answered: readonly Answered[]): Callable | null {
  const { ts } = ctx;
  const answer = answerAt(answered, call);
  if (answer === undefined || !("nodes" in answer) || answer.nodes.length !== 1) return null;
  const declared = checker.getResolvedSignature(call)?.declaration;
  if (declared === undefined || ts.isJSDocSignature(declared)) return null;
  let fn: TS.Node | undefined = declared;
  if (!isCallable(ts, declared)) {
    const name = ts.getNameOfDeclaration(declared);
    const bodies = name === undefined ? [] : (checker.getSymbolAtLocation(name)?.declarations ?? []).filter((d) => isCallable(ts, d));
    fn = bodies.length === 1 ? bodies[0] : undefined;
  }
  if (fn === undefined || !isCallable(ts, fn) || ts.isConstructorDeclaration(fn) || !ctx.inRepo(fn.getSourceFile())) return null;
  const isAsync = (ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async) !== 0;
  const isGenerator = !ts.isArrowFunction(fn) && !ts.isConstructorDeclaration(fn) && fn.asteriskToken !== undefined;
  if (isAsync || isGenerator) return null;
  return ownNode(ctx, fn) === answer.nodes[0] ? fn : null;
}

/** The expressions a function returns: each `return` of its own body, not of a function inside it, and an arrow function's expression body. Read once per function. */
const returnsRead = new WeakMap<AnyNode, TS.Expression[]>();
function returnedValues(ts: RuleContext["ts"], fn: Callable): TS.Expression[] {
  const known = returnsRead.get(fn);
  if (known !== undefined) return known;
  const found: TS.Expression[] = [];
  const body = fn.body;
  if (body !== undefined && !ts.isBlock(body)) found.push(body);
  const visit = (n: TS.Node): void => {
    if (ts.isReturnStatement(n)) {
      if (n.expression !== undefined) found.push(n.expression);
    } else if (!ts.isFunctionLike(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit);
  };
  if (body !== undefined && ts.isBlock(body)) visit(body);
  returnsRead.set(fn, found);
  return found;
}

/**
 * What a value names, as candidates, read through at most MAX_VALUE_DEPTH steps:
 * - the wrappers that pass a value on unchanged (unwrapped) are looked through;
 * - an arrow function or a function expression is read by writtenFunctionCandidates;
 * - a name that is a parameter: of the function whose result is being read (`frame`), the argument
 *   the call binds to it, read where the call is, or its default when the call passes none; of any
 *   other function, it is given to `passedOn` and gives nothing itself;
 * - a name or a member access the compiler resolves to one function, method or class of the repo
 *   (RuleContext.callableAt), which a call of the value runs;
 * - a name a `const` declares once, its initializer (constInitializer);
 * - `a ?? b`, `a || b` and `c ? a : b`, the union of what each side gives; a side that gives nothing
 *   cancels no other;
 * - a call with one proven target (provenTarget), each expression that target returns.
 * Anything else gives nothing. `path` holds each `const` and target read on the way here: one met
 * again gives nothing, so a cycle ends.
 */
function valueCandidates(
  ctx: RuleContext,
  checker: TS.TypeChecker,
  value: TS.Expression,
  answered: readonly Answered[],
  passedOn: (checker: TS.TypeChecker, name: TS.Identifier) => void,
  frame: CallFrame | null = null,
  depth = 0,
  path: Set<AnyNode> = new Set(),
): MayCandidate[] {
  const { ts } = ctx;
  const v = unwrapped(ts, value);
  const read = (next: TS.Expression, at: CallFrame | null = frame, by: TS.TypeChecker = checker): MayCandidate[] =>
    depth >= MAX_VALUE_DEPTH ? [] : valueCandidates(ctx, by, next, answered, passedOn, at, depth + 1, path);
  const through = (key: AnyNode, each: () => MayCandidate[]): MayCandidate[] => {
    if (path.has(key) || depth >= MAX_VALUE_DEPTH) return [];
    path.add(key);
    try {
      return each();
    } finally {
      path.delete(key);
    }
  };
  if (ts.isArrowFunction(v) || ts.isFunctionExpression(v)) return writtenFunctionCandidates(ctx, v);
  if (ts.isBinaryExpression(v) && (v.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || v.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return [...read(v.left), ...read(v.right)];
  if (ts.isConditionalExpression(v)) return [...read(v.whenTrue), ...read(v.whenFalse)];
  if (ts.isIdentifier(v) && isParameterName(ts, checker, v)) {
    const p = frame === null ? null : parameterAt(ctx, checker, v, v);
    if (p !== null && frame !== null && p.decl.parent === frame.fn) {
      const args = frame.call.arguments;
      for (let i = 0; i <= p.position && i < args.length; i++) if (ts.isSpreadElement(args[i]!)) return [];
      const arg = args[p.position];
      if (arg !== undefined) return read(arg, frame.outer, frame.checker);
      return p.decl.initializer === undefined ? [] : read(p.decl.initializer);
    }
    passedOn(checker, v);
    return [];
  }
  const name = ts.isIdentifier(v) ? v : ts.isPropertyAccessExpression(v) ? v.name : null;
  const node = name === null ? null : ctx.callableAt(checker, name);
  if (node !== null) return [{ node, runs: true }];
  if (ts.isIdentifier(v)) {
    const bound = constInitializer(ctx, checker, v);
    return bound === null ? [] : through(bound.decl, () => read(bound.value));
  }
  if (ts.isCallExpression(v)) {
    const fn = provenTarget(ctx, checker, v, answered);
    if (fn === null) return [];
    const inner: CallFrame = { fn, call: v, checker, outer: frame };
    return through(fn, () => returnedValues(ts, fn).flatMap((r) => read(r, inner)));
  }
  return [];
}

/** Whether a name is declared by a parameter, destructured or not. */
function isParameterName(ts: RuleContext["ts"], checker: TS.TypeChecker, id: TS.Identifier): boolean {
  return (valueSymbol(ts, checker, id)?.declarations ?? []).some((d) => {
    let at: TS.Node = d;
    while (ts.isBindingElement(at) || ts.isObjectBindingPattern(at) || ts.isArrayBindingPattern(at)) at = at.parent;
    return ts.isParameter(at);
  });
}

/**
 * The candidates read from a start: values read by valueCandidates, a value that is a parameter of
 * its own function followed to that function's callers (callersOf, boundArgument) and its default,
 * a parameter `steps` steps from the start followed no further than MAX_PARAMETER_STEPS; a parameter
 * reached again in no fewer steps than before ends the walk there, so the candidates are those of
 * every path of at most that many steps, whatever order the callers are listed in. `start` is given
 * `walk`, to begin at a parameter, and `take`, to begin at a value read at a step count.
 */
function followedCandidates(
  ctx: RuleContext,
  answered: readonly Answered[],
  start: (walk: (q: Parameter, steps: number) => void, take: (checker: TS.TypeChecker, value: TS.Expression, steps: number) => void) => void,
): MayCandidate[] {
  const callers = callersOf(ctx, answered);
  const found: MayCandidate[] = [];
  const add = (candidate: MayCandidate): void => {
    if (!found.some((c) => c.node === candidate.node && c.runs === candidate.runs)) found.push(candidate);
  };
  const walked = new Map<string, number>();
  const take = (checker: TS.TypeChecker, value: TS.Expression, steps: number): void => {
    const candidates = valueCandidates(ctx, checker, value, answered, (by, name) => {
      const passedOn = steps < MAX_PARAMETER_STEPS ? parameterAt(ctx, by, name, name) : null;
      if (passedOn !== null) walk(passedOn, steps + 1);
    });
    for (const candidate of candidates) add(candidate);
  };
  const walk = (q: Parameter, steps: number): void => {
    const before = walked.get(q.key);
    if (before !== undefined && before <= steps) return;
    walked.set(q.key, steps);
    if (q.decl.initializer !== undefined) take(q.checker, q.decl.initializer, steps);
    if (q.callee === null) return;
    for (const caller of callers.get(q.callee) ?? []) {
      if (q.construction && !caller.construction) continue;
      const value = boundArgument(ctx, caller.site.node, q);
      if (value !== null) take(caller.site.checker, value, steps);
    }
  };
  start(walk, take);
  return found;
}

/**
 * The candidates a parameter may hold: what its default names, and what each caller of its
 * function binds to it, read by valueCandidates, a parameter passed on followed as
 * followedCandidates says.
 */
export function parameterCandidates(ctx: RuleContext, p: Parameter, answered: readonly Answered[]): MayCandidate[] {
  return followedCandidates(ctx, answered, (walk) => walk(p, 0));
}

/**
 * The candidates a constructor's parameter property is stored with: what the parameter is called
 * with, whatever the constructor's body binds to the parameter later, since the property is stored
 * before the body runs.
 */
export function parameterPropertyCandidates(ctx: RuleContext, checker: TS.TypeChecker, decl: TS.ParameterDeclaration, answered: readonly Answered[]): MayCandidate[] {
  const p = isCallable(ctx.ts, decl.parent) ? calledParameter(ctx, checker, decl, decl.parent) : null;
  return p === null ? [] : parameterCandidates(ctx, p, answered);
}

/**
 * The candidates a value written in the repo may name, read as an argument passed for a parameter is
 * read: a value that is a parameter of the function it is written in is that parameter, followed as
 * the called parameter of the parameter rule is, from no step.
 */
export function writtenValueCandidates(ctx: RuleContext, checker: TS.TypeChecker, value: TS.Expression, answered: readonly Answered[]): MayCandidate[] {
  return followedCandidates(ctx, answered, (_walk, take) => take(checker, value, -1));
}
