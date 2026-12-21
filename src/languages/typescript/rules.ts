// TypeScript, TSX and JavaScript (trustmybot/tmb#157): which definitions each file holds, the
// container of each, and the calls, imports and value references each makes, in one walk of
// the tree. What counts as a function here is in README.md beside this file.
import type { Node } from 'web-tree-sitter';
import { type Bound, type CallMark, type Collector, type EdgeType, type ExtractedSymbol, type FunctionParams, type ParamInfo, type SourceFile, NODE_LABELS, type NodeLabel } from '../contract.ts';
import { clip, DOC_MAX, docOf, memberHint, named, normalizedHash, oneLine, signatureOf } from '../kit.ts';
import { settingName } from '../settings/keys.ts';
import { SQL_HOLE, sqlInFilledCode, type StringPiece, startsLikeStatement } from '../sql/index.ts';
import { GLOBALS } from './globals.ts';

const STRING_PARTS = new Set(['string_fragment', 'escape_sequence']);

// The character a JavaScript escape sequence stands for (ECMAScript, "String Literals").
const ESCAPED: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };
function unescaped(sequence: string): string {
  const body = sequence.slice(1);
  if (/^(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})$/.test(body)) return String.fromCharCode(parseInt(body.slice(1), 16));
  const point = /^u\{([0-9a-fA-F]+)\}$/.exec(body)?.[1];
  if (point !== undefined) return String.fromCodePoint(parseInt(point, 16));
  if (/^(\r?\n|\u2028|\u2029)$/.test(body)) return '';
  return ESCAPED[body] ?? body;
}

const isPlus = (node: Node | null): boolean => node?.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+';

/** How many constants deep a string's value follows a constant inside a constant. */
const CONSTANT_DEPTH_MAX = 8;

/**
 * How long a value built from constants may grow, in characters. A schema of a few hundred tables
 * is well under it, while a constant that uses another many times over, level after level, grows
 * tenfold or more at each level and would take minutes to build and read; past it a hole stays a hole.
 */
export const CONSTANT_LENGTH_MAX = 64 * 1024;

/** The value a name read at an identifier is proven to hold: a same-file constant's string node, else null. */
type ConstantOf = (identifier: Node) => Node | null;

/** The value an interpolated name or a `+` operand that is a name is filled in with, else null for a hole. */
type Fill = (identifier: Node) => string | null;

const HOLES: Fill = () => null;

// A string's value as SQL reads it (CODE_GRAPH.md, "Data sources"), in pieces, each on the line of the
// file its first character is written on: each escape as what it stands for, each interpolated value as
// SQL_HOLE, joined across `+` with any operand that is no string literal as SQL_HOLE. Null when no part
// is a string literal. An interpolated name, or a name joined by `+`, that `fill` gives a value is filled
// with that value, one piece on the line of its hole, so a statement written after it keeps its own line
// however many lines the value spans. Null too when a value would make the filled text pass
// CONSTANT_LENGTH_MAX: such a text is not built.
function stringPieces(node: Node, fill: Fill): StringPiece[] | null {
  const pieces: StringPiece[] = [];
  let length = 0;
  let tooLong = false;
  const push = (written: string, filled: string, row: number): void => {
    if (written === '') return;
    pieces.push({ written, filled, row });
    length += filled.length;
  };
  const literal = (text: string, row: number): void => push(text, text, row);
  const filled = (operand: Node | null | undefined, at: Node): boolean => {
    const value = operand?.type === 'identifier' && !tooLong ? fill(operand) : null;
    tooLong ||= value !== null && length + value.length > CONSTANT_LENGTH_MAX;
    push(SQL_HOLE, value !== null && !tooLong ? value : SQL_HOLE, at.startPosition.row);
    return value !== null;
  };
  const walk = (n: Node): boolean => {
    if (n.type === 'string' || n.type === 'template_string') {
      for (const c of named(n)) {
        if (c.type === 'escape_sequence') literal(unescaped(c.text), c.startPosition.row);
        else if (c.type === 'template_substitution') filled(c.namedChildren[0], c);
        else c.text.split(/(?<=\n)/).forEach((line, i) => literal(line, c.startPosition.row + i));
      }
      return true;
    }
    if (!isPlus(n)) return false;
    const mark = pieces.length;
    const before = length;
    let read = false;
    for (const operand of [n.childForFieldName('left'), n.childForFieldName('right')]) {
      const literal = operand !== null && walk(operand);
      read = (literal || filled(operand, operand ?? n)) || read;
    }
    if (!read) {
      pieces.length = mark;
      length = before;
    }
    return read;
  };
  return walk(node) && !tooLong ? pieces : null;
}

/** A string's value as SQL reads it, with each interpolated value as SQL_HOLE ({@link stringPieces}). */
function stringValue(node: Node): string | null {
  return stringPieces(node, HOLES)?.map((p) => p.written).join('') ?? null;
}

/**
 * The file's constants as a Fill: a name `constantOf` proves a same-file constant of a string is that
 * constant's value, read by the same rule. Each value is built once for the file. A constant stays a
 * hole when its value is longer than CONSTANT_LENGTH_MAX, needs more than CONSTANT_DEPTH_MAX
 * constants one inside another, or reaches itself again while it is being built.
 */
function constantValues(constantOf: ConstantOf): Fill {
  const values = new Map<number, { text: string; depth: number } | null>();
  const building = new Set<number>();
  const valueOf = (identifier: Node): { text: string; depth: number } | null => {
    const node = constantOf(identifier);
    if (node === null || building.has(node.id)) return null;
    const known = values.get(node.id);
    if (known !== undefined) return known;
    building.add(node.id);
    let depth = 1;
    const pieces = stringPieces(node, (inner) => {
      const value = valueOf(inner);
      if (value === null || value.depth >= CONSTANT_DEPTH_MAX) return null;
      depth = Math.max(depth, value.depth + 1);
      return value.text;
    });
    building.delete(node.id);
    const text = pieces?.map((p) => p.filled).join('') ?? null;
    const value = text !== null && text.length <= CONSTANT_LENGTH_MAX ? { text, depth } : null;
    values.set(node.id, value);
    return value;
  };
  return (identifier) => valueOf(identifier)?.text ?? null;
}

/** Whether stringValue reads the node's value: a string, a template string or a `+` join. */
const holdsString = (node: Node): boolean => node.type === 'string' || node.type === 'template_string' || isPlus(node);

// Each name the file binds exactly once, by a `const` of the file itself, to a string, a template
// string or a `+` join, with that value. A name the file binds anywhere else at its top, imports, or
// declares with a file-wide `var` is left out. A binding nearer the reference is the caller's to rule
// out, by the scope rules of localBinding.
function fileStringConstants(root: Node, imports: ReadonlyMap<string, string>): Map<string, Node> {
  const count = new Map<string, number>();
  const values = new Map<string, Node>();
  const bind = (name: string): void => {
    count.set(name, (count.get(name) ?? 0) + 1);
  };
  for (const top of named(root)) {
    const decl = top.type === 'export_statement' ? (top.childForFieldName('declaration') ?? top) : top;
    if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      const isConst = decl.type === 'lexical_declaration' && decl.childForFieldName('kind')?.text === 'const';
      for (const d of named(decl)) {
        if (d.type !== 'variable_declarator') continue;
        const bound = new Set<string>();
        patternNames(d.childForFieldName('name'), bound);
        for (const name of bound) bind(name);
        const n = d.childForFieldName('name');
        const value = unwrapped(d.childForFieldName('value'));
        if (isConst && n?.type === 'identifier' && value !== null && holdsString(value)) values.set(n.text, value);
      }
    } else if (DECLARATIONS.has(decl.type)) {
      const n = decl.childForFieldName('name');
      if (n) bind(n.text);
    }
  }
  // A file-wide `var` in a block or a loop's head; one written at the top is counted above.
  for (const d of root.descendantsOfType('variable_declarator')) {
    const stmt = d?.parent;
    const holder = stmt?.parent?.type === 'export_statement' ? stmt.parent.parent : stmt?.parent;
    if (stmt && fileVar(stmt) && holder?.type !== 'program') {
      const bound = new Set<string>();
      patternNames(d.childForFieldName('name'), bound);
      for (const name of bound) bind(name);
    }
  }
  for (const name of [...values.keys()]) if (count.get(name) !== 1 || imports.has(name)) values.delete(name);
  return values;
}

