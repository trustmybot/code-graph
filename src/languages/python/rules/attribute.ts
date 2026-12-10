/**
 * The attribute rule, a may edge rule: a call `r.x(...)` that no proof resolves, whose receiver's
 * class K is known, may run each def or class a store to `x` in K's class tree can hold. It runs
 * once every call has its must edges, since a stored parameter's candidates are what the callers of
 * its def pass; the call stays unresolved.
 *
 * Example: `class Client: def __init__(self, handler=default_handler): self.handler = handler`
 * and `def send(self, x): return self.handler(x)`, with `Client(handler=log_and_send)`:
 * `self.handler(x)` has may edges to `default_handler` and `log_and_send`.
 *
 * Why the union of the stores: an attribute holds only what was assigned to it, and an instance of
 * K, or K itself, is reached by the stores of K, of the classes it inherits from and of the classes
 * that inherit from it, which may be the instance's own class. So the union of the stores over the
 * class tree is every value it can hold, unless code outside the tree writes it: `obj.x = f`
 * elsewhere, `setattr`, a decorator. The rule does not see those, which is why the edge is a may
 * edge and not a must edge.
 *
 * Rule: CODE_GRAPH.md, "Edges on proof".
 */
import type { AttributeStore, Uri } from "../facts.ts";
import type { ClassNode } from "../overrides.ts";
import { FIXTURE_NODE, NODE, type ParseNode, scopeOf } from "../syntax.ts";
import type { Answered, MayCandidate, MayEdgeRule, RuleContext } from "./contract.ts";
import { parameterCandidates, parameterOf, takesReceiver, valueCandidates } from "./shared.ts";

/** The rule of the may edges of a call of an attribute that holds a callable (CODE_GRAPH.md, "Edges on proof"). */
const ATTRIBUTE_RULE = "attribute";

/**
 * The class of the repo a receiver `r` of a call `r.x(...)` is, or is an instance of: the class
 * whose method takes `r` as its receiver parameter, `self` or a `classmethod`'s `cls`, by the one
 * declaration pyright gives `r`; else the class pyright's type of `r` is, an instance of it or the
 * class itself (valueClass). Null for `super()` and for anything else, a receiver of no known
 * type, a union, a class outside the repo.
 */
const receiverClass = (ctx: RuleContext, uri: Uri, receiver: ParseNode): ClassNode | null => {
  const { facts } = ctx;
  if (receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super") return null;
  if (receiver.nodeType === NODE.Name) {
    const decls = facts.definitionsAt(uri, facts.positionAt(uri, receiver.start));
    const declared = decls.length === 1 && facts.inRepo(decls[0]!.uri) ? facts.nameAt(decls[0]!.uri, decls[0]!.range) : null;
    const param = declared?.parent;
    const fn = param?.parent;
    if (param?.nodeType === FIXTURE_NODE.Parameter && fn?.nodeType === NODE.Function && (fn.d.params as ParseNode[])[0] === param && takesReceiver(ctx, facts.fileOf(decls[0]!.uri), fn)) {
      const cls = scopeOf(fn)!;
      const node = facts.nodeNamed(decls[0]!.uri, cls.d.name as ParseNode);
      if (node !== null) return node;
    }
  }
  return facts.valueClass(receiver);
};

/**
 * The candidates one store gives: its value read as the parameter rule reads an argument
 * (valueCandidates), a parameter of the storing method followed to that method's callers as the
 * parameter rule follows one (parameterCandidates). A function stored on the class itself is bound
 * to the instance it is read through, so the call does not pass its arguments to it as written: it
 * comes with no value the call runs it by, and makes the call no caller of it.
 */
const storeCandidates = (ctx: RuleContext, store: AttributeStore, answered: readonly Answered[]): readonly MayCandidate[] => {
  const { facts } = ctx;
  const candidates = valueCandidates(ctx, facts.fileOf(store.uri), store.uri, store.value, (name) => {
    const p = parameterOf(ctx, store.uri, name, store.statement);
    return p === null ? null : parameterCandidates(ctx, p, answered);
  });
  if (!store.onClass) return candidates;
  return candidates.map((c) => (c.called === null || facts.classesOfRepo().has(c.node) ? c : { node: c.node, called: null }));
};

/**
 * The attribute rule's may edges (CODE_GRAPH.md, "Edges on proof"): a call `r.x(...)` that no
 * proof resolves and that has no may edge yet, whose receiver's class K is known (receiverClass),
 * gets a may edge to each candidate of each store to `x` (Classes.attributeStores) that a class of
 * K's class tree (Classes.classTree) makes: K, its bases and its subclasses in the repo. Each
 * candidate comes with the value that named it, so the call is a caller of it for the parameter
 * rule through the contract (MayCandidate).
 */
export const attributeRule: MayEdgeRule = {
  name: ATTRIBUTE_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx, answered) => {
    if (call.kind !== "named" || call.site === null || call.callee.nodeType !== NODE.MemberAccess || call.callee.d.member !== call.name) return [];
    if (!("state" in soFar) || soFar.state !== "unresolved" || soFar.may !== undefined) return [];
    const cls = receiverClass(ctx, call.uri, call.callee.d.leftExpr as ParseNode);
    if (cls === null) return [];
    const name = call.name.d.value as string;
    const found: MayCandidate[] = [];
    for (const each of ctx.facts.classTree(cls)) {
      for (const store of ctx.facts.attributeStores(each, name)) {
        for (const candidate of storeCandidates(ctx, store, answered)) {
          if (!found.some((c) => c.node === candidate.node && c.called?.value === candidate.called?.value)) found.push(candidate);
        }
      }
    }
    return found;
  },
};
