// The syntax helpers of Python's type-based resolution: pyright's syntax tree as tool.ts, facts.ts,
// modules/pytest/fixtures.ts and decorators.ts read it, with no question asked of pyright. Each
// reads a node it is given, and what Python's scoping and binding rules make of it (The Python
// Language Reference, "Naming and binding"); none knows a repo, a framework or a rule.

/**
 * The kinds of pyright's syntax tree the module reads, as pyright 1.1.414, the version code-graph pins,
 * numbers them (`ParseNodeType`). A test reads them back off a tree pyright parses.
 */
export const FIXTURE_NODE = {
  Argument: 1,
  Assignment: 3,
  AssignmentExpression: 4,
  AugmentedAssignment: 5,
  Call: 9,
  Class: 10,
  Comprehension: 11,
  Decorator: 16,
  Del: 17,
  Dictionary: 18,
  ImportAs: 24,
  ImportFrom: 25,
  ImportFromAs: 26,
  Except: 28,
  For: 29,
  Index: 27,
  Function: 31,
  If: 22,
  Lambda: 33,
  List: 34,
  MemberAccess: 35,
  Name: 38,
  Parameter: 41,
  Raise: 43,
  Return: 44,
  Set: 45,
  StatementList: 47,
  StringList: 48,
  String: 49,
  Tuple: 52,
  Try: 53,
  TypeAnnotation: 54,
  Unpack: 56,
  While: 57,
  WithItem: 59,
  Yield: 60,
  YieldFrom: 61,
  PatternAs: 66,
  PatternCapture: 69,
  PatternMappingExpandEntry: 72,
  TypeAlias: 77,
} as const;

/** A node of pyright's syntax tree, as far as the module reads it. */
export type ParseNode = { nodeType: number; start: number; length: number; parent?: ParseNode; d: Record<string, any> };

/** An argument written as a value alone, not unpacked (pyright's `ArgCategory.Simple`). */
export const SIMPLE_ARGUMENT = 0;

/** The longest a call's text is kept as its name when its callee is no name (index.ts records it so; innerCallOf, in rules/shared.ts, reads it back). */
export const CALLEE_TEXT_MAX = 80;

/** A node's children, in pyright's tree. */
export function childrenOf(node: ParseNode): ParseNode[] {
  const out: ParseNode[] = [];
  for (const value of Object.values(node.d ?? {})) {
    for (const child of Array.isArray(value) ? value : [value]) if (child !== null && typeof child === "object" && typeof child.nodeType === "number" && child.parent === node) out.push(child);
  }
  return out;
}

/** The names a binding target binds: a name, each name of a tuple or list, starred or annotated. */
function targetNames(target: ParseNode): ParseNode[] {
  if (target.nodeType === FIXTURE_NODE.Name) return [target];
  if (target.nodeType === FIXTURE_NODE.TypeAnnotation) return targetNames(target.d.valueExpr as ParseNode);
  if (target.nodeType === FIXTURE_NODE.Unpack) return targetNames(target.d.expr as ParseNode);
  if (target.nodeType === FIXTURE_NODE.Tuple || target.nodeType === FIXTURE_NODE.List) return (target.d.items as ParseNode[]).flatMap(targetNames);
  return [];
}

/**
 * Every binding of each name a scope's body makes, a def's, a class's or a module's, in place order, as Python's "Naming and binding"
 * lists the binding operations: a def or class, an assignment's targets, `+=` and the like, a
 * walrus, a `for` target, `with ... as`, `except ... as`, an import, a `match` capture, as-pattern
 * or `**rest` target, and a `type` alias, each by its node, a def by its own node; `del` by null.
 * A nested def, class, lambda or comprehension is a scope of its own, except that a walrus inside a
 * comprehension binds in the scope around it (PEP 572). A def's parameters are bindings of its
 * scope too, each by its `Parameter` node.
 */
