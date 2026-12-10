// The fixture module of Python's way B (python/README.md, "The fixture module"), what the pytest
// module (index.ts) reads. pytest fills a test's parameter `app` with the fixture named `app`; no
// type checker knows that, so a call on `app` gets no answer. This module tells pyright each such parameter's type and lets pyright answer:
// 1. It finds the fixtures: a def decorated by any decorator whose last dotted name is `fixture`,
//    named by its `name=` argument, else by the def's name, in the files pytest's `python_files`
//    discovers (the repo's pytest config, else pytest's defaults) and every `conftest.py`. pytest
//    registers every attribute of such a module that is a fixture function, so a fixture is also a
//    name its top finally binds, by place, with `from m import f` or `from m import f as g` to the
//    one def at the top of a `.py` file of the repo, any file, that pyright's definition names and
//    a `fixture` decorator marks, or with `from m import *` to such a def `m` exports: the names of
//    its literal `__all__`, else its names that do not start with `_`; any other `__all__` exports
//    none. It is named by the def's `name=`, else by the bound name, and is looked up, its own
//    parameters too, from the importing module as if written there; when it and another attribute
//    give one fixture name, neither is. An import inside an `if`, `try`, def or class registers nothing.
// 2. It finds the consumers, the test functions (a def `python_functions` matches, a method only in
//    a class `python_classes` matches with no `__init__` or `__new__` in it or a base) and the
//    fixtures, and resolves each of their parameters as pytest looks a fixture up: each class around
//    it, innermost first, by the first class of its method resolution order whose body binds the
//    name, each base named by pyright; the same module; then `conftest.py` in the same folder and in
//    each folder above. A class whose base pyright cannot name gets nothing.
// 3. It types each fixture by asking pyright the type definition of the value each of its `return`s
//    and `yield`s gives (a generator's `return` gives none pytest passes), or the element of what a
//    `yield from` gives, in an in-memory copy of the file, and keeps a type only when every value is
//    exactly the same one class of the graph that an import can name: values of different classes
//    leave the fixture untyped.
//    A fixture that takes fixtures is typed in a later round, once those are, up to ROUNDS rounds.
//    A fixture with one value, which pyright does not type, is typed by its return annotation, asked
//    of pyright: a generator's by the element type pyright gives for it.
// 4. It annotates each fixture parameter with its fixture's class, and appends the class's import
//    at the end of the file, so no line moves. An import pyright cannot resolve types nothing. A
//    parameter whose fixture depends on one the consumer's scope overrides with another class, or
//    parametrizes, gets nothing, unless pyright gives the fixture the same class with that parameter
//    unannotated, annotated `object` and annotated with the override's class: pytest looks a
//    fixture's own parameters up from the test's scope.
//    A value pyright types as a class object, not an instance, types nothing: pytest passes the class.
// 5. It hands the called-fixture rule (called-fixture.ts) each consumer's parameter with the
//    fixture its lookup gives (fixtureFacts), so a call of the parameter whose fixture's every
//    value is one def resolves to it (python/README.md, "A called fixture parameter"). A name a `pytest_generate_tests` hook on the lookup path may
//    parametrize gets neither that nor a type (generates).
// Each rule is pytest's (docs.pytest.org, "How to use fixtures"), never one repo's. The module only
// changes what pyright reads, in memory; pyright's answer stands, and nothing on disk changes.
import path from "node:path";
import type { PythonFacts, QualifiedClass } from "../../facts.ts";
import { childrenOf, classBindings, FIXTURE_NODE, linearization, type ParseNode, scopeBindings, SIMPLE_ARGUMENT } from "../../syntax.ts";
import { readIni } from "../../../settings/ini-reader.ts";

/** A parameter written as a name alone, neither `*args` nor `**kwargs` (pyright's `ParamCategory.Simple`). */
const SIMPLE_PARAMETER = 0;

/** How many rounds of typing: a fixture that takes fixtures is typed in the round after them. */
export const ROUNDS = 4;

/** The file pytest reads every folder's shared fixtures from. */
const CONFTEST = "conftest.py";

/** What every edit the module makes in a file's copy is named with, so a reader of the copy sees whose it is. */
const OVERLAY_MARK = "# code-graph fixture overlay";

/**
 * pytest's discovery settings ("Changing naming conventions"): the globs of `python_files`, and the
 * prefixes or globs of `python_classes` and `python_functions`.
 */
export type Discovery = { files: readonly string[]; classes: readonly string[]; functions: readonly string[] };

/** pytest's defaults, used for each setting its config leaves out. */
export const DEFAULT_DISCOVERY: Discovery = { files: ["test_*.py", "*_test.py"], classes: ["Test"], functions: ["test"] };

/** Python's `fnmatch.fnmatchcase`: `*`, `?`, `[seq]` and `[!seq]`, where `*` crosses a `/` too. */
function fnmatch(name: string, pattern: string): boolean {
  let out = "";
  for (let k = 0; k < pattern.length; k++) {
    const c = pattern[k]!;
    if (c === "*") out += ".*";
    else if (c === "?") out += ".";
    else if (c === "[") {
      const close = pattern.indexOf("]", pattern[k + 1] === "!" ? k + 3 : k + 2);
      if (close === -1) {
        out += "\\[";
        continue;
      }
      let set = pattern.slice(k + 1, close).replace(/\\/g, "\\\\");
      if (set.startsWith("!")) set = `^${set.slice(1)}`;
      else if (set.startsWith("^")) set = `\\${set}`;
      out += `[${set}]`;
      k = close;
    } else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "s").test(name);
}

/**
 * Whether a repo file matches a `python_files` glob as pytest's `fnmatch_ex` matches it: a glob
 * with no `/` against the file's name, else against its path, any folders above it allowed.
 */
function matchesFileGlob(file: string, pattern: string): boolean {
  if (!pattern.includes("/")) return fnmatch(path.posix.basename(file), pattern);
  return fnmatch(`/${file}`, pattern.startsWith("/") ? pattern : `*/${pattern}`);
}

/** Whether a name matches a `python_classes` or `python_functions` option as pytest's: a prefix, or a glob when it holds `*`, `?` or `[`. */
export function matchesPrefixOrGlob(name: string, options: readonly string[]): boolean {
  return options.some((option) => name.startsWith(option) || (/[*?[]/.test(option) && fnmatch(name, option)));
}

/** Whether pytest reads a file: a `.py` file `python_files` matches, and `conftest.py`, which it always reads. */
export function discovers(file: string, discovery: Discovery): boolean {
  const name = path.posix.basename(file);
  return name === CONFTEST || (name.endsWith(".py") && discovery.files.some((pattern) => matchesFileGlob(file, pattern)));
}

/** Whether pytest's default discovery reads a file: `test_*.py`, `*_test.py`, and `conftest.py`. */
export const isTestFile = (file: string): boolean => discovers(file, DEFAULT_DISCOVERY);

/** Python's `shlex.split` in POSIX mode, as pytest splits an ini value of type `args`: by whitespace, with quotes. */
function shlexSplit(value: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let k = 0; k < value.length; k++) {
    const c = value[k]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && (value[k + 1] === '"' || value[k + 1] === "\\")) word += value[++k]!;
      else word += c;
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && k + 1 < value.length) {
      word = (word ?? "") + value[++k]!;
    } else word = (word ?? "") + c;
  }
  if (word !== null) out.push(word);
  return out;
}

/**
 * The keys of one section of an ini file, as pytest's iniconfig reads it (the shared INI reader):
 * null when the file has no such section.
 */
function iniSection(text: string, section: string): Map<string, string> | null {
  const ini = readIni(text);
  if (!ini.sections.some((s) => s.name === section)) return null;
  const found = new Map<string, string>();
  for (const k of ini.keys) if (k.section?.name === section) found.set(k.key, k.value);
  return found;
}

const iniRecord = (text: string, section: string): Record<string, string> | null => {
  const found = iniSection(text, section);
  return found === null ? null : Object.fromEntries(found);
};

