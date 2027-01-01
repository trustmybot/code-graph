// The one contract every language of the code graph meets (trustmybot/tmb#157): a file's text
// in; its definitions, the container of each, and its references out. The build, the lookups
// and the dashboard know only this contract, never a language's own rules.
import type { Node, Parser, Tree } from 'web-tree-sitter';
import type { CopyPlaces } from './tool-kit.ts';

/**
 * The node labels, one set for every language (CODE_GRAPH.md, "Node labels"): each language
 * module maps its own syntax to them, so no kind is one language's word. A constructor and an
 * accessor are methods; an unnamed function is a function or a method marked `unnamed`. A data
 * source is the engine's own, made from the edges that reach one. A setting is a key of a settings
 * file, named by its path in the file, with no value (CODE_GRAPH.md, "Settings keys"). A selector is
 * a class or an id a stylesheet's rule selects by (CODE_GRAPH.md, "Stylesheet selectors").
 */
export const NODE_LABELS = {
  file: 'file',
  type: 'type',
  function: 'function',
  method: 'method',
  field: 'field',
  globalVariable: 'global_variable',
  dataSource: 'data_source',
  setting: 'setting',
  selector: 'selector',
} as const;

export type NodeLabel = (typeof NODE_LABELS)[keyof typeof NODE_LABELS];

export type EdgeType =
  | 'calls'
  // A name read as a value, not called (TypeScript, TSX, JavaScript and Python so far): an
  // argument, a loop's iterable, an element access's object. It ends at the variable, function or
  // class it names.
  | 'references'
  | 'imports'
  | 'instantiates'
  | 'sources'
  // From code to a script it runs in a process of its own: a shell script's, by the script's name,
  // or TypeScript's and JavaScript's, whose hint is the script's path from the file's folder.
  | 'runs'
  // From code to a file it reads as text; its hint is the file's path from the reading file's folder.
  | 'reads_file'
  | 'reads_data'
  | 'writes_data'
  | 'triggers_on'
  | 'bundles'
  | 'reads_config'
  | 'covers'
  | 'reads_field'
  | 'writes_field'
  // From the symbol that writes a type to a type it names, or to the value of a `typeof` (TypeScript
  // and TSX so far). It runs nothing.
  | 'uses_type'
  // From a file to what it re-exports: a symbol, or for a star the file it names (TypeScript, TSX
  // and JavaScript so far). It uses nothing.
  | 're_exports'
  // From a method to the trait whose implementation block it stands in (Rust). It uses nothing.
  | 'implements';

/**
 * The edges from code to a field it reads or writes (CODE_GRAPH.md, "Edges on proof"): from the
 * symbol that owns the access, as it owns a call, to the field node, made only on proof of the
 * object's class. `reads_data` and `writes_data` are a data source's, never a field's.
 */
export const FIELD_EDGES: ReadonlySet<EdgeType> = new Set<EdgeType>(['reads_field', 'writes_field']);

// A language's name, as its module in the registry gives it.
export type SourceLanguage = string;

/** A compiled parser for each language loaded, by language name. */
export type Parsers = ReadonlyMap<string, Parser>;

// Compiles the parsers of the named languages, each once per process (the graph's loader). The
// build hands it to a tool as it opens, so a tool that parses loads only the grammars it needs,
// and no language module imports the loader, whose registry imports every language module.
export type LoadParsers = (names: Iterable<string>) => Promise<Parsers>;

export interface ExtractedSymbol {
  kind: NodeLabel;
  qualified_name: string;
  signature: string;
  doc: string;
  start_line: number;
  end_line: number;
  body_hash: string;
  exported: number;
  run_order?: number;
  // A TS/JS function's or method's FunctionParams as JSON (GH 3176); absent
  // on every other kind and language.
  params_json?: string;
  // What contains it, as an index into Extraction.symbols: a function, a class
  // or the file. Absent only on the file's own 'file' row.
  parent?: number;
  // 1 on a function with no name of its own. Its owner is the nearest named
  // symbol around it, which agents' lookups name in its place.
  unnamed?: number;
  owner?: number;
  // How far a named function's bare name reaches: 'nested' inside another
  // function, 'member' when bound as an object's key or an assignment's target,
  // which no bare call names. Absent on a declaration of the file or a class.
  // 'none' on a function no call of any language names: code a store runs on its own, such as an SQL
  // trigger (CODE_GRAPH.md, "Data sources"). Like an unnamed function, it is no reference's target.
  reach?: 'nested' | 'member' | 'none';
  // The node's own language, set by the module that writes it, only when it differs from its file's
  // (CODE_GRAPH.md, "Data sources"): SQL for a trigger in a string of TypeScript. Absent on every
  // other node, which is in its file's language.
  lang?: SourceLanguage;
  // 1 on a type its language's own definition calls a class: a type whose objects are made from it
  // (a TypeScript or Python class; a Java class, enum class or record class; a C++ class, struct or
  // union). Name-based resolution resolves a construction of its name to it, read its name written as a
  // receiver's type as proof, and look a method up through its parents ("Edges on proof"). Absent
  // on any other type, such as an interface, a trait or a C struct, and on every other kind.
  makesObjects?: 1;
  // 1 on a method its language's own definition makes its class's constructor, the code a construction
  // of the class runs (a TypeScript `constructor`, a Python `__init__` or `__new__`, a Java
  // constructor, a C++ constructor named by its class's name). A construction names the class, so the
  // graph links it to the class; the dead-code listing counts a use of the class as one of its
  // constructor. Absent on every other node.
  constructs?: 1;
  // 1 on a declaration written as its file's default export, `export default function f`, which no
  // `export * from` gives (TypeScript, TSX and JavaScript). Absent on every other node.
  defaultExport?: 1;
  // A class's bases by the names its file gives them (`extends B`, `class C(B)`), which the
  // resolver looks up as the file binds them, an import under a new name included; '' for a
  // base that is no plain name, such as `extends mixin(B)`. In Python, a dotted base whose first
  // name an import at the top of the file binds is kept as written, `conf.Shop`. Absent when it
  // has none, and on every other kind.
  bases?: string[];
  // The names a class's own body binds to anything but a method (trustmybot/tmb#287): a field or
  // a signature with no body in TypeScript, an attribute in Python. Each hides a method of the
  // same name further up its parents. Absent when it has none, and on every other kind.
  fields?: string[];
  // The parameters a function hands unchanged to a database call as its SQL; absent when there are none.
  sqlParams?: ArgumentPlace[];
}