export function scopeBindings(scope: ParseNode): Map<string, (ParseNode | null)[]> {
  const out = new Map<string, (ParseNode | null)[]>();
  for (const { name, node } of scopeBindingNames(scope)) out.set(name.d.value as string, [...(out.get(name.d.value as string) ?? []), node]);
  return out;
}

/** Every binding `scopeBindings` reads, in place order, with the name node each binds: a def's or class's name, an assignment's target name, a parameter's name. */
export function scopeBindingNames(scope: ParseNode): { name: ParseNode; node: ParseNode | null }[] {
  const found: { name: ParseNode; node: ParseNode | null }[] = [];
  const bind = (name: ParseNode, node: ParseNode | null): void => {
    found.push({ name, node });
  };
  const visit = (node: ParseNode): void => {
    switch (node.nodeType) {
      case FIXTURE_NODE.Function:
      case FIXTURE_NODE.Class:
        bind(node.d.name as ParseNode, node);
        return;
      case FIXTURE_NODE.Lambda:
        return;
      case FIXTURE_NODE.Comprehension:
        comprehensionWalruses(node);
        return;
      case FIXTURE_NODE.Assignment:
        for (const name of targetNames(node.d.leftExpr as ParseNode)) bind(name, node);
        break;
      case FIXTURE_NODE.AugmentedAssignment:
        for (const name of targetNames(node.d.leftExpr as ParseNode)) bind(name, node);
        break;
      case FIXTURE_NODE.AssignmentExpression:
        bind(node.d.name as ParseNode, node);
        break;
      case FIXTURE_NODE.For:
        for (const name of targetNames(node.d.targetExpr as ParseNode)) bind(name, node);
        break;
      case FIXTURE_NODE.WithItem:
        if (node.d.target !== undefined) for (const name of targetNames(node.d.target as ParseNode)) bind(name, node);
        break;
      case FIXTURE_NODE.Except:
        if (node.d.name !== undefined) bind(node.d.name as ParseNode, node);
        break;
      case FIXTURE_NODE.ImportAs: {
        // `import a.b` binds `a`; `import a.b as q` binds `q`.
        const name = (node.d.alias as ParseNode | undefined) ?? (node.d.module.d.nameParts as ParseNode[])[0];
        if (name !== undefined) bind(name, node);
        return;
      }
      case FIXTURE_NODE.ImportFromAs:
        bind((node.d.alias as ParseNode | undefined) ?? (node.d.name as ParseNode), node);
        return;
      case FIXTURE_NODE.Del:
        for (const target of node.d.targets as ParseNode[]) for (const name of targetNames(target)) bind(name, null);
        return;
      case FIXTURE_NODE.PatternAs:
      case FIXTURE_NODE.PatternMappingExpandEntry:
        if (node.d.target !== undefined) bind(node.d.target as ParseNode, node);
        break;
      case FIXTURE_NODE.PatternCapture:
        // `case _:` binds nothing.
        if (!node.d.isWildcard) bind(node.d.target as ParseNode, node);
        break;
      case FIXTURE_NODE.TypeAlias:
        bind(node.d.name as ParseNode, node);
        return;
    }
    for (const child of childrenOf(node)) visit(child);
  };
  // A comprehension's own targets are its scope's, but a walrus in it, or in a comprehension nested in it, binds in the scope around it.
  const comprehensionWalruses = (node: ParseNode): void => {
    if (node.nodeType === FIXTURE_NODE.Function || node.nodeType === FIXTURE_NODE.Class || node.nodeType === FIXTURE_NODE.Lambda) return;
    if (node.nodeType === FIXTURE_NODE.AssignmentExpression) bind(node.d.name as ParseNode, node);
    for (const child of childrenOf(node)) comprehensionWalruses(child);
  };
  if (scope.nodeType === FIXTURE_NODE.Function) for (const param of scope.d.params as ParseNode[]) if (param.d.name !== undefined) bind(param.d.name as ParseNode, param);
  for (const statement of (scope.d.suite?.d.statements ?? scope.d.statements) as ParseNode[]) visit(statement);
  return found.sort((a, b) => a.name.start - b.name.start);
}

