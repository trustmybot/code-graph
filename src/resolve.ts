// Resolves a reference to its definition only on proof, carried over from the plugin's resolver:
// the same file, a resolved import, an explicit path, a declared receiver type, or the one
// definition of a script. A bare name that matches a symbol elsewhere is never
// proof, so such a reference stays unresolved rather than risk a wrong edge.
import { basename, posix } from "node:path";
import { type EdgeType, type ExtractedEdge, type ExtractedExport, NODE_LABELS, type NodeLabel } from "./extract.ts";
import { fileCandidates, ImportConfig } from "./import-config.ts";
import { FIELD_EDGES, settingName } from "./languages/index.ts";

/**
 * A symbol an edge may end at; `id` is the caller's own index for it. `reach` marks a function
 * nested in another, which only its own file's bare call may name, and one bound as an object's
 * key or an assignment's target, which no bare call names. `within` is a nested function's or
 * class's parent's lines: the only lines whose bare call, or whose class lookup, may name it.
 */
export type Candidate = {
  id: number;
  path: string;
  kind: NodeLabel;
  qualified_name: string;
  reach?: "nested" | "member";
  within?: [number, number];
  /** The `id` of the symbol that holds it, when one does. */
  parent?: number;
  /** The line it starts on. */
  line?: number;
  /** 1 on a type its language calls a class (ExtractedSymbol.makesObjects). */
  makesObjects?: 1;
  /** A class's bases as its file names them; '' for one that is no plain name. */
  bases?: readonly string[];
  /** The names a class binds to anything but a method, each hiding a parent's method of that name. */
  fields?: readonly string[];
};

/** Where a reference resolved to, and why: `exact` on a proof that names the definition, `name` on a receiver's declared type. */
export type ResolvedTarget = { dst: number; how: "exact" | "name" };

/** The kinds that are callables: a function and a method. A class is named by a call too (isClass). */
const CALLABLE_KINDS = new Set<NodeLabel>([NODE_LABELS.function, NODE_LABELS.method]);
/**
 * A class: a type its language calls one, which a construction names (CODE_GRAPH.md, "A construction
 * resolves to the class"), a receiver's written type proves, and whose parents a method is looked up in.
 */
const isClass = (c: Candidate): boolean => c.kind === NODE_LABELS.type && c.makesObjects === 1;
/** Whether a reference may name `c` as a callable: a function, a method or a class. */
const callable = (c: Candidate): boolean => CALLABLE_KINDS.has(c.kind) || isClass(c);
/**
 * Global variables: a name a statement of the file declares outside any type or function
 * (CODE_GRAPH.md, "Node labels"). A call whose name the language's lookup ends at such a
 * declaration, in the file's own scope or through an import, resolves to it: the declaration is
 * the proof, so no type is needed (trustmybot/tmb#332). Only a call resolves so; any other use of
 * the name does not.
 */
const GLOBAL_VARIABLES = new Set<NodeLabel>([NODE_LABELS.globalVariable]);
/** Edges that name something no node of the graph is: they are never resolved. */
export const NAME_ONLY_EDGES: ReadonlySet<EdgeType> = new Set<EdgeType>(["covers"]);
/**
 * Edges kept only on proof (CODE_GRAPH.md, "Settings keys"): one the resolver cannot tie to a node
 * is no reference the graph could miss, so it is neither stored nor counted as unresolved.
 */
export const PROOF_ONLY_EDGES: ReadonlySet<EdgeType> = new Set<EdgeType>(["reads_config", ...FIELD_EDGES]);

/** A symbol's name as references use it: a method's own name, else its qualified name. */
export function shortName(kind: NodeLabel, qualifiedName: string): string {
  return kind === NODE_LABELS.method ? qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1) : qualifiedName;
}

/** A relative import specifier resolved against the importing file, trying the TS forms of a `.js` specifier. */
export function resolveImport(fromFile: string, spec: string | null, fileSet: ReadonlySet<string>): string | null {
  if (!spec || !spec.startsWith(".")) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  for (const c of fileCandidates(base)) if (fileSet.has(c)) return c;
  return null;
}

/**
 * A Python dotted module resolved to `mod.py` or `mod/__init__.py`. Leading dots climb from
 * the importing file's package; an absolute module is tried from the repo root, then `src/`.
 */