/** How a call names a parameter: by its place among the arguments, counted from 0 with no receiver, or by its name. */
export type ArgumentPlace = { at?: number; name?: string };

/** The call a string of code is passed to, by its edge's `pos`, and the string's place among its arguments. */
export type PassedString = { call: number; place: ArgumentPlace };

export interface ParamInfo {
  name: string;
  type: string | null;
  optional: boolean;
  default?: string;
}

export interface FunctionParams {
  params: ParamInfo[];
  returns: string | null;
}

/**
 * The hint of a 'writes_data' edge whose statement creates the data source it writes, such as SQL's
 * `CREATE TABLE` or `CREATE VIEW`: the write that defines the table, apart from those that change it.
 */
export const CREATING_WRITE = 'creates';

// src indexes Extraction.symbols. hint is the import specifier of an
// 'imports' edge, or the receiver of a member call: its class when the file
// types it (`C` for `obj: C` in obj.fn()), else its text (`obj`); on a
// 'writes_data' edge, CREATING_WRITE when the write creates its data source.
export interface ExtractedEdge {
  src: number;
  kind: EdgeType;
  dst_name: string;
  line: number;
  hint: string | null;
  // Where the language finds the name before the file's own names and imports
  // (trustmybot/tmb#246); absent when nothing around the reference binds it.
  bound?: Bound;
  // On an 'imports' edge, the name the import binds in the file when it is not the imported
  // name (`import { A as B }`, `from m import A as B`): a reference to `B` is looked up in the
  // file that import names, by `A` (trustmybot/tmb#287).
  local?: string;
  // 1 on a call written in the symbol it starts from: a call or a construction as the language's
  // grammar writes one, whatever its callee (trustmybot/tmb#252). Absent on every other reference,
  // such as a function passed as a value or a class a class extends.
  call?: 1;
  // On an edge to a data source (CODE_GRAPH.md, "Data sources"): the data source's kind, such as a
  // table. Its name is dst_name, '' when the code does not state one. A data source is no symbol
  // of a file: the layer holds one node of each kind and name, and edges go to it.
  data?: string;
  // On an edge to a data source: the SQL is a string passed to the call at position `call`, and is
  // none unless each function the call is proven to reach hands that parameter to a database call
  // (`sqlParams`). `place` is the argument's.
  passed?: PassedString;
  // Where the name it resolves is written: on a call, its position (CallAt), which tells two calls of
  // one name on one line apart (CODE_GRAPH.md, "Name-based and type-based resolution"); on a use that is no
  // call, such as a function passed as a value or a parent class, where that name is written, the
  // same in every parser, so the compiler's answer for that name can be matched to it.
  pos?: number;
  // On a call: where the language's lookup ends for its name, or for the name of the object it is
  // called on, when that is no definition of the repo it could resolve to.
  external?: ExternalLookup;
  // On a call: the one symbol of the same file the language's own lookup proves it goes to, as an
  // index into Extraction.symbols. That symbol is its target, with no lookup by name; absent when the
  // language's rules prove none.
  target?: number;
  // 1 on a name written as a call inside a macro's input, which the parser cannot see as code
  // (CODE_GRAPH.md, "Inside a macro, the tool says what is a call"). The language's tool says
  // whether it is a call, and one it answers as another symbol is dropped; with no answer, it is a
  // call that is unresolved, with a may edge to `target`, here a candidate and no proof.
  inMacro?: 1;
  // What the proof of an edge in Rust rests on beyond its file, as bits; absent when on neither. Where
  // one does not hold, the edge is not proven.
  // The bit of value 1: that no `include!` takes the file in. The file gives the name in some builds alone, by an
  // item or a `use` under `cfg`, and no other scope of the file may give it in the rest, but the
  // module that takes the file in may.
  // The bit of value 2: that the macros the file assumes to be the standard library's are, since another macro of
  // the name may declare the name.
  unlessIncluded?: 1 | 2 | 3;
  // On a 'reads_config' edge (CODE_GRAPH.md, "Settings keys"): the path of the key the code reads,
  // outermost part first, in the settings file `hint` names as an import of that file writes it.
  // dst_name is the path's name as a setting is named. The build resolves it to that key of the
  // file, else the deepest key above it that is one; with neither, no edge is made.
  // In Python, on an edge that names a member of a dotted name, the module that name may be: a
  // module as an import writes it, then each name looked up from there, ['pkg', 'conf'] for `conf`
  // under `from pkg import conf`; on an `import` statement's edge, the module the statement binds.
  // On a call in Rust of a name the file's own scopes do not prove, the module that may declare it,
  // from the file's own module or the crate's root, `self::rates`, then its name there.
  // On a use of a field in Rust, the path of the type that declares the field, with the `hint` and
  // the `bound` a use of that type has.
  key?: string[];
  // On a call of a holder, a parameter or a class's field, the default value the file gives it: a
  // call that nothing resolves may run it, since the holder can be given another value. `value` is
  // the default as a name read as a value where it is written; `rule` is the may edge rule that
  // reads such a holder in type-based resolution.
  held?: { rule: MayEdgeRule; value: ExtractedEdge };
  // In Python, on a use of a name the module binds to more than one thing, where no one of them is
  // proven to hold: each that may. The edge itself then proves nothing.
  several?: Meaning[];
  // 1 on an 'instantiates' edge that is no call expression where a class's body makes the object
  // outside a method, such as a JSX element in a field initializer. It records a state as a call
  // does, and no tool is asked about it. So a class's `extends` clause is its one 'instantiates' edge
  // with no state.
  made?: 1;
  // 1 on a 'uses_type' edge a heritage clause writes: a class's `implements`, or the `extends` of an
  // interface. The graph stores it with the hint `<heritage>`, so a reader tells the types a class
  // implements from those it only names.
  heritage?: 1;
  // 1 on an 'imports' or a 're_exports' edge whose statement says it takes a type alone and loads no
  // code: `import type` in TypeScript, an import under `if TYPE_CHECKING:` in Python. It is read
  // from the syntax, never from how the name is used.
  typeOnly?: 1;
  // 1 on a 'reads_field' edge in Python whose attribute gives no value: a loop's, a comprehension's
  // or a `with`'s target, a callee in parentheses, or a name in an annotation. It is an access of a
  // field all the same, and no use of a method.
  noValue?: 1;
}

