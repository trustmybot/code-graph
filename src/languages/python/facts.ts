// The facts layer of the Python code graph (README.md, "Layout"): each question the rules ask about
// the code, answered from the program pyright opened over one commit and from the graph's nodes.
// tool.ts opens the program and builds the facts once per opened repo (pythonFacts); the rules,
// decorators.ts and modules/pytest/fixtures.ts among them, read the code only through
// PythonFacts, so none of them calls pyright itself. What the facts read once, such as each class of the repo, is kept in the
// closure pythonFacts makes, so every cache lives as long as one opened program. This file imports
// the syntax helpers (syntax.ts), the class facts of the override rule (overrides.ts) and the
// contract's types, never tool.ts or a rule.
import path from "node:path";
import { bindsInline, childrenOf, FIXTURE_NODE, lastNameAt, linearization, NODE, type ParseNode, scopeBindingNames, scopeOf, SIMPLE_ARGUMENT, writtenTo } from "./syntax.ts";
import { type ClassFacts, type ClassNode, classChildren, nameMangled } from "./overrides.ts";
import type { Exporting } from "./load.ts";
import type { ClassType, Declaration, FunctionType, Lines, OverloadedType as Overloaded, Position, Program, Range, ServiceProvider, Type, Uri } from "./pyright.ts";
import type { ToolInput, ToolNode } from "../contract.ts";

/** The extension of a stub file, which declares a module's types for a checker (PEP 484, "Stub Files"). */
export const STUB_EXTENSION = ".pyi";

/** The most `from m import name` steps a stub's declaration is followed through to the def or class in the `.py` beside it. */
const STUB_SOURCE_STEPS = 8;

export type { Declaration, Position, Range, Uri };

/** A def of the repo, or a lambda of it: its file and its syntax node. */
export type Def = { file: string; def: ParseNode };

/** A class of the graph: its file and its name inside the file, outermost first. */
export type QualifiedClass = { file: string; qualified: readonly string[] };

/** A type pyright's evaluator gives an expression; only the facts read its members. */
export type PyType = Type;

/**
 * Every binding of a called value the syntax shows, read without pyright's judgement of which
 * code is reachable (CODE_GRAPH.md, "A called value resolves by its type"), as declarations at the
 * name each binds, which boundBy then follows or refuses. `complete` is false when a binding is one
 * no declaration stands for: a `global` or `nonlocal` statement naming it, a lambda's parameter or
 * a comprehension's target, or a scope that cannot be read.
 */
export type Bindings = { decls: { uri: Uri; range: Range }[]; complete: boolean };

/** What pythonFacts reads: pyright's parts, the program it opened over the commit, and where the repo and its environment are. */
export type OpenedProgram = {
  part: Exporting;
  program: Program;
  /** The repo's folder, absolute. */
  root: string;
  /** pyright's service provider, which a Uri is made with. */
  services: ServiceProvider;
  /** The files of the commit pyright is served, its settings included. */
  commitFiles: ReadonlyMap<string, string>;
  /** The environment's folder inside the repo, relative to it, or null when it is not inside. */
  envRel: string | null;
};

/** Where things are: a file of the repo by its path, and whether a declaration's file is the repo's. */
export interface Places {
  /** The Uri of a file of the repo, by its path relative to the repo. */
  uriOf(file: string): Uri;
  /** The path of a Uri relative to the repo, `/`-separated. */
  fileOf(uri: Uri): string;
  /** A declaration's file is the repo's when the commit holds it; the environment's are not. */
  inRepo(uri: Uri): boolean;
}

/** The syntax of a file as pyright reads it now, with the texts the fixture module gives it. */
export interface Syntax {
  /** pyright's syntax tree of a file as the commit holds it. */
  tree(file: string): ParseNode | undefined;
  /** The text pyright reads of a file, or undefined when it reads none. */
  text(uri: Uri): string | undefined;
  /** The node of a tree an offset is in, the innermost one. */
  nodeAt(tree: ParseNode, offset: number): ParseNode | undefined;
  /** The position of an offset of a file pyright reads. */
  positionAt(uri: Uri, offset: number): Position;
  /** Gives pyright these texts of these files, and every other file its own text. */
  show(texts: ReadonlyMap<string, string>): void;
}

/** What pyright's definition provider names, and the nodes of the graph that is. */
export interface Definitions {
  /** pyright's own "go to definition" at a position: a stub's declaration gives way to its source when pyright finds one. */
  definitionsAt(uri: Uri, position: Position): Declaration[];
  /** pyright's type definition or definition at an offset of a file as it reads it now. */
  declarationsAt(file: string, offset: number, ask: "type" | "definition"): Declaration[];
  /** The syntax node a declaration names, when it is the name of a class or a function: that class or function. */
  declaredAt(uri: Uri, range: Range): ParseNode | null;
  /** The name written exactly where a declaration's range starts, or null. */
  nameAt(uri: Uri, range: Range): ParseNode | null;
  /** The nodes of the graph a declaration in the repo is, by "Node labels", matched by place. */
  nodesOf(uri: Uri, range: Range): number[];
  /** The one node a class or a function declared at this name is, or null. */
  nodeNamed(uri: Uri, name: ParseNode): number | null;
  /** A declaration as "go to definition" gives it: one in a stub pyright has read gives way to its source, when it has one. */
  sourcesOf(decl: Declaration): Declaration[];
  /** Whether a declaration is a class, in the repo or outside it; a declaration pyright gives no syntax for counts as one. */
  isClassDeclaration(d: Declaration): boolean;
  /** The class of the repo a declaration names: exactly one declaration, in the repo, of a class that is a node of the graph, and that node. */
  classDeclared(decls: readonly Declaration[]): { uri: Uri; declared: ParseNode; index: number } | null;
  /** The right-hand side of a plain assignment of a single target whose target's name a declaration's range starts at; null for any other declaration. */
  assignedValue(uri: Uri, range: Range): ParseNode | null;
  /**
   * The class pyright names at an offset: its type definition, or its definition. A class only when
   * the answer is exactly one class that is a node of the graph and no function holds it; else null.
   */
  classAt(file: string, offset: number, ask: "type" | "definition"): QualifiedClass | null;
  /** Whether pyright's type of the expression at an offset is an instance of a class, not a class object such as `type[C]`. */
  instanceAt(file: string, offset: number): boolean;
  /**
   * What a class's base names, by pyright's definition at an offset of the file as the commit holds
   * it: a class as `classAt` names one; "external" when every declaration is outside the repo; else null.
   */
  baseAt(file: string, offset: number): QualifiedClass | "external" | null;
  /**
   * Where pyright's definition at an offset of the file as the commit holds it leads: exactly one
   * declaration, in a file of the repo, as that file and the offset its range starts at, which is
   * a def's name, or 0 for a module itself; else null.
   */
  definitionAt(file: string, offset: number): { file: string; offset: number } | null;
  /** The one def of the repo a name or attribute written in `file` holds, proven by pyright's definition and every binding of it; null otherwise. */
  defNamed(file: string, expr: ParseNode): Def | null;
  /** The one def of the repo a call's callee written in `file` resolves to, as the tool resolves any call to one declaration: pyright's definition, statically bound, so an override in a subclass does not matter; null otherwise. */
  calledDef(file: string, callee: ParseNode): Def | null;
  /** Whether a name or attribute written in `file` is proven to be the standard library's object of this full name, such as `typing.overload`, declared outside the repo. */
  isStandard(file: string, expr: ParseNode, fullName: string): boolean;
  /** Whether an argument is proven outside the repo or a literal. */
  provenArgument(file: string, e: ParseNode): boolean;
  /** The one declaration a name holds, of the declarations of its bindings, `@overload` stubs read as the def after them; null otherwise. */
  heldDeclaration(decls: readonly Declaration[]): Declaration | null;
  /** Whether pyright's own resolution of an import statement's module, as it binds the file, leads to no file the graph reads: unresolved, or resolved outside the repo only. */
  importResolvesOutside(uri: Uri, module: ParseNode): boolean;
}