export function resolvePythonImport(fromFile: string, spec: string | null, fileSet: ReadonlySet<string>): string | null {
  if (!spec) return null;
  const module = spec.replace(/^\.+/, "");
  const dots = spec.length - module.length;
  const parts = module.split(".").filter(Boolean);
  let roots = [".", "src"];
  if (dots > 0) {
    const pkg = posix.normalize(posix.join(posix.dirname(fromFile), ...Array<string>(dots - 1).fill("..")));
    if (pkg.startsWith("..")) return null;
    roots = [pkg];
  }
  for (const root of roots) {
    const base = posix.join(root, ...parts);
    for (const c of parts.length ? [`${base}.py`, `${base}/__init__.py`] : [`${base}/__init__.py`]) {
      const path = posix.normalize(c);
      if (fileSet.has(path)) return path;
    }
  }
  return null;
}

/** Where a name a file exports comes from: a declaration, or a whole module (`export * as ns from`). */
type Origin = { path: string; name: string } | { namespace: string };
/** An origin, and whether a cycle was cut on the way, so the answer depends on the chain that asked. */
type Followed = { origin: Origin | null; cut: boolean };

const originKey = (o: Origin): string => ("namespace" in o ? `*\u0000${o.namespace}` : `${o.path}\u0000${o.name}`);

/** The one item of a list, else undefined: two that share a name prove neither (trustmybot/tmb#287). */
const sole = <V>(list: readonly V[]): V | undefined => (list.length === 1 ? list[0] : undefined);

/** What a name a file imports is bound to: the file the import names, null when it names none, and the name there. */
type ImportBinding = { file: string | null; name: string };