// Where a call's lookup ends outside the file's own definitions (trustmybot/tmb#252):
// - builtin: `name` is one of the language's built-ins, and nothing around the call or in the
//   file binds it; on `x.f()`, the built-in `x` declares a callable `f`;
// - import: the name, or the object it is called on, is an import of `module`, as the file writes
//   it, and not one relative to the file. The resolver decides whether that module is a package
//   outside the repo, so external: by the repo's import settings, or, when `searched` is given, by the paths at
//   which the language finds the module in any folder it searches (`a/b.py`; a folder ends in
//   `/`): external only when no file of the repo is at one of them.
export type ExternalLookup = { kind: 'builtin'; name: string } | { kind: 'import'; module: string; searched?: readonly string[] };

/** What a call edge adds to a reference. */
export type CallMark = { external?: ExternalLookup; target?: number };

// A call edge's mark and its position: the offset in the file's text, in UTF-16 code units as the
// parser reports it, where the name it calls is written, else, when it calls no name, where the
// call starts. A name is one token, so its place is the same in every parser of the language,
// whatever each makes of the operators around it, and no two calls share it.
// `inMacro` marks a name written as a call in a macro's input (ExtractedEdge.inMacro).
export type CallAt = CallMark & { pos: number; inMacro?: 1 };

// How a name is bound around a reference, the first place the language looks:
// - function: a function or class declared in a function or block around it,
//   and `hint` is the line its symbol starts on, the one target it may have;
// - value: anything else there, such as a parameter, a variable or a class's
//   field; it is no function of the repo, so it is never resolved;
// - import: an import made inside the function around it, or a TypeScript
//   `import { A as B }` alias (trustmybot/tmb#242), and `hint` is that
//   import's module. On an 'imports' edge, the import is one made inside a
//   function, which holds only there;
// - self: a call on the object itself (`this`, `self`, `cls`), and `hint` is
//   its class; only that class and its parents are looked in;
// - loaded: a name the code takes from a module it loads by a call, `import(p)` or `require(p)`:
//   `hint` is the module, dst_name its export, and `local` the name the code writes, absent on a
//   member of the module;
// - loaded-variable: the same, held by a variable of the file itself, which the name is when the
//   module gives no definition of the repo;
// - package: a Go name read as a value or called that the file does not declare and its package may, or with
//   `hint` the package it imports by that name; package-operand is the same of a selector's operand,
//   which may be an import's name, and package-element of `f` in `f[x]()`, a read only of a
//   variable and a call only of a generic function;
// - typeof: a 'uses_type' edge whose name is a value's, as in `typeof CONFIG`.
export type Bound = 'function' | 'value' | 'import' | 'self' | 'loaded' | 'loaded-variable' | 'package' | 'package-operand' | 'package-element' | 'typeof';