// The text of a `description:` value built from string literals, joined
// across `+` concatenation and template parts; null for any other value.
function descriptionText(pair: Node): string | null {
  if (pair.childForFieldName('key')?.text.replace(/['"]/g, '') !== 'description') return null;
  const value = pair.childForFieldName('value');
  if (!value || !['string', 'template_string', 'binary_expression', 'parenthesized_expression'].includes(value.type)) {
    return null;
  }
  const parts = value
    .descendantsOfType([...STRING_PARTS])
    .filter((n): n is Node => n !== null)
    .map((n) => n.text);
  const text = oneLine(parts.join(''));
  return /[a-z]{3}/i.test(text) ? text : null;
}
const PARAM_NAME_MAX = 80;
const PARAM_TEXT_MAX = 120;

// A type annotation's text without its leading colon, on one line.
const annotationText = (annotation: Node | null): string | null =>
  annotation ? clip(oneLine(annotation.text.replace(/^\s*:/, '')), PARAM_TEXT_MAX) : null;

function paramInfo(name: Node, type: Node | null, questionMark: boolean, value: Node | null): ParamInfo {
  return {
    name: clip(oneLine(name.text), PARAM_NAME_MAX),
    type: annotationText(type),
    // A defaulted parameter may be omitted by a caller, as TypeScript's own
    // declaration output marks it.
    optional: questionMark || value !== null,
    ...(value ? { default: clip(oneLine(value.text), PARAM_TEXT_MAX) } : {}),
  };
}

// One entry of a formal_parameters list: TS required_parameter and
// optional_parameter, or a bare JS pattern. A TS `this` parameter is not an
// argument a caller passes, so it and comments give null.
function paramOf(node: Node): ParamInfo | null {
  if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
    const pattern = node.childForFieldName('pattern');
    if (!pattern || pattern.type === 'this') return null;
    return paramInfo(pattern, node.childForFieldName('type'), node.type === 'optional_parameter', node.childForFieldName('value'));
  }
  if (node.type === 'assignment_pattern') {
    const left = node.childForFieldName('left');
    return left ? paramInfo(left, null, false, node.childForFieldName('right')) : null;
  }
  if (node.type === 'comment') return null;
  return paramInfo(node, null, false, null);
}

// The declared parameters and return type of a function-like node (GH 3176),
// as stored in wm_symbols.params_json. Declared types only: nothing is inferred.
export function functionParams(fn: Node): FunctionParams {
  const single = fn.childForFieldName('parameter');
  const list = fn.childForFieldName('parameters');
  const nodes = single ? [single] : list ? named(list) : [];
  return {
    params: nodes.map(paramOf).filter((p): p is ParamInfo => p !== null),
    returns: annotationText(fn.childForFieldName('return_type')),
  };
}
const literalText = (node: Node): string | null =>
  node.type === 'string' || (node.type === 'template_string' && !named(node).some((c) => c.type === 'template_substitution'))
    ? node.text.slice(1, -1)
    : null;
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function']);
/**
 * The name of the class one declaration of a receiver writes: its written type when that is a
 * name, with or without type arguments, else, when no type is written, the class a `new` of a
 * name constructs; null for anything else, so the type is unknown.
 */
function writtenClass(decl: Node): Node | null {
  const written = decl.childForFieldName('type');
  if (written) {
    const t = written.namedChildren[0];
    const name = t?.type === 'generic_type' ? t.childForFieldName('name') : t;
    return name?.type === 'type_identifier' ? name : null;
  }
  const value = decl.type === 'variable_declarator' || decl.type === 'public_field_definition' ? decl.childForFieldName('value') : null;
  const ctor = value?.type === 'new_expression' ? value.childForFieldName('constructor') : null;
  return ctor?.type === 'identifier' && localBinding(ctor, ctor.text)?.bound !== 'value' ? ctor : null;
}

/** Declarations that name a type and are no class: each hides a class of that name. */
const TYPE_DECLARATIONS = new Set(['interface_declaration', 'type_alias_declaration', 'enum_declaration', 'internal_module', 'module']);
const CLASS_DECLARATIONS = new Set(['class_declaration', 'abstract_class_declaration']);

// Whether a node declares type parameters, one of them named `name`.
const typeParameter = (node: Node, name: string): boolean => {
  const params = node.childForFieldName('type_parameters');
  return params !== null && named(params).some((p) => p.childForFieldName('name')?.text === name);
};

/**
 * The class a written type name names, looked up the way the language looks up a type from where
 * it is written: the type parameters and the declarations of each scope around it, then the file
 * and its imports. Null when the first place that has the name holds a type parameter, an
 * interface, an alias, an enum or a namespace, or when the name reaches the file while a class of
 * that name is declared below it, out of this scope.
 */
function classNamed(name: Node, nestedClasses: Set<string>): string | null {
  const text = name.text;
  for (let a = name.parent; a; a = a.parent) {
    if (typeParameter(a, text)) return null;
    if (!BLOCK_SCOPES.has(a.type) && a.type !== 'program') continue;
    const here = named(a)
      .map(declarationOf)
      .filter((d) => (CLASS_DECLARATIONS.has(d.type) || TYPE_DECLARATIONS.has(d.type)) && d.childForFieldName('name')?.text === text);
    if (here.length > 0) return here.every((d) => CLASS_DECLARATIONS.has(d.type)) ? text : null;
  }
  return nestedClasses.has(text) ? null : text;
}
// A statement as the file declares it: the declaration inside an `export` or a `declare`.
const declarationOf = (stmt: Node): Node =>
  stmt.type === 'export_statement' || stmt.type === 'ambient_declaration' ? (stmt.childForFieldName('declaration') ?? named(stmt)[0] ?? stmt) : stmt;

// The declarators of a `let`, `const` or `var` statement that bind `name`, as a plain name or in a destructuring.
const declaratorsOf = (stmt: Node | null, name: string): Node[] =>
  stmt !== null && (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration')
    ? named(stmt).filter((d) => d.type === 'variable_declarator' && bindsName(d.childForFieldName('name'), name))
    : [];

/**
 * A declaration's type when it binds `name` as a plain name; a destructuring, or a parameter with
 * no written type, binds a value whose type is unknown.
 */
function bindingType(decls: Node[], name: string, soleType: (decls: Node[]) => string | null): string | null {
  const plain = decls.every((d) => {
    const n = d.type === 'variable_declarator' ? d.childForFieldName('name') : d.childForFieldName('pattern');
    return n?.type === 'identifier' && n.text === name;
  });
  return plain ? soleType(decls) : null;
}

/**
 * The type of the object a method is called on, read where the language reads it (trustmybot/tmb#364):
 * - a name: the declaration its name finds in its own scope, as localBinding walks it: the
 *   function's parameters and `var`s, the blocks and functions around it, then the file;
 * - `this.x`: the members named `x` of the class `this` is an instance of, a constructor's
 *   parameter property among them.
 * A string is the receiver's class. Null is a value whose type is unknown: no plain name is
 * written, two declarations disagree, or `this.x` names no field of its own class. Undefined is a
 * name no variable binds: a class, a function, an import, or nothing in the file.
 */
function receiverTypes(root: Node): (object: Node) => string | null | undefined {
  // Each `var` by the scope it hoists to, which holds it whatever block it is written in.
  const vars = new Map<number, Node[]>();
  for (const d of root.descendantsOfType('variable_declarator')) {
    if (d?.parent?.type !== 'variable_declaration') continue;
    let scope = d.parent.parent;
    while (scope && !VAR_SCOPES.has(scope.type)) scope = scope.parent;
    if (scope) vars.set(scope.id, [...(vars.get(scope.id) ?? []), d]);
  }
  // Classes declared below the file: a name that reaches the file is none of them.
  const nestedClasses = new Set<string>();
  for (const c of root.descendantsOfType([...CLASS_DECLARATIONS])) {
    const holder = c?.parent?.type === 'export_statement' ? c.parent.parent : c?.parent;
    const n = c?.childForFieldName('name')?.text;
    if (n && holder?.type !== 'program') nestedClasses.add(n);
  }
  // The one class every declaration names, or null when any names none or two disagree.
  const soleType = (decls: Node[]): string | null => {
    const types = new Set(decls.map((d) => {
      const n = writtenClass(d);
      return n === null ? null : classNamed(n, nestedClasses);
    }));
    const [only] = types;
    return types.size === 1 && only !== undefined ? only : null;
  };
  const hoisted = (scope: Node, name: string): Node[] => (vars.get(scope.id) ?? []).filter((d) => bindsName(d.childForFieldName('name'), name));

  const ofName = (object: Node): string | null | undefined => {
    const name = object.text;
    for (let a = object.parent; a; a = a.parent) {
      if (FUNCTION_SCOPES.has(a.type)) {
        const params = a.childForFieldName('parameters');
        const single = a.childForFieldName('parameter');
        const bound = [...(params ? named(params) : single ? [single] : []).filter((p) => bindsName(p, name)), ...hoisted(a, name)];
        if (bound.length > 0) return bindingType(bound, name, soleType);
        if (!NAME_BINDS_OUTSIDE.has(a.type) && a.childForFieldName('name')?.text === name) return undefined;
      } else if (BLOCK_SCOPES.has(a.type) || a.type === 'program') {
        const statements = named(a).map(declarationOf);
        const bound = statements.flatMap((s) => declaratorsOf(s, name));
        // A file's `var`s written in its blocks are the file's too.
        const seen = new Set(bound.map((d) => d.id));
        if (a.type === 'program') bound.push(...hoisted(a, name).filter((d) => !seen.has(d.id)));
        if (bound.length > 0) return bindingType(bound, name, soleType);
        if (statements.some((s) => declaredAs(s, name) !== null)) return undefined;
      } else if (a.type === 'class_static_block') {
        const bound = hoisted(a, name);
        if (bound.length > 0) return bindingType(bound, name, soleType);
      } else if (a.type === 'for_statement') {
        const bound = declaratorsOf(a.childForFieldName('initializer'), name);
        if (bound.length > 0) return bindingType(bound, name, soleType);
      } else if (a.type === 'for_in_statement') {
        if (a.childForFieldName('kind') && bindsName(a.childForFieldName('left'), name)) return null;
      } else if (a.type === 'catch_clause') {
        if (bindsName(a.childForFieldName('parameter'), name)) return null;
      }
    }
    return undefined;
  };

  const ofField = (self: Node, field: string): string | null => {
    const cls = thisClass(self);
    const body = cls?.childForFieldName('body');
    if (!body) return null;
    const decls: Node[] = [];
    for (const m of named(body)) {
      const key = m.childForFieldName('name') ?? m.childForFieldName('property');
      if (key && keyText(key) === field) {
        // A method or an accessor of that name is no field with a type written.
        if (m.type !== 'public_field_definition') return null;
        decls.push(m);
      }
      if (m.type !== 'method_definition' || !key || keyText(key) !== 'constructor') continue;
      const params = m.childForFieldName('parameters');
      for (const p of params ? named(params) : []) {
        if (p.childForFieldName('pattern')?.text === field && isParameterProperty(p)) decls.push(p);
      }
    }
    return decls.length > 0 ? soleType(decls) : null;
  };

  return (object: Node): string | null | undefined => {
    if (object.type === 'identifier') return ofName(object);
    const self = object.type === 'member_expression' ? object.childForFieldName('object') : null;
    const field = object.childForFieldName('property');
    if (self?.type === 'this' && field) return ofField(self, field.text);
    return undefined;
  };
}

interface ModuleBindings {
  aliases: Map<string, string>;
  names: Set<string>;
}

const importSource = (specifier: Node): string | undefined => {
  let stmt: Node | null = specifier.parent;
  while (stmt && stmt.type !== 'import_statement') stmt = stmt.parent;
  return stmt?.childForFieldName('source')?.text.slice(1, -1);
};

// The names an identifier may reference by value (GH 1988): each named import
// binding and each module-level function, class or function-valued const. An
// `import { A as B }` alias maps back to `A` only for a relative import of a
// name the file does not declare itself, so the edge resolves through the
// `imports` hint and never to an external module's name or a same-file `A`.
function moduleBindings(root: Node): ModuleBindings {
  const aliases = new Map<string, string>();
  const names = new Set<string>();
  const declared = new Set<string>();
  for (const s of root.descendantsOfType('import_specifier')) {
    const n = s?.childForFieldName('name')?.text;
    if (!n) continue;
    const alias = s!.childForFieldName('alias')?.text;
    names.add(alias ?? n);
    if (alias && importSource(s!)?.startsWith('.')) aliases.set(alias, n);
  }
  for (const top of named(root)) {
    const decl = top.type === 'export_statement' ? top.childForFieldName('declaration') : top;
    if (!decl) continue;
    if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      for (const d of named(decl)) {
        const n = d.childForFieldName('name');
        if (n?.type !== 'identifier') continue;
        declared.add(n.text);
        const value = d.childForFieldName('value');
        if (value && FUNCTION_VALUES.has(value.type)) names.add(n.text);
      }
      continue;
    }
    const n = decl.childForFieldName('name')?.text;
    if (!n) continue;
    declared.add(n);
    if (MODULE_CALLABLES.has(decl.type)) names.add(n);
  }
  // A `var` in a block or a loop's head at the top of the file is the file's name too.
  for (const d of root.descendantsOfType('variable_declarator')) {
    const n = d?.childForFieldName('name');
    if (!d?.parent || !fileVar(d.parent) || n?.type !== 'identifier') continue;
    declared.add(n.text);
    const value = d.childForFieldName('value');
    if (value && FUNCTION_VALUES.has(value.type)) names.add(n.text);
  }
  for (const [alias, original] of aliases) if (declared.has(original)) aliases.delete(alias);
  return { aliases, names };
}

const MODULE_CALLABLES = new Set(['function_declaration', 'generator_function_declaration', 'class_declaration', 'abstract_class_declaration']);
const FUNCTION_SCOPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function',
  'generator_function',
  'arrow_function',
  'method_definition',
]);
const BLOCK_SCOPES = new Set(['statement_block', 'switch_case', 'switch_default']);
/** Where a `var` is scoped: the function, the class's static block, or the file around it. */
const VAR_SCOPES = new Set([...FUNCTION_SCOPES, 'class_static_block', 'program']);
/** A `namespace` or `declare module` body: a `var` in it is that namespace's member, not the file's. */
const NAMESPACES = new Set(['internal_module', 'module']);
/**
 * Whether a `var` written in `at` (its declaration, or the loop whose head declares it) is scoped to
 * the file: no function, static block or namespace holds it, whatever block or loop it is in. The
 * whole file sees such a name, so it is a global variable ("Node labels: cases").
 */
