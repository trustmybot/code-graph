// Python, read through tree-sitter: classes, their fields, functions and methods, imports and calls.
import pythonWasm from 'tree-sitter-python/tree-sitter-python.wasm' with { type: 'file' };
import type { Node } from 'web-tree-sitter';
import { type CallAt, type CallMark, type Collector, type LanguageModule, NODE_LABELS, type NodeLabel } from '../contract.ts';
import { clip, DOC_MAX, docOf, md5, memberHint, named, normalizedHash, oneLine, signatureOf, spliced, syntaxTree } from '../kit.ts';
import { SQL_HOLE, sqlInCode } from '../sql/index.ts';
import { BUILTINS } from './builtins.ts';
import { CALLEE_TEXT_MAX, pyright, STUB_EXTENSION } from './tool.ts';

// The character a Python escape sequence stands for (The Python Language Reference, "Escape
// sequences"); an unknown one stays as written.
const ESCAPED: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07', '0': '\0', '\\': '\\', "'": "'", '"': '"', '\n': '' };
function unescaped(text: string): string {
  return text.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[\s\S])/g, (all, body: string) =>
    body.length > 1 ? String.fromCodePoint(parseInt(body.slice(1), 16)) : (ESCAPED[body] ?? all),
  );
}

const isPlus = (node: Node | null): boolean => node?.type === 'binary_operator' && node.childForFieldName('operator')?.text === '+';
const joinsStrings = (node: Node | null): boolean => isPlus(node) || node?.type === 'concatenated_string';