// One thing a Python module binds a name to: the function or class of the file on `line`, what
// `from module import name` gives, a module itself, or a value assigned to it.
export type Meaning =
  | { is: 'defined'; line: number }
  | { is: 'imported'; name: string; module: string }
  | { is: 'module'; module: string }
  | { is: 'value' };

// A name a file gives other files (trustmybot/tmb#233), which the resolver follows to the
// declaration: in TypeScript and JavaScript every exported name, in Python those the file does not
// declare. `source` is a module specifier as the file
// writes it.
// - name: `name` is `original` from `source`, or the file's own `original` when `source` is null;
//   `target`, for a function written in place, is the row of the one symbol it is;
// - held: `name` is what the module `source` exports as a whole (its own name `export=`), which the
//   file's variable `original` holds, or that variable when the module names no such symbol;
// - star: every name of `source` that the language's star rule gives;
// - namespace: `name` is the whole module `source`, as `export * as name from` makes it;
// - all: a Python module's `__all__`, its names when it is a plain list or tuple of strings,
//   null when code builds it;
// - settled: `name` is one a Python module's top binds to more than one thing; `line` is that of the
//   function or class it is once the module has run, left out when no one definition is proven;
//   `may` then holds each thing it may be;
// - item: what a module of a Rust file has under `name`, for the reads of other files. `module` is
//   the path of an inline module, '' for the file's own, and the name `self` is that module itself.
//   `is` says what the name gives (RustModuleItem);
// - placed: a file a Rust `mod` line may make a module of at a place the lookup does not follow:
//   `path` as a `#[path]` attribute writes it, or as the line of a macro's input implies it.
//   `module` as in item, an inline module that a `#[path]` moves by that path; `in_macro` when no
//   `mod` line or `#[path]` of one writes it, but a macro's input or another attribute;
// - loads: a line `mod a;` of a Rust file, one for each place some build may look for its file at:
//   `path` is the file a `#[path]` names (`by_path`), else the module's place, `a` for `a.rs` and
//   `a/mod.rs`; it starts at the folder of the file's child modules, or with `beside` at the file's
//   own folder; `in_test` when only a test build takes the module from there;
// - macro: the module `module` of a Rust file calls a macro in an item's place, which may write a
//   `mod` line of any name; `module` as in placed, and `by_path` when a
//   `#[path]` moves it; `includes` is the file an `include!` takes in, a path from the file's folder;
// - included: a Rust file takes in the file at `path`, from its own folder, by an `include!` in any place;
// - header: what a C or C++ file declares, includes and defines as macros, and the members of its
//   types, for the lookup of a type's name or of a field in it and in each file that includes it
//   (HeaderFacts in rust/extract/src/contract.rs).
export type ExtractedExport =
  | { kind: 'name'; name: string; original: string; source: string | null; target?: number }
  | { kind: 'held'; name: string; original: string; source: string }
  | { kind: 'star'; source: string }
  | { kind: 'namespace'; name: string; source: string }
  | { kind: 'all'; names: string[] | null }
  | { kind: 'settled'; name: string; line?: number; may?: Meaning[] }
  | { kind: 'item'; module: string; name: string; is: RustModuleItem }
  | { kind: 'placed'; module: string; path: string; in_macro?: true }
  | { kind: 'loads'; path: string; by_path: boolean; beside: boolean; in_test: boolean }
  | { kind: 'macro'; module: string; by_path: boolean; includes?: string }
  | { kind: 'included'; path: string }
  | { kind: 'header'; cpp: boolean; includes: unknown[]; names: unknown[]; nominated: unknown[]; macros: string[]; members?: unknown[] };

// What a name of a Rust module is:
// - value: the row of a function, a tuple struct, a `const` or a `static`, on proof;
// - file: a module written in a file of its own, `mod m;`;
// - inline: a module written with a body, `mod m { … }`;
// - used: what a `use` brings in, `original` of the module `source`;
// - unproven: in some build the module of the name may be another one or none, as under `cfg`, or it
//   is in the file a `#[path]` attribute names; under the name `self`, the whole file is under `cfg`;
// - conditional: some build leaves out what the file's own module has under the name, and nothing else
//   written there may give it then; an `include!` that takes the file in may;
// - entry: under the name `main`, the file may hold the `main` a binary starts at;
// - open: under the name `self`, a glob import or a macro of the module may give a name where the file
//   of one of its `mod` lines is left out.
export type RustModuleItem =
  | { value: number }
  | 'file'
  | 'inline'
  | { used: { source: string; original: string } }
  | 'unproven'
  | 'conditional'
  | 'entry'
  | 'open';

/**
 * One column of a table's shape, as a statement states it (CODE_GRAPH.md, "A database's
 * entity-relationship diagram"): its name as the language gives it, its type as written ('' when
 * none is), whether it says NOT NULL, and whether it is part of the primary key.
 */
export type ShapeColumn = { name: string; type: string; notnull: boolean; primary: boolean };

/** A foreign key a statement states: its own columns, the table it references and the columns it references there, [] when none are written. */
export type ShapeForeignKey = { columns: string[]; table: string; referred: string[] };