function varOfFile(at: Node): boolean {
  let scope = at.parent;
  while (scope && !VAR_SCOPES.has(scope.type) && !NAMESPACES.has(scope.type)) scope = scope.parent;
  return scope?.type === 'program';
}
/** Whether a statement is a `var` declaration the whole file sees ({@link varOfFile}). */
const fileVar = (stmt: Node): boolean => stmt.type === 'variable_declaration' && varOfFile(stmt);
/** Whether a `for … in` or `for … of` declares its name with a `var` the whole file sees. */
const loopVarOfFile = (loop: Node): boolean => loop.childForFieldName('kind')?.text === 'var' && varOfFile(loop);
// Whether a pattern binds `name`: a plain name, or one inside a destructuring, a default or a
// rest. A default value, a key and a type annotation bind nothing.
function bindsName(pattern: Node | null, name: string): boolean {
  if (pattern === null) return false;
  switch (pattern.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      return pattern.text === name;
    case 'required_parameter':
    case 'optional_parameter':
      return bindsName(pattern.childForFieldName('pattern'), name);
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return bindsName(pattern.childForFieldName('left'), name);
    case 'pair_pattern':
      return bindsName(pattern.childForFieldName('value'), name);
    case 'rest_pattern':
    case 'object_pattern':
    case 'array_pattern':
    case 'formal_parameters':
      return named(pattern).some((c) => bindsName(c, name));
    default:
      return false;
  }
}

/**
 * How a name is bound below the module, where the language looks before the file's own names:
 * a function or class declared there, with the line its symbol starts on, or any other value.
 */
type LocalBinding = { bound: 'function'; line: number } | { bound: 'value' };

const VALUE: LocalBinding = { bound: 'value' };
/**
 * The line a symbol starts on: its first decorator's, or its own when it has none ("Kinds of
 * symbol" in CODE_GRAPH.md). The TypeScript grammar writes a member's decorators, and a class's
 * before `export`, just before the declaration among its siblings, with comments between them.
 */
const symbolStart = (node: Node): number => {
  let first = node;
  for (let s = node.previousNamedSibling; s !== null && (s.type === 'decorator' || s.type === 'comment'); s = s.previousNamedSibling) {
    if (s.type === 'decorator') first = s;
  }
  return first.startPosition.row + 1;
};
const lineOf = symbolStart;

// How a statement of a block binds `name`, or null when it does not: a function or class
// declared there, or a `const f = () => …`, is a function; any other variable is a value.
const declaredAs = (stmt: Node, name: string): LocalBinding | null => {
  if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
    for (const d of named(stmt)) {
      if (d.type !== 'variable_declarator' || !bindsName(d.childForFieldName('name'), name)) continue;
      const value = unwrapped(d.childForFieldName('value'));
      return d.childForFieldName('name')?.type === 'identifier' && value !== null && FUNCTION_NODES.has(value.type)
        ? { bound: 'function', line: lineOf(value) }
        : VALUE;
    }
    return null;
  }
  return MODULE_CALLABLES.has(stmt.type) && stmt.childForFieldName('name')?.text === name ? { bound: 'function', line: lineOf(stmt) } : null;
};

// How a parameter or a declaration of an enclosing function or block, below the module, binds
// the name `node` reads (trustmybot/tmb#246); null when none does, so the file's own names and
// its imports answer for it. The innermost binding decides.
function localBinding(node: Node, name: string): LocalBinding | null {
  for (let a = node.parent; a && a.type !== 'program'; a = a.parent) {
    if (FUNCTION_SCOPES.has(a.type)) {
      if (bindsName(a.childForFieldName('parameters') ?? a.childForFieldName('parameter'), name)) return VALUE;
      // A declaration's name and a method's name bind nothing inside it; a function expression's own name does.
      if (!NAME_BINDS_OUTSIDE.has(a.type) && a.childForFieldName('name')?.text === name) return { bound: 'function', line: lineOf(a) };
    } else if (BLOCK_SCOPES.has(a.type)) {
      // A `var` the whole file sees is the file's own name, not the block's.
      for (const s of named(a)) {
        const bound = fileVar(s) ? null : declaredAs(s, name);
        if (bound !== null) return bound;
      }
    } else if (a.type === 'for_statement') {
      const init = a.childForFieldName('initializer');
      if (init && !fileVar(init) && declaredAs(init, name) !== null) return VALUE;
    } else if (a.type === 'for_in_statement') {
      if (a.childForFieldName('kind') && !loopVarOfFile(a) && bindsName(a.childForFieldName('left'), name)) return VALUE;
    } else if (a.type === 'catch_clause') {
      if (bindsName(a.childForFieldName('parameter'), name)) return VALUE;
    }
  }
  return null;
}

