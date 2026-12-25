/**
 * The member rule, a may edge rule: a call of a member `M` that is declared with no body in the repo,
 * a property or method signature of an interface or a type literal, a property of a class, a
 * constructor's parameter property included, or a property of an object literal, may run each function, method or class the repo stores in `M`. It
 * runs once every call has its must edges, since a stored parameter is followed to its function's
 * callers; the call stays unresolved.
 *
 * Example: `interface Deps { log: (s: string) => void }`, `const a: Deps = { log: alpha }` and
 * `const b: Deps = { log: beta }`: `deps.log(x)` with `deps: Deps` has may edges to `alpha` and
 * `beta`, each "possible, 1 of 2".
 *
 * Rule: CODE_GRAPH.md, "Edges on proof", the fourth may edges, read for TypeScript in README.md
 * beside the TypeScript rules, "May edges". The compiler's symbol of the member is its identity: no
 * class tree is walked, and a store is tied to `M` only where the compiler ties it.
 */
import type TS from "typescript5";
import type { Answered, CallSite, MayCandidate, MayEdgeRule, RuleContext } from "./contract.ts";
import { bindingsOf, keyName, parameterPropertyCandidates, unwrapped, writtenFunctionCandidates, writtenValueCandidates } from "./value.ts";

// GitHub Linguist reads a .ts file holding a "<" right before "TS" as a Qt translation file (XML), so a type
// argument never starts with the compiler's namespace here: this name stands in for it.
type AnyNode = TS.Node;

/** The rule of the may edges of a call of a member that holds a callable (CODE_GRAPH.md, "Edges on proof"). */
const MEMBER_RULE = "member";

/**
 * A member a call calls: `key`, the identity of its one symbol `M` by M's declarations, `name`, M's
 * name, and `fallback`, the default of the destructuring that bound the callee, if it has one.
 */
type CalledMember = { key: string; name: string; fallback: { checker: TS.TypeChecker; value: TS.Expression } | null };

/**
 * A place the repo stores in a member: a value written there (`x: V`, shorthand `x`, a field's
 * `x = V`, an assignment `a.x = V`), a constructor's parameter property, or a function written as the member itself (a method `x() {}`,
 * or an arrow function or a function expression as `x: () => {}`, `x = () => {}` or
 * `a.x = () => {}`), which the graph names by the member.
 */
type Store = { checker: TS.TypeChecker } & ({ value: TS.Expression } | { fn: TS.Node } | { property: TS.ParameterDeclaration });

export const memberRule: MayEdgeRule = {
  name: MEMBER_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx, answered) => {
    if (!("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    const member = calledMember(ctx, call);
    if (member === null) return [];
    const found: MayCandidate[] = [];
    const add = (candidates: readonly MayCandidate[]): void => {
      for (const c of candidates) if (!found.some((f) => f.node === c.node && f.runs === c.runs)) found.push(c);
    };
    if (member.fallback !== null) {
      const fallback = writtenValueCandidates(ctx, member.fallback.checker, member.fallback.value, answered);
      // A default the reading cannot prove may be what the call runs: no candidate is licensed then.
      if (fallback.length === 0) return [];
      add(fallback);
    }
    for (const store of storesOf(ctx, answered).get(member.key) ?? []) add(storeCandidates(ctx, store, answered));
    return found;
  },
};

/**
 * The identity of a symbol across the programs: where each of its declarations is written. Each
 * program's checker gives one member a symbol of its own, so a member is keyed by its declarations.
 */
function symbolKey(sym: TS.Symbol): string | null {
  const decls = sym.declarations ?? [];
  if (decls.length === 0) return null;
  return decls
    .map((d) => `${d.getSourceFile().fileName}\u0000${d.pos}`)
    .sort()
    .join("\u0001");
}

/** The keys of the declared symbols a symbol the compiler gives stands for: its root symbols, an instantiated member's declared one, each member of a union's. */
function rootKeys(checker: TS.TypeChecker, sym: TS.Symbol | undefined): Set<string> {
  const keys = new Set<string>();
  if (sym === undefined) return keys;
  for (const root of checker.getRootSymbols(sym)) {
    const key = symbolKey(root);
    if (key !== null) keys.add(key);
  }
  return keys;
}

/** Whether a type gives no one member to read: `any`, `unknown`, or a mapped type, itself or as a member of a union or an intersection. */
function unreadableType(ts: RuleContext["ts"], checker: TS.TypeChecker, type: TS.Type): boolean {
  const apparent = checker.getApparentType(type);
  const each = (t: TS.Type): TS.Type[] => (t.isUnionOrIntersection() ? t.types.flatMap(each) : [t]);
  return [type, apparent].flatMap(each).some((t) => (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 || (t.flags & ts.TypeFlags.Object && ((t as TS.ObjectType).objectFlags & ts.ObjectFlags.Mapped) !== 0));
}

/**
 * Whether a declaration is of a kind the rule reads a member by: a property signature or a method
 * signature of an interface or a type literal, a property declaration of a class or a constructor's
 * parameter property, or a property assignment, a shorthand property or a method of an object literal.
 */
function isMemberDeclaration(ts: RuleContext["ts"], d: TS.Declaration): boolean {
  if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) return ts.isInterfaceDeclaration(d.parent) || ts.isTypeLiteralNode(d.parent);
  if (ts.isPropertyDeclaration(d)) return ts.isClassLike(d.parent);
  if (ts.isParameter(d)) return ts.isParameterPropertyDeclaration(d, d.parent);
  if (ts.isPropertyAssignment(d) || ts.isShorthandPropertyAssignment(d)) return true;
  return ts.isMethodDeclaration(d) && ts.isObjectLiteralExpression(d.parent);
}

/** The callee a call is written with, through parentheses and `!`. */
function calleeExpression(ts: RuleContext["ts"], node: CallSite["node"]): TS.Expression {
  let callee: TS.Expression = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee)) callee = callee.expression;
  return callee;
}