/**
 * What one statement states about a table's shape, at `line` of its file: a creating statement's
 * columns in order and its foreign keys, or the columns and foreign keys an alteration adds, and
 * whether it also changes the table in a way not given (`reshapes`). It is no symbol and no edge:
 * the build stores it apart, for the diagram of a database.
 */
export type ExtractedShape = { line: number; passed?: PassedString } & (
  | { op: 'create'; table: string; columns: ShapeColumn[]; foreign: ShapeForeignKey[] }
  | { op: 'alter'; table: string; columns: ShapeColumn[]; foreign: ShapeForeignKey[]; reshapes: boolean }
);

export interface Extraction {
  symbols: ExtractedSymbol[];
  edges: ExtractedEdge[];
  // Absent when there are none.
  exports?: ExtractedExport[];
  // Statements the language's parser could not read, each of which gave no edge (CODE_GRAPH.md,
  // "Data sources"); absent when there are none.
  statementsNotRead?: number;
  // The table shapes the file's statements state, in the order they are written; absent when there are none.
  shapes?: ExtractedShape[];
  // The `const`s a TypeScript or JavaScript file exports whose value may be a path or a part of one, by
  // the name the file declares each under; absent when there are none. The value is what the path is
  // made of, as rust/extract/src/typescript/paths.rs writes it: a parse is kept by the file's own text,
  // so a part another file gives stays the name of an import until every file of the commit is read.
  constants?: { name: string; value: unknown }[];
  // For each path of a load that other files give a part of, what the references are when it stays
  // unknown: the `count` edges from the `at`th on give way to `edges`. Absent when there are none.
  unfinished?: { path: string; changes: { at: number; count: number; edges: ExtractedEdge[] }[] }[];
}

// Gathers one file's symbols and references as a language's rules find them.
export class Collector {
  readonly symbols: ExtractedSymbol[] = [];
  readonly edges: ExtractedEdge[] = [];
  readonly exports: ExtractedExport[] = [];
  readonly shapes: ExtractedShape[] = [];
  statementsNotRead = 0;
  private readonly byKey = new Map<string, number>();

  // A symbol seen again under the same key is the same row: by default its
  // kind and name, so an interface and its merged declarations are one; a
  // function or a class passes its own place, so two that share a name stay two.
  symbol(s: ExtractedSymbol, key = `${s.kind}\u0000${s.qualified_name}`): number {
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    this.symbols.push(s);
    this.byKey.set(key, this.symbols.length - 1);
    return this.symbols.length - 1;
  }

  // An edge to a data source of this kind and name ('' when the code does not state it). `hint` is
  // the edge's detail: CREATING_WRITE on a write whose statement creates the data source.
  dataLink(src: number, kind: EdgeType, data: string, name: string, line: number, hint: string | null = null): void {
    this.edges.push({ src, kind, dst_name: name, line, hint, data });
  }

  // `at` is where a use that is no call writes its name; a call's place is in `call`.
  edge(src: number, kind: EdgeType, dstName: string, line: number, hint: string | null = null, bound?: Bound, local?: string, call?: CallAt, at?: number): void {
    this.edges.push({
      src,
      kind,
      dst_name: dstName,
      line,
      hint,
      ...(bound ? { bound } : {}),
      ...(local ? { local } : {}),
      ...(call
        ? {
            call: 1 as const,
            pos: call.pos,
            ...(call.external ? { external: call.external } : {}),
            ...(call.target !== undefined ? { target: call.target } : {}),
            ...(call.inMacro ? { inMacro: call.inMacro } : {}),
          }
        : at !== undefined
          ? { pos: at }
          : {}),
    });
  }

  // A read of the key `key` of the settings file the specifier `file` names (ExtractedEdge.key);
  // `name` is the key's name as a setting is named, `at` where the read is written.
  settingRead(src: number, file: string, key: readonly string[], name: string, line: number, at: number): void {
    this.edges.push({ src, kind: 'reads_config', dst_name: name, line, hint: file, pos: at, key: [...key] });
  }

  export(e: ExtractedExport): void {
    this.exports.push(e);
  }

  // A table's shape a statement at `line` states (ExtractedShape).
  shape(s: ExtractedShape): void {
    this.shapes.push(s);
  }
}

// One file, as a language's rules receive it. `root` is its syntax tree when the language has
// a grammar, else null. `module` is the file's own row, the container of what the rules find
// at its top level.
export interface SourceFile {
  relPath: string;
  src: string;
  root: Node | null;
  module: number;
}