const NAME_BINDS_OUTSIDE = new Set(['function_declaration', 'generator_function_declaration', 'method_definition']);

const unwrapped = (node: Node | null): Node | null => {
  let value = node;
  while (value && VALUE_WRAPPERS.has(value.type)) value = value.namedChildren[0] ?? null;
  return value;
};

// The class a `this` inside it is an instance of: the nearest function around it that is no
// arrow, when that is a method of a class, or a class's field or static block. Null outside
// a class, inside a plain function, and in a class that has no name (trustmybot/tmb#246).
function thisClass(node: Node): Node | null {
  for (let a = node.parent; a; a = a.parent) {
    if (a.type === 'arrow_function') continue;
    if (a.type === 'class_body') {
      const cls = a.parent;
      return cls && (cls.type === 'class_declaration' || cls.type === 'abstract_class_declaration') ? cls : null;
    }
    if (FUNCTION_SCOPES.has(a.type) && !(a.type === 'method_definition' && a.parent?.type === 'class_body')) return null;
    if (a.type === 'program') return null;
  }
  return null;
}

// How a class's own body declares a member: a method, with a body or only declared, or a field
// whose value is a function, is a function; a field with any other value or none is a value; null
// when the body declares no member of that name.
function memberOf(cls: Node, name: string): 'function' | 'value' | null {
  let bound: 'value' | null = null;
  for (const m of named(cls.childForFieldName('body') ?? cls)) {
    const key = m.childForFieldName('name') ?? m.childForFieldName('property');
    if (!key || keyText(key) !== name) continue;
    if (m.type === 'method_definition' || METHOD_SIGNATURES.has(m.type)) return 'function';
    if (m.type === 'public_field_definition' || m.type === 'field_definition') {
      const value = unwrapped(m.childForFieldName('value'));
      if (value !== null && FUNCTION_NODES.has(value.type)) return 'function';
    }
    bound = 'value';
  }
  return bound;
}

// The bases a class names in its `extends`: a plain name as the file binds it, which the resolver
// looks up through the file's imports (trustmybot/tmb#287), else '' for one that is no plain name.
function basesOf(cls: Node): string[] {
  const heritage = named(cls).find((c) => c.type === 'class_heritage');
  const ext = heritage ? named(heritage).find((c) => c.type === 'extends_clause') : undefined;
  const value = ext?.childForFieldName('value');
  if (!value) return [];
  return [value.type === 'identifier' ? value.text : ''];
}

// Whether a constructor parameter declares a field too: `private x`, `readonly x`, `override x`.
const isParameterProperty = (p: Node): boolean =>
  named(p).some((c) => c.type === 'accessibility_modifier' || c.type === 'override_modifier') || /^readonly\b/.test(p.text);

// The names a class binds on its objects to anything but a method (trustmybot/tmb#287): a member
// of its body that memberOf calls a value, a constructor's parameter property, and a name its own
// methods assign on `this` that its body does not declare. Each hides a parent's method.
function fieldsOf(cls: Node): string[] {
  const body = cls.childForFieldName('body');
  if (!body) return [];
  const declared = new Set<string>();
  const fields = new Set<string>();
  for (const m of named(body)) {
    const key = m.childForFieldName('name') ?? m.childForFieldName('property');
    if (key) declared.add(keyText(key));
    if (m.type !== 'method_definition' || !key || keyText(key) !== 'constructor') continue;
    const params = m.childForFieldName('parameters');
    for (const p of params ? named(params) : []) {
      const n = p.childForFieldName('pattern');
      if (n?.type === 'identifier' && isParameterProperty(p)) fields.add(n.text);
    }
  }
  for (const n of declared) if (memberOf(cls, n) === 'value') fields.add(n);
  for (const a of body.descendantsOfType('assignment_expression')) {
    const left = a?.childForFieldName('left');
    const object = left?.type === 'member_expression' ? left.childForFieldName('object') : null;
    const property = left?.childForFieldName('property');
    if (object?.type !== 'this' || !property || declared.has(property.text) || thisClass(object)?.id !== cls.id) continue;
    fields.add(property.text);
  }
  return [...fields].sort();
}

const isField = (parent: Node, field: string, node: Node): boolean => parent.childForFieldName(field)?.id === node.id;

// Whether an identifier sits where it is read as a value (GH 1988): a call
// argument, an object property value, an array element, a spread, an assigned or
// initial value, a for-of's or for-in's right-hand side, the object of a member
// read or an element access, a return value, a local export specifier or a default export.
function inValuePosition(node: Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (node.type === 'shorthand_property_identifier') return p.type === 'object';
  switch (p.type) {
    case 'arguments':
    case 'array':
    case 'return_statement':
    case 'spread_element':
      return true;
    case 'pair':
    case 'variable_declarator':
      return isField(p, 'value', node);
    case 'assignment_expression':
    case 'for_in_statement':
      return isField(p, 'right', node);
    case 'member_expression':
    case 'subscript_expression':
      return isField(p, 'object', node);
    case 'export_statement':
      return isField(p, 'value', node);
    case 'export_specifier':
      return isField(p, 'name', node) && !p.parent?.parent?.childForFieldName('source');
    default:
      return false;
  }
}

// Every node that is one function when it has a body (trustmybot/tmb#140): a
// declaration, an expression, an arrow, a generator, and a method of a class
// or of an object, its constructor, getters and setters included. A signature
// with no body parses as another node type, so it is never one.
const FUNCTION_NODES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function',
  'generator_function',
  'arrow_function',
  'method_definition',
]);
// A member of a class's or an interface's body that declares a method, a constructor or an
// accessor with no body of its own.
const METHOD_SIGNATURES = new Set(['method_signature', 'abstract_method_signature']);
// The bodies of the types that have a name and list their methods, by the declaration that holds
// each: a class's and an interface's. An alias's, written directly as an object type, is its value.
const MEMBER_BODIES: Record<string, ReadonlySet<string>> = {
  class_body: new Set(['class_declaration', 'abstract_class_declaration']),
  interface_body: new Set(['interface_declaration']),
};

// Whether a method is a getter or a setter, by its keyword before its name; '' for neither.
const accessorOf = (m: Node): string => m.children.find((c) => c?.type === 'get' || c?.type === 'set')?.type ?? '';

// The name of the type that holds a body of members, when that type has a name and lists its
// methods, whatever keyword declares it.
function namedTypeOf(body: Node): string | undefined {
  const holder = body.parent;
  if (!holder) return undefined;
  if (MEMBER_BODIES[body.type]?.has(holder.type)) return holder.childForFieldName('name')?.text;
  if (body.type === 'object_type' && holder.type === 'type_alias_declaration' && isField(holder, 'value', body)) return holder.childForFieldName('name')?.text;
  return undefined;
}

// A statement as it declares: inside each `export` and `declare` around it.
function innermostDeclaration(stmt: Node): Node {
  let d = stmt;
  while (d.type === 'export_statement' || d.type === 'ambient_declaration') {
    const inner = d.childForFieldName('declaration') ?? named(d)[0];
    if (!inner) break;
    d = inner;
  }
  return d;
}

// The statement a declaration is, with each `export` and `declare` around it.
function outermostStatement(decl: Node): Node {
  let s = decl;
  while (s.parent && (s.parent.type === 'export_statement' || s.parent.type === 'ambient_declaration')) s = s.parent;
  return s;
}

/**
 * The method a signature with no body declares, when it is a node ("A function with a declaration
 * and a definition is one node" in CODE_GRAPH.md): a method, a constructor or an accessor listed
 * in the body of a type that has a name, when that body holds no method of the same name and kind
 * with a body, which would be the node, the signature its overload; and, in an interface, when no
 * class of its name in its scope, which it merges with, lists that method: the class's is the one
 * node. The signatures of one name and kind in one body are one method, keyed by `key`.
 */
function bodilessMethod(sig: Node): { type: string; name: string; key: string } | null {
  const body = sig.parent;
  const type = body ? namedTypeOf(body) : undefined;
  const own = sig.childForFieldName('name');
  if (!body || type === undefined || !own) return null;
  const name = keyText(own);
  const accessor = accessorOf(sig);
  const sameMember = (m: Node): boolean => {
    const key = m.childForFieldName('name');
    return key !== null && keyText(key) === name && accessorOf(m) === accessor;
  };
  if (named(body).some((m) => m.type === 'method_definition' && sameMember(m))) return null;
  const holder = body.parent!;
  if (holder.type === 'interface_declaration') {
    const scope = outermostStatement(holder).parent;
    const classes = (scope ? named(scope) : []).map(innermostDeclaration).filter((d) => CLASS_DECLARATIONS.has(d.type) && d.childForFieldName('name')?.text === type);
    const lists = (cls: Node) => named(cls.childForFieldName('body') ?? cls).some((m) => (m.type === 'method_definition' || METHOD_SIGNATURES.has(m.type)) && sameMember(m));
    if (classes.some(lists)) return null;
  }
  return { type, name, key: `signature\u0000${body.startIndex}\u0000${accessor}\u0000${name}` };
}