function push<V>(map: Map<string, V[]>, key: string, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export class Resolver {
  private readonly byName = new Map<string, Candidate[]>();
  private readonly byId = new Map<number, Candidate>();
  private readonly modules = new Map<string, number>();
  private readonly byBase = new Map<string, Candidate[]>();
  private readonly fileSet = new Set<string>();
  private readonly importMap = new Map<string, Map<string, string>>();
  /** Each file's names bound by its own top-level imports, by the name the file uses (trustmybot/tmb#287). */
  private readonly importBindings = new Map<string, Map<string, ImportBinding | null>>();
  private readonly sourced = new Map<string, string[]>();
  /** The names each file declares at its top level. */
  private readonly topLevel = new Map<string, Set<string>>();
  private readonly followed = new Map<string, Origin | null>();
  /** Each settings file's keys: the id of each `setting` node by its name. No call ever resolves to one. */
  private readonly settings = new Map<string, Map<string, number>>();

  /**
   * Imports that name the repo's own code (a relative path, a `paths` alias, a package of the repo)
   * and name no file of the commit: they resolve to no file node, nor, resolved the same way, to any
   * path of `treeFiles`. An import of a real file the graph has no node for (minified, too large,
   * failed to parse, in a language no module reads, or left out by rule) is not counted.
   */
  unresolvedImports = 0;

  /** `treeFiles` is every file path of the commit, those left out by rule included; it moves only `unresolvedImports`. */
  constructor(
    candidates: Iterable<Candidate>,
    pending: Iterable<{ from: string; edge: ExtractedEdge }>,
    private readonly config: ImportConfig = new ImportConfig(new Map()),
    private readonly exports: ReadonlyMap<string, readonly ExtractedExport[]> = new Map(),
    treeFiles: ReadonlySet<string> = new Set(),
  ) {
    for (const c of candidates) {
      this.byId.set(c.id, c);
      if (c.kind === NODE_LABELS.setting) {
        const keys = this.settings.get(c.path) ?? new Map<string, number>();
        keys.set(c.qualified_name, c.id);
        this.settings.set(c.path, keys);
      } else if (c.kind === NODE_LABELS.file) {
        this.modules.set(c.path, c.id);
        this.fileSet.add(c.path);
        push(this.byBase, basename(c.path), c);
      } else {
        push(this.byName, shortName(c.kind, c.qualified_name), c);
        // A method or a field is a member of its type, never a name of its file's top level.
        if (c.kind !== NODE_LABELS.method && c.kind !== NODE_LABELS.field && c.reach === undefined) {
          const names = this.topLevel.get(c.path) ?? new Set<string>();
          names.add(c.qualified_name);
          this.topLevel.set(c.path, names);
        }
      }
    }
    for (const { from, edge } of pending) {
      if (edge.kind === "imports") {
        const { file: target, local } = this.importTarget(from, edge);
        if (target === null && local && this.importTarget(from, edge, treeFiles).file === null) this.unresolvedImports++;
        // An import made inside a function holds only there: its calls carry it themselves.
        if (target && edge.bound === undefined) {
          const map = this.importMap.get(from) ?? new Map<string, string>();
          map.set(edge.dst_name, target);
          this.importMap.set(from, map);
        }
        if (edge.bound === undefined) {
          const names = this.importBindings.get(from) ?? new Map<string, ImportBinding | null>();
          const local = edge.local ?? edge.dst_name;
          const known = names.get(local);
          // A name two imports bind to two things is bound by neither on proof.
          names.set(local, known === undefined || (known !== null && known.file === target && known.name === edge.dst_name) ? { file: target, name: edge.dst_name } : null);
          this.importBindings.set(from, names);
        }
      } else if (edge.kind === "sources") {
        const target = this.scriptTarget(edge.dst_name);
        if (target !== undefined) push(this.sourced, from, target.path);
      }
    }
  }

  /** The script a `runs` or `sources` edge names: its repo path, or the one file with that basename. */
  private scriptTarget(name: string): { id: number; path: string } | undefined {
    const byPath = name.includes("/") ? this.modules.get(name) : undefined;
    if (byPath !== undefined) return { id: byPath, path: name };
    const cands = this.byBase.get(name) ?? [];
    return cands.length === 1 ? cands[0] : undefined;
  }

  /**
   * The file an `imports` edge names among `files`, the file nodes unless another set is given, and
   * whether it names the repo's own code; in Python, `from pkg import x` names pkg/x.py when pkg
   * defines no x.
   */
  private importTarget(from: string, edge: ExtractedEdge, files: ReadonlySet<string> = this.fileSet): { file: string | null; local: boolean } {
    if (!from.endsWith(".py")) {
      if (!edge.hint) return { file: null, local: false };
      if (edge.hint.startsWith(".")) return { file: resolveImport(from, edge.hint, files), local: true };
      return this.config.resolve(from, edge.hint, files);
    }
    const local = edge.hint?.startsWith(".") === true;
    const module = resolvePythonImport(from, edge.hint, files);
    if (module && (this.byName.get(edge.dst_name) ?? []).some((c) => c.path === module)) return { file: module, local };
    if (!edge.hint || edge.hint === edge.dst_name) return { file: module, local };
    const submodule = `${edge.hint}${edge.hint.endsWith(".") ? "" : "."}${edge.dst_name}`;
    return { file: resolvePythonImport(from, submodule, files) ?? module, local };
  }

  /** The repo file a module specifier written in `from` names, or null when it names none. */
  private moduleFile(from: string, spec: string): string | null {
    if (from.endsWith(".py")) return resolvePythonImport(from, spec, this.fileSet);
    if (spec.startsWith(".")) return resolveImport(from, spec, this.fileSet);
    return this.config.resolve(from, spec, this.fileSet).file;
  }

  /**
   * Where `name`, as `path` exports it, is declared (trustmybot/tmb#233): the file itself, or
   * the end of its re-exports, followed step by step. Null when a step cannot be proven, when
   * a file comes twice in one chain, or when two stars give the name from two declarations.
   */
  private originOf(path: string, name: string): Origin | null {
    return this.follow(path, name, new Set()).origin;
  }

  private follow(path: string, name: string, seen: ReadonlySet<string>): Followed {
    if (this.topLevel.get(path)?.has(name)) return { origin: { path, name }, cut: false };
    if (seen.has(path)) return { origin: null, cut: true };
    const key = `${path}\u0000${name}`;
    const known = this.followed.get(key);
    if (known !== undefined) return { origin: known, cut: false };
    const result = this.followExports(path, name, new Set(seen).add(path));
    // An answer cut short by a cycle holds only for the chain that asked.
    if (!result.cut) this.followed.set(key, result.origin);
    return result;
  }

  private followExports(path: string, name: string, seen: ReadonlySet<string>): Followed {
    const entries = this.exports.get(path) ?? [];
    // A name the file exports by name wins over every star.
    const byName = entries.filter((e) => (e.kind === "name" || e.kind === "namespace") && e.name === name);
    if (byName.length > 1) return { origin: null, cut: false };
    const own = byName[0];
    if (own?.kind === "namespace") {
      const file = this.moduleFile(path, own.source);
      return { origin: file === null ? null : { namespace: file }, cut: false };
    }
    if (own?.kind === "name") {
      if (own.source === null) return { origin: this.topLevel.get(path)?.has(own.original) ? { path, name: own.original } : null, cut: false };
      const file = this.moduleFile(path, own.source);
      return file === null ? { origin: null, cut: false } : this.follow(file, own.original, seen);
    }
    const python = path.endsWith(".py");
    // A star never gives a default export.
    if (!python && name === "default") return { origin: null, cut: false };
    let origin: Origin | null = null;
    let cut = false;
    let unproven = false;
    for (const star of entries) {
      if (star.kind !== "star") continue;
      const file = this.moduleFile(path, star.source);
      if (file === null) {
        unproven = true;
        continue;
      }
      if (python) {
        // Python's star gives the names of `__all__`, else every name not starting with `_`.
        const all = this.exports.get(file)?.find((e) => e.kind === "all");
        if (all?.kind === "all" && all.names === null) {
          unproven = true;
          continue;
        }
        if (all?.kind === "all" ? !all.names!.includes(name) : name.startsWith("_")) continue;
      }
      const step = this.follow(file, name, seen);
      cut ||= step.cut;
      if (step.origin === null) continue;
      if (origin !== null && originKey(origin) !== originKey(step.origin)) return { origin: null, cut };
      origin = step.origin;
    }
    // A star that cannot be followed may give the name too: no star's answer is then proof.
    return { origin: unproven ? null : origin, cut };
  }

  /**
   * The top-level symbol `name` declared in `origin` that a reference may name, when it is a
   * declaration: a callable, or a global variable for a call. Never a class's method of that name.
   */
  private declarationAt(origin: Origin | null, call: boolean): number | undefined {
    if (origin === null || "namespace" in origin) return undefined;
    return sole((this.byName.get(origin.name) ?? []).filter((c) => c.path === origin.path && c.reach === undefined && c.kind !== NODE_LABELS.method && namable(c, call)))?.id;
  }

  /**
   * The classes named `name` that `path` declares and a lookup written on `line` of it sees: those
   * of the file's top, and those declared in a function or a block around that line, which hide
   * the ones further out. A line of another file (null) sees no class declared in a function.
   */
  private classesAt(path: string, name: string, line: number | null): Candidate[] {
    const all = (this.byName.get(name) ?? []).filter((c) => c.path === path && isClass(c));
    const local = all.filter((c) => c.reach === "nested" && line !== null && c.within !== undefined && line >= c.within[0] && line <= c.within[1]);
    if (local.length === 0) return all.filter((c) => c.reach === undefined);
    const innermost = Math.max(...local.map((c) => c.within![0]));
    return local.filter((c) => c.within![0] === innermost);
  }

  /**
   * The class named `name` as a lookup on `line` of `from` sees it: its own, or the one its import
   * binding that name leads to, an import under a new name included (trustmybot/tmb#287). Null
   * when no one class is proven: the file declares two of that name in reach, or the import names
   * no class of the repo.
   */
  private classOf(from: string, name: string, line: number | null): Candidate | null {
    const own = this.classesAt(from, name, line);
    if (own.length > 0) return sole(own) ?? null;
    const bound = this.importBindings.get(from)?.get(name);
    if (bound === undefined || bound === null || bound.file === null) return null;
    const there = this.classesAt(bound.file, bound.name, null);
    if (there.length > 0) return sole(there) ?? null;
    const origin = this.originOf(bound.file, bound.name);
    return origin !== null && "path" in origin ? (sole(this.classesAt(origin.path, origin.name, null)) ?? null) : null;
  }

  /**
   * The methods the class `cls` declares under `name`: those named through it in its file, less
   * those another type of that name holds, such as a class declared in a function.
   */
  private ownMethods(cls: Candidate, name: string): Candidate[] {
    const qualified = `${cls.qualified_name}.${name}`;
    return (this.byName.get(name) ?? []).filter((c) => {
      if (c.kind !== NODE_LABELS.method || c.path !== cls.path || c.qualified_name !== qualified) return false;
      const holder = c.parent === undefined ? undefined : this.byId.get(c.parent);
      return holder === undefined || holder.kind !== NODE_LABELS.type || holder.id === cls.id;
    });
  }

  /**
   * The method `name` of a class as the language finds it on the object itself (trustmybot/tmb#246):
   * the class's own, else its parents', in the repo. The first class that has the name decides,
   * so a field of that name stops the lookup (trustmybot/tmb#287). Undefined when there is none;
   * null when a class has the name as no one method, a parent is not a class of the repo or two
   * parents give two methods, so no answer is proof.
   */
  private methodOf(cls: Candidate, name: string, seen: ReadonlySet<number>): number | undefined | null {
    if (seen.has(cls.id)) return null;
    if (cls.fields?.includes(name)) return null;
    const own = this.ownMethods(cls, name);
    if (own.length > 0) return sole(own)?.id ?? null;
    const bases = cls.bases ?? [];
    const found = new Set<number>();
    for (const base of bases) {
      // A class's bases are looked up where the class is written.
      const parent = base === "" ? null : this.classOf(cls.path, base, cls.line ?? null);
      if (parent === null) return null;
      const hit = this.methodOf(parent, name, new Set(seen).add(cls.id));
      if (hit === null) return null;
      if (hit !== undefined) found.add(hit);
    }
    return found.size > 1 ? null : [...found][0];
  }

  /** The field node the class `cls` itself holds under `name`, when it holds one. */
  private ownField(cls: Candidate, name: string): Candidate | undefined {
    return sole((this.byName.get(`${cls.qualified_name}.${name}`) ?? []).filter((c) => c.kind === NODE_LABELS.field && c.path === cls.path && c.parent === cls.id));
  }

  /**
   * The field `name` of a class as an access on the object itself finds it (CODE_GRAPH.md, "Edges on
   * proof"), by the lookup methodOf makes: the class's own field node, else its parents', in the repo.
   * The first class that has the name decides, so a method, an accessor or any other name the class
   * binds stops the lookup with no field. Undefined when there is none; null when no answer is proof.
   */
  private fieldOf(cls: Candidate, name: string, seen: ReadonlySet<number>): number | undefined | null {
    if (seen.has(cls.id)) return null;
    const own = this.ownField(cls, name);
    if (own !== undefined) return own.id;
    if (this.ownMethods(cls, name).length > 0 || cls.fields?.includes(name)) return null;
    const found = new Set<number>();
    for (const base of cls.bases ?? []) {
      const parent = base === "" ? null : this.classOf(cls.path, base, cls.line ?? null);
      if (parent === null) return null;
      const hit = this.fieldOf(parent, name, new Set(seen).add(cls.id));
      if (hit === null) return null;
      if (hit !== undefined) found.add(hit);
    }
    return found.size > 1 ? null : [...found][0];
  }

  /**
   * The field a read or a write of an attribute reaches, on the proof a method call on the same object
   * needs: on `self` or `cls`, the class it is written in and its parents; on a name proven to be a
   * class of the repo, that class's own field. Any other object proves no class: no field.
   */
  private fieldTarget(from: string, edge: ExtractedEdge): number | undefined {
    if (edge.bound === "value" || edge.hint === null) return undefined;
    const cls = this.classOf(from, edge.hint, edge.line);
    if (cls === null) return undefined;
    if (edge.bound === "self") return this.fieldOf(cls, edge.dst_name, new Set()) ?? undefined;
    return edge.bound === undefined ? this.ownField(cls, edge.dst_name)?.id : undefined;
  }

  /**
   * Whether a file of the repo declares `name` at its top level. In a language whose files can
   * share one global scope, such as a TypeScript script with no import or export, that
   * declaration is the global itself, so a built-in of that name is not proven (trustmybot/tmb#252).
   */
  declaresAtTop(name: string): boolean {
    for (const names of this.topLevel.values()) if (names.has(name)) return true;
    return false;
  }

  private readonly packages = new Map<string, boolean>();

  /**
   * Whether the module an import of `from` names is an external package (trustmybot/tmb#252).
   * With `searched`, the paths at which the language finds it in any folder it searches, it is
   * external when no file of the repo is at one of them. Without, it is external when the repo's
   * import settings resolve it to no file and to none of the repo's own code, the same answer
   * that makes such an import no miss.
   */
  isPackage(from: string, spec: string, searched?: readonly string[]): boolean {
    const key = searched === undefined ? `${posix.dirname(from)}\u0000${spec}` : `\u0000${searched.join("\u0000")}`;
    const known = this.packages.get(key);
    if (known !== undefined) return known;
    let external: boolean;
    if (searched !== undefined) {
      const at = searched.map((s) => `/${s}`);
      external = !this.anyFile((f) => at.some((s) => (s.endsWith("/") ? `/${f}`.includes(s) : `/${f}`.endsWith(s))));
    } else {
      const target = this.config.resolve(from, spec, this.fileSet);
      external = target.file === null && !target.local;
    }
    this.packages.set(key, external);
    return external;
  }

  private anyFile(test: (file: string) => boolean): boolean {
    for (const file of this.fileSet) if (test(file)) return true;
    return false;
  }

  /**
   * The key a read of a settings file names (ExtractedEdge.key): the file is the one its specifier
   * names, as an import of it resolves, and the key is the path's own node there, else the node of
   * the longest leading part of the path that is one. Undefined when the file is no settings file
   * the graph reads or no leading part is a key of it.
   */
  private settingTarget(from: string, edge: ExtractedEdge): number | undefined {
    if (!edge.hint || !edge.key) return undefined;
    const file = edge.hint.startsWith(".") ? resolveImport(from, edge.hint, this.fileSet) : this.config.resolve(from, edge.hint, this.fileSet).file;
    const keys = file === null ? undefined : this.settings.get(file);
    if (keys === undefined) return undefined;
    for (let depth = edge.key.length; depth > 0; depth--) {
      const id = keys.get(settingName(edge.key.slice(0, depth)));
      if (id !== undefined) return id;
    }
    return undefined;
  }

  resolve(from: string, edge: ExtractedEdge): ResolvedTarget | null {
    if (NAME_ONLY_EDGES.has(edge.kind)) return null;
    if (edge.kind === "reads_config") return resolvedTo(this.settingTarget(from, edge), "exact");
    if (FIELD_EDGES.has(edge.kind)) return resolvedTo(this.fieldTarget(from, edge), "exact");
    if (edge.kind === "imports") {
      const target = this.importTarget(from, edge).file;
      if (!target) return null;
      const hit = (this.byName.get(edge.dst_name) ?? []).find((c) => c.path === target);
      return resolvedTo(hit?.id ?? this.modules.get(target), "exact");
    }
    if (edge.kind === "bundles") return resolvedTo(this.modules.get(edge.dst_name), "exact");
    if (edge.kind === "runs" || edge.kind === "sources") return resolvedTo(this.scriptTarget(edge.dst_name)?.id, "exact");
    const call = edge.call === 1;
    const cands = (this.byName.get(edge.dst_name) ?? []).filter(callable);
    // A bare or imported name is never a class's method of that name (trustmybot/tmb#242). A call
    // of it may name a global variable too (trustmybot/tmb#332).
    const declared = (this.byName.get(edge.dst_name) ?? []).filter((c) => namable(c, call) && c.reach === undefined && c.kind !== NODE_LABELS.method);
    // A name bound around the reference is looked up there first, and only there (trustmybot/tmb#246).
    if (edge.bound === "value") return null;
    if (edge.bound === "self") {
      const cls = edge.hint === null ? null : this.classOf(from, edge.hint, edge.line);
      return cls === null ? null : resolvedTo(this.methodOf(cls, edge.dst_name, new Set()) ?? undefined, "exact");
    }
    if (edge.bound === "import") {
      const file = this.importTarget(from, { ...edge, kind: "imports" }).file;
      if (file === null) return null;
      const there = declared.filter((c) => c.path === file);
      return resolvedTo(there.length > 0 ? sole(there)?.id : this.declarationAt(this.originOf(file, edge.dst_name), call), "exact");
    }
    if (edge.bound === "function") {
      const at = cands.filter((c) => c.path === from && c.reach !== "member" && String(c.line) === edge.hint);
      return resolvedTo(at.length === 1 ? at[0]!.id : undefined, "exact");
    }
    // A call on `this` outside a class it can name has nothing to look in.
    if (edge.hint === "this") return null;
    if (edge.hint !== null) {
      // `ns.f()` on a name imported from a file that exports it as `export * as ns from`.
      const imported = this.importBindings.get(from)?.get(edge.hint);
      const namespace = imported?.file ? this.originOf(imported.file, imported.name) : null;
      if (namespace !== null && "namespace" in namespace) return resolvedTo(this.declarationAt(this.originOf(namespace.namespace, edge.dst_name), call), "exact");
      // A receiver's type is only a name: the call resolves only when that name is proven to be a
      // class of this repo, defined in this file or imported from a file of it.
      const cls = this.classOf(from, edge.hint, edge.line);
      if (cls === null) return null;
      return resolvedTo(sole(this.ownMethods(cls, edge.dst_name))?.id, "exact");
    }
    // A name the file declares twice names neither on proof (trustmybot/tmb#287).
    const same = declared.filter((c) => c.path === from);
    // Data the file binds by an import as well is bound twice, and which binding holds depends on
    // the order they run in, which the graph does not keep: neither is proof (trustmybot/tmb#332).
    if (same.some((c) => GLOBAL_VARIABLES.has(c.kind)) && this.importBindings.get(from)?.has(edge.dst_name)) return null;
    if (same.length > 0) return resolvedTo(sole(same)?.id, "exact");
    // A function nested in another is resolved by its bare name from inside its parent, and only when
    // no other nested function of that name is in reach there.
    const nested = cands.filter((c) => c.reach === "nested" && c.path === from && c.within && edge.line >= c.within[0] && edge.line <= c.within[1]);
    if (nested.length === 1) return resolvedTo(nested[0]!.id, "exact");
    const viaImport = this.importMap.get(from)?.get(edge.dst_name);
    if (viaImport) {
      const direct = declared.filter((c) => c.path === viaImport);
      // A name the imported file re-exports resolves to where it is declared (trustmybot/tmb#233).
      return resolvedTo(direct.length > 0 ? sole(direct)?.id : this.declarationAt(this.originOf(viaImport, edge.dst_name), call), "exact");
    }
    const viaSource = (this.sourced.get(from) ?? []).map((p) => declared.find((c) => c.path === p)).find(Boolean);
    return resolvedTo(viaSource?.id, "exact");
  }
}

/**
 * The state of a call written in a function (trustmybot/tmb#252): resolved to a definition of the
 * repo, external (code outside the repo: built-ins and packages), or unresolved.
 *
 * Distinct from an edge's `resolution` ('exact', 'name' or 'unresolved'), which says how an edge of
 * any kind found its target node. A call state is set on calls alone and adds where an edge with no
 * target goes: an external call and an unresolved call both have resolution 'unresolved'. A
 * resolved call has resolution 'exact' or 'name'.
 */
export const CALL_STATES = ["resolved", "external", "unresolved"] as const;
export type CallState = (typeof CALL_STATES)[number];

/**
 * Where a call goes when it is not resolved, on the same proof an edge needs (trustmybot/tmb#252):
 * external when the language's lookup ends at one of its built-ins that no file of the repo
 * declares at its top level, or at an import of a module that names no file of the repo and none
 * of its own code; else unresolved.
 */
export function callState(resolver: Resolver, from: string, edge: ExtractedEdge, target: ResolvedTarget | null): CallState {
  if (target !== null) return "resolved";
  const external = edge.external;
  if (external === undefined) return "unresolved";
  if (external.kind === "builtin") return resolver.declaresAtTop(external.name) ? "unresolved" : "external";
  return resolver.isPackage(from, external.module, external.searched) ? "external" : "unresolved";
}

function resolvedTo(dst: number | undefined, how: ResolvedTarget["how"]): ResolvedTarget | null {
  return dst === undefined ? null : { dst, how };
}

/** Whether a reference may name `c`: a callable always, a global variable only from a call. */
function namable(c: Candidate, call: boolean): boolean {
  return callable(c) || (call && GLOBAL_VARIABLES.has(c.kind));

}