/** The names a class's body binds, each mapped to the node of its last binding by place, as `scopeBindings` reads them; a name `del` unbinds last is left out. */
export function classBindings(cls: ParseNode): Map<string, ParseNode> {
  const out = new Map<string, ParseNode>();
  for (const [name, nodes] of scopeBindings(cls)) {
    const last = nodes[nodes.length - 1];
    if (last !== null && last !== undefined) out.set(name, last);
  }
  return out;
}

/**
 * Python's method resolution order (C3 linearization): the merge of the bases' own orders and the
 * list of the bases, each class by its key; null when no order exists, where Python raises.
 */
export function c3Merge<K>(lists: readonly (readonly K[])[]): K[] | null {
  const pending = lists.map((list) => [...list]).filter((list) => list.length > 0);
  const out: K[] = [];
  while (pending.length > 0) {
    const head = pending.map((list) => list[0]!).find((candidate) => pending.every((list) => !list.slice(1).includes(candidate)));
    if (head === undefined) return null;
    out.push(head);
    for (const list of pending) if (list[0] === head) list.shift();
    for (let k = pending.length - 1; k >= 0; k--) if (pending[k]!.length === 0) pending.splice(k, 1);
  }
  return out;
}

/**
 * A class's method resolution order: the class, then c3Merge of its bases' own orders and the list
 * of its bases. `basesOf` gives a class's bases as written, null when they cannot all be named; the
 * order is null then, when a base has no order, or when no order exists, where Python raises. A
 * class that is its own base, through a cycle, has none. `orders` keeps each order read, for the
 * next call.
 */
export function linearization<K>(key: K, basesOf: (key: K) => readonly K[] | null, orders: Map<K, K[] | null>): K[] | null {
  if (orders.has(key)) return orders.get(key)!;
  orders.set(key, null);
  const bases = basesOf(key);
  if (bases === null) return null;
  const baseOrders: K[][] = [];
  for (const base of bases) {
    const known = linearization(base, basesOf, orders);
    if (known === null) return null;
    baseOrders.push(known);
  }
  const merged = c3Merge([...baseOrders, bases]);
  const out = merged === null ? null : [key, ...merged];
  orders.set(key, out);
  return out;
}

/**
 * The kinds of pyright's syntax tree that place a declaration and a call, as pyright 1.1.414, the
 * version code-graph pins, numbers them (`ParseNodeType`, which its bundle does not export by name).
 * A test reads them back off a tree pyright parses.
 */
export const NODE = { Call: 9, Class: 10, Comprehension: 11, ComprehensionFor: 12, Constant: 14, ImportFromAs: 26, Function: 31, Global: 32, Lambda: 33, MemberAccess: 35, Module: 36, Name: 38, Nonlocal: 39, Number: 40, StringList: 48 } as const;

/**
 * Whether a function is no target the graph builds on (CODE_GRAPH.md, "Granularity"): a lambda, or a
 * def whose nearest enclosing scope, classes skipped, is a function or a lambda, such as a closure a
 * decorator or a fixture returns, or a method of a class written in a function. A rule that proves a
 * call's target from source answers with no such function and adds none as a further target.
 */
export function nestedInFunction(fn: ParseNode): boolean {
  if (fn.nodeType === NODE.Lambda) return true;
  for (let n = fn.parent; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
    if (n.nodeType === NODE.Function || n.nodeType === NODE.Lambda) return true;
  }
  return false;
}

/**
 * The named symbol a node is written in (CODE_GRAPH.md, "Granularity"): the nearest def around it,
 * the node itself when it is one, that is a target the graph builds on (no nestedInFunction), walking
 * outward past every def, lambda, class written in a function and comprehension. Null when there is
 * none, as for a lambda written at a module's top level or a node of a class body at the top.
 */
