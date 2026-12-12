// The field edges of Python's type-based resolution (CODE_GRAPH.md, "Edges on proof"): for each access
// of an attribute the built-in parser found, pyright's definition of the attribute's name decides
// what it reaches. A declaration of a field, `self.x = …` in a method or `x = …` in a class body, is
// the field node of its class; a property's method is an accessor the access runs, so the access is
// a call to it; anything else, a method, a class, a declaration outside the repo or no answer at all,
// proves no field and makes no edge. Nothing is ever matched by the attribute's name alone.
import type { Declaration, PythonFacts } from "./facts.ts";
import { FIXTURE_NODE, NODE, type ParseNode } from "./syntax.ts";
import type { AccessAnswer, ToolInput } from "../contract.ts";

/** The decorators that make a def a property's accessor, as the standard library names them. */
const PROPERTY_DECORATORS = ["builtins.property", "functools.cached_property"];
/** A property's own decorators that add an accessor to it: `@x.setter`, `@x.getter`, `@x.deleter`. */
const ACCESSOR_PARTS = new Set(["setter", "getter", "deleter"]);

const NO_EDGE: AccessAnswer = { fields: [], accessors: [] };

/** The nearest node around `node` of one of `kinds`, crossing none of `stops`; null when a stop or the module comes first. */
function around(node: ParseNode, kinds: readonly number[], stops: readonly number[]): ParseNode | null {
  for (let n = node.parent; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
    if (kinds.includes(n.nodeType)) return n;
    if (stops.includes(n.nodeType)) return null;
  }
  return null;
}

/** A class's qualified name, as the graph names it: the classes that hold it up to its file's top; null when a function holds it. */
function qualifiedClass(cls: ParseNode): string | null {
  const names: string[] = [];
  for (let n: ParseNode | undefined = cls; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
    if (n.nodeType === NODE.Function || n.nodeType === NODE.Lambda) return null;
    if (n.nodeType === NODE.Class) names.unshift(n.d.name.d.value as string);
  }
  return names.join(".");
}

/**
 * The class a field's declaration belongs to: for `self.x` or `cls.x`, the class whose method writes
 * it; for a name, the class whose body binds it. Null for any other declaration.
 */
function holderOf(name: ParseNode): string | null {
  const member = name.parent;
  if (member?.nodeType === NODE.MemberAccess && member.d.member === name) {
    if ((member.d.leftExpr as ParseNode).nodeType !== NODE.Name) return null;
    const method = around(member, [NODE.Function], [NODE.Class, NODE.Lambda]);
    const cls = method === null ? null : around(method, [NODE.Class], [NODE.Function, NODE.Lambda]);
    return cls === null ? null : qualifiedClass(cls);
  }
  const cls = around(name, [NODE.Class], [NODE.Function, NODE.Lambda, NODE.Comprehension]);
  return cls === null ? null : qualifiedClass(cls);
}

/** Whether a def is a property's accessor: a decorator proven the standard library's property, or `@x.setter` and its kin. */
function isAccessor(facts: PythonFacts, file: string, def: ParseNode): boolean {
  return ((def.d.decorators as ParseNode[] | undefined) ?? []).some((decorator) => {
    const expr = decorator.d.expr as ParseNode;
    if (expr.nodeType === NODE.MemberAccess) return ACCESSOR_PARTS.has((expr.d.member as ParseNode).d.value as string);
    return PROPERTY_DECORATORS.some((full) => facts.isStandard(file, expr, full));
  });
}

/**
 * pyright's answer for each access of a field the graph holds (ToolInput.accesses), in order. `moved`
 * gives where an offset of a file is in the copy a module gives pyright of it, when one does.
 */
export function answerAccesses(facts: PythonFacts, input: ToolInput, moved: (file: string, offset: number) => number = (_file, offset) => offset): AccessAnswer[] {
  const fields = input.fields ?? [];
  const byPlace = new Map<string, number>();
  fields.forEach((f, index) => byPlace.set(`${f.path}\u0000${f.holder}\u0000${f.name}`, index));
  return (input.accesses ?? []).map((access) => {
    const tree = facts.tree(access.path);
    if (tree === undefined) return NO_EDGE;
    const uri = facts.uriOf(access.path);
    const pos = moved(access.path, access.pos);
    const name = facts.nodeAt(tree, pos);
    if (name === undefined || name.nodeType !== NODE.Name || name.start !== pos || name.d.value !== access.name) return NO_EDGE;
    const found = new Set<number>();
    const accessors = new Set<number>();
    for (const decl of facts.definitionsAt(uri, facts.positionAt(uri, name.start)) as Declaration[]) {
      if (!facts.inRepo(decl.uri)) continue;
      const file = facts.fileOf(decl.uri);
      const declared = facts.declaredAt(decl.uri, decl.range);
      if (declared !== null) {
        // A def is a field's target never: a property's accessor is a method the access calls.
        if (declared.nodeType === NODE.Function && isAccessor(facts, file, declared)) for (const node of facts.nodesOf(decl.uri, decl.range)) accessors.add(node);
        continue;
      }
      const declName = facts.nameAt(decl.uri, decl.range);
      if (declName === null || declName.parent?.nodeType === FIXTURE_NODE.Parameter) continue;
      const holder = holderOf(declName);
      const field = holder === null ? undefined : byPlace.get(`${file}\u0000${holder}\u0000${declName.d.value as string}`);
      if (field !== undefined) found.add(field);
    }
    return { fields: [...found], accessors: [...accessors] };
  });
}
