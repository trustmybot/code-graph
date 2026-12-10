// The first may edges: dispatch to an override (CODE_GRAPH.md, "Edges on proof"), as Class Hierarchy
// Analysis reads it from the classes of the repo alone. A method call through a value has a must
// edge to the method the value's class gives; each class below that class, at any depth, that
// defines its own method of the name is a candidate, and the call gets a may edge to that method.
// This is the rule alone, apart from pyright: tool.ts reads each class's parents and own methods off
// pyright's answers and hands them here as plain facts.

/** A class of the repo, by its index in ToolInput.nodes. */
export type ClassNode = number;

/**
 * What the rule reads of one class of the repo: the parent classes pyright names each as exactly one
 * class of the repo (a parent it does not name so is left out, which breaks the chain there), and the
 * methods its own body defines, each name with its nodes.
 */
export type ClassFacts = { parents: readonly ClassNode[]; methods: ReadonlyMap<string, readonly number[]> };

/**
 * Whether Python rewrites a method's name per class, so no subclass can override it: two leading
 * underscores and not two trailing (the language reference, "Identifiers": private name mangling).
 */
export const nameMangled = (name: string): boolean => name.startsWith("__") && !name.endsWith("__");

/**
 * Each class's direct children among `classes`, in the order `classes` lists them; a child that names
 * one parent twice is its child once. Built once per repo, since every call the rule answers reads it.
 */
export function classChildren(classes: ReadonlyMap<ClassNode, ClassFacts>): ReadonlyMap<ClassNode, readonly ClassNode[]> {
  const children = new Map<ClassNode, ClassNode[]>();
  for (const [child, facts] of classes) {
    for (const parent of new Set(facts.parents)) {
      const known = children.get(parent);
      if (known === undefined) children.set(parent, [child]);
      else known.push(child);
    }
  }
  return children;
}

/**
 * The candidates of a call of `name` on a value whose class is `start`: each method of that name
 * defined directly in a class strictly below `start`, at any depth, in the order the classes are
 * reached. A class that only inherits the method adds none, and the search goes on below it. A
 * name-mangled name has none. `must` is the call's must edge target, never a candidate of its own.
 * `children` is classChildren of `classes`; a caller answering many calls passes the one it built.
 */
export function overridesBelow(
  classes: ReadonlyMap<ClassNode, ClassFacts>,
  start: ClassNode,
  name: string,
  must: number,
  children: ReadonlyMap<ClassNode, readonly ClassNode[]> = classChildren(classes),
): number[] {
  if (nameMangled(name)) return [];
  const seen = new Set<ClassNode>([start]);
  const queue = [...(children.get(start) ?? [])];
  const candidates = new Set<number>();
  while (queue.length > 0) {
    const cls = queue.shift()!;
    // A class reached twice, through two parents or a cycle of parents, is read once.
    if (seen.has(cls)) continue;
    seen.add(cls);
    for (const method of classes.get(cls)?.methods.get(name) ?? []) if (method !== must) candidates.add(method);
    queue.push(...(children.get(cls) ?? []));
  }
  return [...candidates];
}