/**
 * The member a bare name bound by an object destructuring reads, with the default written there:
 * a name declared once, by an element `{ x }` or `{ x: name }` of an object pattern, at any depth, of
 * a `const` or of a parameter that binds it nowhere again. Null for any other name, a rest element
 * and a computed key that is no string or number.
 */
function destructuredMember(ctx: RuleContext, checker: TS.TypeChecker, id: TS.Identifier): { sym: TS.Symbol | undefined; type: TS.Type; fallback: TS.Expression | undefined } | null {
  const { ts } = ctx;
  const sym = checker.getSymbolAtLocation(id);
  const decls = sym?.declarations ?? [];
  const element = decls[0];
  if (sym === undefined || decls.length !== 1 || element === undefined || !ts.isBindingElement(element) || !ts.isObjectBindingPattern(element.parent) || element.dotDotDotToken !== undefined) return null;
  const name = keyName(ts, element.propertyName ?? element.name);
  if (name === null) return null;
  let root: TS.Node = element;
  while (ts.isBindingElement(root) || ts.isObjectBindingPattern(root) || ts.isArrayBindingPattern(root)) root = root.parent;
  if (ts.isVariableDeclaration(root)) {
    if (!ts.isVariableDeclarationList(root.parent) || (root.parent.flags & ts.NodeFlags.Const) === 0) return null;
  } else if (ts.isParameter(root)) {
    if (bindingsOf(ts, checker, element, sym, root.parent).length > 0) return null;
  } else return null;
  const type = checker.getTypeAtLocation(element.parent);
  return { sym: checker.getPropertyOfType(type, name), type, fallback: element.initializer };
}

/**
 * The member a call calls, when the rule reads it: a callee `r.x`, `r["x"]` with a string key, or a
 * bare name a destructuring binds once (destructuredMember), whose receiver is no `super` (which
 * reads the base's prototype, where no field is stored) and whose receiver's type is no `any`,
 * `unknown` or mapped type, and that the compiler resolves to exactly one declared symbol `M`, every
 * declaration of which is in the repo and of a kind the rule reads (isMemberDeclaration). Null for
 * anything else: a union whose members give different symbols, an index signature, a member outside
 * the repo.
 */
function readMember(ctx: RuleContext, call: CallSite): CalledMember | null {
  const { ts } = ctx;
  const { checker } = call;
  const callee = calleeExpression(ts, call.node);
  let sym: TS.Symbol | undefined;
  let receiverType: TS.Type;
  let fallback: TS.Expression | undefined;
  if ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && callee.expression.kind === ts.SyntaxKind.SuperKeyword) return null;
  if (ts.isPropertyAccessExpression(callee)) {
    sym = checker.getSymbolAtLocation(callee.name);
    receiverType = checker.getTypeAtLocation(callee.expression);
  } else if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    sym = checker.getSymbolAtLocation(callee.argumentExpression);
    receiverType = checker.getTypeAtLocation(callee.expression);
  } else if (ts.isIdentifier(callee)) {
    const bound = destructuredMember(ctx, checker, callee);
    if (bound === null) return null;
    ({ sym, type: receiverType, fallback } = bound);
  } else return null;
  if (sym === undefined || unreadableType(ts, checker, receiverType)) return null;
  const roots = checker.getRootSymbols(sym);
  const keys = rootKeys(checker, sym);
  const [key] = keys;
  if (keys.size !== 1 || key === undefined) return null;
  const decls = roots[0]?.declarations ?? [];
  if (decls.length === 0 || !decls.every((d) => ctx.inRepo(d.getSourceFile()) && isMemberDeclaration(ts, d))) return null;
  return { key, name: roots[0]!.name, fallback: fallback === undefined ? null : { checker, value: fallback } };
}