export function enclosingNamedDef(node: ParseNode): ParseNode | null {
  for (let n: ParseNode | undefined = node; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
    if (n.nodeType === NODE.Function && !nestedInFunction(n)) return n;
  }
  return null;
}

/**
 * The named symbol whose body evaluates a node (CODE_GRAPH.md, "Granularity"): the nearest def
 * around it, a target the graph builds on (no nestedInFunction), that holds it in its body. A def's
 * decorators, parameter defaults and annotations, and a class's decorators and base list, are
 * evaluated in the scope around the def or class (The Python Language Reference, "Function
 * definitions" and "Class definitions"), so a node written there belongs to that scope. Null when
 * there is none, as at a module's top or in a class body at the top. Unlike enclosingNamedDef, which
 * places the calls a def owns, it reads only where a value written in the code runs.
 */
export function bodyNamedDef(node: ParseNode): ParseNode | null {
  for (let child = node, n = node.parent; n !== undefined && n.nodeType !== NODE.Module; child = n, n = n.parent) {
    if (n.nodeType === NODE.Function && n.d.suite === child && !nestedInFunction(n)) return n;
  }
  return null;
}

/** Where the name an expression ends in is written: `x`, the `x` of `a.x`; null for any other expression. */
export const lastNameAt = (e: ParseNode): number | null => {
  if (e.nodeType === NODE.Name) return e.start;
  if (e.nodeType === NODE.MemberAccess) return (e.d.member as ParseNode).start;
  return null;
};

/** The scope a node is written in: the nearest def, class, lambda, comprehension or module that holds it. */
export const scopeOf = (n: ParseNode): ParseNode | undefined => {
  let up = n.parent;
  while (up !== undefined && up.nodeType !== NODE.Function && up.nodeType !== NODE.Class && up.nodeType !== NODE.Lambda && up.nodeType !== NODE.Comprehension && up.nodeType !== NODE.Module) up = up.parent;
  return up;
};

/** Whether a lambda's parameters or a comprehension's targets bind `name`. */
export const bindsInline = (scope: ParseNode, name: string): boolean => {
  if (scope.nodeType === NODE.Lambda) return (scope.d.params as ParseNode[]).some((p) => p.d.name?.d.value === name);
  const targets = (n: ParseNode): boolean => (n.nodeType === NODE.Name ? n.d.value === name : childrenOf(n).some(targets));
  return (scope.d.forIfNodes as ParseNode[]).some((f) => f.nodeType === NODE.ComprehensionFor && targets(f.d.targetExpr as ParseNode));
};

/** Whether an expression is written to as a binding target: of an assignment, annotated or augmented, a for or with target, a `del`, at any depth of an unpacking. A bare annotation binds nothing. */
export const writtenTo = (e: ParseNode): boolean => {
  let t = e;
  while (t.parent !== undefined && (t.parent.nodeType === FIXTURE_NODE.Tuple || t.parent.nodeType === FIXTURE_NODE.List || t.parent.nodeType === FIXTURE_NODE.Unpack)) t = t.parent;
  if (t.parent?.nodeType === FIXTURE_NODE.TypeAnnotation && t.parent.d.valueExpr === t) t = t.parent;
  const p = t.parent;
  if (p === undefined) return false;
  switch (p.nodeType) {
    case FIXTURE_NODE.Assignment:
    case FIXTURE_NODE.AugmentedAssignment:
      return p.d.leftExpr === t;
    case FIXTURE_NODE.For:
    case NODE.ComprehensionFor:
      return p.d.targetExpr === t;
    case FIXTURE_NODE.WithItem:
      return p.d.target === t;
    case FIXTURE_NODE.Del:
      return (p.d.targets as ParseNode[]).includes(t);
  }
  return false;
};