export interface LanguageModule {
  // Its name: the `lang` of each file of it in the graph.
  name: string;
  // The languages of GitHub Linguist's list it reads, by Linguist's names (trustmybot/tmb#154):
  // a file is read by the module whose language Linguist settles the file on.
  linguist: readonly string[];
  // The file endings that are its own, lower case with the dot. An ending belongs to one module.
  // A file Linguist's rules leave several languages is read by the module that owns its ending,
  // when that module reads one of them; with no owner it is not parsed (CODE_GRAPH.md, edge cases 1
  // and 2).
  endings: readonly string[];
  // Dialects Linguist names apart that it reads too, in a file with one of its own endings: a
  // dialect's other endings are not read.
  dialects?: readonly string[];
  // Whether a file of its language only declares what another file runs, such as a stub: it is
  // kept as a file of that language with no symbols (trustmybot/tmb#390).
  declarationsOnly?(relPath: string): boolean;
  // The path of its embedded tree-sitter grammar; absent for a language read by patterns.
  grammar?: string;
  // Its comment marker, for the file's leading comment: `#` or `--`, or `//` and `/* */`.
  comment: 'hash' | 'slash';
  // Whether a file's text is machine-minified, so it is kept as a file but not parsed
  // (trustmybot/tmb#232); absent when the language has no minified form.
  minified?(text: string): boolean;
  // How it parses a file, when not with one plain parse: the tree and the text it was parsed
  // from, which keeps every line and column of the file's own text.
  parse?(parser: Parser, src: string): { tree: Tree; src: string } | null;
  extract(file: SourceFile, out: Collector): void;
  // 1 on a settings format, whose files hold keys and no code (CODE_GRAPH.md, "Settings keys"): no
  // call of its files waits on a tool, so no note names it a language with no tool.
  keysOnly?: 1;
  // The language's own tool, which makes the edges of its calls when a repo asks for it (type-based resolution,
  // trustmybot/tmb#311); absent for a language with no tool, whose edges are always made by
  // name-based resolution. Languages that share one tool name the same object, so one program reads them all.
  tool?: LanguageTool;
}

// A node of the graph a tool may resolve a call to: its file, its own name and its lines. Its index
// in ToolInput.nodes is how an answer names it.
export interface ToolNode {
  path: string;
  name: string;
  start: number;
  end: number;
}

// A call the graph holds, as the built-in parser found it: its file, its position (CallAt) and
// the name it calls. `inMacro` is set on a name written as a call in a macro's input, which the
// parser cannot see as code: the tool says whether it is a call (ExtractedEdge.inMacro).
export interface ToolCall {
  path: string;
  pos: number;
  name: string;
  inMacro?: true;
  // Set on a member read as a value and not called, `x.f`, which the TypeScript compiler alone is
  // asked about: the answer is the one a call of that member written there gets, with no may edges,
  // but that of an accessor with a getter and a setter is its getter, and that of a member proven to
  // hold no function is `{ call: false }`.
  read?: true;
}

// What a repo gives its tool: the text of every file of the tool's languages at the commit, the
// project's settings files at the commit (package.json, tsconfig.json, … and each file the tool
// reads besides, LanguageTool.reads), any other file of the commit read when the tool asks for it
// by its path (a settings file another one names), the graph's nodes in those files and the
// graph's calls in them.
export interface ToolInput {
  files: ReadonlyMap<string, string>;
  configs: ReadonlyMap<string, string>;
  read(path: string): string | undefined;
  nodes: readonly ToolNode[];
  calls: readonly ToolCall[];
  // The graph's field nodes in those files and the accesses of a field the parser found, an
  // attribute read or written (ExtractedEdge of kind 'reads_field' or 'writes_field'), each at its
  // name; absent for a language whose files hold none. A tool that answers them does so through
  // OpenedTool's `accessed`.
  fields?: readonly ToolField[];
  accesses?: readonly ToolCall[];
  // Told the file whose calls the tool goes on to answer, and null when it answers none, so that a
  // process that dies is known to have died on that file; absent when no one asks.
  answering?(path: string | null): void;
}

// A field node of the graph a tool may resolve an access to: its file, the qualified name of the
// class that holds it, its own name, and the lines its declaration spans, from 1. Its index in
// ToolInput.fields is how an answer names it.
export interface ToolField {
  path: string;
  holder: string;
  name: string;
  start: number;
  end: number;
}

// The tool's answer for one access of ToolInput.accesses (CODE_GRAPH.md, "Edges on proof"): the
// fields it proves the access reaches, by index in ToolInput.fields, and the accessors it proves the
// access runs instead, a property's methods, by index in ToolInput.nodes. `methods`, absent when there
// are none, lists the methods, no accessors, it proves a read in Python gives as a value, by index in
// ToolInput.nodes. All empty when the tool proves none: the access makes no edge. `outside` is set when
// the tool finds that all a read in Python reaches is outside the repo, and absent when it does not
// state that.
export type AccessAnswer = {
  fields: readonly number[];
  accessors: readonly number[];
  methods?: readonly number[];
  outside?: true;
};