/** What pyright's type evaluator gives an expression, and what Python's lookup finds on that type. */
export interface Types {
  /** pyright's type of an expression where it is written, as it narrows it there; undefined when it gives none. */
  typeOf(node: ParseNode): PyType | undefined;
  /** Whether a type is Unknown or Any. */
  isUnknownType(type: PyType): boolean;
  /** Whether a type is one function or bound method. */
  isFunctionType(type: PyType): boolean;
  /** Whether a type is an overloaded function. */
  isOverloadedType(type: PyType): boolean;
  /** Whether a type is an instance of a class. */
  isInstanceType(type: PyType): boolean;
  /** Whether a type is a class object, one that can be instantiated. */
  isClassType(type: PyType): boolean;
  /** Whether a type is a module. */
  isModuleType(type: PyType): boolean;
  /** Whether pyright's type of an expression is a class object, a type variable read as the class it stands for, so `cls` in a classmethod is one; an instance is none. */
  isClassObject(expression: ParseNode): boolean;
  /** The declaration of a function type, undefined for one pyright writes with no def, such as a lambda's. */
  functionDeclaration(type: PyType): Declaration | undefined;
  /** The declaration of each overload of an overloaded type, and of its implementation when it is a function. */
  overloadDeclarations(type: PyType): (Declaration | undefined)[];
  /**
   * The declarations of the `__call__` an instance's class gives through its method resolution
   * order; null when no class gives it, or when a class any callable satisfies gives it: a class of
   * the language's own callable kinds, or a Protocol class (PEP 544).
   */
  callDeclarations(type: PyType): (Declaration | undefined)[] | null;
  /** Whether an instance's class gets `__new__` from `object`. */
  newFromObject(type: PyType): boolean;
  /** Whether a class gets `__new__` from `object`, or from the standard library's `BaseException`, as pyright's builtins at `at` declare it. */
  newFromObjectOrBaseException(type: PyType, at: ParseNode): boolean;
  /** Whether a class's or an instance's metaclass gets `__call__` from `type`. */
  metaclassCallFromType(type: PyType): boolean;
  /** Whether a class's or an instance's metaclass is `type` itself. */
  metaclassIsType(type: PyType): boolean;
  /** Whether a type is a class that derives from `type`: a metaclass. */
  derivesFromType(type: PyType): boolean;
  /** The class of the repo an expression's value is, as pyright's type evaluator infers its type; null for anything else. */
  valueClass(expression: ParseNode): ClassNode | null;
  /** The class of the repo that is the metaclass of the class object an expression's value is, a type variable read as the class it stands for: its effective metaclass, one class node of the repo; null for anything else, `type` and a metaclass outside the repo among them. */
  metaclassOf(expression: ParseNode): ClassNode | null;
  /**
   * Each class of the repo an expression's value may be an instance of whose instance a call runs
   * through `__call__`, by pyright's type of it: one per member of a union, a type variable read as
   * the class it stands for, each a class instance whose class is one class node of the repo and
   * gets `__call__` from a class no callable satisfies by itself (callDeclarations). A member of
   * unknown type, `Any`, a class object, a class outside the repo or with no `__call__` adds none.
   */
  calledInstanceClasses(expression: ParseNode): ClassNode[];
  /**
   * The class of the repo an instance of which a called attribute `recv.attr` written in `file` is
   * called on, by pyright's type of `recv`: exactly one class of the repo. Null for anything else: a
   * callee that is no attribute, `super()`, a class itself, a union, a class outside the repo or an
   * unknown type.
   */
  receiverClass(file: string, callee: ParseNode): ClassNode | null;
}

/** Every binding of a name the syntax shows, reachable or not, by Python's scoping. */
export interface NameBindings {
  /** A declaration by its file and where it starts, so a binding the syntax shows and the declaration pyright gives for it are one. */
  declKey(d: Declaration): string;
  /** A set of declarations as one key, whatever their order: how a base class outside the repo is named in a class's order. */
  declsKey(decls: readonly Declaration[]): string;
  /** A name's declaration, as pyright's declarations give one. */
  declOf(uri: Uri, name: ParseNode): Declaration;
  /** The bindings of a called value or an alias step: of each scope pyright's declarations live in, and, for a name, of the scope its use is looked up in. */
  syntaxBindings(decls: readonly Declaration[], use: { uri: Uri; node: ParseNode } | null): Bindings;
  /** Every binding of a name that Python's lookup reaches from where it is written; null when no one scope is proven. */
  lookedUpBindings(name: ParseNode): { name: ParseNode; node: ParseNode | null }[] | null;
  /** The one binding of a name that Python's lookup reaches from where it is written; null otherwise. */
  onlyBinding(name: ParseNode): ParseNode | null;
  /** Whether a `global` or `nonlocal` statement anywhere under a scope, nested defs included, names `name`, so a binding may come from elsewhere. */
  declaredOutside(scope: ParseNode, name: string): boolean;
  /** The attribute names a class's methods bind on `self`. */
  selfBound(cls: ParseNode): string[];
}

/** The classes of the repo, their method resolution orders, and what Python's attribute lookup finds through them. */
export interface Classes {
  /** Each class of the repo that is a node, with its parents and the methods its own body defines. */
  classesOfRepo(): ReadonlyMap<ClassNode, ClassFacts>;
  /** Each class of the repo's direct children. */
  classChildrenOfRepo(): ReadonlyMap<ClassNode, readonly ClassNode[]>;
  /** The name of every method some class of the repo defines in its own body. */
  methodNamesOfRepo(): ReadonlySet<string>;
  /** The names each class of the repo binds as an attribute. */
  classBindingsOfRepo(): ReadonlyMap<ClassNode, ReadonlySet<string>>;
  /** A class of the repo's syntax, by its node. */
  classSyntax(cls: ClassNode): { uri: Uri; node: ParseNode } | undefined;
  /** A class's method resolution order: a class of the repo by its node, one outside it by its key; null when one cannot be built. */
  orderOf(cls: ClassNode): (ClassNode | string)[] | null;
  /** Whether a class outside the repo, by its key, has an attribute `name` from itself or a base other than `object`. */
  outsideBinds(key: string, name: string): boolean;
  /** The class of the repo whose own body defines the method a call's must edge goes to; null when it is no such method. */
  methodClass(decls: readonly Declaration[], must: number): ClassNode | null;
  /** Whether a called attribute `recv.attr` may hold another value than the one its bindings give, through a class below the receiver's class. */
  reboundBelow(file: string, callee: ParseNode, decls: readonly Declaration[]): boolean;
  /**
   * The def Python's attribute lookup finds for `name` on an instance of the class `cls`: the first
   * class on `cls`'s method resolution order, `cls` included, that binds `name` in its own body binds
   * it by exactly one def. Null when that class binds it any other way, such as an assignment or an
   * import, when no class binds it, or when the order cannot be built.
   */
  attributeDef(cls: ClassNode, name: string): Def | null;
  /** A class of the repo's class tree: the class, each class of the repo above it by its parents and each below it by its children, at any depth. */
  classTree(cls: ClassNode): ClassNode[];
  /** Each store to the attribute `name` a class of the repo's own body and methods make (AttributeStore), in place order. */
  attributeStores(cls: ClassNode, name: string): readonly AttributeStore[];
}

/**
 * A store to an attribute a class of the repo makes: `x = V` or `x: T = V` in its body, or
 * `self.x = V` in one of its methods through that method's receiver parameter. `value` is V, the
 * value of the last `=` of a chain, written in `uri`; `statement` is the assignment that holds it.
 * `onClass` is true for a store on the class itself, in its body or through the class a
 * `classmethod`, `__new__` or a method Python makes a classmethod takes first, so a function stored
 * there is bound to an instance it is read through; false for a store on an instance.
 */
export type AttributeStore = { uri: Uri; value: ParseNode; statement: ParseNode; onClass: boolean };

/** Every question the rules ask about the code of one opened repo. */
export interface PythonFacts extends Places, Syntax, Definitions, Types, NameBindings, Classes {}