/** The member each call calls, read once per call. */
const membersRead = new WeakMap<RuleContext, Map<AnyNode, CalledMember | null>>();
function calledMember(ctx: RuleContext, call: CallSite): CalledMember | null {
  const known = membersRead.get(ctx) ?? new Map<AnyNode, CalledMember | null>();
  membersRead.set(ctx, known);
  if (known.has(call.node)) return known.get(call.node)!;
  let member: CalledMember | null = null;
  if (!ctx.failedAt(call.node)) {
    try {
      member = readMember(ctx, call);
    } catch (error) {
      ctx.failed(call.node, error);
      throw error;
    }
  }
  known.set(call.node, member);
  return member;
}

/**
 * The keys of the members a property of a given name of an object literal stores in by the literal's
 * contextual type: that type's property of the name, read through a union only when its members
 * that have the property give one symbol. None for a mapped type or a type with no such property.
 */
function contextualKeys(ctx: RuleContext, checker: TS.TypeChecker, literal: TS.ObjectLiteralExpression, name: string): Set<string> {
  const { ts } = ctx;
  const type = checker.getContextualType(literal);
  if (type === undefined || unreadableType(ts, checker, type)) return new Set();
  const members = type.isUnion() ? type.types : [type];
  const keys = new Set<string>();
  for (const t of members) for (const key of rootKeys(checker, checker.getPropertyOfType(t, name))) keys.add(key);
  return type.isUnion() && keys.size > 1 ? new Set() : keys;
}

/** The keys of the members a class's own member of a given name fills in its `extends` and `implements` types: each type's property of that name. */
function heritageKeys(ctx: RuleContext, checker: TS.TypeChecker, cls: TS.ClassLikeDeclaration, name: string): Set<string> {
  const { ts } = ctx;
  const keys = new Set<string>();
  for (const clause of cls.heritageClauses ?? []) {
    for (const t of clause.types) {
      const type = checker.getTypeAtLocation(t);
      if (unreadableType(ts, checker, type)) continue;
      for (const key of rootKeys(checker, checker.getPropertyOfType(type, name))) keys.add(key);
    }
  }
  return keys;
}

/** The assignment operators that store their value: `=`, `??=`, `||=` and `&&=`. */
const storingAssignment = (ts: RuleContext["ts"], kind: TS.SyntaxKind): boolean =>
  kind === ts.SyntaxKind.EqualsToken || kind === ts.SyntaxKind.QuestionQuestionEqualsToken || kind === ts.SyntaxKind.BarBarEqualsToken || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken;

/** A function written as a value: an arrow function or a function expression. */
function writtenFunction(ts: RuleContext["ts"], value: TS.Expression | undefined): TS.Node | null {
  if (value === undefined) return null;
  const v = unwrapped(ts, value);
  return ts.isArrowFunction(v) || ts.isFunctionExpression(v) ? v : null;
}

/**
 * Every store of the repo to each member the calls call, read once per build: each file of the repo
 * is walked once, and a place is asked of the compiler only when the name it stores is one a called
 * member has. A store is filed under each member the compiler ties it to:
 * - a property `x: V`, a shorthand `x` or a method `x() {}` of an object literal, under its own
 *   symbol and the property of the literal's contextual type (contextualKeys);
 * - a class's field `x = V` or method `x() {}`, under its own symbol and, when not static, the
 *   property of each type the class extends or implements (heritageKeys);
 * - a constructor's parameter property, under the same as a field;
 * - an assignment `a.x = V` or `a["x"] = V`, by `=`, `??=`, `||=` or `&&=`, under the symbol the
 *   compiler gives the target.
 */