// The tool's answer for one call (CODE_GRAPH.md, "Name-based and type-based resolution"): resolved to each node, by
// its index in ToolInput.nodes, of the declarations the language proves the call can go to, one or
// more (trustmybot/tmb#344); else external, or unresolved. For a name in a macro's input
// (ToolCall.inMacro), `{ call: false }` says the tool does not answer it as a call: it is dropped. So
// is a member read as a value (ToolCall.read) with that answer: what it reads holds no function.
// `may` lists the call's may edges (CODE_GRAPH.md, "Edges on proof"): each node, by its index in
// ToolInput.nodes, that the code allows as a target and no proof picks, grouped by the rule that
// made them, one group per rule. Beside must edges, on a call that stays unresolved, or on an
// external call, such as a method declared outside the repo that repo code overrides; absent when
// the call has none.
// `{ call: 'own' }` says the call is proven to run code of the named symbol it is written in, such as
// a local closure (CODE_GRAPH.md, "A call proven to run code of its own named symbol is resolved, with
// no edge"): it is resolved, its target is that symbol, and no edge is drawn. Like `{ call: false }`,
// it has no may edges.
// `{ call: 'unanswered' }`, for a name in a macro's input, says the tool has no answer, as when it
// cannot expand the macro: the name is answered as name-based resolution answers it.
// An unresolved answer may say why it has no target (UnresolvedReason, CODE_GRAPH.md, "The three states
// of a call site"); absent when the tool does not state one. A reason is never a target.
export type ToolAnswer =
  | ({ nodes: readonly [number, ...number[]] } & MayEdges)
  | ({ state: 'external' } & MayEdges)
  | ({ state: 'unresolved'; reason?: UnresolvedReason } & MayEdges)
  | { call: false | 'own' | 'unanswered' };

/**
 * Why an unresolved call has no target, from the tool's own facts at the call (CODE_GRAPH.md, "The
 * three states of a call site"), one closed set for every language:
 * - indirect: the callee is a value that holds a function (a parameter, a local, a member, a
 *   destructured name, the result of a call), so which function runs is decided at run time;
 * - untyped-receiver: the callee is a member of a value the tool has no type for;
 * - no-declaration: the tool gives no declaration for the callee's name;
 * - tool-error: the tool fails or reports an error at the call, so its answer is not trusted;
 * - ambiguous: the tool gives several declarations and no proof picks one;
 * - outside-type-only: the callee's only declaration is a type outside the repo, which does not say
 *   whose code runs;
 * - outside-produced: the called value was produced by code outside the repo, the result of an
 *   outside call or a parameter of a function handed in place to one, and no declaration of the repo
 *   says which function it is. Not external: outside code can hand back a function the repo gave it.
 */
export const UNRESOLVED_REASONS = ['indirect', 'untyped-receiver', 'no-declaration', 'tool-error', 'ambiguous', 'outside-type-only', 'outside-produced'] as const;

export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

/** How an unresolved call whose language states no reason is counted in a split by reason. */
export const REASON_NOT_STATED = 'not-stated';

// The name of a rule that makes may edges (CODE_GRAPH.md, "Edges on proof"), which each may edge it
// makes carries. Each language's tool names its own rules, a framework's among them, so this
// contract lists none: a tool checks its rules' names are not empty and are unique when it starts.
export type MayEdgeRule = string;

// The may edges one rule made at a call: each node, by its index in ToolInput.nodes, at least one.
export type MayEdgeGroup = { rule: MayEdgeRule; nodes: readonly [number, ...number[]] };

// A call's may edges, by the rule that made them; absent when it has none.
export type MayEdges = { may?: readonly MayEdgeGroup[] };

// How many may edges a call has: each node one of its groups names, counted once.
export const mayCandidates = (may: readonly MayEdgeGroup[]): number => new Set(may.flatMap((g) => g.nodes)).size;

// A language's own tool, opened for one repo with the copy the find order found (CODE_GRAPH.md,
// "Where a language's tool comes from"); one that cannot run in the repo says why. Opening may wait
// (a tool that loads its own parts first); answering does not.
export interface LanguageTool {
  // What it is, for a reader.
  name: string;
  // Where its copy comes from: the facts the find order reads.
  copy: ToolCopy;
  // The files of the commit the tool reads besides its languages' own, such as its settings files
  // or the language's stubs; absent when it reads none.
  reads?(path: string): boolean;
  // `copyPlaces` are the machine's places of the program that builds the graph (machinePlaces()
  // when not given): a tool that reads the PATH or keeps files in the state folder reads them there.
  open(repoDir: string, found: FoundCopy, loadParsers: LoadParsers, copyPlaces?: CopyPlaces): OpenedTool | Promise<OpenedTool>;
  // What its answers rest on beyond the commit and the copy (CODE_GRAPH.md: "A type-based graph is stale
  // when the tool or the installed packages change", trustmybot/tmb#325), made again at each read
  // of a layer it built: a change makes the layer stale. `places` are where it read the repo's
  // installed packages, as its answer gave them (OpenedTool), [] when it did not run. It reads only
  // what says what is installed, never the packages' code, and runs no code of the repo.
  // `copyPlaces` are as open's.
  builtWith(repoDir: string, places: readonly string[], found: FoundCopy, copyPlaces?: CopyPlaces): BuiltWith;
  // The program code-graph builds, from source it carries, to run the tool with the copy found, kept in the
  // tools folder of the state folder given (CODE_GRAPH.md, "Go's helper is built once"); absent for
  // a tool that needs none, null when the copy does not say what it would build. It builds nothing.
  helper?(found: FoundCopy, stateDir: string): BuiltHelper | null;
}

// The repo's installed packages a tool's answers rest on, at the places it read them, as one text.
export type BuiltWith = { packages: string };