// Expressions that wrap a value without changing which value it is.
const VALUE_WRAPPERS = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion']);
const UNNAMED_LABEL_MAX = 80;

/** The class field a function is the value of, through the wrappers around a value, or null. */
function fieldOf(fn: Node): Node | null {
  let at = fn;
  let p = fn.parent;
  while (p && VALUE_WRAPPERS.has(p.type)) {
    at = p;
    p = p.parent;
  }
  return (p?.type === 'public_field_definition' || p?.type === 'field_definition') && isField(p, 'value', at) ? p : null;
}

/**
 * The fields a class body declares (CODE_GRAPH.md, "Node labels": Field): each field whose value
 * is no function, with or without a value, and each parameter property of its constructor. A field
 * whose value is a function is a method, so it is none. Each comes with its name as written.
 */
function classFields(body: Node): { node: Node; name: string }[] {
  const out: { node: Node; name: string }[] = [];
  for (const m of named(body)) {
    if (m.type === 'public_field_definition' || m.type === 'field_definition') {
      const key = m.childForFieldName('name') ?? m.childForFieldName('property');
      const value = unwrapped(m.childForFieldName('value'));
      if (key && !(value !== null && FUNCTION_NODES.has(value.type))) out.push({ node: m, name: keyText(key) });
      continue;
    }
    const key = m.type === 'method_definition' ? m.childForFieldName('name') : null;
    if (!key || keyText(key) !== 'constructor') continue;
    const params = m.childForFieldName('parameters');
    for (const p of params ? named(params) : []) {
      const n = p.childForFieldName('pattern');
      if (n?.type === 'identifier' && isParameterProperty(p)) out.push({ node: p, name: n.text });
    }
  }
  return out;
}

type FunctionName = {
  kind: 'function' | 'method';
  name: string;
  unnamed: boolean;
  reach?: 'member';
  // Where its doc comment and signature start: the declaration that binds it.
  anchor: Node;
};

// Prefix operators. In the language's grammar a call binds tighter than any of them, so
// `await f<T>()` is `await (f<T>())`. tree-sitter-typescript reads a call with type arguments
// after one as a call of the operator's expression, `(await f)<T>()` (trustmybot/tmb#326).
const PREFIX_OPERATORS = new Set(['await_expression', 'unary_expression']);

/**
 * A call's callee read through every wrapper around it, the parentheses and the prefix operators
 * (PREFIX_OPERATORS: `await`, `!`, `-`, `typeof` and the like, never `++` or `--`). It is the one
 * way the rules and type-based resolution (tool.ts) both read a callee, so a callee that is no
 * name goes by the same text in each. Each parser gives, for a node of its own tree, the node it
 * wraps when it is such a wrapper, else undefined.
 */
export function unwrapCallee<N>(fn: N | null, wrapped: (n: N) => N | null | undefined): N | null {
  let at = fn;
  while (at !== null) {
    const inner = wrapped(at);
    if (inner === undefined) break;
    at = inner;
  }
  return at;
}

/** What a tree-sitter-typescript node wraps, when it is parentheses or a prefix operator. */
const treeSitterWrapped = (n: Node): Node | null | undefined => {
  if (n.type === 'parenthesized_expression') return n.namedChildren[0] ?? null;
  if (PREFIX_OPERATORS.has(n.type)) return n.childForFieldName('argument') ?? n.namedChildren[0] ?? null;
  return undefined;
};

// A call's callee expression: the node the grammar names, or, where the parser put a prefix
// operator around it, that operator's operand. The callee is never a wider node. A name in
// parentheses is that name, so `(f)()` calls `f` and `(obj.m)()` calls `m` on obj (trustmybot/tmb#331).
function calleeOf(call: Node): Node | null {
  if (call.type === 'binary_expression') return misreadGenericCall(call)?.callee ?? null;
  return unwrapCallee(call.childForFieldName(call.type === 'new_expression' ? 'constructor' : 'function'), treeSitterWrapped);
}

// `use<import("m").T>(a)` is a call of `use` whose type argument is an import type.
// tree-sitter-typescript 0.23 reads it as comparisons, `(use < import("m").T) > (a)`, with no
// parse error (trustmybot/tmb#429). The compiler reads `<`, a type, `>` and `(` after a callee as
// a generic call, so this shape is one: its callee and the import type it misreads as a call.
function misreadGenericCall(node: Node | null): { callee: Node; type: Node } | null {
  if (node?.type !== 'binary_expression' || node.childForFieldName('operator')?.type !== '>') return null;
  const left = node.childForFieldName('left');
  if (left?.type !== 'binary_expression' || left.childForFieldName('operator')?.type !== '<') return null;
  if (node.childForFieldName('right')?.type !== 'parenthesized_expression') return null;
  const callee = left.childForFieldName('left');
  const type = left.childForFieldName('right');
  if (!callee || !type || (callee.type !== 'identifier' && callee.type !== 'member_expression')) return null;
  let at: Node | null = type;
  while (at?.type === 'member_expression') at = at.childForFieldName('object');
  if (at?.type !== 'call_expression' || at.childForFieldName('function')?.type !== 'import') return null;
  return { callee, type };
}

// The name a call's callee goes by: an identifier, or a member's property.
function calleeName(call: Node): string | null {
  const fn = calleeOf(call);
  if (fn?.type === 'identifier') return fn.text;
  if (fn?.type === 'member_expression') return fn.childForFieldName('property')?.text ?? null;
  return null;
}

// A key's name: an identifier, a string literal, or a computed `["literal"]`; else its text.
function keyText(key: Node): string {
  if (key.type === 'property_identifier') return key.text;
  const inner = key.type === 'computed_property_name' ? named(key)[0] : key;
  return (inner ? literalText(inner) : null) ?? oneLine(key.text);
}

// A function's name: the name it binds or is bound to (`const f = …`, an
// object's `key: …`, a class field, an assignment's target), else its own
// name, else where it is used: "callback of `map`", and with a string first
// argument, "callback of `test` 'lists open tasks'"; else "function at line N".
function functionName(fn: Node, cls: string | null): FunctionName {
  const own = fn.childForFieldName('name');
  if (fn.type === 'method_definition') {
    const name = own ? keyText(own) : `method at line ${fn.startPosition.row + 1}`;
    if (fn.parent?.type === 'class_body') return { kind: 'method', name: cls ? `${cls}.${name}` : name, unnamed: false, anchor: fn };
    return { kind: 'function', name, unnamed: false, reach: 'member', anchor: fn };
  }
  let at = fn;
  let p = fn.parent;
  while (p && VALUE_WRAPPERS.has(p.type)) {
    at = p;
    p = p.parent;
  }
  if (p?.type === 'variable_declarator' && isField(p, 'value', at)) {
    const n = p.childForFieldName('name');
    if (n?.type === 'identifier') return { kind: 'function', name: n.text, unnamed: false, anchor: p.parent ?? p };
  } else if (p?.type === 'pair' && isField(p, 'value', at)) {
    const key = p.childForFieldName('key');
    if (key) return { kind: 'function', name: keyText(key), unnamed: false, reach: 'member', anchor: p };
  } else if ((p?.type === 'public_field_definition' || p?.type === 'field_definition') && isField(p, 'value', at)) {
    const n = p.childForFieldName('name') ?? p.childForFieldName('property');
    if (n) return { kind: 'method', name: cls ? `${cls}.${keyText(n)}` : keyText(n), unnamed: false, anchor: p };
  } else if (p?.type === 'assignment_expression' && isField(p, 'right', at)) {
    const left = p.childForFieldName('left');
    const n = left?.type === 'member_expression' ? left.childForFieldName('property') : left?.type === 'identifier' ? left : null;
    if (n) return { kind: 'function', name: n.text, unnamed: false, ...(left?.type === 'member_expression' ? { reach: 'member' as const } : {}), anchor: p.parent ?? p };
  }
  if (own) return { kind: 'function', name: own.text, unnamed: false, anchor: fn };
  const unnamed = (name: string): FunctionName => ({ kind: 'function', name: clip(name, UNNAMED_LABEL_MAX + 40), unnamed: true, anchor: fn });
  if (p?.type === 'arguments' && p.parent) {
    const callee = calleeName(p.parent);
    if (callee) {
      const first = named(p)[0];
      const label = first && first.id !== at.id ? literalText(first) : null;
      return unnamed(`callback of \`${callee}\`${label === null ? '' : ` '${clip(oneLine(label), UNNAMED_LABEL_MAX)}'`}`);
    }
  }
  if (p?.type === 'jsx_expression' && p.parent?.type === 'jsx_attribute') {
    const attr = named(p.parent)[0]?.text;
    if (attr) return unnamed(`callback of \`${attr}\``);
  }
  if (p?.type === 'export_statement') return unnamed('default export');
  return unnamed(`function at line ${fn.startPosition.row + 1}`);
}