const storesRead = new WeakMap<RuleContext, Map<string, Store[]>>();
function storesOf(ctx: RuleContext, answered: readonly Answered[]): Map<string, Store[]> {
  const known = storesRead.get(ctx);
  if (known !== undefined) return known;
  const { ts } = ctx;
  const names = new Set<string>();
  for (const { call, answer } of answered) {
    if (!("state" in answer) || answer.state !== "unresolved") continue;
    const member = calledMember(ctx, call);
    if (member !== null) names.add(member.name);
  }
  const stores = new Map<string, Store[]>();
  const filed = new Map<string, Set<AnyNode>>();
  const file = (keys: Iterable<string>, at: TS.Node, store: Store): void => {
    for (const key of keys) {
      const here = filed.get(key) ?? new Set<AnyNode>();
      filed.set(key, here);
      if (here.has(at)) continue;
      here.add(at);
      stores.set(key, [...(stores.get(key) ?? []), store]);
    }
  };
  const own = (checker: TS.TypeChecker, name: TS.Node): Set<string> => rootKeys(checker, checker.getSymbolAtLocation(ts.isComputedPropertyName(name) ? name.expression : name));
  for (const { file: sf, checker } of names.size === 0 ? [] : ctx.repoFiles()) {
    const visit = (n: TS.Node): void => {
      try {
        if (ctx.failedAt(n)) {
          // A place the compiler fails on stores nothing the rule can read.
        } else if (ts.isObjectLiteralExpression(n)) {
          for (const p of n.properties) {
            if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p) && !ts.isMethodDeclaration(p)) continue;
            const name = keyName(ts, p.name);
            if (name === null || !names.has(name)) continue;
            const keys = new Set([...own(checker, p.name), ...contextualKeys(ctx, checker, n, name)]);
            if (ts.isMethodDeclaration(p)) file(keys, p, { checker, fn: p });
            else if (ts.isShorthandPropertyAssignment(p)) file(keys, p, { checker, value: p.name });
            else {
              const fn = writtenFunction(ts, p.initializer);
              file(keys, p, fn !== null ? { checker, fn } : { checker, value: p.initializer });
            }
          }
        } else if (ts.isClassLike(n)) {
          for (const m of n.members) {
            const value = ts.isPropertyDeclaration(m) ? m.initializer : undefined;
            if (!(ts.isPropertyDeclaration(m) && value !== undefined) && !(ts.isMethodDeclaration(m) && m.body !== undefined)) continue;
            const name = keyName(ts, m.name);
            if (name === null || !names.has(name)) continue;
            const isStatic = (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0;
            const keys = new Set([...own(checker, m.name), ...(isStatic || ts.isPrivateIdentifier(m.name) ? [] : heritageKeys(ctx, checker, n, name))]);
            const fn = value === undefined ? m : writtenFunction(ts, value);
            file(keys, m, fn !== null ? { checker, fn } : { checker, value: value! });
          }
        } else if (ts.isParameter(n) && ts.isParameterPropertyDeclaration(n, n.parent)) {
          const name = keyName(ts, n.name);
          if (name !== null && names.has(name)) file(new Set([...own(checker, n.name), ...heritageKeys(ctx, checker, n.parent.parent, name)]), n, { checker, property: n });
        } else if (ts.isBinaryExpression(n) && storingAssignment(ts, n.operatorToken.kind)) {
          let target = n.left;
          while (ts.isParenthesizedExpression(target)) target = target.expression;
          const key = ts.isPropertyAccessExpression(target) ? target.name : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression : null;
          if (key !== null && names.has(key.text)) {
            const fn = writtenFunction(ts, n.right);
            file(rootKeys(checker, checker.getSymbolAtLocation(key)), n, fn !== null ? { checker, fn } : { checker, value: n.right });
          }
        }
      } catch (error) {
        ctx.failed(n, error);
        throw error;
      }
      ts.forEachChild(n, visit);
    };
    if (ctx.failedAt(sf)) continue;
    try {
      visit(sf);
    } catch (error) {
      // A file nested too deep to walk, unless a place in it said so first.
      ctx.failed(sf, error);
      throw error;
    }
  }
  storesRead.set(ctx, stores);
  return stores;
}

/**
 * What one store gives: a function written as the member, its own node, which the call runs, or,
 * when the graph names it by its use, the named symbol around it, which the call does not run; a
 * value written there, read as an argument is read (writtenValueCandidates); a parameter property,
 * its default and what the class's constructions pass (parameterPropertyCandidates).
 */
function storeCandidates(ctx: RuleContext, store: Store, answered: readonly Answered[]): readonly MayCandidate[] {
  if ("property" in store) return parameterPropertyCandidates(ctx, store.checker, store.property, answered);
  if ("value" in store) return writtenValueCandidates(ctx, store.checker, store.value, answered);
  return writtenFunctionCandidates(ctx, store.fn);
}