/** A setting's value: a string split as pytest splits an `args` value, or a list of strings as it is. */
function settingList(value: unknown): string[] | null {
  if (typeof value === "string") return shlexSplit(value);
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

/**
 * The files pytest reads its config from at the rootdir, in its precedence ("Configuration file
 * formats"), each with how its pytest section is read: a `pytest.ini` wins even with no section.
 */
const PYTEST_CONFIGS: readonly { file: string; section: (text: string) => Record<string, unknown> | null }[] = [
  { file: "pytest.ini", section: (text) => iniRecord(text, "pytest") ?? {} },
  { file: ".pytest.ini", section: (text) => iniRecord(text, "pytest") ?? {} },
  {
    file: "pyproject.toml",
    section: (text) => {
      try {
        const options = (Bun.TOML.parse(text) as { tool?: { pytest?: { ini_options?: unknown } } }).tool?.pytest?.ini_options;
        return options !== null && typeof options === "object" ? (options as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },
  },
  { file: "tox.ini", section: (text) => iniRecord(text, "pytest") },
  { file: "setup.cfg", section: (text) => iniRecord(text, "tool:pytest") },
];

/** The config files at the repo's top that pytest's discovery settings come from, for the tool to read. */
export const PYTEST_CONFIG_FILES: ReadonlySet<string> = new Set(PYTEST_CONFIGS.map((c) => c.file));

/**
 * pytest's discovery settings from the repo's config, the repo's top taken as pytest's rootdir: the
 * first file of PYTEST_CONFIGS with a pytest section gives them, and a setting it leaves out, or
 * none of them at all, keeps pytest's default.
 */
export function pytestDiscovery(configs: ReadonlyMap<string, string>): Discovery {
  for (const { file, section } of PYTEST_CONFIGS) {
    const text = configs.get(file);
    const options = text === undefined ? null : section(text);
    if (options === null) continue;
    return {
      files: settingList(options.python_files) ?? DEFAULT_DISCOVERY.files,
      classes: settingList(options.python_classes) ?? DEFAULT_DISCOVERY.classes,
      functions: settingList(options.python_functions) ?? DEFAULT_DISCOVERY.functions,
    };
  }
  return DEFAULT_DISCOVERY;
}

/** A class of the graph that a fixture gives: its file and its name inside the file, outermost first. */
export type FixtureType = QualifiedClass;

/** What the module asks of pyright, through the facts (facts.ts). Each offset is in the text pyright reads now, in UTF-16 code units. */
export type FixtureTool = Pick<PythonFacts, "tree" | "show" | "classAt" | "instanceAt" | "baseAt" | "definitionAt">;

/** Whether two types are known and the same class. */
const sameType = (a: FixtureType | null | undefined, b: FixtureType | null | undefined): boolean =>
  a !== null && a !== undefined && b !== null && b !== undefined && a.file === b.file && a.qualified.join(".") === b.qualified.join(".");

/**
 * Whether a fixture's type stays what it was typed as whatever one of its parameters holds: the
 * parameter by its name, and the class an override gives it, null when the override is untyped or
 * is the consumer's parametrize.
 */
type Independence = (fixture: Fixture, param: string, override: FixtureType | null) => boolean;

/** A value a fixture's `return`, `yield` or `yield from` gives, and whether it is a `yield from`'s. */
type FixtureValue = { node: ParseNode; yieldFrom: boolean };

/**
 * A fixture: its def, the file its def is in, the file whose scope registers it (`home`: the def's
 * own, or a module that imports it) and the attribute of that scope it is, the name pytest knows it
 * by, each value its `return`s and `yield`s give, in place order, whether it yields at all, and its
 * return annotation.
 */
type Fixture = {
  index: number;
  fn: ParseNode;
  file: string;
  home: string;
  attribute: string;
  classes: readonly string[];
  name: string;
  values: readonly FixtureValue[];
  generator: boolean;
  annotation: ParseNode | null;
};

/**
 * A function whose parameters pytest fills: a test function, or a fixture itself; `file` is where its
 * parameters are looked up from, `source` the file they are written in, another one only for a
 * fixture a module imports; `steps` holds its lookup's class steps, innermost first, each the method
 * resolution order of a class around it, by key; `given` the names `parametrize` gives it, which no
 * fixture fills.
 */
type Consumer = { file: string; source: string; steps: readonly (readonly string[])[]; params: readonly ParseNode[]; given: ReadonlySet<string>; fixture: Fixture | null };

/** The last dotted name of a decorator, called or not: `fixture` of `@pytest.fixture(...)`. */
function lastName(expr: ParseNode): string | null {
  const callee = expr.nodeType === FIXTURE_NODE.Call ? (expr.d.leftExpr as ParseNode) : expr;
  if (callee.nodeType === FIXTURE_NODE.Name) return callee.d.value as string;
  if (callee.nodeType === FIXTURE_NODE.MemberAccess) return callee.d.member.d.value as string;
  return null;
}

/** A string literal's value, its parts joined; null for anything else, an f-string included. */
function stringValue(expr: ParseNode | undefined): string | null {
  if (expr?.nodeType !== FIXTURE_NODE.StringList) return null;
  const parts = expr.d.strings as ParseNode[];
  return parts.every((s) => s.nodeType === FIXTURE_NODE.String) ? parts.map((s) => s.d.value as string).join("") : null;
}

/** The value of a call's argument by its keyword, else its first positional argument when `positional`. */
function argument(call: ParseNode, keyword: string, positional: boolean): ParseNode | undefined {
  const args = call.d.args as ParseNode[];
  const named = args.find((a) => a.d.name?.d.value === keyword);
  if (named !== undefined) return named.d.valueExpr as ParseNode;
  const first = args[0];
  return positional && first !== undefined && first.d.name === undefined && first.d.argCategory === SIMPLE_ARGUMENT ? (first.d.valueExpr as ParseNode) : undefined;
}

/** The `name=` of the `fixture` decorator that marks a def: that name, null when it gives none, undefined when no such decorator marks the def. */
function fixtureNameArgument(fn: ParseNode): string | null | undefined {
  for (const decorator of fn.d.decorators as ParseNode[]) {
    const expr = decorator.d.expr as ParseNode;
    if (lastName(expr) !== "fixture") continue;
    return expr.nodeType === FIXTURE_NODE.Call ? stringValue(argument(expr, "name", false)) : null;
  }
  return undefined;
}

/** The name pytest knows a def by when a `fixture` decorator marks it: its `name=`, else its own; null when none does. */
function fixtureName(fn: ParseNode): string | null {
  const named = fixtureNameArgument(fn);
  return named === undefined ? null : (named ?? (fn.d.name.d.value as string));
}

/**
 * The names the `pytest.mark.parametrize` marks among these expressions give, as one string of names
 * split by commas or as a list or tuple of strings, by its first argument or `argnames=`.
 */
function parametrized(marks: readonly ParseNode[]): Set<string> {
  const out = new Set<string>();
  for (const expr of marks) {
    if (expr.nodeType !== FIXTURE_NODE.Call || lastName(expr) !== "parametrize") continue;
    const names = argument(expr, "argnames", true);
    const one = stringValue(names);
    if (one !== null) for (const name of one.split(",")) if (name.trim() !== "") out.add(name.trim());
    if (names?.nodeType === FIXTURE_NODE.List || names?.nodeType === FIXTURE_NODE.Tuple) {
      for (const item of names.d.items as ParseNode[]) {
        const name = stringValue(item);
        if (name !== null) out.add(name);
      }
    }
  }
  return out;
}

/** The expressions of a def's or a class's decorators. */
const decoratorMarks = (node: ParseNode): ParseNode[] => (node.d.decorators as ParseNode[]).map((decorator) => decorator.d.expr as ParseNode);

/** pyright's `OperatorType.AddEqual`, the operator of `+=`. */
export const ADD_EQUAL = 1;

/**
 * The marks a module's or a class's `pytestmark` gives every test in it, read from the statements
 * directly in its body as Python binds the name: `pytestmark = ...` and `pytestmark: list = ...` set
 * it, a mark alone or a list of marks, and `pytestmark += [...]` extends a list ("Marking whole
 * classes or modules"). A tuple is no list of marks to pytest, which raises on it, so it gives none.
 */
function pytestmarks(statements: readonly ParseNode[]): ParseNode[] {
  let marks: ParseNode[] = [];
  let isList = false;
  const named = (target: ParseNode): boolean => {
    const name = target.nodeType === FIXTURE_NODE.TypeAnnotation ? (target.d.valueExpr as ParseNode) : target;
    return name.nodeType === FIXTURE_NODE.Name && name.d.value === "pytestmark";
  };
  for (const statement of statements) {
    if (statement.nodeType !== FIXTURE_NODE.StatementList) continue;
    for (const simple of statement.d.statements as ParseNode[]) {
      if (simple.nodeType === FIXTURE_NODE.Assignment && named(simple.d.leftExpr as ParseNode)) {
        const value = simple.d.rightExpr as ParseNode;
        isList = value.nodeType === FIXTURE_NODE.List;
        marks = isList ? [...(value.d.items as ParseNode[])] : value.nodeType === FIXTURE_NODE.Tuple ? [] : [value];
      } else if (simple.nodeType === FIXTURE_NODE.AugmentedAssignment && simple.d.operator === ADD_EQUAL && isList && named(simple.d.leftExpr as ParseNode)) {
        // A list extended by any sequence stays a list.
        const value = simple.d.rightExpr as ParseNode;
        if (value.nodeType === FIXTURE_NODE.List || value.nodeType === FIXTURE_NODE.Tuple) marks.push(...(value.d.items as ParseNode[]));
      }
    }
  }
  return marks;
}

/** Whether a class's own body defines `__init__` or `__new__`, either of which keeps pytest from collecting it. */
const definesConstructor = (cls: ParseNode): boolean =>
  (cls.d.suite.d.statements as ParseNode[]).some((s) => s.nodeType === FIXTURE_NODE.Function && (s.d.name.d.value === "__init__" || s.d.name.d.value === "__new__"));

/**
 * The values a fixture's `return`s, `yield`s and `yield from`s give, in place order, and whether the
 * def yields at all; a bare `return` gives no value, a generator's `return X` is no value pytest
 * passes, and a function, class or lambda inside it is not its own.
 */
function fixtureValues(fn: ParseNode): { values: FixtureValue[]; generator: boolean } {
  const values: (FixtureValue & { returned: boolean })[] = [];
  let generator = false;
  const visit = (node: ParseNode): void => {
    for (const child of childrenOf(node)) {
      if (child.nodeType === FIXTURE_NODE.Function || child.nodeType === FIXTURE_NODE.Class || child.nodeType === FIXTURE_NODE.Lambda) continue;
      if (child.nodeType === FIXTURE_NODE.Yield || child.nodeType === FIXTURE_NODE.YieldFrom) generator = true;
      if ((child.nodeType === FIXTURE_NODE.Return || child.nodeType === FIXTURE_NODE.Yield || child.nodeType === FIXTURE_NODE.YieldFrom) && child.d.expr !== undefined) {
        values.push({ node: child.d.expr as ParseNode, yieldFrom: child.nodeType === FIXTURE_NODE.YieldFrom, returned: child.nodeType === FIXTURE_NODE.Return });
      }
      visit(child);
    }
  };
  visit(fn.d.suite as ParseNode);
  // A generator's `return X` ends its iteration: pytest passes only what it yields.
  const kept = (generator ? values.filter((v) => !v.returned) : values).map(({ node, yieldFrom }) => ({ node, yieldFrom }));
  kept.sort((a, b) => a.node.start - b.node.start);
  return { values: kept, generator };
}

/**
 * The parameters pytest fills with a fixture: each written as a name alone, with no default and no
 * annotation, past `self` or `cls` first in a method, and not a name `parametrize` gives.
 */
function fixtureParameters(fn: ParseNode, inClass: boolean, given: ReadonlySet<string>): ParseNode[] {
  return (fn.d.params as ParseNode[]).filter((p, k) => {
    const name = p.d.name?.d.value as string | undefined;
    if (p.d.category !== SIMPLE_PARAMETER || name === undefined) return false;
    if (p.d.defaultValue !== undefined || p.d.annotation !== undefined || p.d.annotationComment !== undefined) return false;
    if (k === 0 && inClass && (name === "self" || name === "cls")) return false;
    return !given.has(name);
  });
}

const scopeKey = (file: string, classes: readonly string[]): string => `${file}\0${classes.join(".")}`;

/** A class of the repo the module reads: its file, its name inside the file, outermost first, and its node. */
type ClassInfo = { file: string; classes: readonly string[]; node: ParseNode };

/**
 * What a module's top finally binds a name to, as Python runs its statements in order: the node of
 * the last binding in `file`, and for a star import, its node with the binding it brings in from the
 * module it names (`from`); null when that is not known.
 */
type Binding = { file: string; node: ParseNode; from: Binding } | null;

/**
 * A module's attributes, each name by what its top finally binds it to; `open` when a star import
 * whose names are not known may bind more.
 */
type Attributes = { names: ReadonlyMap<string, Binding>; open: boolean };

/** Whether a binding's node is a statement of a module's top, run each time the module is, and not one inside an `if`, `try` or loop. */
function atModuleTop(node: ParseNode, module: ParseNode): boolean {
  let up = node.parent;
  if (up?.nodeType === FIXTURE_NODE.ImportFrom) up = up.parent;
  if (up?.nodeType === FIXTURE_NODE.StatementList) up = up.parent;
  return up === module;
}

/** Whether a def or a class between a node and a module's top makes a scope of its own around it. */
function inScopeBelow(node: ParseNode, module: ParseNode): boolean {
  for (let up = node.parent; up !== undefined && up !== module; up = up.parent) if (up.nodeType === FIXTURE_NODE.Function || up.nodeType === FIXTURE_NODE.Class) return true;
  return false;
}

/** Every node of a tree. */
function* nodesIn(node: ParseNode): Generator<ParseNode> {
  yield node;
  for (const child of childrenOf(node)) yield* nodesIn(child);
}

/**
 * The names a module's `__all__` lists, as `from m import *` reads them: undefined when the module
 * names no `__all__`; null when it is anything but one literal list or tuple of strings assigned once
 * at the module's top and named nowhere else, so a list built, extended or appended to gives null.
 */
function dunderAll(module: ParseNode): string[] | null | undefined {
  const named = [...nodesIn(module)].filter((n) => n.nodeType === FIXTURE_NODE.Name && n.d.value === "__all__");
  if (named.length === 0) return undefined;
  const bindings = scopeBindings(module).get("__all__") ?? [];
  const only = bindings[0];
  if (named.length !== 1 || bindings.length !== 1 || only === null || only === undefined || only.nodeType !== FIXTURE_NODE.Assignment || !atModuleTop(only, module)) return null;
  const value = only.d.rightExpr as ParseNode;
  if (value.nodeType !== FIXTURE_NODE.List && value.nodeType !== FIXTURE_NODE.Tuple) return null;
  const names = (value.d.items as ParseNode[]).map(stringValue);
  return names.every((name) => name !== null) ? (names as string[]) : null;
}

/** The modules pytest's lookup reads a module's names from, after its classes: the module itself, then `conftest.py` in its folder and in each folder above. */
function lookupModules(file: string): string[] {
  const out = [file];
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const conftest = dir === "." ? CONFTEST : `${dir}/${CONFTEST}`;
    if (conftest !== file) out.push(conftest);
    if (dir === ".") return out;
  }
}

/** A mark written as a call in a file, such as `pytest.mark.parametrize(...)`. */
type Mark = { file: string; node: ParseNode };

/** A def in a module or class body of a test file, before it is known to be a consumer. */
type Def = { file: string; classes: readonly string[]; fn: ParseNode; fixture: Fixture | null };

/** The fixtures and consumers of the repo's test files, and pytest's lookup of a parameter. */
class FixtureIndex {
  readonly fixtures: Fixture[] = [];
  readonly consumers: Consumer[] = [];
  /** Each test function pytest collects, with every `parametrize` mark that applies to it (ParametrizedTests). */
  readonly tests: { file: string; fn: ParseNode; marks: readonly Mark[] }[] = [];
  /** Each scope's fixtures by name: a class of a file, or the file itself. */
  private readonly scopes = new Map<string, Map<string, Fixture>>();
  private readonly classInfo = new Map<string, ClassInfo>();
  private readonly scanned = new Set<string>();
  /** Each class's method resolution order by key, itself first; null when it is not known. */
  private readonly orders = new Map<string, string[] | null>();
  private readonly defs: Def[] = [];
  /** Each class's body's bindings by key, read once. */
  private readonly bindings = new Map<string, Map<string, ParseNode>>();
  /** Each fixture's own scope as a consumer, by its index: where its def's parameters are looked up; null when unknown. */
  private readonly defScopes = new Map<number, Consumer | null>();
  /** Each module's attributes by file, read once. */
  private readonly attributeCache = new Map<string, Attributes>();
  /** The fixtures a test file or conftest.py imports. */
  private readonly imported: Fixture[] = [];
  /** The fixture names of a module's scope, by `scopeKey` and name, that two of its attributes give and one is imported: pytest's choice between them is not read. */
  private readonly ambiguous = new Set<string>();
  /** The names each module's `pytest_generate_tests` hooks parametrize, by file, read once (hookNames). */
  private readonly hooks = new Map<string, ReadonlySet<string> | "all">();

  constructor(
    files: ReadonlyMap<string, string>,
    private readonly tool: FixtureTool,
    private readonly discovery: Discovery,
  ) {
    for (const file of [...files.keys()].sort()) if (discovers(file, discovery)) this.scanFile(file);
    for (const def of this.defs) this.addConsumer(def);
    // An imported fixture's own parameters are looked up from the module that imports it, and are written in its def's file.
    for (const fixture of this.imported) {
      if (this.scopes.get(scopeKey(fixture.home, []))?.get(fixture.name) !== fixture) continue;
      const consumer = { file: fixture.home, source: fixture.file, steps: [], params: fixtureParameters(fixture.fn, false, new Set()), given: new Set<string>(), fixture };
      this.consumers.push(consumer);
      this.defScopes.set(fixture.index, consumer);
    }
  }

  /** Reads a file's classes and fixtures once; a file pytest does not discover gives only its classes' fixture methods, as a base. */
  private scanFile(file: string): void {
    if (this.scanned.has(file)) return;
    this.scanned.add(file);
    const module = this.tool.tree(file);
    if (module === undefined) return;
    const testFile = discovers(file, this.discovery);
    this.scan(file, module.d.statements as ParseNode[], [], testFile);
    if (testFile) this.scanImports(file);
  }

  /**
   * Registers a fixture in its scope by its name: a later one of the name replaces it, as Python
   * rebinds an attribute; but when two different attributes of a module give one fixture name and
   * either is imported, neither is registered.
   */
  private register(fixture: Fixture): void {
    const key = scopeKey(fixture.home, fixture.classes);
    const at = `${key}\0${fixture.name}`;
    if (this.ambiguous.has(at)) return;
    const scope = this.scopes.get(key) ?? new Map<string, Fixture>();
    this.scopes.set(key, scope);
    const known = scope.get(fixture.name);
    if (known !== undefined && known.attribute !== fixture.attribute && (known.home !== known.file || fixture.home !== fixture.file)) {
      scope.delete(fixture.name);
      this.ambiguous.add(at);
      return;
    }
    scope.set(fixture.name, fixture);
  }

  /**
   * The fixtures a test file or conftest.py binds by import, as pytest registers every attribute of
   * a module that is a fixture function: each name the module's top finally binds by a
   * `from m import f`, `from m import f as g` or `from m import *` to a fixture def of another file,
   * named by the def's `name=`, else by the attribute.
   */
  private scanImports(file: string): void {
    for (const [attribute, binding] of this.attributes(file).names) {
      if (binding === null || binding.file !== file || (binding.node.nodeType !== FIXTURE_NODE.ImportFrom && binding.node.nodeType !== FIXTURE_NODE.ImportFromAs)) continue;
      const def = this.fixtureOf(binding);
      if (def === null || def.file === file) continue;
      const name = fixtureNameArgument(def.fn) ?? attribute;
      const annotation = (def.fn.d.returnAnnotation as ParseNode | undefined) ?? null;
      const fixture: Fixture = { index: this.fixtures.length, fn: def.fn, file: def.file, home: file, attribute, classes: [], name, ...fixtureValues(def.fn), annotation };
      this.fixtures.push(fixture);
      this.imported.push(fixture);
      this.register(fixture);
    }
  }

  /**
   * A module's attributes, as Python runs its top: each name by its last binding by place. A
   * binding inside an `if`, `try` or loop, or a name `del` unbinds, is not known; a star import
   * binds the names the module it names exports, and one whose names are not known leaves every
   * name bound before it not known. A module in a cycle of star imports has none known.
   */
  private attributes(file: string): Attributes {
    const cached = this.attributeCache.get(file);
    if (cached !== undefined) return cached;
    const unknown: Attributes = { names: new Map(), open: true };
    this.attributeCache.set(file, unknown);
    const module = this.tool.tree(file);
    if (module === undefined) return unknown;
    // Each binding by where it is; a star import whose names are not known by null.
    const events: { at: number; name: string; binding: Binding }[] = [];
    const openAt: number[] = [];
    for (const [name, nodes] of scopeBindings(module)) {
      const last = nodes[nodes.length - 1];
      if (nodes.includes(null) || last === null || last === undefined) events.push({ at: Infinity, name, binding: null });
      else events.push({ at: last.start, name, binding: atModuleTop(last, module) ? { file, node: last, from: null } : null });
    }
    for (const node of nodesIn(module)) {
      if (node.nodeType !== FIXTURE_NODE.ImportFrom || node.d.isWildcardImport !== true || inScopeBelow(node, module)) continue;
      const exported = atModuleTop(node, module) ? this.starExports(file, node) : null;
      if (exported === null) openAt.push(node.start);
      else for (const [name, from] of exported) events.push({ at: node.start, name, binding: from === null ? null : { file, node, from } });
    }
    const names = new Map<string, Binding>();
    for (const { name, binding } of events.sort((a, b) => a.at - b.at)) names.set(name, binding);
    const atOf = new Map(events.map(({ name, at }) => [name, at]));
    for (const open of openAt) for (const name of names.keys()) if (atOf.get(name)! < open) names.set(name, null);
    const out: Attributes = { names, open: openAt.length > 0 };
    this.attributeCache.set(file, out);
    return out;
  }

  /**
   * The names `from m import *` binds in a file, by pyright's definition of the module `m`, each with
   * what `m` binds it to: the names of `m`'s literal `__all__`, else every name `m` binds that does
   * not start with `_`. null when they are not known: `m` is not one module file of the repo, its
   * `__all__` is no literal, or, with no `__all__`, a star import of its own may bind more.
   */
  private starExports(file: string, node: ParseNode): Map<string, Binding> | null {
    const parts = node.d.module.d.nameParts as ParseNode[];
    const last = parts[parts.length - 1];
    const target = last === undefined ? null : this.tool.definitionAt(file, last.start);
    if (target === null || target.offset !== 0 || target.file === file || !target.file.endsWith(".py")) return null;
    const tree = this.tool.tree(target.file);
    if (tree === undefined) return null;
    const all = dunderAll(tree);
    if (all === null) return null;
    const exported = this.attributes(target.file);
    const out = new Map<string, Binding>();
    if (all !== undefined) {
      for (const name of all) {
        const binding = exported.names.get(name);
        if (binding !== undefined) out.set(name, binding);
        else if (exported.open) out.set(name, null);
      }
      return out;
    }
    if (exported.open) return null;
    for (const [name, binding] of exported.names) if (!name.startsWith("_")) out.set(name, binding);
    return out;
  }

  /** The fixture def a module's binding finally names: a def at its top a `fixture` decorator marks, or the one an import names; null for anything else. */
  private fixtureOf(binding: Binding): { file: string; fn: ParseNode } | null {
    if (binding === null) return null;
    const { file, node } = binding;
    if (node.nodeType === FIXTURE_NODE.ImportFrom) return this.fixtureOf(binding.from);
    if (node.nodeType === FIXTURE_NODE.ImportFromAs) return this.fixtureDefAt(file, (node.d.name as ParseNode).start);
    return node.nodeType === FIXTURE_NODE.Function && fixtureName(node) !== null ? { file, fn: node } : null;
  }

  /** The def pyright's definition at an imported name leads to, when it is exactly one def at the top of a `.py` file of the repo that a `fixture` decorator marks. */
  private fixtureDefAt(file: string, offset: number): { file: string; fn: ParseNode } | null {
    const target = this.tool.definitionAt(file, offset);
    if (target === null || !target.file.endsWith(".py")) return null;
    const fn = (this.tool.tree(target.file)?.d.statements as ParseNode[] | undefined)?.find(
      (s) => s.nodeType === FIXTURE_NODE.Function && (s.d.name as ParseNode).start === target.offset,
    );
    return fn !== undefined && fixtureName(fn) !== null ? { file: target.file, fn } : null;
  }

  private scan(file: string, statements: readonly ParseNode[], classes: readonly string[], testFile: boolean): void {
    for (const statement of statements) {
      if (statement.nodeType === FIXTURE_NODE.Class) {
        const inner = [...classes, statement.d.name.d.value as string];
        // A later class of the name binds it, as Python binds a name in a module or class body.
        this.classInfo.set(scopeKey(file, inner), { file, classes: inner, node: statement });
        this.scan(file, statement.d.suite.d.statements as ParseNode[], inner, testFile);
        continue;
      }
      if (statement.nodeType !== FIXTURE_NODE.Function || (!testFile && classes.length === 0)) continue;
      const name = fixtureName(statement);
      let fixture: Fixture | null = null;
      if (name !== null) {
        const attribute = statement.d.name.d.value as string;
        fixture = { index: this.fixtures.length, fn: statement, file, home: file, attribute, classes, name, ...fixtureValues(statement), annotation: (statement.d.returnAnnotation as ParseNode | undefined) ?? null };
        this.fixtures.push(fixture);
        // A later def of the name binds it, as Python binds a name in a module or class body.
        this.register(fixture);
      }
      if (testFile) this.defs.push({ file, classes, fn: statement, fixture });
    }
  }

  /**
   * A class's method resolution order, C3's, of the classes of the repo: each base resolved by
   * pyright's definition at it, a base outside the repo left out. null when a base is no class
   * pyright names, is unpacked, or has no order itself, or when no order exists.
   */
  private order(key: string): string[] | null {
    return linearization(key, (k) => this.bases(k), this.orders);
  }

  /** A class's bases of the repo, each by its key, a base outside the repo left out; null when a base is no class pyright names or is unpacked. */
  private bases(key: string): string[] | null {
    const info = this.classInfo.get(key)!;
    const bases: string[] = [];
    for (const arg of info.node.d.arguments as ParseNode[]) {
      if (arg.d.name !== undefined) continue;
      if (arg.d.argCategory !== SIMPLE_ARGUMENT) return null;
      let expr = arg.d.valueExpr as ParseNode;
      while (expr.nodeType === FIXTURE_NODE.Index) expr = expr.d.leftExpr as ParseNode;
      const at = expr.nodeType === FIXTURE_NODE.Name ? expr.start : expr.nodeType === FIXTURE_NODE.MemberAccess ? (expr.d.member as ParseNode).start : null;
      if (at === null) return null;
      const base = this.tool.baseAt(info.file, at);
      if (base === "external") continue;
      if (base === null) return null;
      this.scanFile(base.file);
      const baseKey = scopeKey(base.file, base.qualified);
      if (!this.classInfo.has(baseKey)) return null;
      bases.push(baseKey);
    }
    return bases;
  }

  /**
   * Whether pytest collects a class, by `python_classes` ("Conventions for Python test discovery"):
   * a class it matches, `Test*` by default, in a test file other than `conftest.py`, inside classes
   * it collects alone, with no `__init__` or `__new__` in it or any class of its order. A class with
   * no known order is taken as not collected.
   */
  private collects(file: string, classes: readonly string[]): boolean {
    if (path.posix.basename(file) === CONFTEST || !discovers(file, this.discovery)) return false;
    for (let depth = 1; depth <= classes.length; depth++) {
      if (!matchesPrefixOrGlob(classes[depth - 1]!, this.discovery.classes)) return false;
      const order = this.order(scopeKey(file, classes.slice(0, depth)));
      if (order === null || order.some((key) => definesConstructor(this.classInfo.get(key)!.node))) return false;
    }
    return true;
  }

  /**
   * A def as pytest sees it: a fixture at a module's top or in a class pytest collects, or a test,
   * a def `python_functions` matches; its class steps of the lookup are each class around it,
   * innermost first, as its order runs.
   */
  private addConsumer({ file, classes, fn, fixture }: Def): void {
    const inClass = classes.length > 0;
    if (fixture === null && (!matchesPrefixOrGlob(fn.d.name.d.value as string, this.discovery.functions) || path.posix.basename(file) === CONFTEST)) return;
    if (inClass && !this.collects(file, classes)) return;
    const steps: string[][] = [];
    const given = new Set(parametrized(decoratorMarks(fn)));
    for (let depth = classes.length; depth >= 1; depth--) {
      const order = this.order(scopeKey(file, classes.slice(0, depth)))!;
      steps.push(order);
      // A class's marks apply to its subclasses too, since pytest 7.2.
      if (fixture === null) for (const key of order) for (const name of this.classMarks(key)) given.add(name);
    }
    if (fixture === null) for (const name of parametrized(pytestmarks(this.tool.tree(file)!.d.statements as ParseNode[]))) given.add(name);
    if (fixture === null) this.tests.push({ file, fn, marks: this.testMarks(file, fn, steps) });
    const consumer = { file, source: file, steps, params: fixtureParameters(fn, inClass, given), given, fixture };
    this.consumers.push(consumer);
    if (fixture !== null) this.defScopes.set(fixture.index, consumer);
  }

  /**
   * A fixture's def as a consumer, where its parameters are looked up from: its own consumer, else,
   * for a fixture method only a collected subclass inherits, the classes around its def; null when
   * a class around it has no known order.
   */
  private defScope(fixture: Fixture): Consumer | null {
    if (this.defScopes.has(fixture.index)) return this.defScopes.get(fixture.index)!;
    const steps: string[][] = [];
    for (let depth = fixture.classes.length; depth >= 1; depth--) {
      const order = this.order(scopeKey(fixture.file, fixture.classes.slice(0, depth)));
      if (order === null) {
        this.defScopes.set(fixture.index, null);
        return null;
      }
      steps.push(order);
    }
    const given = new Set<string>();
    const scope = { file: fixture.home, source: fixture.file, steps, params: fixtureParameters(fixture.fn, fixture.classes.length > 0, given), given, fixture };
    this.defScopes.set(fixture.index, scope);
    return scope;
  }

  /**
   * Whether a consumer's parameter that resolves to `fixture` may hold another class at run time
   * than the one the fixture was typed with. pytest looks a fixture's own parameters up from the
   * requesting test's scope ("Override a fixture on a test module level"), but the fixture is typed
   * once, from its def's scope. So each of its parameters, and theirs in turn, is looked up from the
   * consumer's scope and from its def's: when the two give different fixtures whose types are not
   * the same class, or either is untyped, or the consumer parametrizes the name, it may, unless
   * `independent` says the fixture that takes the parameter keeps its type whatever the parameter
   * holds. A missed edge, never a wrong one; a cycle of fixtures is walked once.
   */
  overridden(consumer: Consumer, fixture: Fixture, types: ReadonlyMap<number, FixtureType>, independent: Independence): boolean {
    const seen = new Set<number>();
    const sameClass = (a: Fixture | null, b: Fixture | null): boolean => sameType(a === null ? undefined : types.get(a.index), b === null ? undefined : types.get(b.index));
    const walk = (current: Fixture): boolean => {
      if (seen.has(current.index)) return false;
      seen.add(current.index);
      const own = this.defScope(current);
      if (own === null) return fixtureParameters(current.fn, current.classes.length > 0, new Set()).length > 0;
      // The parameter is asked for by `current`, so a fixture of its own name skips `current`, as pytest overrides one.
      const asked: Consumer = { file: consumer.file, source: consumer.source, steps: consumer.steps, params: [], given: consumer.given, fixture: current };
      for (const param of own.params) {
        const name = param.d.name.d.value as string;
        if (consumer.given.has(name)) {
          if (independent(current, name, null)) continue;
          return true;
        }
        const atConsumer = this.resolve(asked, name);
        const atDef = this.resolve(own, name);
        if (atConsumer !== atDef && !sameClass(atConsumer, atDef)) {
          if (independent(current, name, atConsumer === null ? null : (types.get(atConsumer.index) ?? null))) continue;
          return true;
        }
        if (atConsumer !== null && walk(atConsumer)) return true;
      }
      return false;
    };
    return walk(fixture);
  }

  /**
   * The `parametrize` marks that apply to a test function, each with the file it is written in: its
   * own decorators, each class of the order of each class around it, its decorators and its own
   * `pytestmark` (since pytest 7.2 a class's marks apply to its subclasses), and its module's
   * `pytestmark`; a mark two orders share counted once. Whether a mark is pytest's own is not asked
   * here: the parametrize rule asks it.
   */
  private testMarks(file: string, fn: ParseNode, steps: readonly (readonly string[])[]): Mark[] {
    const marks = new Map<string, Mark>();
    const add = (where: string, exprs: readonly ParseNode[]): void => {
      for (const node of exprs) if (node.nodeType === FIXTURE_NODE.Call && lastName(node) === "parametrize") marks.set(`${where}\0${node.start}`, { file: where, node });
    };
    add(file, decoratorMarks(fn));
    for (const order of steps) {
      for (const key of order) {
        const info = this.classInfo.get(key)!;
        add(info.file, [...decoratorMarks(info.node), ...pytestmarks(info.node.d.suite.d.statements as ParseNode[])]);
      }
    }
    add(file, pytestmarks(this.tool.tree(file)!.d.statements as ParseNode[]));
    return [...marks.values()];
  }

  /** The names a class's decorators and its own `pytestmark` parametrize. */
  private classMarks(key: string): Set<string> {
    const { node } = this.classInfo.get(key)!;
    return parametrized([...decoratorMarks(node), ...pytestmarks(node.d.suite.d.statements as ParseNode[])]);
  }

  /**
   * What a class's own body gives a name: the fixture of that name whose def is still the last
   * binding of the def's own name, else "plain" when the body binds the name to anything else, else
   * null when it binds nothing of it.
   */
  private classBinding(key: string, name: string): Fixture | "plain" | null {
    let bound = this.bindings.get(key);
    if (bound === undefined) {
      bound = classBindings(this.classInfo.get(key)!.node);
      this.bindings.set(key, bound);
    }
    const fixture = this.scopes.get(key)?.get(name);
    if (fixture !== undefined && bound.get(fixture.fn.d.name.d.value as string) === fixture.fn) return fixture;
    return bound.has(name) ? "plain" : null;
  }

  /**
   * The fixture pytest gives a consumer's parameter of this name. Each class step, innermost first,
   * takes the name from the first class of its method resolution order whose body binds it, as
   * Python's attribute lookup on an instance does, from which pytest registers a class's fixtures:
   * a fixture is the answer, a binding that is no fixture gives the step nothing, and the consumer
   * itself, a fixture asking for its own name, skips the step, as pytest overrides a fixture. Then
   * the same module, then `conftest.py` in the same folder and in each folder above.
   */
  /**
   * Whether a `pytest_generate_tests` hook may parametrize a consumer's parameter of this name, so
   * pytest may pass it a value no fixture gives: a hook in its module or in a `conftest.py` of its
   * folder or of a folder above, the path `resolve` walks (hookNames).
   */
  generates(consumer: Consumer, name: string): boolean {
    for (const file of lookupModules(consumer.file)) {
      const names = this.hookNames(file);
      if (names === "all" || names.has(name)) return true;
    }
    return false;
  }

  /**
   * The names a module's `pytest_generate_tests` hooks parametrize: each def of that name outside
   * any class or def, and each `.parametrize(...)` call anywhere in its body, by its first argument
   * or `argnames=`, a string literal of names split by commas. "all" when such a call names them
   * any other way, a list or a variable among them, since the names are then not read.
   */
  private hookNames(file: string): ReadonlySet<string> | "all" {
    const known = this.hooks.get(file);
    if (known !== undefined) return known;
    const names = new Set<string>();
    let out: ReadonlySet<string> | "all" = names;
    const module = this.tool.tree(file);
    for (const fn of module === undefined ? [] : nodesIn(module)) {
      if (fn.nodeType !== FIXTURE_NODE.Function || fn.d.name.d.value !== "pytest_generate_tests" || inScopeBelow(fn, module!)) continue;
      for (const node of nodesIn(fn.d.suite as ParseNode)) {
        if (node.nodeType !== FIXTURE_NODE.Call || lastName(node) !== "parametrize" || (node.d.leftExpr as ParseNode).nodeType !== FIXTURE_NODE.MemberAccess) continue;
        const written = stringValue(argument(node, "argnames", true));
        if (written === null) out = "all";
        else for (const name of written.split(",")) if (name.trim() !== "") names.add(name.trim());
      }
    }
    this.hooks.set(file, out);
    return out;
  }

  resolve(consumer: Consumer, name: string): Fixture | null {
    const found = (key: string): Fixture | null => {
      const fixture = this.scopes.get(key)?.get(name);
      return fixture !== undefined && fixture !== consumer.fixture ? fixture : null;
    };
    for (const order of consumer.steps) {
      const first = order.map((key) => this.classBinding(key, name)).find((binding) => binding !== null);
      if (first !== undefined && first !== "plain" && first !== consumer.fixture) return first;
    }
    for (const file of lookupModules(consumer.file)) {
      const fixture = found(scopeKey(file, []));
      if (fixture !== null) return fixture;
    }
    return null;
  }
}

/**
 * One file's copy as pyright reads it: text inserted at offsets of the file as the commit holds it,
 * and lines appended after its end. No line moves, so a line of the copy is the file's line.
 */
export class Overlay {
  private readonly inserts: { at: number; text: string }[] = [];
  private readonly tail: string[] = [];

  constructor(readonly original: string) {}

  insert(at: number, text: string): void {
    this.inserts.push({ at, text });
  }

  /** Appends a line after the file's end; its index among the appended lines. */
  append(line: string): number {
    return this.tail.push(line) - 1;
  }

  private body(): string {
    const ordered = this.inserts.map((e, k) => ({ ...e, k })).sort((a, b) => a.at - b.at || a.k - b.k);
    let out = "";
    let from = 0;
    for (const { at, text } of ordered) {
      out += this.original.slice(from, at) + text;
      from = at;
    }
    out += this.original.slice(from);
    return out.length === 0 || out.endsWith("\n") ? out : `${out}\n`;
  }

  /** The copy's text. */
  render(): string {
    return this.body() + this.tail.map((line) => `${line}\n`).join("");
  }

  /** Where the k-th appended line starts in the copy. */
  tailStart(k: number): number {
    return this.body().length + this.tail.slice(0, k).reduce((sum, line) => sum + line.length + 1, 0);
  }

  /** An offset of the file as the commit holds it, in the copy: text inserted at the offset comes before it. */
  toOverlay(offset: number): number {
    return offset + this.inserts.reduce((sum, e) => (e.at <= offset ? sum + e.text.length : sum), 0);
  }
}

/** The import name of a repo file: its name, under each folder above it that holds `__init__.py`. */
export function moduleOf(file: string, files: ReadonlyMap<string, string>): string | null {
  const parts = [path.posix.basename(file, ".py")];
  let dir = path.posix.dirname(file);
  while (dir !== "." && files.has(`${dir}/__init__.py`)) {
    parts.unshift(path.posix.basename(dir));
    dir = path.posix.dirname(dir);
  }
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.length === 0 ? null : parts.join(".");
}


/** An import the copy of a file appends: the class it names and where that name is written in the copy. */
type Imported = { file: string; key: string; type: FixtureType; line: number; nameAt: number };

/** A place to ask pyright at, in a copy's text. */
type Ask = { file: string; offset: number };

/** One round's copies, the places to ask each of a fixture's values and its declared type at, and the imports the copies append. */
type Plan = { overlays: Map<string, Overlay>; values: Map<number, Ask[]>; declared: Map<number, Ask>; imports: Imported[] };

/**
 * What one round's copies ask: the fixtures whose value is asked, those whose return annotation is
 * asked, a parameter of a fixture's def annotated with another class, `object`, or nothing in place
 * of its fixture's class (`variants`, by the fixture's index), the imports left out, and which
 * overrides leave a fixture's type as it is.
 */
type PlanAsks = {
  values?: ReadonlySet<number>;
  declared?: ReadonlySet<number>;
  variants?: ReadonlyMap<number, Variant>;
  dropped?: ReadonlySet<string>;
  independent: Independence;
};

/** A parameter of a fixture's def annotated with a class, with `object`, or with nothing, to type the fixture once more. */
type Variant = { param: string; type: FixtureType | typeof ANY_VALUE | null };

/** The annotation that lets a parameter hold any value, where pyright keeps it in a union as no unannotated parameter's Unknown is kept. */
const ANY_VALUE = "object";

/** Whether a fixture's values can be asked: it has one at least, and none is a tuple, which is never one class. */
const askable = (fixture: Fixture): boolean => fixture.values.length > 0 && fixture.values.every((v) => v.yieldFrom || v.node.nodeType !== FIXTURE_NODE.Tuple);

/**
 * Whether a fixture may be typed by its return annotation: it has one, its one value at most is no
 * `yield from`, which is typed by what it yields or not at all, and a declared type never stands
 * for values on different paths.
 */
const declarable = (fixture: Fixture): boolean => fixture.annotation !== null && fixture.values.length <= 1 && !fixture.values.some((v) => v.yieldFrom);

/**
 * The copies for one round: each consumer's parameter whose fixture is typed annotated with its
 * class, an import of the class appended, unless its import is dropped or the consumer's scope
 * overrides what the fixture depends on. Each fixture of `values` has each of its values wrapped as
 * `(_cg_fx_N_K := value)`, asked at itself when it is a plain name, or, for a `yield from`, as
 * `[_cg_fx_N_K for _cg_fx_N_K in (value)]`, whose element pyright types as what the delegation yields.
 * Each fixture of `declared` has a def appended that takes its return annotation's expression as a
 * parameter's: the parameter itself is asked, or, for a generator, the element pyright gives when
 * it iterates it, `async for` for an async generator.
 */
function plan(index: FixtureIndex, files: ReadonlyMap<string, string>, types: ReadonlyMap<number, FixtureType>, asks: PlanAsks): Plan {
  const overlays = new Map<string, Overlay>();
  const overlayOf = (file: string): Overlay => {
    const known = overlays.get(file);
    if (known !== undefined) return known;
    const made = new Overlay(files.get(file)!);
    overlays.set(file, made);
    return made;
  };
  const aliases = new Map<string, string>();
  const imports: Imported[] = [];
  /** How a consumer's file names a class: as it is in its own file, else by an alias its copy imports; null when no import can. */
  const nameIn = (file: string, type: FixtureType): string | null => {
    if (type.file === file) return type.qualified.join(".");
    const module = moduleOf(type.file, files);
    if (module === null) return null;
    const [top, ...rest] = type.qualified;
    const key = `${file}\0${module}\0${top}`;
    if (asks.dropped?.has(key)) return null;
    let alias = aliases.get(key);
    if (alias === undefined) {
      alias = `_cg_t${imports.filter((i) => i.file === file).length}`;
      aliases.set(key, alias);
      const head = `from ${module} import `;
      const line = overlayOf(file).append(`${head}${top} as ${alias}  ${OVERLAY_MARK}`);
      imports.push({ file, key, type: { file: type.file, qualified: [top!] }, line, nameAt: head.length });
    }
    return [alias, ...rest].join(".");
  };
  // Each parameter's annotation by its place; a def that two modules register, its own and one that
  // imports it, or two that import it, has its parameters annotated only where every one of them agrees.
  const annotations = new Map<string, { file: string; at: number; text: string | null }>();
  const annotate = (file: string, at: number, text: string): void => {
    const key = `${file}\0${at}`;
    const known = annotations.get(key);
    if (known === undefined) annotations.set(key, { file, at, text });
    else if (known.text !== text) known.text = null;
  };
  for (const consumer of index.consumers) {
    const variant = consumer.fixture === null ? undefined : asks.variants?.get(consumer.fixture.index);
    for (const param of consumer.params) {
      const name = param.d.name as ParseNode;
      const at = name.start + name.length;
      let type: FixtureType | undefined;
      if (variant !== undefined && variant.param === name.d.value) {
        if (variant.type === ANY_VALUE) {
          annotate(consumer.source, at, `: "${ANY_VALUE}"`);
          continue;
        }
        type = variant.type ?? undefined;
      } else {
        const fixture = index.generates(consumer, name.d.value as string) ? null : index.resolve(consumer, name.d.value as string);
        type = fixture === null ? undefined : types.get(fixture.index);
        if (type !== undefined && index.overridden(consumer, fixture!, types, asks.independent)) type = undefined;
      }
      const annotation = type === undefined ? null : nameIn(consumer.source, type);
      annotate(consumer.source, at, annotation === null ? "" : `: "${annotation}"`);
    }
  }
  for (const { file, at, text } of annotations.values()) if (text !== null && text !== "") overlayOf(file).insert(at, text);
  const valueAsks = new Map<number, { file: string; offset: number; prefix: string | null }[]>();
  // A def two modules register is wrapped once, and each of its fixtures asks the same places.
  const wrapped = new Map<ParseNode, { file: string; offset: number; prefix: string | null }[]>();
  for (const i of asks.values ?? []) {
    const fixture = index.fixtures[i]!;
    if (!askable(fixture)) continue;
    const known = wrapped.get(fixture.fn);
    if (known !== undefined) {
      valueAsks.set(i, known);
      continue;
    }
    const places = fixture.values.map(({ node: value, yieldFrom }, k) => {
      if (value.nodeType === FIXTURE_NODE.Name && !yieldFrom) return { file: fixture.file, offset: value.start, prefix: null };
      const name = `_cg_fx_${i}_${k}`;
      const [prefix, suffix] = yieldFrom ? [`[${name} for ${name} in (`, ")]"] : [`(${name} := `, ")"];
      const overlay = overlayOf(fixture.file);
      overlay.insert(value.start, prefix);
      overlay.insert(value.start + value.length, suffix);
      return { file: fixture.file, offset: value.start, prefix };
    });
    wrapped.set(fixture.fn, places);
    valueAsks.set(i, places);
  }
  const declaredAsks = new Map<number, { file: string; line: number; nameAt: number }>();
  for (const i of asks.declared ?? []) {
    const fixture = index.fixtures[i]!;
    const annotation = fixture.annotation;
    if (annotation === null) continue;
    const expr = files.get(fixture.file)!.slice(annotation.start, annotation.start + annotation.length);
    const isAsync = fixture.fn.d.isAsync === true;
    const head = `${fixture.generator && isAsync ? "async " : ""}def _cg_d${i}(_cg_g: ${expr}): `;
    const body = fixture.generator ? `[_cg_e ${isAsync ? "async " : ""}for _cg_e in _cg_g]` : "_cg_g";
    const nameAt = head.length + (fixture.generator ? 1 : 0);
    declaredAsks.set(i, { file: fixture.file, line: overlayOf(fixture.file).append(`${head}${body}  ${OVERLAY_MARK}`), nameAt });
  }
  const values = new Map<number, Ask[]>();
  for (const [i, places] of valueAsks) {
    values.set(
      i,
      places.map(({ file, offset, prefix }) => {
        const overlay = overlays.get(file);
        const inCopy = overlay === undefined ? offset : overlay.toOverlay(offset);
        // The inserted text comes before the offset; the variable starts one past its opening bracket.
        return { file, offset: prefix === null ? inCopy : inCopy - prefix.length + 1 };
      }),
    );
  }
  const declared = new Map<number, Ask>();
  for (const [i, { file, line, nameAt }] of declaredAsks) declared.set(i, { file, offset: overlays.get(file)!.tailStart(line) + nameAt });
  return { overlays, values, declared, imports };
}

const rendered = (overlays: ReadonlyMap<string, Overlay>): Map<string, string> => new Map([...overlays].map(([file, overlay]) => [file, overlay.render()]));

/** The one class pyright gives every one of a fixture's values, or null when one has none or two differ: a missed edge, never a wrong one. */
function typeOfValues(tool: FixtureTool, asks: readonly Ask[]): FixtureType | null {
  let common: FixtureType | null = null;
  for (const at of asks) {
    const type = instanceClassAt(tool, at);
    if (type === null || (common !== null && !sameType(common, type))) return null;
    common = type;
  }
  return common;
}

/**
 * The class pyright's type definition names at a place, only when pyright's type there is an
 * instance: a class object, `return App`, is no `App` pytest passes, and is left untyped.
 */
const instanceClassAt = (tool: FixtureTool, at: Ask): FixtureType | null => (tool.instanceAt(at.file, at.offset) ? tool.classAt(at.file, at.offset, "type") : null);

/** No override is taken to leave a fixture's type as it is: the rule while fixtures are still being typed. */
const NEVER_INDEPENDENT: Independence = () => false;

const independenceKey = (fixture: Fixture, param: string, override: FixtureType | null): string =>
  `${fixture.index}\0${param}\0${override === null ? "" : `${override.file}\0${override.qualified.join(".")}`}`;

/**
 * The fixtures' types, by index, and those typed by their return annotation. Each round asks every
 * value of each fixture not typed yet, and once each declarable fixture's return annotation; a
 * fixture is typed only when all its values are one class. An annotation types its fixture only
 * once a round types no value, so pyright's type of the value comes first, and a `yield from` is
 * typed by what it yields or not at all.
 */
function typeFixtures(index: FixtureIndex, files: ReadonlyMap<string, string>, tool: FixtureTool): { types: Map<number, FixtureType>; byDeclaration: Set<number> } {
  const types = new Map<number, FixtureType>();
  const byDeclaration = new Set<number>();
  const declaredAnswers = new Map<number, FixtureType | null>();
  const applyDeclared = (): number => {
    let applied = 0;
    for (const [i, type] of declaredAnswers) {
      if (type === null || types.has(i)) continue;
      types.set(i, type);
      byDeclaration.add(i);
      applied++;
    }
    return applied;
  };
  for (let round = 0; round < ROUNDS; round++) {
    const untyped = index.fixtures.filter((f) => !types.has(f.index));
    const values = new Set(untyped.filter(askable).map((f) => f.index));
    const declared = new Set(untyped.filter((f) => declarable(f) && !declaredAnswers.has(f.index)).map((f) => f.index));
    let typed = 0;
    if (values.size + declared.size > 0) {
      const asked = plan(index, files, types, { values, declared, independent: NEVER_INDEPENDENT });
      tool.show(rendered(asked.overlays));
      for (const [i, at] of asked.values) {
        const type = typeOfValues(tool, at);
        if (type === null) continue;
        types.set(i, type);
        typed++;
      }
      for (const [i, at] of asked.declared) declaredAnswers.set(i, instanceClassAt(tool, at));
    }
    if (typed === 0 && applyDeclared() === 0) break;
  }
  applyDeclared();
  return { types, byDeclaration };
}

/**
 * Which overrides leave a fixture's type as it is. Only the (fixture, parameter, override) a
 * consumer's scope actually gives are asked: the fixture's value is typed once more with that
 * parameter left unannotated, once with it annotated `object`, and once with the override's class
 * when it has one, and when pyright gives the fixture's own type each time, the override cannot
 * change it. `object` is asked too because pyright drops an unannotated parameter's Unknown from a
 * union: `settings or App()` is App with `settings` unannotated, but not with any value in it. A fixture typed by its
 * return annotation keeps it whatever its parameters hold; an untyped one is never independent, nor
 * one with more than one value-bearing `return` or `yield`: its values are typed alike only with
 * the parameters it was typed with, and the override may lead to another path.
 */
function independence(index: FixtureIndex, files: ReadonlyMap<string, string>, tool: FixtureTool, types: ReadonlyMap<number, FixtureType>, byDeclaration: ReadonlySet<number>): Independence {
  const pending = new Map<number, (Variant & { key: string })[]>();
  const keys = new Set<string>();
  const record: Independence = (fixture, param, override) => {
    if (!types.has(fixture.index) || fixture.values.length > 1) return false;
    if (byDeclaration.has(fixture.index)) return true;
    const key = independenceKey(fixture, param, override);
    if (!keys.has(key)) {
      keys.add(key);
      const tests = pending.get(fixture.index) ?? [];
      tests.push({ key, param, type: null }, { key, param, type: ANY_VALUE });
      if (override !== null) tests.push({ key, param, type: override });
      pending.set(fixture.index, tests);
    }
    // Taken as independent while recording, so the walk goes on to every override it reaches.
    return true;
  };
  for (const consumer of index.consumers) {
    for (const param of consumer.params) {
      const fixture = index.resolve(consumer, param.d.name.d.value as string);
      if (fixture !== null && types.has(fixture.index)) index.overridden(consumer, fixture, types, record);
    }
  }
  // A fixture's def takes one variant per copy, so the k-th test of each fixture is asked together.
  const failed = new Set<string>();
  for (let k = 0; ; k++) {
    const variants = new Map<number, Variant & { key: string }>();
    for (const [i, tests] of pending) if (tests[k] !== undefined) variants.set(i, tests[k]!);
    if (variants.size === 0) break;
    const asked = plan(index, files, types, { values: new Set(variants.keys()), variants, independent: NEVER_INDEPENDENT });
    tool.show(rendered(asked.overlays));
    for (const [i, variant] of variants) {
      const at = asked.values.get(i);
      if (at === undefined || !sameType(typeOfValues(tool, at), types.get(i))) failed.add(variant.key);
    }
  }
  return (fixture, param, override) => {
    if (!types.has(fixture.index) || fixture.values.length > 1) return false;
    if (byDeclaration.has(fixture.index)) return true;
    const key = independenceKey(fixture, param, override);
    return keys.has(key) && !failed.has(key);
  };
}

/**
 * The def a consumer's fixture parameter is filled from, for the called-fixture rule (README.md, "A
 * called fixture parameter"): by the parameter's name's offset in the copy of its file pyright
 * reads, `${file}\0${offset}`, the fixture def's file and its name's offset in that file's copy.
 */
export type CalledFixtures = ReadonlyMap<string, { file: string; offset: number }>;

/** The key of a parameter's name in CalledFixtures. */
export const calledFixtureKey = (file: string, offset: number): string => `${file}\0${offset}`;

/**
 * The values a fixture gives when its parameter is called, for the called-fixture rule: a plain
 * `def`, not `async def`; for a generator every `yield` value, at least one, with no `yield from`;
 * otherwise every `return` value, at least one, with no bare `return`. Null when it is none of these.
 */
export function calledFixtureValues(fn: ParseNode): ParseNode[] | null {
  if (fn.d.isAsync === true) return null;
  const { values, generator } = fixtureValues(fn);
  if (values.length === 0 || values.some((v) => v.yieldFrom)) return null;
  if (!generator && hasBareReturn(fn)) return null;
  return values.map((v) => v.node);
}

/** Whether a def's own body, not a def, class or lambda nested in it, holds a `return` with no value. */
function hasBareReturn(fn: ParseNode): boolean {
  const visit = (node: ParseNode): boolean =>
    childrenOf(node).some((child) => {
      if (child.nodeType === FIXTURE_NODE.Function || child.nodeType === FIXTURE_NODE.Class || child.nodeType === FIXTURE_NODE.Lambda) return false;
      return (child.nodeType === FIXTURE_NODE.Return && child.d.expr === undefined) || visit(child);
    });
  return visit(fn.d.suite as ParseNode);
}

/**
 * Each consumer's parameter the called-fixture rule may answer a call of, with the fixture pytest's
 * lookup fills it from, in the copies' offsets: none for a name a `pytest_generate_tests` hook may
 * parametrize, and none for a def two modules register whose lookups give different fixtures.
 */
function calledFixtures(index: FixtureIndex, overlays: ReadonlyMap<string, Overlay>): CalledFixtures {
  const inCopy = (file: string, offset: number): number => overlays.get(file)?.toOverlay(offset) ?? offset;
  const found = new Map<string, { file: string; offset: number; fn: ParseNode } | null>();
  for (const consumer of index.consumers) {
    for (const param of consumer.params) {
      const name = param.d.name as ParseNode;
      const fixture = index.generates(consumer, name.d.value as string) ? null : index.resolve(consumer, name.d.value as string);
      const key = calledFixtureKey(consumer.source, inCopy(consumer.source, name.start));
      const known = found.get(key);
      if (known === null || (known !== undefined && known.fn !== fixture?.fn)) found.set(key, null);
      else if (known === undefined) found.set(key, fixture === null ? null : { file: fixture.file, offset: inCopy(fixture.file, (fixture.fn.d.name as ParseNode).start), fn: fixture.fn });
    }
  }
  const out = new Map<string, { file: string; offset: number }>();
  for (const [key, fact] of found) if (fact !== null) out.set(key, { file: fact.file, offset: fact.offset });
  return out;
}

/**
 * Each test function pytest collects, by its name's offset in the copy of its file pyright reads,
 * `${file}\0${offset}` (calledFixtureKey), with each `parametrize` mark that applies to it, by its
 * file and the offset of the mark's call in that file's copy, for the parametrize rule
 * (parametrize.ts). A test with no such mark is not listed.
 */
export type ParametrizedTests = ReadonlyMap<string, readonly { file: string; offset: number }[]>;

/** The parametrized tests of an index, in the copies' offsets. */
function parametrizedTests(index: FixtureIndex, overlays: ReadonlyMap<string, Overlay>): ParametrizedTests {
  const inCopy = (file: string, offset: number): number => overlays.get(file)?.toOverlay(offset) ?? offset;
  const out = new Map<string, { file: string; offset: number }[]>();
  for (const { file, fn, marks } of index.tests) {
    if (marks.length === 0) continue;
    out.set(calledFixtureKey(file, inCopy(file, (fn.d.name as ParseNode).start)), marks.map((m) => ({ file: m.file, offset: inCopy(m.file, m.node.start) })));
  }
  return out;
}

/**
 * The copies of the repo's test files that give pyright each fixture parameter's type, by file;
 * pyright is left reading them. `configs` are the repo's settings files, pytest's config among
 * them. A file with no fixture parameter pyright could type has none and is read as the commit holds it.
 */
export function fixtureOverlays(files: ReadonlyMap<string, string>, tool: FixtureTool, configs: ReadonlyMap<string, string> = new Map()): ReadonlyMap<string, Overlay> {
  return fixtureFacts(files, tool, configs).overlays;
}

/**
 * The copies fixtureOverlays gives, each consumer's parameter with the fixture it is filled from
 * (CalledFixtures), and each test's `parametrize` marks (ParametrizedTests), in those copies'
 * offsets; pyright is left reading the copies.
 */
export function fixtureFacts(
  files: ReadonlyMap<string, string>,
  tool: FixtureTool,
  configs: ReadonlyMap<string, string> = new Map(),
): { overlays: ReadonlyMap<string, Overlay>; called: CalledFixtures; parametrized: ParametrizedTests } {
  const index = new FixtureIndex(files, tool, pytestDiscovery(configs));
  if (index.fixtures.length === 0) return { overlays: new Map(), called: new Map(), parametrized: parametrizedTests(index, new Map()) };
  const { types, byDeclaration } = typeFixtures(index, files, tool);
  const independent = independence(index, files, tool, types, byDeclaration);
  // The copies with every typed parameter; an import pyright does not resolve to its class types nothing.
  const dropped = new Set<string>();
  for (;;) {
    const { overlays, imports } = plan(index, files, types, { dropped, independent });
    tool.show(rendered(overlays));
    const failed = imports.filter((imported) => {
      const named = tool.classAt(imported.file, overlays.get(imported.file)!.tailStart(imported.line) + imported.nameAt, "definition");
      return named === null || named.file !== imported.type.file || named.qualified.join(".") !== imported.type.qualified.join(".");
    });
    if (failed.length === 0) return { overlays, called: calledFixtures(index, overlays), parametrized: parametrizedTests(index, overlays) };
    for (const imported of failed) dropped.add(imported.key);
  }
}