// The names an export statement gives other files without declaring them (trustmybot/tmb#233):
// `export { f as g } from`, `export * from`, `export * as ns from`, and `export { g }` of a
// name the file imports or declares under another name. `imported` is each named import's
// local name to the name and module it comes from.
function reexports(stmt: Node, imported: Map<string, { name: string; source: string }>, out: Collector): void {
  const source = stmt.childForFieldName('source');
  const spec = source ? literalText(source) : null;
  if (source && spec === null) return;
  const namespace = named(stmt).find((c) => c.type === 'namespace_export');
  if (spec !== null && namespace) {
    const name = named(namespace).find((c) => c.type === 'identifier')?.text;
    if (name) out.export({ kind: 'namespace', name, source: spec });
    return;
  }
  const clause = named(stmt).find((c) => c.type === 'export_clause');
  if (spec !== null && !clause) {
    if (stmt.children.some((c) => c?.type === '*')) out.export({ kind: 'star', source: spec });
    return;
  }
  for (const s of clause ? named(clause) : []) {
    if (s.type !== 'export_specifier') continue;
    const original = s.childForFieldName('name');
    if (original?.type !== 'identifier') continue;
    const name = s.childForFieldName('alias')?.text ?? original.text;
    if (spec !== null) {
      out.export({ kind: 'name', name, original: original.text, source: spec });
      continue;
    }
    const from = imported.get(original.text);
    if (from) out.export({ kind: 'name', name, original: from.name, source: from.source });
    else if (name !== original.text) out.export({ kind: 'name', name, original: original.text, source: null });
  }
}

// What a file binds that a call's lookup reaches after the functions and blocks around it
// (trustmybot/tmb#252): each name an import of the file binds, with its module, and every name
// any declaration of the file binds, wherever it is. A `var` or a function declared in a block
// belongs to the function or file around it, so a name declared anywhere in the file is never
// proven to be a global.
type FileNames = { imports: Map<string, string>; declared: Set<string> };

const DECLARATIONS = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'class_declaration',
  'abstract_class_declaration',
  'enum_declaration',
  'internal_module',
  'module',
  'import_alias',
]);

// Every name a pattern binds: a plain name, or each name inside a destructuring, a default or a rest.
function patternNames(pattern: Node | null, into: Set<string>): void {
  if (pattern === null) return;
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') into.add(pattern.text);
  else if (pattern.type === 'assignment_pattern' || pattern.type === 'object_assignment_pattern') patternNames(pattern.childForFieldName('left'), into);
  else if (pattern.type === 'pair_pattern') patternNames(pattern.childForFieldName('value'), into);
  else if (pattern.type === 'rest_pattern' || pattern.type === 'object_pattern' || pattern.type === 'array_pattern') for (const c of named(pattern)) patternNames(c, into);
}

function fileNames(root: Node): FileNames {
  const imports = new Map<string, string>();
  const declared = new Set<string>();
  for (const stmt of root.descendantsOfType('import_statement')) {
    const source = stmt?.childForFieldName('source');
    const spec = source ? literalText(source) : null;
    const clause = stmt ? named(stmt).find((c) => c.type === 'import_clause') : undefined;
    for (const c of clause ? named(clause) : []) {
      const local =
        c.type === 'identifier'
          ? [c.text]
          : c.type === 'namespace_import'
            ? named(c).filter((n) => n.type === 'identifier').map((n) => n.text)
            : c.type === 'named_imports'
              ? named(c).flatMap((s) => {
                  const n = s.childForFieldName('alias') ?? s.childForFieldName('name');
                  return n ? [n.text] : [];
                })
              : [];
      for (const name of local) {
        declared.add(name);
        if (spec !== null) imports.set(name, spec);
      }
    }
    for (const n of stmt ? named(stmt).filter((c) => c.type === 'import_require_clause') : []) {
      const name = named(n).find((c) => c.type === 'identifier');
      if (name) declared.add(name.text);
    }
  }
  for (const d of root.descendantsOfType('variable_declarator')) patternNames(d?.childForFieldName('name') ?? null, declared);
  for (const d of root.descendantsOfType([...DECLARATIONS])) {
    const n = d?.childForFieldName('name');
    if (n) declared.add(n.text);
  }
  return { imports, declared };
}

// The names a default or namespace import of a JSON file binds, each with the file's specifier
// (CODE_GRAPH.md, "Settings keys"): `import pkg from "./package.json"`, with or without
// `with { type: "json" }`, and `import * as pkg from …`. The value of such a name is the file's
// data, so a static key read on it reads a key of that file.
function jsonImports(root: Node): Map<string, string> {
  const bound = new Map<string, string>();
  for (const stmt of named(root).filter((c) => c.type === 'import_statement')) {
    const source = stmt.childForFieldName('source');
    const spec = source ? literalText(source) : null;
    if (spec === null || !spec.endsWith('.json')) continue;
    const clause = named(stmt).find((c) => c.type === 'import_clause');
    for (const c of clause ? named(clause) : []) {
      const name = c.type === 'identifier' ? c : c.type === 'namespace_import' ? named(c).find((n) => n.type === 'identifier') : undefined;
      if (name) bound.set(name.text, spec);
    }
  }
  return bound;
}

// The key path a use of a name reads by static access on it: `x.a.b` and `x["a"]` read `a.b` and
// `a`. The path ends at the first access that is no property name or string literal, such as a
// computed key or an index into a list, and before a member that is called, which names a method
// of the value, no key. Null for a use in a type (`typeof x.a`), which reads nothing.
function staticKeyPath(name: Node): string[] | null {
  const path: string[] = [];
  let at = name;
  for (let up = at.parent; up !== null && up.childForFieldName('object')?.id === at.id; at = up, up = up.parent) {
    let part: string | null = null;
    if (up.type === 'member_expression') {
      const property = up.childForFieldName('property');
      const called = up.parent?.type === 'call_expression' && up.parent.childForFieldName('function')?.id === up.id;
      part = property?.type === 'property_identifier' && !called ? property.text : null;
    } else if (up.type === 'subscript_expression') {
      const index = up.childForFieldName('index');
      part = index?.type === 'string' ? stringValue(index) : null;
    }
    if (part === null) break;
    path.push(part);
  }
  for (let up = at.parent; up !== null && up.type === 'member_expression'; up = up.parent) at = up;
  if (at.parent?.type === 'type_query') return null;
  return writtenChain(name) ? null : path;
}

// A chain on a name that an assignment, an update or a delete writes, `x.a = 1`, `x.a += 1`, `x.a++`,
// `delete x.a`: a write, which reads no key.
function writtenChain(name: Node): boolean {
  let top = name;
  for (let up = top.parent; up !== null && CHAIN_LINKS.has(up.type) && up.childForFieldName('object')?.id === top.id; up = up.parent) top = up;
  if (top.id === name.id) return false;
  const up = top.parent;
  if (up === null) return false;
  if (up.type === 'assignment_expression' || up.type === 'augmented_assignment_expression') return up.childForFieldName('left')?.id === top.id;
  if (up.type === 'update_expression') return up.childForFieldName('argument')?.id === top.id;
  return up.type === 'unary_expression' && up.childForFieldName('operator')?.type === 'delete' && up.childForFieldName('argument')?.id === top.id;
}

/** The grammar's expressions that go one link down a chain: `x.a` and `x["a"]`. */
const CHAIN_LINKS = new Set(['member_expression', 'subscript_expression']);

// `import("m")` written in a type, as in `let d: import("m").T`, names the types of a module and
// runs nothing: the TypeScript handbook's import types. The grammar writes it as a call, so it
// is told apart by where it stands: past the member accesses on it, a type holds it, or it is the
// type written after `as` or `satisfies` (trustmybot/tmb#426).
function importType(call: Node): boolean {
  if (call.childForFieldName('function')?.type !== 'import') return false;
  let top = call;
  let up = call.parent;
  while (up?.type === 'member_expression') {
    top = up;
    up = up.parent;
  }
  if (up === null) return false;
  if (misreadGenericCall(up.parent)?.type.id === top.id) return true;
  if (TYPE_AFTER.has(up.type)) return up.firstNamedChild?.id !== top.id;
  return up.type !== 'type_assertion' && TYPE_HOLDER.test(up.type);
}

/** The grammar's nodes that hold a type: each names one, such as `type_annotation`, `generic_type` or `type_query`. */
const TYPE_HOLDER = /type/;

/** The grammar's expressions that write a value, then a type after their keyword: `x as T` and `x satisfies T`. */
const TYPE_AFTER = new Set(['as_expression', 'satisfies_expression']);

/** How much of a file-level declaration's text its signature reads, and the longest a signature is kept. */
const DATA_SIGNATURE_TEXT = 140;
const SIGNATURE_MAX = 200;

/** The longest a call's text is kept as its name when its callee is no name. */
export const CALLEE_TEXT_MAX = 80;