// A string's value as SQL reads it (CODE_GRAPH.md, "Data sources"): escapes as what they stand
// for, and each value the code puts in as SQL_HOLE: an f-string's replacement field, a field of a
// string `.format` is called on, and a conversion `%s` or `%(name)s`, which both `%` and the DB-API's
// parameters fill. Joined across implicit concatenation and `+`, with any operand that is no string
// literal as SQL_HOLE. Null when no part is a string literal.
function stringValue(node: Node): string | null {
  if (node.type === 'string') {
    const start = named(node).find((c) => c.type === 'string_start');
    const end = named(node).find((c) => c.type === 'string_end');
    if (!start || !end) return null;
    const prefix = start.text.replace(/['"]+$/, '').toLowerCase();
    let text = spliced(node, start.endIndex - node.startIndex, end.startIndex - node.startIndex, (c) => (c.type === 'interpolation' ? SQL_HOLE : null));
    const call = node.parent?.type === 'attribute' && node.parent.childForFieldName('attribute')?.text === 'format';
    if (call) text = text.replace(/\{[^{}]*\}/g, SQL_HOLE);
    if (prefix.includes('f') || call) text = text.replace(/\{\{/g, '{').replace(/\}\}/g, '}');
    if (!prefix.includes('r')) text = unescaped(text);
    return text.replace(/%(\([^)]*\))?[-#0 +]*\d*(\.\d+)?[sdifrxXeEgGc]/g, SQL_HOLE).replace(/%%/g, '%');
  }
  if (node.type === 'concatenated_string') {
    const parts = named(node).map(stringValue);
    return parts.every((p) => p === null) ? null : parts.map((p) => p ?? SQL_HOLE).join('');
  }
  if (!isPlus(node)) return null;
  const left = node.childForFieldName('left');
  const right = node.childForFieldName('right');
  const l = left ? stringValue(left) : null;
  const r = right ? stringValue(right) : null;
  return l === null && r === null ? null : `${l ?? SQL_HOLE}${r ?? SQL_HOLE}`;
}

// The last line of `node`'s code, the line Python's `ast` gives as `end_lineno`: tree-sitter puts
// the comments after a block's last statement inside the block, but they are no part of it.
function lastCodeLine(node: Node): number {
  let at = node;
  for (;;) {
    const kids = at.children;
    let i = kids.length - 1;
    while (i >= 0 && kids[i]!.type === 'comment') i--;
    if (i < 0) return at.endPosition.row + 1;
    at = kids[i]!;
  }
}

// The string a body opens with, Python's docstring; '' when it opens with
// anything else.
function pyDocstring(body: Node | null): string {
  const first = body ? named(body).find((c) => c.type !== 'comment') : undefined;
  const str = first?.type === 'expression_statement' ? first.namedChildren[0] : null;
  if (str?.type !== 'string') return '';
  const text = named(str)
    .filter((c) => c.type === 'string_content')
    .map((c) => c.text)
    .join('');
  return clip(oneLine(text), DOC_MAX);
}

const PY_RECEIVERS_OF_CLASS = new Set(['self', 'cls']);
/** The methods a call of a class runs to make and set up its instance. */
const PY_CONSTRUCTORS: ReadonlySet<string> = new Set(['__init__', '__new__']);

/** Whether an expression is a name or a dotted chain of names, `d` or `a.b.d`, and nothing else. */
const isDottedName = (node: Node): boolean => node.type === 'identifier' || (node.type === 'attribute' && node.childForFieldName('object') !== null && isDottedName(node.childForFieldName('object')!));

/** What code is written directly in: the module, a class body, or a function's or a lambda's body. */
type PyPlace = 'module' | 'class' | 'function';

// Python's own scopes, each with names of its own: a function, a lambda and a comprehension.
// A class body is none for the functions inside it.
const PY_SCOPES = new Set(['function_definition', 'lambda', 'list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);

/** Whether a node sits inside a function or a class, where an import binds no name of the module. */
const insideDefinition = (node: Node): boolean => {
  for (let a = node.parent; a; a = a.parent) if (PY_SCOPES.has(a.type) || a.type === 'class_definition') return true;
  return false;
};

// Imports become module-level 'imports' edges whose hint is the dotted module
// ('.a', '..', 'pkg.mod') and whose dst_name is the imported name, or the
// module itself for `import pkg.mod`. One made inside a function or class is
// marked so, since it holds only there (trustmybot/tmb#246). Returns each
// module-level `as` alias's original name, the module of each `from m import A as B`
// alias (trustmybot/tmb#287), and every name those imports bind.
function pyImports(root: Node, out: Collector, moduleSymbol: number): { aliases: Map<string, string>; sources: Map<string, string>; bound: Set<string> } {
  const aliases = new Map<string, string>();
  const sources = new Map<string, string>();
  const bound = new Set<string>();
  for (const stmt of root.descendantsOfType(['import_statement', 'import_from_statement'])) {
    if (!stmt) continue;
    const line = stmt.startPosition.row + 1;
    const from = stmt.type === 'import_from_statement' ? stmt.childForFieldName('module_name')?.text : undefined;
    if (stmt.type === 'import_from_statement' && !from) continue;
    const local = insideDefinition(stmt);
    for (const n of stmt.childrenForFieldName('name')) {
      if (!n) continue;
      const original = (n.type === 'aliased_import' ? n.childForFieldName('name') : n)?.text;
      if (!original) continue;
      const alias = n.type === 'aliased_import' ? n.childForFieldName('alias')?.text : undefined;
      if (!local) {
        if (alias) aliases.set(alias, original);
        if (alias && from) sources.set(alias, from);
        bound.add(alias ?? original);
      }
      out.edge(moduleSymbol, 'imports', original, line, from ?? original, local ? 'import' : undefined, alias);
    }
    if (from && named(stmt).some((c) => c.type === 'wildcard_import')) out.edge(moduleSymbol, 'imports', '*', line, from, local ? 'import' : undefined);
  }
  return { aliases, sources, bound };
}

/**
 * How a scope binds a name: an import of `name` from `module`, a module itself (`import a.b as m`
 * binds `m` to `a.b`; `import a.b` binds `a` to `a`), a function or a class defined there, an
 * `@overload` stub, a `global` declaration, which leaves the name to the module, or any other value.
 * A function's, a class's and a stub's line is where its first decorator is.
 */
type PyBinding =
  | { kind: 'import'; name: string; module: string }
  | { kind: 'module'; module: string }
  | { kind: 'function'; line: number }
  | { kind: 'class'; line: number }
  | { kind: 'stub'; line: number }
  | { kind: 'global' }
  | { kind: 'value' };

// The decorator that marks a definition as an overload stub (The Python Standard Library,
// `typing.overload`): `overload` of `typing`, or of `typing_extensions`, which re-exports it.
const OVERLOAD = 'overload';
const OVERLOAD_MODULES = new Set(['typing', 'typing_extensions']);

// The names a target binds: a plain name, or each name of a tuple or list of targets; an
// attribute or a subscript binds none.
function targetNames(node: Node | null, into: string[]): void {
  if (!node || node.type === 'attribute' || node.type === 'subscript') return;
  if (node.type === 'identifier') into.push(node.text);
  else for (const c of named(node)) targetNames(c, into);
}

// The targets a `with` statement binds: each `… as target` of its clause.
function withTargets(stmt: Node): Node[] {
  const clause = named(stmt).find((c) => c.type === 'with_clause');
  const items = clause ? named(clause).filter((c) => c.type === 'with_item') : [];
  return items.map((i) => i.childForFieldName('value')).flatMap((v) => (v?.type === 'as_pattern' ? [v.childForFieldName('alias')] : [])).filter((n): n is Node => n !== null);
}

// A parameter's name: plain, defaulted, typed, or `*args` and `**kwargs`.
function paramName(p: Node): string | null {
  if (p.type === 'identifier') return p.text;
  if (p.type === 'default_parameter' || p.type === 'typed_default_parameter') return p.childForFieldName('name')?.text ?? null;
  if (p.type === 'typed_parameter' || p.type === 'list_splat_pattern' || p.type === 'dictionary_splat_pattern') {
    const inner = named(p)[0];
    return inner ? paramName(inner) : null;
  }
  return null;
}

// Every name a scope binds, and how (trustmybot/tmb#246): its parameters, and in its body each
// assignment, loop, `with … as`, `except … as`, `:=`, import, and function or class defined
// there. Scopes inside it are not entered. A name declared `nonlocal` is not its own; one declared
// `global` is the module's, whatever the scope binds it to. A name bound more than once is a value,
// unless each time by the same import: no one place proves it. `isStub` says which definitions are
// `@overload` stubs; with none given, none is.
function pyScopeBindings(scope: Node, isStub: (definition: Node) => boolean = () => false): Map<string, PyBinding> {
  const found = new Map<string, PyBinding[]>();
  const add = (name: string, b: PyBinding): void => {
    const list = found.get(name);
    if (list) list.push(b);
    else found.set(name, [b]);
  };
  const notOwn = new Set<string>();
  const globals = new Set<string>();
  const params = scope.childForFieldName('parameters');
  for (const p of params ? named(params) : []) {
    const n = paramName(p);
    if (n) add(n, { kind: 'value' });
  }
  const walk = (node: Node): void => {
    for (const c of named(node)) {
      switch (c.type) {
        case 'function_definition':
        case 'class_definition': {
          const n = c.childForFieldName('name')?.text;
          const line = (c.parent?.type === 'decorated_definition' ? c.parent : c).startPosition.row + 1;
          if (n) add(n, c.type !== 'function_definition' ? { kind: 'class', line } : { kind: isStub(c) ? 'stub' : 'function', line });
          continue;
        }
        case 'lambda':
        case 'list_comprehension':
        case 'set_comprehension':
        case 'dictionary_comprehension':
        case 'generator_expression':
          continue;
        case 'assignment':
        case 'augmented_assignment':
        case 'for_statement': {
          const names: string[] = [];
          targetNames(c.childForFieldName('left'), names);
          for (const n of names) add(n, { kind: 'value' });
          break;
        }
        case 'as_pattern_target':
        case 'named_expression': {
          const names: string[] = [];
          targetNames(c.type === 'named_expression' ? c.childForFieldName('name') : c, names);
          for (const n of names) add(n, { kind: 'value' });
          break;
        }
        case 'global_statement':
        case 'nonlocal_statement':
          for (const n of named(c)) if (n.type === 'identifier') (c.type === 'global_statement' ? globals : notOwn).add(n.text);
          continue;
        case 'import_statement':
          for (const n of c.childrenForFieldName('name')) {
            if (!n) continue;
            const alias = n.type === 'aliased_import' ? n.childForFieldName('alias')?.text : undefined;
            const dotted = (n.type === 'aliased_import' ? n.childForFieldName('name') : n)?.text;
            const name = alias ?? dotted?.split('.')[0];
            if (name && dotted) add(name, { kind: 'module', module: alias ? dotted : name });
          }
          continue;
        case 'import_from_statement': {
          const module = c.childForFieldName('module_name')?.text;
          for (const n of c.childrenForFieldName('name')) {
            if (!n) continue;
            const original = (n.type === 'aliased_import' ? n.childForFieldName('name') : n)?.text;
            const alias = n.type === 'aliased_import' ? n.childForFieldName('alias')?.text : undefined;
            if (original && module) add(alias ?? original, { kind: 'import', name: original, module });
          }
          continue;
        }
      }
      walk(c);
    }
  };
  if (scope.type === 'function_definition' || scope.type === 'class_definition') {
    // A class body binds names too (trustmybot/tmb#287), for the statements directly in it.
    const body = scope.childForFieldName('body');
    if (body) walk(body);
  } else if (scope.type === 'module') {
    walk(scope);
  } else if (scope.type === 'lambda') {
    // A lambda binds only its parameters.
  } else {
    for (const clause of named(scope).filter((c) => c.type === 'for_in_clause')) {
      const names: string[] = [];
      targetNames(clause.childForFieldName('left'), names);
      for (const n of names) add(n, { kind: 'value' });
    }
  }
  const bindings = new Map<string, PyBinding>();
  for (const name of globals) bindings.set(name, { kind: 'global' });
  for (const [name, all] of found) {
    if (notOwn.has(name) || globals.has(name)) continue;
    // An `@overload` stub binds its name to a stand-in that the definition after it replaces: the
    // stubs are one function with it. Stubs with no other binding are one function together, the
    // first stub's.
    const stub = all[0]!.kind === 'stub' && all.every((b) => b.kind === 'stub');
    const list: PyBinding[] = stub ? [{ kind: 'function', line: (all[0] as { line: number }).line }] : all.filter((b) => b.kind !== 'stub');
    const first = list[0]!;
    const sameImport = (b: PyBinding): boolean =>
      (b.kind === 'import' && first.kind === 'import' && b.name === first.name && b.module === first.module) || (b.kind === 'module' && first.kind === 'module' && b.module === first.module);
    const same = list.length === 1 || list.every(sameImport);
    bindings.set(name, same ? first : { kind: 'value' });
  }
  return bindings;
}

// A plain string literal's text: no f-string, no bytes, no implicit concatenation.
function plainString(node: Node): string | null {
  if (node.type !== 'string') return null;
  const parts = named(node);
  if (parts.some((c) => !['string_start', 'string_content', 'string_end'].includes(c.type))) return null;
  if (/[fb]/i.test(parts.find((c) => c.type === 'string_start')?.text ?? '')) return null;
  return parts
    .filter((c) => c.type === 'string_content')
    .map((c) => c.text)
    .join('');
}

// The names a module gives other modules without declaring them (trustmybot/tmb#233): each
// name a top-level `from m import f [as g]` binds, each top-level `from m import *`, and its
// `__all__`. An import under `if` or `try` binds a name only on some runs, so it is not one.
// `__all__` is followed only when it is assigned once, at the top level, a list or tuple of
// plain strings, and named nowhere else; else code builds it, and its names are null.
function pyExports(root: Node, out: Collector): void {
  for (const stmt of named(root)) {
    if (stmt.type !== 'import_from_statement') continue;
    const from = stmt.childForFieldName('module_name')?.text;
    if (!from) continue;
    for (const n of stmt.childrenForFieldName('name')) {
      if (!n) continue;
      const original = (n.type === 'aliased_import' ? n.childForFieldName('name') : n)?.text;
      if (!original || original.includes('.')) continue;
      const name = n.type === 'aliased_import' ? (n.childForFieldName('alias')?.text ?? original) : original;
      out.export({ kind: 'name', name, original, source: from });
    }
    if (named(stmt).some((c) => c.type === 'wildcard_import')) out.export({ kind: 'star', source: from });
  }
  const mentions = root.descendantsOfType('identifier').filter((n): n is Node => n?.text === '__all__');
  if (mentions.length === 0) return;
  let names: string[] | null = null;
  const assignment = mentions.length === 1 ? mentions[0]!.parent : null;
  const right = assignment?.type === 'assignment' && assignment.parent?.parent?.type === 'module' ? assignment.childForFieldName('right') : null;
  if (right && assignment!.childForFieldName('left')?.id === mentions[0]!.id && (right.type === 'list' || right.type === 'tuple')) {
    const items = named(right).filter((c) => c.type !== 'comment').map(plainString);
    if (items.every((i): i is string => i !== null)) names = items;
  }
  out.export({ kind: 'all', names });
}

// A class's bases by the names the module gives them, which the resolver looks up as the module
// binds them (trustmybot/tmb#287); '' for one that is no plain name, such as `mod.Base` or
// `Generic[T]`, or a name `isLocal` says a function around the class binds. A keyword such as
// `metaclass=` is no base, nor is `object`.
function pyBases(superclasses: Node | null, isLocal: (base: Node) => boolean): string[] {
  const bases: string[] = [];
  for (const c of superclasses ? named(superclasses) : []) {
    if (c.type === 'keyword_argument' || c.type === 'comment') continue;
    if (c.type === 'identifier') {
      if (c.text !== 'object') bases.push(isLocal(c) ? '' : c.text);
    } else bases.push('');
  }
  return bases;
}

// A call through an import of `module` (trustmybot/tmb#252). A relative import names the repo's
// own code. An absolute one is found as `a/b.py` or the package folder `a/b/` in any folder on
// Python's search path, so the resolver calls it external only when the repo has neither.
function importMark(module: string): CallMark {
  if (module.startsWith('.')) return {};
  const base = module.split('.').join('/');
  return { external: { kind: 'import', module, searched: [`${base}.py`, `${base}/`] } };
}

// The names a module's or a class's own body binds (trustmybot/tmb#252), which Python looks in
// before its builtins: each assignment, loop, `with … as`, `except … as`, `:=`, import, and
// function or class defined there, under `if`, `try`, `for`, `while` and `with` too. Functions,
// lambdas, classes and comprehensions inside it are not entered; their own names are bound.
// `imports` holds each name bound only once, and by an import: its module as the file writes
// it, the first part of `import a.b`. `star` is set by `from m import *`, which may bind any name.
type BodyNames = { bound: Set<string>; imports: Map<string, string>; star: boolean };

function bodyNames(body: Node): BodyNames {
  const bound = new Set<string>();
  const once = new Map<string, string | null>();
  const bind = (name: string, module: string | null): void => {
    bound.add(name);
    once.set(name, once.has(name) ? null : module);
  };
  let star = false;
  const walk = (node: Node): void => {
    for (const c of named(node)) {
      switch (c.type) {
        case 'function_definition':
        case 'class_definition': {
          const n = c.childForFieldName('name')?.text;
          if (n) bind(n, null);
          continue;
        }
        case 'lambda':
        case 'list_comprehension':
        case 'set_comprehension':
        case 'dictionary_comprehension':
        case 'generator_expression':
          continue;
        case 'assignment':
        case 'augmented_assignment':
        case 'for_statement':
        case 'as_pattern_target':
        case 'named_expression': {
          const names: string[] = [];
          targetNames(c.type === 'named_expression' ? c.childForFieldName('name') : c.type === 'as_pattern_target' ? c : c.childForFieldName('left'), names);
          for (const n of names) bind(n, null);
          break;
        }
        case 'import_statement':
          for (const n of c.childrenForFieldName('name')) {
            if (!n) continue;
            const module = (n.type === 'aliased_import' ? n.childForFieldName('name') : n)?.text;
            const alias = n.type === 'aliased_import' ? n.childForFieldName('alias')?.text : undefined;
            const first = module?.split('.')[0];
            if (alias && module) bind(alias, module);
            else if (first) bind(first, first);
          }
          continue;
        case 'import_from_statement': {
          const module = c.childForFieldName('module_name')?.text ?? null;
          if (named(c).some((n) => n.type === 'wildcard_import')) star = true;
          for (const n of c.childrenForFieldName('name')) {
            if (!n) continue;
            const name = n.type === 'aliased_import' ? n.childForFieldName('alias')?.text : n.text;
            if (name) bind(name, module);
          }
          continue;
        }
      }
      walk(c);
    }
  };
  walk(body);
  const imports = new Map<string, string>();
  for (const [name, module] of once) if (module !== null) imports.set(name, module);
  return { bound, imports, star };
}

// The names `global` statements anywhere in a module make the module's own.
function globalNames(root: Node): Set<string> {
  const names = new Set<string>();
  for (const g of root.descendantsOfType('global_statement')) for (const n of g ? named(g) : []) if (n.type === 'identifier') names.add(n.text);
  return names;
}

// The attributes a target assigns: one, or each of a tuple or list of targets.
function attributeTargets(node: Node | null, into: Node[] = []): Node[] {
  if (!node) return into;
  if (node.type === 'attribute') into.push(node);
  else if (['pattern_list', 'tuple_pattern', 'list_pattern', 'tuple', 'list', 'parenthesized_expression'].includes(node.type)) for (const c of named(node)) attributeTargets(c, into);
  return into;
}

const nearestClass = (node: Node): Node | null => {
  let a = node.parent;
  while (a && a.type !== 'class_definition') a = a.parent;
  return a;
};

const nearestFunction = (node: Node): Node | null => {
  let a = node.parent;
  while (a && a.type !== 'function_definition' && a.type !== 'lambda') a = a.parent;
  return a;
};

/** A lambda's name: the call it is passed to, by keyword or not, else its line. */
function lambdaLabel(lambda: Node): string {
  const arg = lambda.parent?.type === 'keyword_argument' ? lambda.parent : lambda;
  const args = arg.parent;
  const fn = args?.type === 'argument_list' && args.parent?.type === 'call' ? args.parent.childForFieldName('function') : null;
  const name = fn?.type === 'identifier' ? fn.text : fn?.type === 'attribute' ? fn.childForFieldName('attribute')?.text : undefined;
  return name ? `callback of \`${name}\`` : `function at line ${lambda.startPosition.row + 1}`;
}

// The names a class binds to anything but a method (trustmybot/tmb#287), each of which hides a
// parent's method of that name: a name its body binds other than by a `def` alone, an annotation
// with no value included (PEP 526), and a name its own methods assign on `self` or `cls` that its
// body does not bind.
function pyFields(cls: Node, bindings: ReadonlyMap<string, PyBinding>): string[] {
  const fields = new Set<string>();
  const own = new Map([...bindings].filter(([, b]) => b.kind !== 'global'));
  for (const [n, b] of own) if (b.kind !== 'function') fields.add(n);
  const body = cls.childForFieldName('body');
  for (const a of body ? body.descendantsOfType(['assignment', 'augmented_assignment']) : []) {
    if (!a || nearestClass(a)?.id !== cls.id) continue;
    for (const t of attributeTargets(a.childForFieldName('left'))) {
      const object = t.childForFieldName('object');
      const attr = t.childForFieldName('attribute')?.text;
      if (object?.type === 'identifier' && PY_RECEIVERS_OF_CLASS.has(object.text) && attr && !own.has(attr)) fields.add(attr);
    }
  }
  return [...fields].sort();
}

// The nodes an assignment statement writes to, and the value it writes: each target of a chain
// `a = b = 1`, annotated or augmented, and the value at its end.
function assignmentTargets(a: Node): { targets: Node[]; value: Node | null } {
  const targets: Node[] = [];
  let at: Node | null = a;
  while (at?.type === 'assignment' || at?.type === 'augmented_assignment') {
    const left = at.childForFieldName('left');
    if (left) targets.push(left);
    at = at.childForFieldName('right');
  }
  return { targets, value: at };
}

const unparenthesized = (node: Node | null): Node | null => {
  let n = node;
  while (n?.type === 'parenthesized_expression' && n.namedChildCount === 1) n = n.namedChildren[0] ?? null;
  return n;
};

// The attributes a target writes: one, or each of a tuple or list of targets, starred ones included.
function writtenAttributes(node: Node | null, into: Node[] = []): Node[] {
  const n = unparenthesized(node);
  if (!n) return into;
  if (n.type === 'attribute') into.push(n);
  else if (['pattern_list', 'tuple_pattern', 'list_pattern', 'tuple', 'list', 'list_splat_pattern', 'list_splat'].includes(n.type)) for (const c of named(n)) writtenAttributes(c, into);
  return into;
}

// The name of a function's first parameter when it is positional, the one a method is called on.
function firstParameter(fn: Node): string | null {
  const params = fn.childForFieldName('parameters');
  const first = params ? named(params).find((p) => p.type !== 'comment') : undefined;
  if (!first || !['identifier', 'typed_parameter', 'default_parameter', 'typed_default_parameter'].includes(first.type)) return null;
  if (first.type === 'typed_parameter' && named(first)[0]?.type !== 'identifier') return null;
  return paramName(first);
}

const isStaticMethod = (fn: Node): boolean =>
  fn.parent?.type === 'decorated_definition' && named(fn.parent).some((d) => d.type === 'decorator' && named(d).find((c) => c.type !== 'comment')?.text === 'staticmethod');

// Each assignment statement under `node`, outermost of a chain, outside the scopes inside it; and
// each function defined there, which a class body holds as a method.
function assignmentsIn(node: Node, assignments: Node[], functions: Node[] = []): void {
  for (const c of named(node)) {
    if (c.type === 'function_definition') functions.push(c);
    else if (c.type === 'assignment' || c.type === 'augmented_assignment') assignments.push(c);
    else if (c.type !== 'class_definition' && !PY_SCOPES.has(c.type)) assignmentsIn(c, assignments, functions);
  }
}

/**
 * The fields of a class (CODE_GRAPH.md, "Node labels: cases", Python Field and Edge case 2),
 * each by its name with the statement its node spans. A field is a name assigned in the class body
 * (plain, annotated, an annotation alone, a tuple element or augmented), or an attribute assigned
 * on the first parameter of a method in the class body (`self.x`, `cls.x`), at any depth inside the
 * method but not in a function or class nested in it, and not in a `@staticmethod`. A name the class
 * defines as a method or accessor is none, nor is one its body binds to a lambda, a callable. Its
 * statement is its first assignment in the class body, else its first on the first parameter.
 */
function pyFieldNodes(cls: Node): { name: string; statement: Node }[] {
  const body = cls.childForFieldName('body');
  if (!body) return [];
  const statementOf = (a: Node): Node => (a.parent?.type === 'expression_statement' ? a.parent : a);
  const assignments: Node[] = [];
  const methods: Node[] = [];
  assignmentsIn(body, assignments, methods);
  const inBody = new Map<string, Node>();
  const callables = new Set(methods.map((m) => m.childForFieldName('name')?.text).filter((n): n is string => n !== undefined));
  for (const a of assignments) {
    const { targets, value } = assignmentTargets(a);
    for (const t of targets) {
      const target = unparenthesized(t);
      if (target?.type === 'identifier' && unparenthesized(value)?.type === 'lambda') callables.add(target.text);
      const names: string[] = [];
      targetNames(target, names);
      for (const n of names) if (!inBody.has(n)) inBody.set(n, statementOf(a));
    }
  }
  const onFirst = new Map<string, Node>();
  for (const m of methods) {
    const first = isStaticMethod(m) ? null : firstParameter(m);
    const mBody = m.childForFieldName('body');
    if (!first || !mBody) continue;
    const written: Node[] = [];
    assignmentsIn(mBody, written);
    for (const a of written) {
      for (const t of assignmentTargets(a).targets) {
        for (const attr of writtenAttributes(t)) {
          const object = attr.childForFieldName('object');
          const name = attr.childForFieldName('attribute')?.text;
          if (object?.type === 'identifier' && object.text === first && name && !onFirst.has(name)) onFirst.set(name, statementOf(a));
        }
      }
    }
  }
  const fields = new Map(inBody);
  for (const [name, statement] of onFirst) if (!fields.has(name)) fields.set(name, statement);
  return [...fields].filter(([name]) => !callables.has(name)).map(([name, statement]) => ({ name, statement }));
}

// The parts of a target that hold several targets, through which a write reaches an attribute.
const TARGET_GROUPS = new Set(['pattern_list', 'tuple_pattern', 'list_pattern', 'tuple', 'list', 'list_splat_pattern', 'list_splat', 'parenthesized_expression', 'expression_list']);

/**
 * What an attribute does to the field it names (CODE_GRAPH.md, "Edges on proof"): a write when it is
 * an assignment's target, plain, annotated, chained or in a tuple of targets, an augmented
 * assignment's target, or what `del` deletes; null when it is the callee of a call or of a bare
 * decorator, which calls a method, not a field, or the target of an annotation with no value, which
 * neither reads nor writes; a read otherwise, `self.items` in `self.items.append(v)` and `self.d`
 * in `self.d[k] = v` among them.
 */
function fieldAccess(attribute: Node): 'reads_field' | 'writes_field' | null {
  const parent = attribute.parent;
  if (parent?.type === 'call' && parent.childForFieldName('function')?.id === attribute.id) return null;
  if (parent?.type === 'decorator') return null;
  let child = attribute;
  let at = parent;
  while (at && TARGET_GROUPS.has(at.type)) {
    child = at;
    at = at.parent;
  }
  if (at?.type === 'delete_statement') return 'writes_field';
  if ((at?.type === 'assignment' || at?.type === 'augmented_assignment') && at.childForFieldName('left')?.id === child.id) {
    return at.type === 'assignment' && at.childForFieldName('right') === null ? null : 'writes_field';
  }
  return 'reads_field';
}

// Whether a node `child` of `scope` leads to (through `grandchild`) is evaluated in the scope
// around it, not in `scope`: a parameter's default or annotation and a function's return
// annotation, a class's bases and keywords, and a comprehension's first iterable.
function evaluatedOutside(scope: Node, child: Node, grandchild: Node | null): boolean {
  if (scope.type === 'function_definition') return child.id === scope.childForFieldName('parameters')?.id || child.id === scope.childForFieldName('return_type')?.id;
  if (scope.type === 'lambda') return child.id === scope.childForFieldName('parameters')?.id;
  if (scope.type === 'class_definition') return child.id !== scope.childForFieldName('body')?.id;
  const first = named(scope).find((c) => c.type === 'for_in_clause');
  return first !== undefined && child.id === first.id && grandchild !== null && grandchild.id === first.childForFieldName('right')?.id;
}

/** How much of a module-level assignment's text its signature reads, and the longest a signature is kept. */
const DATA_SIGNATURE_TEXT = 140;
const SIGNATURE_MAX = 200;

// Module-level classes, functions and `NAME = …` constants, methods of those
// classes, and the calls each makes. A call of a class the file defines, or
// of an imported CapWords name (PEP 8 class naming), is 'instantiates'; a
// call on self/cls carries the enclosing class as its receiver hint.
function extractPython(root: Node, src: string, out: Collector, moduleSymbol: number): void {
  const moduleDocstring = pyDocstring(root);
  const moduleRow = out.symbols[moduleSymbol];
  if (moduleRow && moduleDocstring) moduleRow.doc = moduleDocstring;
  const { aliases, sources, bound } = pyImports(root, out, moduleSymbol);
  pyExports(root, out);
  const classes = new Set(
    root
      .descendantsOfType('class_definition')
      .map((c) => c?.childForFieldName('name')?.text)
      .filter((n): n is string => n !== undefined),
  );
  const target = (name: string): string => aliases.get(name) ?? name;
  const isClass = (name: string): boolean => classes.has(name) || (bound.has(name) && /^[A-Z]/.test(target(name)));
  // Each scope's bindings, cached: `bare` tells no `@overload` stub from another function, and is
  // what a decorator is looked up in, since whether a definition is a stub rests on its decorators.
  const cached = (stubs: (definition: Node) => boolean) => {
    const scopes = new Map<number, Map<string, PyBinding>>();
    return (scope: Node): Map<string, PyBinding> => {
      let bindings = scopes.get(scope.id);
      if (!bindings) {
        bindings = pyScopeBindings(scope, stubs);
        scopes.set(scope.id, bindings);
      }
      return bindings;
    };
  };
  const bare = cached(() => false);
  // Whether a definition is an `@overload` stub: one of its decorators is `typing.overload` or
  // `typing_extensions.overload`, looked up as Python looks up the decorator, where the definition
  // is written: a name an import of `overload` from either binds, or `overload` of a name bound to
  // either module.
  const isStub = (definition: Node): boolean => {
    const decorated = definition.parent?.type === 'decorated_definition' ? definition.parent : null;
    for (const decorator of decorated ? named(decorated).filter((c) => c.type === 'decorator') : []) {
      const e = named(decorator).find((c) => c.type !== 'comment');
      const lookup = (n: Node): PyBinding | undefined => scopedBinding(bare, n, n.text) ?? bare(root).get(n.text);
      if (e?.type === 'identifier') {
        const b = lookup(e);
        if (b?.kind === 'import' && b.name === OVERLOAD && OVERLOAD_MODULES.has(b.module)) return true;
      } else if (e?.type === 'attribute' && e.childForFieldName('attribute')?.text === OVERLOAD) {
        const object = e.childForFieldName('object');
        const b = object?.type === 'identifier' ? lookup(object) : undefined;
        if (b?.kind === 'module' && OVERLOAD_MODULES.has(b.module)) return true;
      }
    }
    return false;
  };
  const bindingsOf = cached(isStub);
  // The `@overload` stubs of a scope, the module's or a class body's, that no definition of their
  // name follows there: by stub, all such stubs of its name, in order. Together they are one
  // function with only a declaration (CODE_GRAPH.md, "Overload stubs are one function").
  const stubGroups = new Map<number, Map<number, Node[]>>();
  const unfollowed = (definition: Node, scope: Node): Node[] | undefined => {
    let groups = stubGroups.get(scope.id);
    if (!groups) {
      groups = new Map();
      const byName = new Map<string, Node[]>();
      const walk = (n: Node): void => {
        for (const c of named(n)) {
          const name = c.type === 'function_definition' ? c.childForFieldName('name')?.text : undefined;
          if (name) byName.set(name, [...(byName.get(name) ?? []), c]);
          else if (c.type !== 'function_definition' && c.type !== 'class_definition' && !PY_SCOPES.has(c.type)) walk(c);
        }
      };
      const body = scope.type === 'module' ? scope : scope.childForFieldName('body');
      if (body) walk(body);
      for (const list of byName.values()) {
        let runs = list.length - 1;
        while (runs >= 0 && isStub(list[runs]!)) runs--;
        const open = list.slice(runs + 1);
        for (const d of open) groups.set(d.id, open);
      }
      stubGroups.set(scope.id, groups);
    }
    return groups.get(definition.id);
  };
  const stubNodes = new Map<number, number>();
  // How the scopes around a node bind a name, the innermost first (trustmybot/tmb#246); undefined
  // when none does, or a scope declares it `global`, so the module's own names and imports answer
  // for it. A class body's names hold for the statements directly in it, and not inside the
  // functions, lambdas and comprehensions there, since a class body is no scope around them
  // (trustmybot/tmb#287).
  const localBinding = (node: Node, name: string): PyBinding | undefined => scopedBinding(bindingsOf, node, name);
  function scopedBinding(of: (scope: Node) => Map<string, PyBinding>, node: Node, name: string): PyBinding | undefined {
    return bindingWhere(of, node, name)?.binding;
  }
  // The same lookup, with the scope whose binding answers it.
  function bindingWhere(of: (scope: Node) => Map<string, PyBinding>, node: Node, name: string): { binding: PyBinding; scope: Node } | undefined {
    let crossed = false;
    let child = node;
    let grandchild: Node | null = null;
    for (let a = node.parent; a; grandchild = child, child = a, a = a.parent) {
      const classScope = a.type === 'class_definition';
      if (!classScope && !PY_SCOPES.has(a.type)) continue;
      if (evaluatedOutside(a, child, grandchild)) continue;
      if (classScope && crossed) continue;
      const b = of(a).get(name);
      if (b?.kind === 'global') return undefined;
      if (b) return { binding: b, scope: a };
      if (!classScope) crossed = true;
    }
    return undefined;
  }
  // Where a call's lookup ends past the functions around it (trustmybot/tmb#252): the class body
  // the call is written in directly, then the module, then Python's builtins. `member` is the
  // name called on the object, which the builtin must have as a callable attribute.
  const moduleNames = bodyNames(root);
  const globals = globalNames(root);
  const classNames = new Map<number, BodyNames>();
  const externalMark = (at: Node, name: string, member?: string): CallMark => {
    for (let a = at.parent; a && !PY_SCOPES.has(a.type); a = a.parent) {
      if (a.type !== 'class_definition') continue;
      const body = a.childForFieldName('body');
      let names = classNames.get(a.id);
      if (!names && body) classNames.set(a.id, (names = bodyNames(body)));
      if (names?.bound.has(name) || names?.star) return {};
    }
    const module = moduleNames.imports.get(name);
    if (module !== undefined && !globals.has(name)) return importMark(module);
    if (moduleNames.bound.has(name) || moduleNames.star || globals.has(name)) return {};
    const builtin = BUILTINS.get(name);
    return builtin !== undefined && (member === undefined || builtin.has(member)) ? { external: { kind: 'builtin', name } } : {};
  };
  // A module-level name: one a `from m import A as B` binds is looked up in m by A (trustmybot/tmb#287).
  // A call passes its place in `call`; a use that is no call, where its name is written in `at`.
  const moduleReference = (scope: number, kind: 'calls' | 'instantiates', name: string, line: number, call?: CallAt, at?: number): void => {
    const module = sources.get(name);
    if (module === undefined) out.edge(scope, kind, target(name), line, null, undefined, undefined, call, at);
    else out.edge(scope, kind, target(name), line, module, 'import', undefined, call, at);
  };
  const exportedName = (name: string): number => (name.startsWith('_') ? 0 : 1);
  // A definition's node; `last`, for stubs that are one node together, is where the node ends.
  // `reach` limits where its name is seen: 'nested' only in the function around it, 'member' nowhere by itself.
  const definition = (node: Node, kind: NodeLabel, qualifiedName: string, exported: number, parent: number, last: Node = node, reach?: 'nested' | 'member'): number => {
    const anchor = node.parent?.type === 'decorated_definition' ? node.parent : node;
    const anchorOf = (n: Node): Node => (n.parent?.type === 'decorated_definition' ? n.parent : n);
    // Each definition is its own symbol, so two of one name in a module stay two (trustmybot/tmb#287).
    return out.symbol(
      {
        kind,
        qualified_name: qualifiedName,
        signature: signatureOf(node, src),
        doc: pyDocstring(node.childForFieldName('body')) || docOf(anchor),
        start_line: anchor.startPosition.row + 1,
        end_line: lastCodeLine(last),
        body_hash: last === node ? normalizedHash(anchor) : md5(src.slice(anchor.startIndex, anchorOf(last).endIndex)),
        exported,
        parent,
        ...(reach ? { reach } : {}),
      },
      `def\u0000${anchor.startIndex}`,
    );
  };

  // A global variable node for a name `stmt` binds, spanning `stmt` from its start to the end of `last`.
  const globalVariable = (name: string, stmt: Node, last: Node = stmt): number => {
    const text = src.slice(stmt.startIndex, last.endIndex);
    return out.symbol({
      kind: NODE_LABELS.globalVariable,
      qualified_name: name,
      signature: clip(oneLine(text.slice(0, DATA_SIGNATURE_TEXT)), SIGNATURE_MAX),
      doc: docOf(stmt),
      start_line: stmt.startPosition.row + 1,
      end_line: last.endPosition.row + 1,
      body_hash: last === stmt ? normalizedHash(stmt) : md5(text),
      exported: exportedName(name),
    });
  };

  // A class's bases and their references, looked up where the class is written: a base a function
  // or a class body around it binds is no name of the module, so it stays '' among the bases.
  const classBases = (node: Node, cls: number): void => {
    const superclasses = node.childForFieldName('superclasses');
    for (const base of superclasses ? named(superclasses).filter((c) => c.type === 'identifier') : []) {
      const line = base.startPosition.row + 1;
      const b = localBinding(base, base.text);
      if (b === undefined) moduleReference(cls, 'instantiates', base.text, line, undefined, base.startIndex);
      else if (b.kind === 'import') out.edge(cls, 'instantiates', b.name, line, b.module, 'import', undefined, undefined, base.startIndex);
      else out.edge(cls, 'instantiates', base.text, line, null, 'value', undefined, undefined, base.startIndex);
    }
    const bases = pyBases(superclasses, (base) => localBinding(base, base.text) !== undefined);
    if (bases.length > 0) out.symbols[cls]!.bases = bases;
  };

  // Where the walk is: `scope` is the node a call here belongs to, `container` what holds a node made
  // here, and `owner` the nearest named node, which lookups name for a lambda. `place` is what the
  // code is written directly in, and `holder` the qualified name of the class whose body it is.
  // `cls` is the class a call on `self` or `cls` looks in. `inFunction` is set inside any def or
  // lambda: a def or a class declared there is named only there.
  type Around = { scope: number; container: number; owner: number; place: PyPlace; holder: string | null; cls: string | null; inFunction: boolean };

  // A call of `fn` written on `line` in `at`, when `fn` is a name or an attribute: recorded where the
  // name it calls is written. False when `fn` is anything else, which the caller records by its text.
  const calledName = (fn: Node, line: number, at: Around): boolean => {
    const scope = at.scope;
    const cls = at.cls;
    // Its position: where the name it calls is written.
    const pos = (n: Node) => ({ pos: n.startIndex });
    if (fn.type === 'identifier') {
      const b = localBinding(fn, fn.text);
      if (b === undefined) moduleReference(scope, isClass(fn.text) ? 'instantiates' : 'calls', fn.text, line, { ...externalMark(fn, fn.text), ...pos(fn) });
      else if (b.kind === 'import') out.edge(scope, /^[A-Z]/.test(b.name) ? 'instantiates' : 'calls', b.name, line, b.module, 'import', undefined, { ...importMark(b.module), ...pos(fn) });
      else if (b.kind === 'function') out.edge(scope, 'calls', fn.text, line, String(b.line), 'function', undefined, pos(fn));
      // A class declared in a function or a class body around the call: the one class it may construct.
      else if (b.kind === 'class') out.edge(scope, 'instantiates', fn.text, line, String(b.line), 'function', undefined, pos(fn));
      else out.edge(scope, 'calls', fn.text, line, null, 'value', undefined, pos(fn));
      return true;
    }
    if (fn.type !== 'attribute') return false;
    const attribute = fn.childForFieldName('attribute');
    const object = fn.childForFieldName('object');
    if (!attribute?.text || !object) return false;
    const callee = attribute.text;
    const ofClass = object.type === 'identifier' && PY_RECEIVERS_OF_CLASS.has(object.text) && cls;
    // A receiver bound in the function around the call is no class or module the file names,
    // unless a class statement of that function binds it: the resolver then finds that class
    // among those declared around the call's line.
    const where = !ofClass && object.type === 'identifier' ? bindingWhere(bindingsOf, object, object.text) : undefined;
    const local = where !== undefined;
    const localClass = where?.binding.kind === 'class' && where.scope.type === 'function_definition';
    const mark = { ...(!ofClass && !local && object.type === 'identifier' ? externalMark(object, object.text, callee) : {}), ...pos(attribute) };
    if (ofClass) out.edge(scope, 'calls', callee, line, cls, 'self', undefined, mark);
    // The receiver by the name the module binds it: the resolver follows an import under a new name to its file.
    else out.edge(scope, 'calls', callee, line, memberHint(object.text), local && !localClass ? 'value' : undefined, undefined, mark);
    return true;
  };

  const visit = (node: Node, at: Around): void => {
    let next = at;
    const t = node.type;
    if (t === 'import_statement' || t === 'import_from_statement' || t === 'future_import_statement') return;
    if (t === 'class_definition') {
      const n = node.childForFieldName('name')?.text;
      next = { ...at, place: 'class', holder: null, cls: null };
      // A class in a class body is named through that class, as Python's `__qualname__` names it.
      const qualified = n === undefined ? undefined : at.place === 'class' ? (at.holder === null ? undefined : `${at.holder}.${n}`) : n;
      if (qualified !== undefined) {
        const top = at.place === 'module';
        const id = definition(node, NODE_LABELS.type, qualified, top ? exportedName(n!) : 0, at.container, node, at.inFunction ? 'nested' : undefined);
        out.symbols[id]!.makesObjects = 1;
        classBases(node, id);
        const fields = pyFields(node, bindingsOf(node));
        if (fields.length > 0) out.symbols[id]!.fields = fields;
        // A class declared in a function is named only there, so no call on `self` is looked up by its name.
        next = { scope: id, container: id, owner: id, place: 'class', holder: qualified, cls: at.inFunction ? null : qualified, inFunction: at.inFunction };
        // Each field of a class of the file's top is held by its class and named through it. It is
        // no scope: a call in the class body stays the class's ("Who owns a call").
        for (const f of top ? pyFieldNodes(node) : []) {
          out.symbol(
            {
              kind: NODE_LABELS.field,
              qualified_name: `${qualified}.${f.name}`,
              signature: clip(oneLine(f.statement.text.slice(0, DATA_SIGNATURE_TEXT)), SIGNATURE_MAX),
              doc: docOf(f.statement),
              start_line: f.statement.startPosition.row + 1,
              end_line: f.statement.endPosition.row + 1,
              body_hash: normalizedHash(f.statement),
              exported: 0,
              parent: id,
            },
            `field\u0000${node.startIndex}\u0000${f.name}`,
          );
        }
      }
    } else if (t === 'function_definition') {
      const n = node.childForFieldName('name')?.text;
      next = { ...at, place: 'function', holder: null, inFunction: true };
      // An `@overload` stub is no node: the one definition that runs is. Stubs that no definition
      // follows are one node together (CODE_GRAPH.md, "Overload stubs are one function").
      const runs = (kind: NodeLabel, qualifiedName: string, exported: number, around: Node, reach?: 'nested' | 'member'): number | null => {
        if (!isStub(node)) return definition(node, kind, qualifiedName, exported, at.container, node, reach);
        const group = unfollowed(node, around);
        if (group === undefined) return null;
        let id = stubNodes.get(group[0]!.id);
        if (id === undefined) stubNodes.set(group[0]!.id, (id = definition(group[0]!, kind, qualifiedName, exported, at.container, group[group.length - 1], reach)));
        return id;
      };
      let id: number | null = null;
      if (n !== undefined && at.place === 'module') id = runs('function', n, exportedName(n), root);
      else if (n !== undefined && at.place === 'class' && at.holder !== null) {
        // A method of a class declared in a function is a member no name reaches from outside it.
        const around = nearestClass(node);
        if (around) id = runs('method', `${at.holder}.${n}`, 0, around, at.inFunction ? 'member' : undefined);
        // What a call of the class runs (Python reference, "Basic customization"): `__new__` makes the instance, `__init__` sets it up.
        if (id !== null && PY_CONSTRUCTORS.has(n)) out.symbols[id]!.constructs = 1;
      } else if (n !== undefined && at.place === 'function') {
        // A def in a function is named only there: its bare name reaches only the function around it.
        const around = nearestFunction(node);
        if (around) id = runs('function', n, 0, around, 'nested');
      }
      if (id !== null) next = { ...next, scope: id, container: id, owner: id };
    } else if (t === 'lambda') {
      // A lambda is a function with no name, owned by the nearest named node (CODE_GRAPH.md, "Every function").
      const id = out.symbol(
        {
          kind: 'function',
          qualified_name: lambdaLabel(node),
          signature: signatureOf(node, src),
          doc: '',
          start_line: node.startPosition.row + 1,
          end_line: node.endPosition.row + 1,
          body_hash: normalizedHash(node),
          exported: 0,
          parent: at.container,
          unnamed: 1,
          owner: at.owner,
        },
        `lambda\u0000${node.startIndex}`,
      );
      next = { ...at, scope: id, container: id, place: 'function', holder: null, inFunction: true };
    } else if (t === 'expression_statement' && node.parent?.type === 'module') {
      const assignment = node.namedChildren[0];
      const hasValue = assignment?.type === 'assignment' && assignment.childForFieldName('right') !== null;
      const left = hasValue ? assignment.childForFieldName('left') : null;
      if (left?.type === 'identifier') {
        const id = globalVariable(left.text, node);
        next = { ...at, scope: id, owner: id };
      } else if (left) {
        // Each name a module-level target list binds, `a, b = …` or `(a, [b, *c]) = …`, is file-level
        // data (trustmybot/tmb#322), and its lines are the whole statement, shared by every name it
        // binds. No one of those names owns the calls of the value: the module does.
        const names: string[] = [];
        targetNames(left, names);
        for (const name of new Set(names)) globalVariable(name, node);
      }
    } else if ((t === 'for_statement' || t === 'with_statement') && at.place === 'module') {
      // A `for` or `with` outside any function or class binds module names, seen by the whole file
      // wherever it is written (CODE_GRAPH.md, "Node labels: cases"; trustmybot/tmb#341). Each
      // name its target binds is a global variable spanning the header, up to the `:` before the body;
      // the module owns the calls in the header.
      const targets = t === 'for_statement' ? [node.childForFieldName('left')] : withTargets(node);
      const names: string[] = [];
      for (const target of targets) targetNames(target, names);
      const header = node.childForFieldName('body')?.previousSibling ?? node;
      for (const name of new Set(names)) globalVariable(name, node, header);
    } else if (t === 'call') {
      const fn = node.childForFieldName('function');
      // A call whose callee is no name, such as `f()()` or `handlers[k]()`, is a call all the same:
      // it is named by its callee's text and is unresolved.
      if (!fn || !calledName(fn, node.startPosition.row + 1, at)) out.edge(at.scope, 'calls', clip(oneLine((fn ?? node).text), CALLEE_TEXT_MAX), node.startPosition.row + 1, null, undefined, undefined, { pos: node.startIndex });
    } else if (t === 'attribute') {
      // An access of a field, owned as a call is: linked only on proof of its object's class, so the
      // resolver, or the tool, drops every access it cannot prove (CODE_GRAPH.md, "Edges on proof").
      const kind = fieldAccess(node);
      const attribute = node.childForFieldName('attribute');
      const object = node.childForFieldName('object');
      if (kind !== null && attribute?.text && object) {
        const line = attribute.startPosition.row + 1;
        if (object.type === 'identifier' && PY_RECEIVERS_OF_CLASS.has(object.text) && at.cls) out.edge(at.scope, kind, attribute.text, line, at.cls, 'self', undefined, undefined, attribute.startIndex);
        else {
          // As a method call's receiver: a name bound in the function around it is no class the file names, unless a class statement there binds it.
          const where = object.type === 'identifier' ? bindingWhere(bindingsOf, object, object.text) : undefined;
          const value = where !== undefined && !(where.binding.kind === 'class' && where.scope.type === 'function_definition');
          out.edge(at.scope, kind, attribute.text, line, memberHint(object.text), value ? 'value' : undefined, undefined, undefined, attribute.startIndex);
        }
      }
    } else if (t === 'decorator') {
      // A bare decorator, `@d` or `@a.b.d`, is a call: Python evaluates the expression and calls it
      // with the def or class below, on the decorator's line, in the code around that def or class
      // (CODE_GRAPH.md, "What a call site is"). It is recorded as a written call of the expression on
      // that line is. A decorator written as a call, `@d(...)`, is that call; any other expression,
      // such as a subscript, is out of the rule and records nothing.
      const expression = named(node).find((c) => c.type !== 'comment');
      if (expression && isDottedName(expression)) calledName(expression, node.startPosition.row + 1, at);
    }
    if ((t === 'string' || joinsStrings(node)) && !joinsStrings(node.parent)) {
      // SQL in a string, read whole across what joins it.
      const text = stringValue(node);
      if (text !== null) sqlInCode(text, next.scope, node.startPosition.row + 1, node.endPosition.row + 1, out);
    }
    // A def's parameters and return annotation, a lambda's parameters and a class's bases are
    // evaluated where the definition is written: their calls belong to the code around it.
    for (const c of named(node)) visit(c, evaluatedOutside(node, c, null) && node.type !== 'list_comprehension' ? at : next);
  };
  visit(root, { scope: moduleSymbol, container: moduleSymbol, owner: moduleSymbol, place: 'module', holder: null, cls: null, inFunction: false });
}

export const python: LanguageModule = {
  name: 'python',
  linguist: ['Python'],
  endings: ['.py'],
  grammar: pythonWasm,
  comment: 'hash',
  extract: (file, out) => extractPython(syntaxTree(file), file.src, out, file.module),
  tool: pyright,
  // A stub (`.pyi`) declares the types of a module that another file runs; its tool reads it.
  declarationsOnly: (relPath) => relPath.endsWith(STUB_EXTENSION),
};