/** The facts of one program pyright opened over a commit, for the graph's nodes and files in `input`. */
export function pythonFacts({ part, program, root, services, commitFiles, envRel }: OpenedProgram, input: ToolInput): PythonFacts {
  const { DefinitionProvider, DefinitionFilter, TypeDefinitionProvider } = part("DefinitionProvider");
  const { Uri } = part("Uri");
  const { CancellationToken } = part("CancellationToken");
  const { convertOffsetToPosition, convertPositionToOffset } = part("convertOffsetToPosition");
  const { findNodeByOffset } = part("findNodeByOffset");
  const { isClass, isFunction, isOverloaded, isClassInstance, isInstantiableClass, isAnyOrUnknown, isModule, OverloadedType, ClassType } = part("isClass");
  const { lookUpObjectMember, lookUpClassMember } = part("lookUpObjectMember");
  const { doForEachSubtype } = part("doForEachSubtype");
  const { getImportInfo, getInfoReader } = part("getImportInfo");

  const uriOf = (file: string): Uri => Uri.file(path.join(root, file), services);
  /** Each overload of an overloaded type, and its implementation when it is a function. */
  const overloadFunctions = (type: Overloaded): FunctionType[] => [
    ...OverloadedType.getOverloads(type),
    ...[OverloadedType.getImplementation(type)].filter((f): f is FunctionType => f !== undefined && isFunction(f)),
  ];

  const rel = (uri: Uri): string => path.relative(root, uri.getFilePath()).split(path.sep).join("/");
  const envPrefix = envRel === null ? null : `${envRel}/`;
  /** A declaration's file is the repo's when the commit holds it; the environment's are not. */
  const inRepo = (uri: Uri): boolean => {
    const file = rel(uri);
    return commitFiles.has(file) && (envPrefix === null || !file.startsWith(envPrefix));
  };

  const nodesByFile = new Map<string, { index: number; node: ToolNode }[]>();
  input.nodes.forEach((node, index) => {
    const here = nodesByFile.get(node.path) ?? [];
    here.push({ index, node });
    nodesByFile.set(node.path, here);
  });

  const lineAt = (offset: number, lines: Lines): number => convertOffsetToPosition(offset, lines).line + 1;

  /** Whether nothing between a node and its file's top makes a scope of its own: the name is the file's. */
  const fileLevel = (node: ParseNode): boolean => {
    for (let n = node.parent; n !== undefined; n = n.parent) {
      if (n.nodeType === NODE.Function || n.nodeType === NODE.Class || n.nodeType === NODE.Lambda || n.nodeType === NODE.Comprehension) return false;
      if (n.nodeType === NODE.Module) return true;
    }
    return false;
  };

  /**
   * The node a declaration in the repo is, by "Node labels": a class or a function wherever it
   * is declared, at the top of its file, in a class or in another function, or a global variable.
   * Matched by place, so an `@overload` stub
   * matches the node of its stubs when no definition follows them, and else none, since the
   * definition that runs is the node: of its name, in its file, its lines overlapping the node's; of
   * several, the one that starts where the declaration or its name does, when only one does.
   */
  const nodesOf = (uri: Uri, range: Range): number[] => {
    const file = rel(uri);
    if (!input.files.has(file)) return [];
    const parsed = program.getParseResults(uri);
    if (parsed === undefined) return [];
    const lines = parsed.tokenizerOutput.lines;
    const offset = convertPositionToOffset(range.start, lines);
    if (offset === undefined) return [];
    const name = findNodeByOffset(parsed.parserOutput.parseTree, offset) as ParseNode | undefined;
    if (name === undefined || name.nodeType !== NODE.Name || name.start !== offset) return [];
    const owner = name.parent;
    let declared: ParseNode;
    if (owner !== undefined && (owner.nodeType === NODE.Function || owner.nodeType === NODE.Class) && owner.d.name === name) {
      declared = owner;
    } else if (fileLevel(name)) {
      declared = name;
    } else {
      return [];
    }
    const start = lineAt(declared.start, lines);
    const end = lineAt(declared.start + declared.length, lines);
    const named = name.d.value as string;
    const overlapping = (nodesByFile.get(file) ?? []).filter(({ node }) => node.name === named && node.start <= end && node.end >= start);
    if (overlapping.length <= 1) return overlapping.map(({ index }) => index);
    const starts = new Set([start, lineAt(name.start, lines)]);
    const starting = overlapping.filter(({ node }) => starts.has(node.start));
    return (starting.length === 1 ? starting : overlapping).map(({ index }) => index);
  };

  // PreferSource is pyright's own "go to definition": a declaration in a stub (`.pyi`) gives way to
  // its source when pyright finds one, in the repo or its environment, and stands alone when none.
  // A stub of the repo pyright leaves standing is then followed to the `.py` beside it (stubSources).
  const definitionsAt = (uri: Uri, position: Position): { uri: Uri; range: Range }[] =>
    stubSources(((new DefinitionProvider(program, uri, position, DefinitionFilter.PreferSource, CancellationToken.None).getDefinitions() as { uri: Uri; range: Range }[] | undefined) ?? []).filter((d) => !d.uri.isEmpty()));

  const declarationsAt = (file: string, offset: number, ask: "type" | "definition"): { uri: Uri; range: Range }[] => {
    const uri = uriOf(file);
    const parsed = program.getParseResults(uri);
    if (parsed === undefined) return [];
    const position = convertOffsetToPosition(offset, parsed.tokenizerOutput.lines);
    const provider = ask === "type" ? new TypeDefinitionProvider(program, uri, position, CancellationToken.None) : new DefinitionProvider(program, uri, position, DefinitionFilter.PreferSource, CancellationToken.None);
    return stubSources(((provider.getDefinitions() as { uri: Uri; range: Range }[] | undefined) ?? []).filter((d) => !d.uri.isEmpty()));
  };

  /** The `.py` file beside a stub of the repo, of the same folder and stem (a package's `__init__.py` beside its `__init__.pyi`); null for any other file, a stub outside the repo among them. */
  const sourceBeside = (uri: Uri): Uri | null => {
    if (!uri.getFilePath().endsWith(STUB_EXTENSION) || !inRepo(uri)) return null;
    const source = rel(uri).slice(0, -1);
    return commitFiles.has(source) ? uriOf(source) : null;
  };
  /** A file's syntax tree as pyright bound it, so the import resolutions it records are the tree's. */
  const boundTree = (uri: Uri): ParseNode | undefined => {
    program.getBoundSourceFile(uri);
    return program.getParseResults(uri)?.parserOutput.parseTree as ParseNode | undefined;
  };
  /** A class's or a function's qualified name in its file, outermost first; null for any other declaration, or one inside a function. */
  const declaredChain = (d: { uri: Uri; range: Range }): string[] | null => {
    const declared = declaredAt(d.uri, d.range);
    if (declared === null) return null;
    const chain: string[] = [];
    for (let n: ParseNode | undefined = declared; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
      if ((n.nodeType === NODE.Function && n !== declared) || n.nodeType === NODE.Lambda) return null;
      if (n === declared || n.nodeType === NODE.Class) chain.unshift(n.d.name.d.value as string);
    }
    return chain;
  };
  /** Whether a scope's own statements, not a def or class nested in it, hold a wildcard import, `from m import *`, which may bind any name. */
  const importsWildcard = (scope: ParseNode): boolean => {
    const visit = (n: ParseNode): boolean => {
      if (n !== scope && (n.nodeType === NODE.Function || n.nodeType === NODE.Class || n.nodeType === NODE.Lambda)) return false;
      if (n.nodeType === FIXTURE_NODE.ImportFrom && n.d.isWildcardImport === true) return true;
      return childrenOf(n).some(visit);
    };
    return visit(scope);
  };
  /**
   * The one def or class a qualified name is in a scope of a source file, a module or a class body:
   * its first name bound there by one class, or by one def with `@overload` stubs before it
   * (heldDeclaration), or by one `from m import name` of a module of the repo, looked up in that
   * module (or in the `.py` beside it, when pyright resolves the import to its stub), at most `steps`
   * imports deep; the rest of the name looked up in that class's body. Null for any other binding,
   * such as an assignment, a wildcard import, a `global` statement, or a module outside the repo.
   */
  const boundIn = (uri: Uri, scope: ParseNode, chain: readonly string[], steps: number): { uri: Uri; range: Range } | null => {
    const [name, ...members] = chain;
    if (name === undefined || importsWildcard(scope)) return null;
    if (scope.nodeType === NODE.Module && namesDeclaredOutside(scope).has(name)) return null;
    const bindings = scopeBindingNames(scope).filter((b) => b.name.d.value === name);
    let held: { uri: Uri; range: Range } | null = null;
    if (bindings.length > 0 && bindings.every((b) => b.node?.nodeType === NODE.Function || b.node?.nodeType === NODE.Class)) {
      held = heldDeclaration(bindings.map((b) => declOf(uri, b.name)));
    } else if (bindings.length === 1 && bindings[0]!.node?.nodeType === NODE.ImportFromAs) {
      held = importedFrom(uri, bindings[0]!.node, steps);
    }
    if (held === null || members.length === 0) return held;
    const cls = declaredAt(held.uri, held.range);
    return cls?.nodeType === NODE.Class ? boundIn(held.uri, cls, members, steps) : null;
  };
  /** The one def or class a `from m import name` binds, by boundIn in the module pyright resolves `m` to: a `.py` of the repo, or the `.py` beside a stub of the repo; null otherwise. */
  const importedFrom = (uri: Uri, importAs: ParseNode, steps: number): { uri: Uri; range: Range } | null => {
    const from = importAs.parent;
    if (steps === 0 || from?.nodeType !== FIXTURE_NODE.ImportFrom) return null;
    const resolution = getImportInfo(from.d.module as ParseNode, getInfoReader(program));
    const target = resolution?.resolvedUris[resolution.resolvedUris.length - 1];
    if (target === undefined || target.isEmpty() || !inRepo(target)) return null;
    const module = target.getFilePath().endsWith(STUB_EXTENSION) ? sourceBeside(target) : target;
    const tree = module === null ? undefined : boundTree(module);
    return tree === undefined ? null : boundIn(module!, tree, [importAs.d.name.d.value as string], steps - 1);
  };
  /**
   * pyright's declarations, each declaration of a class or a function in a stub of the repo that has
   * a `.py` beside it given way to the def or class of the same qualified name in that `.py`
   * (boundIn), as Python runs the `.py` and a checker reads the stub. When one such declaration has
   * no counterpart there, such as a name the `.py` builds at run time, the declarations stand as
   * pyright gave them; a stub outside the repo is never followed.
   */
  const stubSources = (decls: { uri: Uri; range: Range }[]): { uri: Uri; range: Range }[] => {
    if (!decls.some((d) => sourceBeside(d.uri) !== null)) return decls;
    const found = new Map<string, { uri: Uri; range: Range }>();
    for (const d of decls) {
      const source = sourceBeside(d.uri);
      if (source === null) {
        found.set(declKey(d), d);
        continue;
      }
      const chain = declaredChain(d);
      const tree = chain === null ? undefined : boundTree(source);
      const led = tree === undefined ? null : boundIn(source, tree, chain!, STUB_SOURCE_STEPS);
      if (led === null) return decls;
      found.set(declKey(led), led);
    }
    return [...found.values()];
  };
  /** The syntax node a declaration names, when it is the name of a class or a function: that class or function. */
  const declaredAt = (uri: Uri, range: Range): ParseNode | null => {
    const parsed = program.getParseResults(uri);
    if (parsed === undefined) return null;
    const at = convertPositionToOffset(range.start, parsed.tokenizerOutput.lines);
    const name = at === undefined ? undefined : (findNodeByOffset(parsed.parserOutput.parseTree, at) as ParseNode | undefined);
    const declared = name?.parent;
    if (name === undefined || declared === undefined || (declared.nodeType !== NODE.Class && declared.nodeType !== NODE.Function) || declared.d.name !== name) return null;
    return declared;
  };
  /** The class of the repo a declaration names: exactly one declaration, in the repo, of a class that is a node of the graph, and that node. */
  const classDeclared = (decls: readonly { uri: Uri; range: Range }[]): { uri: Uri; declared: ParseNode; index: number } | null => {
    if (decls.length !== 1 || !inRepo(decls[0]!.uri)) return null;
    const { uri: declUri, range } = decls[0]!;
    const indexes = nodesOf(declUri, range);
    if (indexes.length !== 1) return null;
    const declared = declaredAt(declUri, range);
    if (declared === null || declared.nodeType !== NODE.Class) return null;
    return { uri: declUri, declared, index: indexes[0]! };
  };
  const classOf = (decls: readonly { uri: Uri; range: Range }[]): QualifiedClass | null => {
    const found = classDeclared(decls);
    if (found === null) return null;
    const qualified: string[] = [];
    for (let n: ParseNode | undefined = found.declared; n !== undefined && n.nodeType !== NODE.Module; n = n.parent) {
      if (n.nodeType === NODE.Function || n.nodeType === NODE.Lambda) return null;
      if (n.nodeType === NODE.Class) qualified.unshift(n.d.name.d.value as string);
    }
    return { file: rel(found.uri), qualified };
  };
  /**
   * The class pyright names at an offset of a file as it reads it now, for the fixture module: of
   * its type definition or its definition, exactly one declaration, a class of the repo that is a
   * node of the graph, held by classes alone up to its file's top, so an import can name it.
   */
  const classAt = (file: string, offset: number, ask: "type" | "definition"): QualifiedClass | null => classOf(declarationsAt(file, offset, ask));
  /** Whether pyright's type of the expression at an offset of a file as it reads it now is an instance of a class, for the fixture module: a class object, `type[C]`, is not. */
  const instanceAt = (file: string, offset: number): boolean => {
    const parsed = program.getParseResults(uriOf(file));
    const node = parsed === undefined ? undefined : (findNodeByOffset(parsed.parserOutput.parseTree, offset) as ParseNode | undefined);
    const type = node === undefined ? undefined : program.evaluator?.getType(node);
    return type !== undefined && isClassInstance(type);
  };
  /** What a class's base names, for the fixture module: a class as classAt names one, "external" when every declaration is outside the repo. */
  const baseAt = (file: string, offset: number): QualifiedClass | "external" | null => {
    const decls = declarationsAt(file, offset, "definition");
    if (decls.length > 0 && decls.every((d) => !inRepo(d.uri))) return "external";
    return classOf(decls);
  };
  /**
   * Where pyright's definition at an offset leads, for the fixture module: exactly one declaration,
   * in a file of the repo, as that file and the offset its range starts at, 0 for a module itself.
   */
  const definitionAt = (file: string, offset: number): { file: string; offset: number } | null => {
    const decls = declarationsAt(file, offset, "definition");
    if (decls.length !== 1 || !inRepo(decls[0]!.uri)) return null;
    const parsed = program.getParseResults(decls[0]!.uri);
    const at = parsed === undefined ? undefined : convertPositionToOffset(decls[0]!.range.start, parsed.tokenizerOutput.lines);
    return at === undefined ? null : { file: rel(decls[0]!.uri), offset: at };
  };

  /** The files pyright reads with another text than the commit's, and that text. */
  const shownNow = new Map<string, string>();
  let version = 1;
  const show = (texts: ReadonlyMap<string, string>): void => {
    const changed: Uri[] = [];
    for (const file of new Set([...shownNow.keys(), ...texts.keys()])) {
      const text = texts.get(file) ?? input.files.get(file)!;
      if ((shownNow.get(file) ?? input.files.get(file)) === text) continue;
      version += 1;
      program.setFileOpened(uriOf(file), version, text);
      changed.push(uriOf(file));
      if (texts.has(file)) shownNow.set(file, text);
      else shownNow.delete(file);
    }
    // What pyright inferred from a file read before is read again, the files that import it included.
    if (changed.length > 0) program.markFilesDirty(changed, true);
  };

  /** A name's place in its file, as pyright's declarations give one. */
  const rangeOf = (name: ParseNode, lines: Lines): Range => ({ start: convertOffsetToPosition(name.start, lines), end: convertOffsetToPosition(name.start + name.length, lines) });
  /** The one node a class or a function declared at this name is, or null. */
  const nodeNamed = (uri: Uri, name: ParseNode, lines: Lines): number | null => {
    const indexes = nodesOf(uri, rangeOf(name, lines));
    return indexes.length === 1 ? indexes[0]! : null;
  };

  /**
   * Each class of the repo that is a node, with what the override rule reads of it (overrides.ts):
   * the parents pyright's definition names each as exactly one class of the repo, as baseAt reads
   * a parent, and the methods its own body defines. A parent named so by no declaration, such as a
   * call, a class outside the repo or one of several declarations, makes no link. Read once, on the
   * first call that needs it.
   */
  let repoClasses: Map<ClassNode, ClassFacts> | null = null;
  /**
   * Each class of the repo's bases as written, for its method resolution order (orderOf): a class
   * of the repo by its node, a class outside the repo by its declarations' key (outsideClasses
   * holds its type); null when a base is unpacked or is no class pyright names as either.
   */
  const repoClassBases = new Map<ClassNode, (ClassNode | string)[] | null>();
  /** Each class of the repo's syntax, by its node, for the construction rule (constructionInit). */
  const repoClassSyntax = new Map<ClassNode, { uri: Uri; node: ParseNode }>();
  /** Each class outside the repo a class of the repo names as a base, by its key: the class pyright's type evaluator gives for it, null when it gives none. */
  const outsideClasses = new Map<string, ClassType | null>();
  const classesOfRepo = (): ReadonlyMap<ClassNode, ClassFacts> => {
    if (repoClasses !== null) return repoClasses;
    const classes = new Map<ClassNode, ClassFacts>();
    for (const file of input.files.keys()) {
      const uri = uriOf(file);
      const parsed = program.getParseResults(uri);
      if (parsed === undefined) continue;
      const lines = parsed.tokenizerOutput.lines;
      const visit = (n: ParseNode): void => {
        const own = n.nodeType === NODE.Class ? nodeNamed(uri, n.d.name as ParseNode, lines) : null;
        if (own !== null) {
          const parents: ClassNode[] = [];
          let bases: (ClassNode | string)[] | null = [];
          for (const arg of n.d.arguments as ParseNode[]) {
            if (arg.d.name !== undefined) continue;
            if (arg.d.argCategory !== SIMPLE_ARGUMENT) {
              bases = null;
              continue;
            }
            // A generic parent, `B[T]`, is the class `B`.
            let base = arg.d.valueExpr as ParseNode;
            while (base.nodeType === FIXTURE_NODE.Index) base = base.d.leftExpr as ParseNode;
            const at = lastNameAt(base);
            const decls = at === null ? [] : declarationsAt(file, at, "definition");
            const parent = classDeclared(decls);
            if (parent !== null) {
              parents.push(parent.index);
              bases?.push(parent.index);
            } else if (decls.length > 0 && decls.every((d) => !inRepo(d.uri))) {
              const key = declsKey(decls);
              const type = program.evaluator?.getType(base);
              outsideClasses.set(key, type !== undefined && isInstantiableClass(type) ? type : null);
              bases?.push(key);
            } else bases = null;
          }
          repoClassBases.set(own, bases);
          repoClassSyntax.set(own, { uri, node: n });
          const methods = new Map<string, number[]>();
          for (const statement of n.d.suite.d.statements as ParseNode[]) {
            if (statement.nodeType !== NODE.Function) continue;
            const method = nodeNamed(uri, statement.d.name as ParseNode, lines);
            const named = statement.d.name.d.value as string;
            if (method !== null) methods.set(named, [...(methods.get(named) ?? []), method]);
          }
          classes.set(own, { parents, methods });
        }
        for (const child of childrenOf(n)) visit(child);
      };
      visit(parsed.parserOutput.parseTree as ParseNode);
    }
    repoClasses = classes;
    return classes;
  };

  /** Each class of the repo's direct children, for the override rule; built once, on the first call that needs it. */
  let repoClassChildren: ReadonlyMap<ClassNode, readonly ClassNode[]> | null = null;
  const classChildrenOfRepo = (): ReadonlyMap<ClassNode, readonly ClassNode[]> => (repoClassChildren ??= classChildren(classesOfRepo()));

  /** The method names the classes of the repo define, for the override rule to skip a call no class could override; built once, on the first call that needs it. */
  let repoMethodNames: ReadonlySet<string> | null = null;
  const methodNamesOfRepo = (): ReadonlySet<string> => (repoMethodNames ??= new Set([...classesOfRepo().values()].flatMap((own) => [...own.methods.keys()])));

  /** The class of the repo whose own body defines the method a call's must edge goes to, by the declaration pyright named; null when it is no such method. */
  const methodClass = (decls: readonly { uri: Uri; range: Range }[], must: number): ClassNode | null => {
    for (const d of decls) {
      if (!inRepo(d.uri) || !nodesOf(d.uri, d.range).includes(must)) continue;
      const fn = declaredAt(d.uri, d.range);
      const cls = fn?.nodeType === NODE.Function ? fn.parent?.parent : undefined;
      if (cls === undefined || cls.nodeType !== NODE.Class || cls.d.suite !== fn!.parent) return null;
      const parsed = program.getParseResults(d.uri)!;
      return nodeNamed(d.uri, cls.d.name as ParseNode, parsed.tokenizerOutput.lines);
    }
    return null;
  };

  /** Whether a declaration is a class, in the repo or outside it; a declaration pyright gives no syntax for counts as one, so it is never taken for a value. */
  const isClassDeclaration = (d: { uri: Uri; range: Range }): boolean => {
    if (program.getParseResults(d.uri) === undefined) return true;
    return declaredAt(d.uri, d.range)?.nodeType === NODE.Class;
  };

  /**
   * The class of the repo an expression's value is, as pyright's type evaluator infers its type:
   * a type variable, such as the Self pyright gives `self` and `cls`, as the class it stands for
   * (its bound); then exactly one class, an instance of it or the class itself, whose declaration is
   * one class node of the repo. Null for anything else: a union, a module, an unknown type, a type
   * variable that stands for no single class, or a class outside the repo.
   */
  const valueClass = (expression: ParseNode): ClassNode | null => {
    const evaluator = program.evaluator;
    const type = evaluator?.getType(expression);
    if (evaluator === undefined || type === undefined) return null;
    const concrete = evaluator.makeTopLevelTypeVarsConcrete(type);
    return isClass(concrete) ? classOfType(concrete) : null;
  };
  /** The class of the repo a class type, or an instance of it, is declared as: one class node of the repo; null for anything else. */
  const classOfType = (concrete: ClassType): ClassNode | null => {
    const declaration = concrete.shared.declaration;
    if (declaration === undefined) return null;
    // A class declared in a stub pyright has read is the class of its source, when it has one.
    if (declaration.uri.getFilePath().endsWith(STUB_EXTENSION) && program.getParseResults(declaration.uri) !== undefined) {
      return classDeclared(definitionsAt(declaration.uri, declaration.range.start))?.index ?? null;
    }
    return classDeclared([declaration])?.index ?? null;
  };
  /** Each class of the repo an expression's value may be an instance of that a call runs through `__call__` (Types.calledInstanceClasses). */
  const calledInstanceClasses = (expression: ParseNode): ClassNode[] => {
    const evaluator = program.evaluator;
    const type = evaluator?.getType(expression);
    if (evaluator === undefined || type === undefined) return [];
    const found: ClassNode[] = [];
    doForEachSubtype(evaluator.makeTopLevelTypeVarsConcrete(type), (member) => {
      const concrete = evaluator.makeTopLevelTypeVarsConcrete(member);
      if (isAnyOrUnknown(concrete) || !isClassInstance(concrete) || callDeclarations(concrete) === null) return;
      const cls = classOfType(concrete);
      if (cls !== null && !found.includes(cls)) found.push(cls);
    });
    return found;
  };

  /** A declaration as "go to definition" gives it: one in a stub pyright has read gives way to its source, when it has one. */
  const sourcesOf = (decl: { uri: Uri; range: Range }): { uri: Uri; range: Range }[] =>
    decl.uri.getFilePath().endsWith(STUB_EXTENSION) && program.getParseResults(decl.uri) !== undefined ? definitionsAt(decl.uri, decl.range.start) : [decl];

  /** The name written exactly where a declaration's range starts, or null. */
  const nameAt = (uri: Uri, range: Range): ParseNode | null => {
    const parsed = program.getParseResults(uri);
    if (parsed === undefined) return null;
    const at = convertPositionToOffset(range.start, parsed.tokenizerOutput.lines);
    const name = at === undefined ? undefined : (findNodeByOffset(parsed.parserOutput.parseTree, at) as ParseNode | undefined);
    return name === undefined || name.nodeType !== NODE.Name || name.start !== at ? null : name;
  };
  /** The right-hand side of a plain assignment of a single target, `x = <expr>`, `self.x = <expr>` or `x: T = <expr>`, whose target's name a declaration's range starts at; null for any other declaration. */
  const assignedValue = (uri: Uri, range: Range): ParseNode | null => {
    const name = nameAt(uri, range);
    if (name === null) return null;
    let target: ParseNode = name;
    if (target.parent?.nodeType === NODE.MemberAccess && target.parent.d.member === target) target = target.parent;
    if (target.parent?.nodeType === FIXTURE_NODE.TypeAnnotation && target.parent.d.valueExpr === target) target = target.parent;
    const assignment = target.parent;
    if (assignment?.nodeType !== FIXTURE_NODE.Assignment || assignment.d.leftExpr !== target) return null;
    return assignment.d.rightExpr as ParseNode;
  };

  /** A declaration by its file and where it starts, so a binding the syntax shows and the declaration pyright gives for it are one. */
  const declKey = (d: { uri: Uri; range: Range }): string => `${d.uri.getFilePath()}:${d.range.start.line}:${d.range.start.character}`;
  const declsKey = (decls: readonly { uri: Uri; range: Range }[]): string => decls.map(declKey).sort().join("|");
  const NO_BINDINGS: Bindings = { decls: [], complete: true };
  const INCOMPLETE: Bindings = { decls: [], complete: false };
  const joined = (each: readonly Bindings[]): Bindings => ({ decls: each.flatMap((b) => b.decls), complete: each.every((b) => b.complete) });
  const declOf = (uri: Uri, name: ParseNode): { uri: Uri; range: Range } => ({ uri, range: rangeOf(name, program.getParseResults(uri)!.tokenizerOutput.lines) });
  /** The names `global` and `nonlocal` statements anywhere under a scope name, nested defs included; read once per scope. */
  const declaredOutside = new Map<ParseNode, Set<string>>();
  const namesDeclaredOutside = (scope: ParseNode): ReadonlySet<string> => {
    const known = declaredOutside.get(scope);
    if (known !== undefined) return known;
    const names = new Set<string>();
    const visit = (n: ParseNode): void => {
      if (n.nodeType === NODE.Global || n.nodeType === NODE.Nonlocal) for (const t of n.d.targets as ParseNode[]) names.add(t.d.value as string);
      for (const child of childrenOf(n)) visit(child);
    };
    visit(scope);
    declaredOutside.set(scope, names);
    return names;
  };
  /** Whether a scope's own body, not a def or class nested in it, holds a `global` (or `nonlocal`) statement naming `name`. */
  const declaresOwn = (scope: ParseNode, name: string, kind: number): boolean => {
    const visit = (n: ParseNode): boolean => {
      if (n !== scope && (n.nodeType === NODE.Function || n.nodeType === NODE.Class || n.nodeType === NODE.Lambda)) return false;
      if (n.nodeType === kind && (n.d.targets as ParseNode[]).some((t) => t.d.value === name)) return true;
      return childrenOf(n).some(visit);
    };
    return visit(scope);
  };

  /**
   * Every binding of `name` in a def's, class's or module's scope, at any nesting of if, try, with,
   * for, while or match in it but not in a def or class nested in it (scopeBindingNames), a
   * parameter of the def included; for a class, every binding of the attribute in its methods too
   * (attributeWrites). One import that is the name's only binding there is left to pyright, which
   * follows it; an import beside other bindings is a binding boundBy refuses.
   */
  const scopeNameBindings = (uri: Uri, scope: ParseNode, name: string): Bindings => {
    if (scope.nodeType === NODE.Lambda || scope.nodeType === NODE.Comprehension) return INCOMPLETE;
    if (namesDeclaredOutside(scope).has(name)) return INCOMPLETE;
    const entries = scopeBindingNames(scope).filter((e) => e.name.d.value === name);
    const imported = entries.length === 1 && (entries[0]!.node?.nodeType === FIXTURE_NODE.ImportAs || entries[0]!.node?.nodeType === FIXTURE_NODE.ImportFromAs);
    const own: Bindings = { decls: imported ? [] : entries.map((e) => declOf(uri, e.name)), complete: true };
    return scope.nodeType === NODE.Class ? joined([own, attributeWrites(uri, scope, name)]) : own;
  };

  /**
   * Each binding of `self.<name>` in a class's methods, `self` being each method's first
   * parameter: an assignment, annotated or augmented, a for or with target, an unpacking, a `del`,
   * in the method or in a def or lambda nested in it, as declarations at the attribute's name.
   */
  const attributeWrites = (uri: Uri, cls: ParseNode, name: string): Bindings => ({
    decls: selfWrites(cls)
      .filter((member) => member.d.value === name)
      .map((member) => declOf(uri, member)),
    complete: true,
  });
  /** The attribute name of each `self.<name>` binding in a class's methods, as attributeWrites reads them; read once per class. */
  const selfWritesOf = new Map<ParseNode, ParseNode[]>();
  const selfWrites = (cls: ParseNode): ParseNode[] => {
    const known = selfWritesOf.get(cls);
    if (known !== undefined) return known;
    const methods: ParseNode[] = [];
    const collect = (n: ParseNode): void => {
      if (n.nodeType === NODE.Function) methods.push(n);
      else if (n.nodeType !== NODE.Class && n.nodeType !== NODE.Lambda) for (const child of childrenOf(n)) collect(child);
    };
    for (const statement of cls.d.suite.d.statements as ParseNode[]) collect(statement);
    const members: ParseNode[] = [];
    for (const method of methods) {
      const self = (method.d.params as ParseNode[])[0]?.d.name?.d.value as string | undefined;
      if (self === undefined) continue;
      const visit = (n: ParseNode): void => {
        if (n.nodeType === NODE.MemberAccess && n.d.leftExpr.nodeType === NODE.Name && n.d.leftExpr.d.value === self && writtenTo(n)) members.push(n.d.member as ParseNode);
        for (const child of childrenOf(n)) visit(child);
      };
      visit(method);
    }
    selfWritesOf.set(cls, members);
    return members;
  };
  /** The methods Python calls with the class first without a decorator, `__new__` among them (Data model, "Basic customization" and "Customizing class creation"). */
  const CLASS_RECEIVER_METHODS: ReadonlySet<string> = new Set(["__new__", "__init_subclass__", "__class_getitem__"]);
  /** The stores each class of the repo makes, by attribute name (attributeStores); read once per class. */
  const storesOf = new Map<ClassNode, Map<string, AttributeStore[]>>();
  const attributeStores = (cls: ClassNode, name: string): readonly AttributeStore[] => {
    let byName = storesOf.get(cls);
    if (byName === undefined) {
      byName = readStores(cls);
      storesOf.set(cls, byName);
    }
    return byName.get(name) ?? [];
  };
  /** The target an assignment writes, through an annotation: `x`, `self.x`, a tuple. */
  const assignedTarget = (assignment: ParseNode): ParseNode => {
    const target = assignment.d.leftExpr as ParseNode;
    return target.nodeType === FIXTURE_NODE.TypeAnnotation ? (target.d.valueExpr as ParseNode) : target;
  };
  const readStores = (cls: ClassNode): Map<string, AttributeStore[]> => {
    classesOfRepo();
    const out = new Map<string, AttributeStore[]>();
    const syntax = repoClassSyntax.get(cls);
    if (syntax === undefined) return out;
    const { uri, node } = syntax;
    const file = rel(uri);
    const found: { name: string; store: AttributeStore }[] = [];
    const add = (name: ParseNode, statement: ParseNode, onClass: boolean): void => {
      // `a = b = f` is an assignment whose value is the assignment `b = f`: each target holds `f`.
      let value = statement.d.rightExpr as ParseNode;
      while (value.nodeType === FIXTURE_NODE.Assignment) value = value.d.rightExpr as ParseNode;
      found.push({ name: name.d.value as string, store: { uri, value, statement, onClass } });
    };
    for (const { name, node: binding } of scopeBindingNames(node)) {
      if (binding?.nodeType === FIXTURE_NODE.Assignment && assignedTarget(binding) === name) add(name, binding, true);
    }
    const methods: ParseNode[] = [];
    const collect = (n: ParseNode): void => {
      if (n.nodeType === NODE.Function) methods.push(n);
      else if (n.nodeType !== NODE.Class && n.nodeType !== NODE.Lambda) for (const child of childrenOf(n)) collect(child);
    };
    for (const statement of node.d.suite.d.statements as ParseNode[]) collect(statement);
    for (const method of methods) {
      const decorators = ((method.d.decorators as ParseNode[] | undefined) ?? []).map((d) => d.d.expr as ParseNode);
      if (decorators.some((d) => decoratorFacts.isStandard(file, d, "builtins.staticmethod"))) continue;
      const receiver = (method.d.params as ParseNode[])[0]?.d.name?.d.value as string | undefined;
      if (receiver === undefined) continue;
      const onClass = CLASS_RECEIVER_METHODS.has(method.d.name.d.value as string) || decorators.some((d) => decoratorFacts.isStandard(file, d, "builtins.classmethod"));
      const visit = (n: ParseNode): void => {
        // A def or lambda nested in the method whose own parameter has the receiver's name reads another value by it.
        if ((n.nodeType === NODE.Function || n.nodeType === NODE.Lambda) && (n.d.params as ParseNode[]).some((p) => p.d.name?.d.value === receiver)) return;
        if (n.nodeType === FIXTURE_NODE.Assignment) {
          const target = assignedTarget(n);
          if (target.nodeType === NODE.MemberAccess && target.d.leftExpr.nodeType === NODE.Name && target.d.leftExpr.d.value === receiver) add(target.d.member as ParseNode, n, onClass);
        }
        for (const child of childrenOf(n)) visit(child);
      };
      visit(method.d.suite as ParseNode);
    }
    found.sort((a, b) => a.store.statement.start - b.store.statement.start);
    for (const { name, store } of found) out.set(name, [...(out.get(name) ?? []), store]);
    return out;
  };

  /** A class of the repo's class tree (Classes.classTree): the class, then the classes above it, then those below it, each once. */
  const classTree = (cls: ClassNode): ClassNode[] => {
    const classes = classesOfRepo();
    const children = classChildrenOfRepo();
    const tree = new Set<ClassNode>([cls]);
    const reach = (next: (c: ClassNode) => readonly ClassNode[]): void => {
      const queue = [...next(cls)];
      while (queue.length > 0) {
        const c = queue.shift()!;
        // A class reached twice, through two parents or a cycle of parents, is read once.
        if (tree.has(c)) continue;
        tree.add(c);
        queue.push(...next(c));
      }
    };
    reach((c) => classes.get(c)?.parents ?? []);
    reach((c) => children.get(c) ?? []);
    return [...tree];
  };

  /** The attribute names a class's methods bind on `self` (selfWrites). */
  const selfBound = (cls: ParseNode): string[] => selfWrites(cls).map((member) => member.d.value as string);

  /**
   * The bindings of the scope a declaration pyright gave lives in: a def's or class's own name in the
   * scope around it; `self.x` in its method's class (the class body and its methods); any other
   * name in its own scope.
   */
  const declScopeBindings = (d: { uri: Uri; range: Range }): Bindings => {
    const name = nameAt(d.uri, d.range);
    if (name === null) return NO_BINDINGS;
    const owner = name.parent;
    if (owner !== undefined && (owner.nodeType === NODE.Function || owner.nodeType === NODE.Class) && owner.d.name === name) {
      const scope = scopeOf(owner);
      return scope === undefined ? INCOMPLETE : scopeNameBindings(d.uri, scope, name.d.value as string);
    }
    if (owner?.nodeType === NODE.MemberAccess && owner.d.member === name) {
      let method = scopeOf(owner);
      while (method !== undefined && method.nodeType === NODE.Lambda) method = scopeOf(method);
      const cls = method?.nodeType === NODE.Function ? scopeOf(method) : undefined;
      return cls?.nodeType === NODE.Class ? scopeNameBindings(d.uri, cls, name.d.value as string) : INCOMPLETE;
    }
    const scope = scopeOf(name);
    return scope === undefined ? INCOMPLETE : scopeNameBindings(d.uri, scope, name.d.value as string);
  };

  /**
   * The bindings of the scope a name written at a use is looked up in, by Python's scoping: its own
   * scope, then each def around it and the module, a class's body only for a use written directly
   * in it; `global` sends it to the module, and `nonlocal` or a lambda's or comprehension's own
   * binding of it is one no declaration stands for. A name no scope binds has no bindings here.
   */
  const useScopeBindings = (uri: Uri, use: ParseNode): Bindings => {
    const name = use.d.value as string;
    let scope = scopeOf(use);
    while (scope !== undefined) {
      if (scope.nodeType === NODE.Lambda || scope.nodeType === NODE.Comprehension) {
        if (bindsInline(scope, name)) return INCOMPLETE;
      } else {
        if (declaresOwn(scope, name, NODE.Nonlocal)) return INCOMPLETE;
        if (declaresOwn(scope, name, NODE.Global)) {
          let module: ParseNode | undefined = scope;
          while (module !== undefined && module.nodeType !== NODE.Module) module = module.parent;
          return module === undefined ? INCOMPLETE : scopeNameBindings(uri, module, name);
        }
        if (scopeBindingNames(scope).some((e) => e.name.d.value === name)) return scopeNameBindings(uri, scope, name);
        if (scope.nodeType === NODE.Module) return NO_BINDINGS;
      }
      // A class's body is a scope only for what is written directly in it.
      let up = scopeOf(scope);
      while (up !== undefined && up.nodeType === NODE.Class) up = scopeOf(up);
      scope = up;
    }
    return NO_BINDINGS;
  };

  /** The bindings of a called value or an alias step: of each scope pyright's declarations live in, and, for a name, of the scope its use is looked up in. */
  const syntaxBindings = (decls: readonly { uri: Uri; range: Range }[], use: { uri: Uri; node: ParseNode } | null): Bindings => {
    const each = decls.filter((d) => inRepo(d.uri)).map(declScopeBindings);
    if (use !== null && use.node.nodeType === NODE.Name && inRepo(use.uri)) each.push(useScopeBindings(use.uri, use.node));
    return joined(each);
  };

  /**
   * The names each class of the repo binds as an attribute: every binding of its own body, as
   * scopeBindingNames reads a scope, and every `self.<name>` its methods bind (attributeWrites).
   * Read once, on the first call that needs it.
   */
  let repoClassBindings: Map<ClassNode, Set<string>> | null = null;
  const classBindingsOfRepo = (): ReadonlyMap<ClassNode, ReadonlySet<string>> => {
    if (repoClassBindings !== null) return repoClassBindings;
    const bindings = new Map<ClassNode, Set<string>>();
    const nameOf = (target: ParseNode): string | null => {
      const named = target.nodeType === FIXTURE_NODE.TypeAnnotation ? (target.d.valueExpr as ParseNode) : target;
      return named.nodeType === NODE.Name ? (named.d.value as string) : null;
    };
    for (const file of input.files.keys()) {
      const uri = uriOf(file);
      const parsed = program.getParseResults(uri);
      if (parsed === undefined) continue;
      const lines = parsed.tokenizerOutput.lines;
      const visit = (n: ParseNode): void => {
        const own = n.nodeType === NODE.Class ? nodeNamed(uri, n.d.name as ParseNode, lines) : null;
        if (own !== null) {
          const names = new Set<string>();
          for (const { name } of scopeBindingNames(n)) names.add(name.d.value as string);
          // A bare annotation binds nothing at run time, but it names a class attribute as before.
          for (const statement of n.d.suite.d.statements as ParseNode[]) {
            if (statement.nodeType !== FIXTURE_NODE.StatementList) continue;
            for (const simple of statement.d.statements as ParseNode[]) {
              const named = simple.nodeType === FIXTURE_NODE.TypeAnnotation ? nameOf(simple) : null;
              if (named !== null) names.add(named);
            }
          }
          for (const name of selfBound(n)) names.add(name);
          bindings.set(own, names);
        }
        for (const child of childrenOf(n)) visit(child);
      };
      visit(parsed.parserOutput.parseTree as ParseNode);
    }
    repoClassBindings = bindings;
    return bindings;
  };

  /** Each class's method resolution order, of the bases classesOfRepo reads (repoClassBases); null when one cannot be built. */
  const repoOrders = new Map<ClassNode | string, (ClassNode | string)[] | null>();
  const orderOf = (cls: ClassNode): (ClassNode | string)[] | null => {
    classesOfRepo();
    // A class outside the repo stands for itself alone: what its own bases bind, it is asked for (outsideBinds).
    return linearization<ClassNode | string>(cls, (key) => (typeof key === "string" ? [] : (repoClassBases.get(key) ?? null)), repoOrders);
  };
  /** Whether a class outside the repo has an attribute `name`, from itself or a base other than `object`, which every order ends in; true when pyright gives no class for it. */
  const outsideBinds = (key: string, name: string): boolean => {
    const type = outsideClasses.get(key);
    if (type === null || type === undefined) return true;
    const member = lookUpClassMember(type, name);
    return member !== undefined && !(isClass(member.classType) && ClassType.isBuiltIn(member.classType, "object"));
  };

  /**
   * Whether an instance of a class of the repo strictly below `start`, at any depth, may find
   * another `name` than `start` gives: for some such class S, a class that comes before `start` in
   * S's method resolution order binds `name` (classBindingsOfRepo, outsideBinds). Those are the
   * classes below `start` on the way to S, and a sibling such as `Mixin` in `class S(Mixin, Start)`.
   * True when S's order cannot be built: no proof, no edge.
   */
  const boundBelow = (start: ClassNode, name: string): boolean => {
    if (nameMangled(name)) return false;
    const children = classChildrenOfRepo();
    const seen = new Set<ClassNode>([start]);
    const queue = [...(children.get(start) ?? [])];
    while (queue.length > 0) {
      const cls = queue.shift()!;
      if (seen.has(cls)) continue;
      seen.add(cls);
      const order = orderOf(cls);
      const at = order === null ? -1 : order.indexOf(start);
      if (at === -1) return true;
      const before = order!.slice(0, at);
      if (before.some((c) => (typeof c === "string" ? outsideBinds(c, name) : classBindingsOfRepo().get(c)?.has(name)))) return true;
      queue.push(...(children.get(cls) ?? []));
    }
    return false;
  };

  /** The class of the repo whose body or method holds a declaration, the nearest one up from it; null for none. */
  const ownerClass = (d: { uri: Uri; range: Range }): ClassNode | null => {
    const parsed = program.getParseResults(d.uri);
    const at = parsed === undefined ? undefined : convertPositionToOffset(d.range.start, parsed.tokenizerOutput.lines);
    let n = at === undefined ? undefined : (findNodeByOffset(parsed!.parserOutput.parseTree, at) as ParseNode | undefined);
    while (n !== undefined && n.nodeType !== NODE.Class) n = n.parent;
    return n === undefined ? null : nodeNamed(d.uri, n.d.name as ParseNode, parsed!.tokenizerOutput.lines);
  };

  /**
   * Whether a called attribute `recv.attr` may hold another value than the one its bindings give:
   * an instance of a class of the repo below the receiver's class, the class pyright gives as the
   * type of `recv`, else each class that holds a declaration of `attr`, may find another `attr`
   * through its method resolution order (boundBelow). Never for a receiver whose declaration is a
   * class or for `super()`, which pick no subclass.
   */
  const reboundBelow = (file: string, callee: ParseNode, decls: readonly { uri: Uri; range: Range }[]): boolean => {
    if (callee.nodeType !== NODE.MemberAccess) return false;
    const receiver = callee.d.leftExpr as ParseNode;
    if (receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super") return false;
    const at = lastNameAt(receiver);
    if (at !== null && declarationsAt(file, at, "definition").some(isClassDeclaration)) return false;
    const name = callee.d.member.d.value as string;
    const start = valueClass(receiver);
    const starts = start !== null ? [start] : decls.filter((d) => inRepo(d.uri)).map(ownerClass);
    return starts.some((cls) => cls !== null && boundBelow(cls, name));
  };

  /** Whether pyright's lookup skips instance attributes: Python looks a special method such as `__call__` up on the class. */
  const SKIP_INSTANCE_MEMBERS = 16;

  /**
   * The modules whose classes are the language's own kinds of callable: `builtins` (`type`, the
   * function class) and `types` (`FunctionType`, `MethodType`, `BuiltinFunctionType` and the
   * descriptor types). The `__call__` such a class gives runs whatever callable the value holds.
   */
  const CALLABLE_KIND_MODULES: ReadonlySet<string> = new Set(["builtins", "types"]);

  /**
   * Whether the class that gives a called instance its `__call__` is one any callable satisfies, so
   * the value holds whatever was passed: a class of the language's own callable kinds
   * (CALLABLE_KIND_MODULES), or a Protocol class (PEP 544), which any object with a matching
   * `__call__` satisfies, wherever it is declared.
   */
  const anyCallableSatisfies = (owner: ClassType): boolean =>
    ClassType.isProtocolClass(owner) || CALLABLE_KIND_MODULES.has(owner.shared.moduleName);

  /**
   * Whether an argument is proven outside the repo or a literal: a number, a string with no
   * expression in it, or a constant such as `None`; a name whose declarations pyright's definition
   * gives are all outside the repo, with no binding the syntax shows that pyright did not give
   * (syntaxBindings); an attribute `a.b` of such a receiver whose declarations are all outside the
   * repo. Anything else, a parameter, a name of the repo, a call or a lambda among them, is not.
   */
  const provenArgument = (file: string, e: ParseNode): boolean => {
    if (e.nodeType === NODE.Number || e.nodeType === NODE.Constant) return true;
    if (e.nodeType === NODE.StringList) return (e.d.strings as ParseNode[]).every((part) => part.nodeType === FIXTURE_NODE.String);
    if (e.nodeType === NODE.MemberAccess && !provenArgument(file, e.d.leftExpr as ParseNode)) return false;
    if (e.nodeType !== NODE.Name && e.nodeType !== NODE.MemberAccess) return false;
    const defined = declarationsAt(file, lastNameAt(e)!, "definition");
    if (defined.length === 0 || defined.some((d) => inRepo(d.uri))) return false;
    if (e.nodeType === NODE.MemberAccess) return true;
    const read = syntaxBindings(defined, { uri: uriOf(file), node: e });
    const given = new Set(defined.map(declKey));
    return read.complete && read.decls.every((d) => given.has(declKey(d)));
  };

  /** The standard library's `overload`, under both modules that give it (The Python Standard Library, `typing.overload`). */
  const OVERLOAD_NAMES = ["typing.overload", "typing_extensions.overload"] as const;
  /** Whether a def is an `@overload` stub: one of its decorators is proven the standard library's `overload` where the def is written. */
  const isOverloadStub = (file: string, fn: ParseNode): boolean =>
    ((fn.d.decorators as ParseNode[] | undefined) ?? []).some((decorator) => OVERLOAD_NAMES.some((name) => decoratorFacts.isStandard(file, decorator.d.expr as ParseNode, name)));
  /**
   * The one declaration a name holds, of the declarations of its bindings: the one declaration
   * there is; or, when they are all defs of the repo in one scope, every one but the last an
   * `@overload` stub (isOverloadStub) and the last no stub, that last def, since Python binds the
   * name to each in turn and the last one stays. Null otherwise: a stub after the definition, two
   * definitions, or any other binding, such as an assignment or an import.
   */
  const heldDeclaration = (decls: readonly { uri: Uri; range: Range }[]): { uri: Uri; range: Range } | null => {
    const unique = [...new Map(decls.map((d) => [declKey(d), d])).values()];
    if (unique.length === 1) return unique[0]!;
    if (unique.length === 0 || unique.some((d) => !inRepo(d.uri))) return null;
    const defs = unique.map((d) => ({ d, fn: declaredAt(d.uri, d.range) }));
    if (defs.some(({ fn }) => fn?.nodeType !== NODE.Function)) return null;
    const scope = scopeOf(defs[0]!.fn!);
    if (defs.some(({ d, fn }) => d.uri.getFilePath() !== defs[0]!.d.uri.getFilePath() || scopeOf(fn!) !== scope)) return null;
    defs.sort((a, b) => a.fn!.start - b.fn!.start);
    const file = rel(defs[0]!.d.uri);
    const last = defs[defs.length - 1]!;
    if (isOverloadStub(file, last.fn!) || defs.slice(0, -1).some(({ fn }) => !isOverloadStub(file, fn!))) return null;
    return last.d;
  };

  /** What the called-fixture rule (decorators.ts, valueDef) and the overload-stub rule ask pyright. */
  const decoratorFacts: Pick<PythonFacts, "defNamed" | "isStandard" | "declaredOutside" | "calledDef" | "receiverClass" | "attributeDef"> = {
    defNamed: (file, expr) => {
      const at = lastNameAt(expr);
      if (at === null) return null;
      const decls = declarationsAt(file, at, "definition");
      if (decls.length === 0 || decls.some((d) => !inRepo(d.uri))) return null;
      // Every binding the syntax shows of the name, reachable or not, is that one def, or `@overload` stubs before it.
      const read = syntaxBindings(decls, { uri: uriOf(file), node: expr });
      const held = read.complete ? heldDeclaration([...decls, ...read.decls]) : null;
      const declared = held === null ? null : declaredAt(held.uri, held.range);
      if (declared?.nodeType !== NODE.Function) return null;
      if (reboundBelow(file, expr, decls)) return null;
      return { file: rel(held!.uri), def: declared };
    },
    isStandard: (file, expr, fullName) => {
      if ((expr.nodeType !== NODE.Name && expr.nodeType !== NODE.MemberAccess) || !provenArgument(file, expr)) return false;
      const type = program.evaluator?.getType(expr);
      if (type === undefined) return false;
      // typeshed declares some standard functions, such as `typing.cast`, overloaded: each overload must be that function, declared outside the repo.
      if (isOverloaded(type)) {
        const each = overloadFunctions(type);
        return each.length > 0 && each.every((f) => f.shared.fullName === fullName && f.shared.declaration !== undefined && !inRepo(f.shared.declaration.uri));
      }
      return (isFunction(type) || isInstantiableClass(type)) && type.shared.fullName === fullName;
    },
    declaredOutside: (scope, name) => namesDeclaredOutside(scope).has(name),
    calledDef: (file, callee) => {
      const at = lastNameAt(callee);
      const decls = at === null ? [] : declarationsAt(file, at, "definition");
      if (decls.length !== 1 || !inRepo(decls[0]!.uri)) return null;
      const declared = declaredAt(decls[0]!.uri, decls[0]!.range);
      return declared?.nodeType === NODE.Function ? { file: rel(decls[0]!.uri), def: declared } : null;
    },
    receiverClass: (_file, callee) => {
      if (callee.nodeType !== NODE.MemberAccess) return null;
      const receiver = callee.d.leftExpr as ParseNode;
      // `super()` is the instance the method runs on, of a class below the one pyright names.
      if (receiver.nodeType === NODE.Call && receiver.d.leftExpr.nodeType === NODE.Name && receiver.d.leftExpr.d.value === "super") return null;
      const evaluator = program.evaluator;
      const type = evaluator?.getType(receiver);
      // A method called on a class itself is given its instance as an argument, not as the receiver.
      if (evaluator === undefined || type === undefined || !isClassInstance(evaluator.makeTopLevelTypeVarsConcrete(type))) return null;
      return valueClass(receiver);
    },
    attributeDef: (cls, name) => {
      if (nameMangled(name)) return null;
      // Python's lookup on an instance walks its class's order, the class included, as nearerBindings walks it (README.md, "What it reads").
      const order = orderOf(cls);
      if (order === null) return null;
      for (const c of order) {
        if (typeof c === "string") {
          if (outsideBinds(c, name)) return null;
          continue;
        }
        const syntax = repoClassSyntax.get(c);
        if (syntax === undefined) return null;
        const bound = scopeBindingNames(syntax.node).filter((b) => b.name.d.value === name);
        if (bound.length === 0) continue;
        const def = bound.length === 1 ? bound[0]!.node : null;
        return def?.nodeType === NODE.Function ? { file: rel(syntax.uri), def } : null;
      }
      return null;
    },
  };

  /**
   * The one binding of a name that Python's lookup reaches from where it is written (lookedUpBindings);
   * null when that scope binds it more than once, or when the lookup proves no scope.
   */
  const onlyBinding = (name: ParseNode): ParseNode | null => {
    const entries = lookedUpBindings(name);
    return entries !== null && entries.length === 1 ? entries[0]!.node : null;
  };
  /**
   * Every binding of a name that Python's lookup reaches from where it is written: of the nearest
   * scope that binds it, each binding there (scopeBindingNames). A class's body is skipped from a
   * def, lambda or comprehension nested in it, as Python's lookup skips it, whatever it binds. Null
   * when a `global` or `nonlocal` statement under the scope names it, a lambda or comprehension
   * binds it, or no scope of the file does.
   */
  const lookedUpBindings = (name: ParseNode): { name: ParseNode; node: ParseNode | null }[] | null => {
    const written = name.d.value as string;
    let nested = false;
    for (let scope = scopeOf(name); scope !== undefined; scope = scopeOf(scope)) {
      if (scope.nodeType === NODE.Lambda || scope.nodeType === NODE.Comprehension) {
        if (bindsInline(scope, written)) return null;
        nested = true;
        continue;
      }
      if (scope.nodeType === NODE.Class && nested) continue;
      if (namesDeclaredOutside(scope).has(written)) return null;
      const entries = scopeBindingNames(scope).filter((b) => b.name.d.value === written);
      if (entries.length > 0) return entries;
      nested = true;
    }
    return null;
  };

  /**
   * Whether pyright's own resolution of an import statement's module leads to no file the graph
   * reads: unresolved, or resolved outside the repo only.
   */
  const importResolvesOutside = (uri: Uri, module: ParseNode): boolean => {
    // pyright records an import's resolution as it binds the file; the tree asked is the one it bound.
    program.getBoundSourceFile(uri);
    let top: ParseNode = module;
    while (top.parent !== undefined) top = top.parent;
    if (program.getParseResults(uri)?.parserOutput.parseTree !== top) return false;
    const resolution = getImportInfo(module, getInfoReader(program));
    return resolution !== undefined && resolution.resolvedUris.every((u) => !u.isEmpty() && !inRepo(u));
  };

  /** The `__call__` an instance's class gives, by Python's lookup on the class, unless a class any callable satisfies gives it. */
  const callDeclarations = (type: Type): ({ uri: Uri; range: Range } | undefined)[] | null => {
    const member = lookUpObjectMember(type, "__call__", SKIP_INSTANCE_MEMBERS);
    if (member === undefined || !isClass(member.classType) || anyCallableSatisfies(member.classType)) return null;
    return member.symbol.getDeclarations();
  };
  /** Whether a class's or an instance's metaclass gets `__call__` from `type`. */
  const metaclassCallFromType = (type: Type): boolean => {
    const meta = isClass(type) ? type.shared.effectiveMetaclass : undefined;
    const metaCall = meta !== undefined && isClass(meta) ? lookUpClassMember(meta, "__call__") : undefined;
    return metaCall !== undefined && isClass(metaCall.classType) && ClassType.isBuiltIn(metaCall.classType, "type");
  };
  /** Whether a class gets `__new__` from `object`, or from the standard library's `BaseException`. */
  const newFromObjectOrBaseException = (type: Type, at: ParseNode): boolean => {
    const made = isClass(type) ? lookUpClassMember(type, "__new__") : undefined;
    if (made === undefined || !isClass(made.classType)) return false;
    // BaseException is the builtins declaration pyright's own lookup gives, never a class matched by its name.
    const exception = program.evaluator!.getBuiltInType(at, "BaseException");
    const fromException = exception !== undefined && isInstantiableClass(exception) && ClassType.isSameGenericClass(made.classType, exception);
    return ClassType.isBuiltIn(made.classType, "object") || fromException;
  };

  return {
    ...decoratorFacts,
    uriOf,
    fileOf: rel,
    inRepo,
    tree: (file) => program.getParseResults(uriOf(file))?.parserOutput.parseTree as ParseNode | undefined,
    text: (uri) => program.getParseResults(uri)?.text as string | undefined,
    nodeAt: (tree, offset) => findNodeByOffset(tree, offset) as ParseNode | undefined,
    positionAt: (uri, offset) => convertOffsetToPosition(offset, program.getParseResults(uri)!.tokenizerOutput.lines),
    show,
    definitionsAt,
    declarationsAt,
    declaredAt,
    nameAt,
    nodesOf,
    nodeNamed: (uri, name) => nodeNamed(uri, name, program.getParseResults(uri)!.tokenizerOutput.lines),
    sourcesOf,
    isClassDeclaration,
    classDeclared,
    assignedValue,
    classAt,
    instanceAt,
    baseAt,
    definitionAt,
    provenArgument,
    heldDeclaration,
    importResolvesOutside,
    typeOf: (node) => program.evaluator?.getType(node),
    isUnknownType: (type) => isAnyOrUnknown(type),
    isFunctionType: (type) => isFunction(type),
    isOverloadedType: (type) => isOverloaded(type),
    isInstanceType: (type) => isClassInstance(type),
    isClassType: (type) => isInstantiableClass(type),
    isModuleType: (type) => isModule(type),
    isClassObject: (expression) => {
      const evaluator = program.evaluator;
      const type = evaluator?.getType(expression);
      return evaluator !== undefined && type !== undefined && isInstantiableClass(evaluator.makeTopLevelTypeVarsConcrete(type));
    },
    functionDeclaration: (type) => (isFunction(type) ? type.shared.declaration : undefined),
    overloadDeclarations: (type) => (isOverloaded(type) ? overloadFunctions(type).map((f) => f.shared.declaration) : []),
    callDeclarations,
    newFromObject: (type) => {
      const made = lookUpObjectMember(type, "__new__", SKIP_INSTANCE_MEMBERS);
      return made !== undefined && isClass(made.classType) && ClassType.isBuiltIn(made.classType, "object");
    },
    newFromObjectOrBaseException,
    metaclassCallFromType,
    metaclassIsType: (type) => {
      const meta = isClass(type) ? type.shared.effectiveMetaclass : undefined;
      return meta !== undefined && isClass(meta) && ClassType.isBuiltIn(meta, "type");
    },
    derivesFromType: (type) => isInstantiableClass(type) && type.shared.mro.some((m) => isClass(m) && ClassType.isBuiltIn(m, "type")),
    valueClass,
    metaclassOf: (expression) => {
      const evaluator = program.evaluator;
      const type = evaluator?.getType(expression);
      if (evaluator === undefined || type === undefined) return null;
      const concrete = evaluator.makeTopLevelTypeVarsConcrete(type);
      const meta = isInstantiableClass(concrete) ? concrete.shared.effectiveMetaclass : undefined;
      return meta !== undefined && isClass(meta) ? classOfType(meta) : null;
    },
    calledInstanceClasses,
    declKey,
    declsKey,
    declOf,
    syntaxBindings,
    lookedUpBindings,
    onlyBinding,
    selfBound,
    classesOfRepo,
    classChildrenOfRepo,
    methodNamesOfRepo,
    classBindingsOfRepo,
    classSyntax: (cls) => {
      classesOfRepo();
      return repoClassSyntax.get(cls);
    },
    orderOf,
    outsideBinds,
    methodClass,
    reboundBelow,
    classTree,
    attributeStores,
  };
}