// TS/JS, in one walk. `scope` is the symbol a reference made here starts at:
// the innermost function, unnamed ones included, or a class or module-level
// const. `container` is what contains a symbol defined here (a function, a
// class or the file), and `owner` the nearest named scope, which lookups name
// for the unnamed functions inside it.
export function extractTs(file: SourceFile, out: Collector): void {
  const { src, module: moduleSymbol } = file;
  const root = file.root;
  if (!root) throw new Error(`no syntax tree for ${file.relPath}`);
  const typeOf = receiverTypes(root);
  const bindings = moduleBindings(root);
  const names = fileNames(root);
  const stringConstants = fileStringConstants(root, names.imports);
  // A name read at `identifier` is a same-file constant of a string when no scope nearer than the
  // file binds it (trustmybot/tmb#309).
  const constants = constantValues((identifier) => (localBinding(identifier, identifier.text) === null ? (stringConstants.get(identifier.text) ?? null) : null));
  // Where a call's lookup ends past the functions, blocks and declarations of the file
  // (trustmybot/tmb#252): an import, with its module, or a global of the compiler's library.
  // `member` is the name called on the object, which the global must declare as callable.
  const externalMark = (name: string, member?: string): CallMark => {
    const module = names.imports.get(name);
    if (module !== undefined) return module.startsWith('.') ? {} : { external: { kind: 'import', module } };
    if (names.declared.has(name)) return {};
    const global = GLOBALS.get(name);
    return global !== undefined && (member === undefined || global.has(member)) ? { external: { kind: 'builtin', name } } : {};
  };
  const imported = new Map<string, { name: string; source: string }>();
  for (const s of root.descendantsOfType('import_specifier')) {
    const n = s?.childForFieldName('name');
    const source = s ? importSource(s) : undefined;
    if (n?.type === 'identifier' && source !== undefined) imported.set(s!.childForFieldName('alias')?.text ?? n.text, { name: n.text, source });
  }
  const target = (name: string): string => bindings.aliases.get(name) ?? name;
  // The module an `import { A as B }` alias was imported from: a reference to `B` is looked up
  // there by `A`, never through the file's other imports of an `A` (trustmybot/tmb#242).
  const aliasSource = (name: string): string | undefined => (bindings.aliases.has(name) ? imported.get(name)?.source : undefined);
  const referenced = new Set<string>();
  const settingsData = jsonImports(root);
  // A static key read on a JSON import's name, where the file's scope rules prove the name is that
  // import: one edge for each key a scope reads, at its first read.
  const keyRead = (scope: number, at: Node): void => {
    const file = settingsData.get(at.text);
    if (file === undefined || localBinding(at, at.text) !== null) return;
    const path = staticKeyPath(at);
    if (path === null || path.length === 0) return;
    const name = settingName(path);
    const key = `${scope}\u0000reads_config\u0000${file}\u0000${name}`;
    if (referenced.has(key)) return;
    referenced.add(key);
    out.settingRead(scope, file, path, name, at.startPosition.row + 1, at.startIndex);
  };
  // A bare name as the language looks it up (trustmybot/tmb#246): a binding around the
  // reference first, else the file's own names and imports, an import alias by its original name.
  const reference = (scope: number, kind: EdgeType, name: string, at: Node): void => {
    const local = localBinding(at, name);
    const dst = local === null ? target(name) : name;
    const spec = local === null ? aliasSource(name) : undefined;
    const bound: Bound | undefined = spec !== undefined ? 'import' : local?.bound;
    const hint = spec ?? (local?.bound === 'function' ? String(local.line) : null);
    const key = `${scope}\u0000${kind}\u0000${dst}\u0000${bound ?? ''}\u0000${hint ?? ''}`;
    if (referenced.has(key)) return;
    referenced.add(key);
    // One edge for the name in the scope, at its first use: its line and where the name is written.
    out.edge(scope, kind, dst, at.startPosition.row + 1, hint, bound, undefined, undefined, at.startIndex);
  };
  // A file-level declaration's signature: its text up to a function value's body, else its first characters.
  const dataSignature = (decl: Node, bodyStart?: number): string =>
    clip(oneLine(src.slice(decl.startIndex, bodyStart ?? Math.min(decl.endIndex, decl.startIndex + DATA_SIGNATURE_TEXT))), SIGNATURE_MAX);
  const boundValue = (node: Node, name: string): boolean => bindings.names.has(name) && localBinding(node, name) === null;
  const definition = (node: Node, kind: NodeLabel, qualifiedName: string, parent: number, key?: string): number =>
    out.symbol(
      {
        kind,
        qualified_name: qualifiedName,
        signature: signatureOf(node, src),
        doc: docOf(node),
        start_line: symbolStart(node),
        end_line: node.endPosition.row + 1,
        body_hash: normalizedHash(node),
        exported: node.parent?.type === 'export_statement' ? 1 : 0,
        parent,
        ...(kind === 'function' || kind === 'method' ? { params_json: JSON.stringify(functionParams(node)) } : {}),
      },
      key,
    );
  // Functions whose symbol was made before the walk reached them: a module-level
  // `const f = () => …`, and a registration's handler.
  const made = new Map<number, number>();
  const fnKey = (fn: Node): string => `fn\u0000${fn.startIndex}`;

  // What encloses each function the walk has entered: a decorator on one of its parameters is called there.
  const around = new Map<number, { scope: number; cls: string | null; container: number; owner: number }>();
  const visit = (node: Node, scope: number, cls: string | null, container: number, owner: number): void => {
    let inner = scope;
    let innerCls = cls;
    let innerContainer = container;
    let innerOwner = owner;
    const t = node.type;
    const name = (): string | undefined => node.childForFieldName('name')?.text;
    if (FUNCTION_NODES.has(t)) {
      const known = made.get(node.id);
      if (known !== undefined) {
        inner = known;
        innerContainer = known;
      } else {
        const fn = functionName(node, cls);
        const body = node.childForFieldName('body');
        const anchor = fn.unnamed ? node : fn.anchor;
        inner = out.symbol(
          {
            kind: fn.kind,
            qualified_name: fn.name,
            signature: clip(oneLine(src.slice(anchor.startIndex, body ? body.startIndex : Math.min(node.endIndex, anchor.startIndex + 160))), SIGNATURE_MAX),
            doc: fn.unnamed ? '' : docOf(anchor),
            // A field's function is the whole field: it starts at its first decorator, modifier or name.
            start_line: symbolStart(fieldOf(node) ?? node),
            end_line: node.endPosition.row + 1,
            body_hash: normalizedHash(node),
            exported: anchor.parent?.type === 'export_statement' || node.parent?.type === 'export_statement' ? 1 : 0,
            params_json: JSON.stringify(functionParams(node)),
            parent: container,
            ...(fn.unnamed ? { unnamed: 1, owner } : {}),
            ...(fn.reach ? { reach: fn.reach } : container !== moduleSymbol && out.symbols[container]?.makesObjects !== 1 ? { reach: 'nested' as const } : {}),
          },
          fnKey(node),
        );
        // A class's `constructor` is the code `new C()` runs (ECMA-262, ClassDefinitionEvaluation).
        const own = t === 'method_definition' ? node.childForFieldName('name') : null;
        if (own && keyText(own) === 'constructor' && node.parent?.type === 'class_body' && out.symbols[container]?.makesObjects === 1) out.symbols[inner]!.constructs = 1;
        innerContainer = inner;
        if (!fn.unnamed) innerOwner = inner;
      }
    } else if (t === 'class_declaration' || t === 'abstract_class_declaration') {
      const n = name();
      if (n) {
        // Each class is its own symbol, so two classes of one name in a file stay two (trustmybot/tmb#287).
        inner = definition(node, NODE_LABELS.type, n, container, `class\u0000${node.startIndex}`);
        out.symbols[inner]!.makesObjects = 1;
        const bases = basesOf(node);
        if (bases.length > 0) out.symbols[inner]!.bases = bases;
        const fields = fieldsOf(node);
        if (fields.length > 0) out.symbols[inner]!.fields = fields;
        innerCls = n;
        innerContainer = inner;
        innerOwner = inner;
      }
    } else if (t === 'class') {
      innerCls = null;
    } else if (t === 'class_body') {
      // Each field is held by its class and named through it. It is no scope: the calls of its
      // value belong to the class ("Who owns a call").
      // A class expression's field has no class name to go through: it is a member, never a name of the file.
      for (const f of classFields(node)) {
        const at = definition(f.node, NODE_LABELS.field, cls ? `${cls}.${f.name}` : f.name, container, `field\u0000${f.node.startIndex}`);
        if (!cls) out.symbols[at]!.reach = 'member';
      }
    } else if (t === 'interface_declaration') {
      const n = name();
      if (n) innerContainer = definition(node, NODE_LABELS.type, n, container);
    } else if (METHOD_SIGNATURES.has(t)) {
      // A method with only a declaration is held by its type; its overloads are one, first to last.
      const method = bodilessMethod(node);
      if (method !== null) {
        const at = definition(node, 'method', `${method.type}.${method.name}`, container, method.key);
        out.symbols[at]!.end_line = node.endPosition.row + 1;
      }
    } else if (t === 'type_alias_declaration' || t === 'enum_declaration') {
      const n = name();
      if (n) {
        const at = definition(node, NODE_LABELS.type, n, container);
        // An alias written as an object type holds the methods it lists.
        if (t === 'type_alias_declaration') innerContainer = at;
      }
    } else if (t === 'variable_declarator' && scope === moduleSymbol) {
      const decl = node.parent;
      // A statement of the file itself, exported or not; one in a `namespace` declares a member of
      // that namespace, which is a type, so it is no global variable ("Node labels").
      const holder = decl?.parent?.type === 'export_statement' && decl.parent.parent?.type !== 'program' ? undefined : decl?.parent?.type;
      // A `var` in a block or a loop's head at the top of the file is the file's too.
      const ofFile = holder === 'program' || holder === 'export_statement' || (decl !== null && fileVar(decl));
      const n = node.childForFieldName('name');
      if (decl && ofFile && n?.type === 'identifier') {
        let value = node.childForFieldName('value');
        while (value && VALUE_WRAPPERS.has(value.type)) value = value.namedChildren[0] ?? null;
        const isFn = value !== null && FUNCTION_NODES.has(value.type);
        const bodyStart = value?.type === 'arrow_function' ? value.childForFieldName('body')?.startIndex : undefined;
        const symbol: ExtractedSymbol = {
          kind: isFn ? NODE_LABELS.function : NODE_LABELS.globalVariable,
          qualified_name: n.text,
          signature: dataSignature(decl, bodyStart),
          doc: docOf(decl),
          // A function is the whole declaration, from its `export` or its keyword (CODE_GRAPH.md, "Node labels").
          start_line: (holder === 'export_statement' ? decl.parent! : decl).startPosition.row + 1,
          end_line: (isFn ? value! : decl).endPosition.row + 1,
          body_hash: normalizedHash(node),
          exported: holder === 'export_statement' ? 1 : 0,
          parent: moduleSymbol,
          ...(isFn ? { params_json: JSON.stringify(functionParams(value!)) } : {}),
        };
        inner = isFn ? out.symbol(symbol, fnKey(value!)) : out.symbol(symbol);
        innerOwner = inner;
        if (isFn) made.set(value!.id, inner);
      } else if (decl && ofFile && n) {
        // Each name a file-level destructuring binds is a global variable (trustmybot/tmb#322), and its
        // lines are the whole declaration, shared by every name it binds. No one of those names owns
        // the calls of the value: the file does.
        const bound = new Set<string>();
        patternNames(n, bound);
        for (const each of bound) {
          out.symbol({
            kind: NODE_LABELS.globalVariable,
            qualified_name: each,
            signature: dataSignature(decl),
            doc: docOf(decl),
            start_line: decl.startPosition.row + 1,
            end_line: decl.endPosition.row + 1,
            body_hash: normalizedHash(node),
            exported: holder === 'export_statement' ? 1 : 0,
            parent: moduleSymbol,
          });
        }
      }
    } else if (t === 'for_in_statement' && scope === moduleSymbol && loopVarOfFile(node)) {
      // Each name a file-level `for (var x of …)` binds is a global variable; its lines and its
      // signature are the loop's head, up to its body.
      const head = node.childForFieldName('kind')!;
      const left = node.childForFieldName('left');
      const bound = new Set<string>();
      patternNames(left, bound);
      for (const each of bound) {
        out.symbol({
          kind: NODE_LABELS.globalVariable,
          qualified_name: each,
          signature: dataSignature(node, node.childForFieldName('body')?.startIndex),
          doc: docOf(node),
          start_line: head.startPosition.row + 1,
          end_line: (left ?? head).endPosition.row + 1,
          body_hash: normalizedHash(left ?? head),
          exported: 0,
          parent: moduleSymbol,
        });
      }
    } else if (((t === 'call_expression' || t === 'new_expression') && !importType(node)) || misreadGenericCall(node) !== null) {
      const fn = calleeOf(node);
      let callee: string | undefined;
      let receiver: string | undefined;
      let bound: Bound | undefined;
      let spec: string | undefined;
      let mark: CallMark = {};
      if (fn?.type === 'identifier') {
        const local = localBinding(fn, fn.text);
        spec = local === null ? aliasSource(fn.text) : undefined;
        bound = spec !== undefined ? 'import' : local?.bound;
        callee = local === null ? target(fn.text) : fn.text;
        if (local?.bound === 'function') receiver = String(local.line);
        if (local === null) mark = externalMark(fn.text);
      } else if (fn?.type === 'member_expression') {
        callee = fn.childForFieldName('property')?.text;
        const objectNode = fn.childForFieldName('object');
        const object = objectNode?.text;
        if (objectNode?.type === 'this' && callee !== undefined) {
          // A call on the object itself is looked up in its class and the class's parents only.
          const of = thisClass(objectNode);
          const own = of === null ? null : (of.childForFieldName('name')?.text ?? null);
          receiver = own ?? 'this';
          if (of !== null && own !== null) bound = memberOf(of, callee) === 'value' ? 'value' : 'self';
        } else if (objectNode?.type === 'identifier' && object !== undefined) {
          // A variable's type as its own scope declares it, else the name as the file binds it: the
          // resolver follows an import under a new name to its file. A variable whose type is not
          // known is a value, never the class or import its name shares.
          const type = typeOf(objectNode);
          receiver = type ?? object;
          if (type === null) bound = 'value';
          if (/^[A-Z]/.test(object) && boundValue(objectNode, object)) reference(scope, 'references', object, objectNode);
          if (callee !== undefined && localBinding(objectNode, object) === null) mark = externalMark(object, callee);
        } else receiver = objectNode && object !== undefined ? (typeOf(objectNode) ?? object) : undefined;
      }
      // A call whose callee is no name, such as `f()()` or `handlers[k]()`, is a call all the same:
      // it is named by its callee's text, read through its wrappers (unwrapCallee), and name-based
      // resolution leaves it unresolved; type-based resolution may answer it (tool.ts). Its
      // position is where its name is written, else where it starts.
      const nameNode = fn?.type === 'identifier' ? fn : fn?.type === 'member_expression' ? fn.childForFieldName('property') : null;
      out.edge(
        scope,
        t === 'new_expression' ? 'instantiates' : 'calls',
        callee ?? clip(oneLine(fn?.text ?? node.text), CALLEE_TEXT_MAX),
        node.startPosition.row + 1,
        spec ?? (callee === undefined || receiver === undefined ? null : memberHint(receiver)),
        callee === undefined ? undefined : bound,
        undefined,
        { ...mark, pos: (nameNode ?? node).startIndex },
      );
    } else if (t === 'export_statement' && node.parent?.type === 'program') {
      reexports(node, imported, out);
    } else if (t === 'import_statement') {
      const spec = node.childForFieldName('source')?.text.slice(1, -1) ?? null;
      for (const s of node.descendantsOfType('import_specifier')) {
        const n = s?.childForFieldName('name')?.text;
        if (n) out.edge(moduleSymbol, 'imports', n, node.startPosition.row + 1, spec, undefined, s!.childForFieldName('alias')?.text);
      }
      return;
    } else if (t === 'pair') {
      if (owner !== moduleSymbol) {
        const text = descriptionText(node);
        const ownerRow = out.symbols[owner];
        if (text && ownerRow) ownerRow.doc = clip(ownerRow.doc ? `${ownerRow.doc} ${text}` : text, DOC_MAX);
      }
    } else if (t === 'identifier' || t === 'shorthand_property_identifier') {
      if (inValuePosition(node) && boundValue(node, node.text)) reference(scope, 'references', node.text, node);
      if (t === 'identifier') keyRead(scope, node);
    } else if (t === 'extends_clause') {
      const base = node.childForFieldName('value');
      if (base?.type === 'identifier') reference(scope, 'instantiates', base.text, base);
    } else if (t === 'jsx_opening_element' || t === 'jsx_self_closing_element') {
      const tag = node.childForFieldName('name');
      if (tag?.type === 'identifier' && /^[A-Z]/.test(tag.text)) reference(scope, 'instantiates', tag.text, tag);
    } else if ((t === 'string' || t === 'template_string' || isPlus(node)) && !isPlus(node.parent)) {
      // SQL in a string, read whole across the `+` that joins it. A `+` of no string literal is one
      // hole as written. The constants are filled in only when the string starts like a statement or
      // with a hole a constant may fill; a string they would make too long is read with its holes.
      const holed = stringPieces(node, HOLES) ?? [{ written: SQL_HOLE, filled: SQL_HOLE, row: node.startPosition.row }];
      const written = holed.map((p) => p.written).join('');
      if (startsLikeStatement(written) || written.trimStart().startsWith(SQL_HOLE)) sqlInFilledCode(stringPieces(node, constants) ?? holed, scope, out);
    }
    if (FUNCTION_NODES.has(t)) around.set(node.id, { scope, cls, container, owner });
    // A decorator runs when the thing it decorates is defined, so its call belongs to what
    // encloses that thing: the type for a member or a member's parameter, the file for a
    // top-level type. A parameter is defined with its function, so its decorator's call
    // belongs to what encloses the function.
    const decorated = node.parent?.type === 'formal_parameters' ? around.get(node.parent.parent?.id ?? -1) : undefined;
    for (const c of named(node)) {
      if (c.type !== 'decorator') visit(c, inner, innerCls, innerContainer, innerOwner);
      else if (decorated !== undefined) visit(c, decorated.scope, decorated.cls, decorated.container, decorated.owner);
      else visit(c, scope, cls, container, owner);
    }
  };
  visit(root, moduleSymbol, null, moduleSymbol, moduleSymbol);
}