// A program code-graph builds from source it carries to run a tool: its name; its key, a digest of all its
// build rests on, which a new key builds again; its source's digest; the tool, as it names its own
// version, that builds it; where it is kept; and whether it is built there yet.
export type BuiltHelper = { name: string; key: string; source: string; builtBy: string; path: string; built: boolean };

/**
 * Whose copy of a tool is used (CODE_GRAPH.md, "Where a language's tool comes from"): the one a
 * setting names, the user's own, or the program's own, named by the program's name (CopyPlaces.program,
 * "code-graph" for the code-graph command). A layer records it, so an embedding program's own copy
 * keeps the name that program's layers were built with.
 */
export type Whose = 'setting' | 'user' | (string & {});

/**
 * The copy the find order found: whose it is, where it is (its program, or the folder of a package
 * code-graph loads), and its version as it reports it. `note` says why the user's copy was passed over.
 */
export type FoundCopy = { whose: Whose; path: string; version: string; note?: string };

/**
 * A tool's facts for the find order, kept in its language's module:
 * - a program the find order looks for: its file's name; how a reader names it; the arguments that
 *   make it report its version, and the environment it runs in; its report from its output; the
 *   lowest version code-graph supports, for a reader, and whether a report is at or above it; the folders
 *   besides PATH where the language's own installer puts the user's copy; whether code-graph keeps a copy
 *   of it in its tools folder, which it never does for a language's own command; and the pinned
 *   release code-graph installs that copy from;
 * - a library: a package code-graph loads into its own program, used only from code-graph's tools folder and
 *   only at its pin, never a copy of the user's, so one code-graph gives one answer: the package's name,
 *   which its folder in the tools folder takes; how a reader names it; the files the copy must
 *   hold, from its folder; and the pinned release, whose version is the one code-graph uses.
 */
export type ToolCopy =
  | {
      program: string;
      what: string;
      versionArgs: readonly string[];
      env?: Readonly<Record<string, string>>;
      report(output: { stdout: string; stderr: string }): string;
      lowest: string;
      supported(report: string): boolean;
      userPlaces?(): string[];
      programInstalls: boolean;
      release?: ToolRelease;
    }
  | { library: string; what: string; holds: readonly string[]; release: ToolRelease };

/**
 * The release of a tool code-graph installs (CODE_GRAPH.md, "An install is asked for, checked, and never
 * part of a read"), pinned in its language's module: its version; the tool's own release page; by
 * machine (`<os>-<arch>`, as the running program names them), the asset's address there, its
 * digest, which code-graph carries, and how the program is laid out in it; and the one asset for every
 * machine, for a tool that is the same on each, such as a package of JavaScript.
 */
export type ToolRelease = { version: string; page: string; assets: Partial<Record<string, ReleaseAsset>>; everyMachine?: ReleaseAsset };

/**
 * One asset of a release, and its digest: a sha256 in hex, or a sha512 in base64, as a package
 * registry gives a package's integrity. `gzip`: the program itself, compressed. `zip` and `tgz` (a
 * gzipped tar, as a package registry packs a package): a folder; every file under `from` in the
 * archive goes under `to` in the tool's own folder, so the files the tool reads keep the places the
 * release gives them.
 */
export type ReleaseAsset = { url: string; archive: { format: 'gzip' } | { format: 'zip' | 'tgz'; from: string; to: string } } & ({ sha256: string } | { sha512: string });

// A node a tool finds that the parser cannot (CODE_GRAPH.md, "Type-based resolution per language"):
// a function only a macro's expansion defines. With `node`, the parser's node at that index of
// ToolInput.nodes, the macro call read as a function, takes the tool's name and kind, on its own
// lines; else a new node in the file `path`, over its lines from 1. Its name is qualified with `.`.
export type MadeNode =
  | { node: number; name: string; kind: 'function' | 'method' }
  | { path: string; name: string; kind: 'function' | 'method'; start: number; end: number; signature: string };

// A tool that runs may still tell the reader something its answers rest on, such as a setting of
// the repo it could not follow: `note` adds it to the answer's freshness, as a part of the layer's
// note the user can act on (NoteKind "actionable" in build.ts).
// `readFrom` names the places it read the repo's installed packages from, which
// LanguageTool.builtWith reads again.
// `made` gives the nodes it found that the parser cannot (MadeNode), which the type-based layer holds.
// `accessed` gives its answer for each access of ToolInput.accesses, in order (AccessAnswer); a tool
// that never calls it answers no access, and the built-in rules' field edges stand. `unanswered`
// gives, by index, the accesses it has no answer for, whose edges the built-in rules decide.
// A tool that runs as its own program, talked to while it works, answers later: `answer` may return
// a promise. A tool that learns only from the commit's settings that it cannot run, such as pyright
// finding no Python environment the project's config allows, answers `unavailable` with why: it
// gives no answer, and the built-in rules' links stand.
export type OpenedTool =
  | {
      answer(
        input: ToolInput,
        note: (text: string) => void,
        readFrom: (places: readonly string[]) => void,
        made?: (nodes: readonly MadeNode[]) => void,
        accessed?: (answers: readonly AccessAnswer[]) => void,
      ): ToolAnswer[] | { unavailable: string } | Promise<ToolAnswer[] | { unavailable: string }>;
    }
  | { unavailable: string };
