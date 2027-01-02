//! The contract every language of the code graph meets, as src/languages/contract.ts gives it: a
//! file's definitions and its references out. Fields serialize in the TypeScript objects' key order
//! and an optional field is left out when absent, so the JSON text is the TypeScript side's.
use serde::{Deserialize, Serialize};

use crate::typescript::paths::Value;

/// The node labels a language module writes (`NODE_LABELS`).
pub mod labels {
    pub const FILE: &str = "file";
    pub const TYPE: &str = "type";
    pub const FUNCTION: &str = "function";
    pub const METHOD: &str = "method";
    pub const FIELD: &str = "field";
    pub const GLOBAL_VARIABLE: &str = "global_variable";
    pub const SETTING: &str = "setting";
    pub const SELECTOR: &str = "selector";
}

/// The `bound` of a name the code takes from a module it loads by a call, `import(p)` or
/// `require(p)`: `hint` is the module and `dst_name` its export, looked up as an import's.
pub const LOADED: &str = "loaded";
/// The same, of a name a variable of the file itself holds, `local`: when the module gives no
/// definition of the repo, the name is that variable.
pub const LOADED_VARIABLE: &str = "loaded-variable";
/// The `bound` of an access of a field on a class or a namespace itself, `Cart.count`, in TypeScript
/// and JavaScript: `hint` names it, and its members are its `on_type` ones.
pub const ON_TYPE: &str = "type";
/// The hint of an `imports` edge whose module's path cannot be known from the file, and of a `runs` edge
/// whose process gets arguments that cannot; its `dst_name` is the text of the path or the arguments. No package name or relative path is spelled so.
pub const UNKNOWN_PATH: &str = "<unknown path>";
/// The kind of an edge to a script something runs in a process of its own. With a `hint`, the path
/// of the script from the file's folder, it is made only when that file is a program of the repo;
/// with none, as a shell script writes it, `dst_name` is the script's file name.
pub const RUNS: &str = "runs";
/// The kind of an edge to a file the code reads as text; `hint` is its path from the file's folder.
pub const READS_FILE: &str = "reads_file";
/// The kind of an edge from the symbol that writes a type to a type it names. It has a `target` when
/// the file declares the type; else `hint` is the module it is imported from and `key` the names that
/// lead to it from there, as an import's. In Go `hint` is the package's name and `bound` is
/// `PACKAGE_NAME`. In Python the edge is bound as `import` when a `from` import gives the first of
/// `key`, and that one is an attribute of the module when not. In Java and in C there is no `hint`:
/// see `ExtractedEdge::java` and `ExtractedEdge::c`.
pub const TYPE_USE: &str = "uses_type";
/// The `bound` of a use of a type that names a value, `typeof CONFIG`: its target is the value.
pub const TYPE_USE_OF_VALUE: &str = "typeof";
/// The hint the graph stores on a use of a type a heritage clause writes (`ExtractedEdge::heritage`).
/// No module has it: a specifier holds no `<`.
pub const HERITAGE: &str = "<heritage>";
/// The kind of an edge from a method or an associated type to the trait whose implementation block, `impl Trait for Type`,
/// it stands in, in Rust; it finds the trait as a `TYPE_USE` does. The graph keeps one that proves no
/// trait too, with no end: a method with no such edge stands in no trait's block. It uses nothing.
pub const IMPLEMENTS: &str = "implements";
/// The kind of an edge from markup to a class or an id it names as text, which a stylesheet's rule
/// may select by. `dst_name` is the name with its selector's mark, `.card` or `#main`. With a
/// `local`, the name is read from what the file's import of a stylesheet binds under that name,
/// `styles.card`, and means that stylesheet's selector alone. With `bound` as `SELECTOR_KEY`, the
/// name may be no class.
pub const SELECTOR_USE: &str = "uses_selector";
/// The `bound` of a class that is the key of an object passed to a call, `f({ active: on })`: the
/// call may take the key for an option of its own, so it proves no use.
pub const SELECTOR_KEY: &str = "key";
/// The kind of an edge for an import that binds no name, `import "./site.css"`: `hint` is the
/// module as written. It says which stylesheets a file loads, and makes no edge of its own.
pub const UNBOUND_IMPORT: &str = "imports_unbound";
/// The name an import or a re-export of a module as a whole carries, `import * as m from` or
/// `export * from`: no declaration has it, so the edge ends at the module's file.
pub const WHOLE_MODULE: &str = "*";
/// The kind of an edge from code that reads a module as a whole, `m[key]` or `f(m)`, where any export
/// may be the one used. `hint` is the module as written, and `dst_name` is `WHOLE_MODULE` or, for a
/// name imported from there, the name it is exported under, which may be a module too. The graph
/// stores a may edge to each export, and never this one.
pub const WHOLE_READ: &str = "reads_module";
/// The kind of an edge from a file to what it gives other files from another module, as
/// `export { a as b } from "./m"` or `export * from "./m"` writes it. `dst_name` is the name the
/// module gives it under, or `WHOLE_MODULE`, and `hint` the module as written. It uses nothing.
pub const RE_EXPORT: &str = "re_exports";

/// The kind of an edge from a Go file to the package it is in: `dst_name` is its package clause's
/// name, and `hint` its build constraint as written, when it has one. It makes no edge of its own.
pub const GO_PACKAGE: &str = "in_package";
/// The kind of an edge from a Go file to a package it imports: `dst_name` is the import path and
/// `local` the name the import gives it. It makes no edge of its own.
pub const GO_IMPORT: &str = "imports_package";
/// The `bound` of a Go name read as a value or called that the file does not declare, which the package may:
/// the file's own, or with a `hint` the one the file imports by that name.
pub const PACKAGE_NAME: &str = "package";
/// The same, of a selector's operand, which may be the name of an import instead.
pub const PACKAGE_OPERAND: &str = "package-operand";
/// The same, of `f` in `f[x]()`: a variable an element of which is called, and so read and not
/// called, or a generic function, which is called and not read.
pub const PACKAGE_ELEMENT: &str = "package-element";
/// The `bound` of a use of a Rust type that only a glob import of the module it is written in may give:
/// its `hint` is that module, and its `key` the name.
pub const BY_GLOB: &str = "glob";
/// The `bound` of a Go name, or of a member with the value it is of as its `hint`, that no rule of the
/// file or the package proves, but which may name something at package level or a method: Go's type
/// checker alone answers it.
pub const PACKAGE_UNPROVEN: &str = "package-unproven";

/// One definition of a file (`ExtractedSymbol`), with the fields the languages ported so far write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ExtractedSymbol {
    pub kind: String,
    pub qualified_name: String,
    pub signature: String,
    pub doc: String,
    pub start_line: u32,
    pub end_line: u32,
    pub body_hash: String,
    pub exported: u32,
    /// A TypeScript or JavaScript function's declared parameters and return type as JSON text
    /// (`params_json`), written before `parent`, as a function the walk enters writes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params_json: Option<String>,
    /// What contains it, as an index into `Extraction::symbols`; absent only on the file's own row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<usize>,
    /// `params_json` written after `parent`, as a declared method or a file's function value writes
    /// it: the TypeScript objects' key order differs by where the symbol is made.
    #[serde(rename = "params_json", skip_serializing_if = "Option::is_none")]
    pub params_json_after_parent: Option<String>,
    /// 1 on a function with no name of its own (`unnamed`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unnamed: Option<u32>,
    /// The nearest named symbol around an unnamed function, which lookups name in its place (`owner`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<usize>,
    /// How far a function's bare name reaches (`reach`): `none` on code a store runs on its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reach: Option<String>,
    /// The node's own language when it differs from its file's (`lang`): SQL in a string of code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// 1 on a type whose objects are made from it, a class (`makesObjects`).
    #[serde(rename = "makesObjects", skip_serializing_if = "Option::is_none")]
    pub makes_objects: Option<u32>,
    /// 1 on a method a construction of its class runs, a constructor (`constructs`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub constructs: Option<u32>,
    /// 1 on a symbol its own language marks as test code (`markedTest`), never by its name.
    #[serde(rename = "markedTest", skip_serializing_if = "Option::is_none")]
    pub marked_test: Option<u32>,
    /// 1 on a declaration written as its file's default export, `export default function f`
    /// (`defaultExport`), which no `export * from` gives.
    #[serde(rename = "defaultExport", skip_serializing_if = "Option::is_none")]
    pub default_export: Option<u32>,
    /// A class's bases by the names its file gives them, '' for one no lookup follows
    /// (`bases`). In Python, a dotted one, `conf.Shop`, starts with a name the file's imports bind.
    /// In Go, the types a struct embeds, whose fields it promotes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bases: Option<Vec<String>>,
    /// The names a class's own body binds to anything but a method (`fields`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<String>>,
    /// The members a TypeScript or JavaScript type declares that hold no function (`data`).
    /// In Python, the names of a class, none of them in `fields`, whose read gives no plain method:
    /// its accessors, and the names its methods bind on `self` or `cls`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<String>>,
    /// 1 on the getter of an accessor that has a setter too (`getter`). In Python, on the getter a read
    /// of its name on an object of its class runs, with a setter or without.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub getter: Option<u32>,
    /// 1 on a TypeScript or JavaScript field of the type itself and not of its objects: a `static`
    /// one, or a namespace's variable (`onType`).
    #[serde(rename = "onType", skip_serializing_if = "Option::is_none")]
    pub on_type: Option<u32>,
    /// The parameters a function hands unchanged to a database call as its SQL (`sqlParams`).
    #[serde(rename = "sqlParams", skip_serializing_if = "Option::is_none")]
    pub sql_params: Option<Vec<ArgumentPlace>>,
    /// What a lookup from another Java file asks of the symbol (`java`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java: Option<Box<JavaFacts>>,
}

/// How a call names a parameter: by its place among the arguments, counted from 0 with no receiver
/// (`self`), or by its name. A parameter has each way a call may name it by, an argument one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ArgumentPlace {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl ArgumentPlace {
    /// Whether an argument at this place is given to `parameter`.
    pub fn is_given_to(&self, parameter: &Self) -> bool {
        (self.at.is_some() && self.at == parameter.at)
            || (self.name.is_some() && self.name == parameter.name)
    }
}

/// A string of code passed to a call that is no database call itself (`PassedString`): it is SQL only
/// when each function the call is proven to reach hands that parameter to a database call
/// (`ExtractedSymbol::sql_params`), which the build knows.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PassedString {
    /// The `pos` of the call's edge.
    pub call: usize,
    pub place: ArgumentPlace,
}

/// What a Java file says of one of its symbols to a name written in another file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct JavaFacts {
    /// On the file's own row: its package, '' for the unnamed one; None when a syntax error may hide
    /// its declaration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    /// On the row of a file with a syntax error, the names of the types it may declare besides those
    /// read at its top level.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unsure: Vec<String>,
    /// On the file's own row, the canonical name of each type whose static members it imports on
    /// demand.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub static_imports: Vec<String>,
    /// On the file's own row, the type each anonymous class a creation of the file writes extends or
    /// implements, as `supertypes` holds one; `JavaScope::Anonymous` names one by its place here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub anonymous: Vec<(Vec<String>, JavaUse)>,
    /// 1 on a type with a syntax error in its declaration: what it does not show it may still have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broken: Option<u32>,
    /// 1 on a type or a field that is public.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public: Option<u32>,
    /// 1 on one that is protected, and on one that is private; with none of the three, its package
    /// alone sees it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private: Option<u32>,
    /// On a type, for each supertype it names, the canonical names its first name may have, in the
    /// order the language looks them up, none for one no lookup follows, and how it is written.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supertypes: Vec<(Vec<String>, JavaUse)>,
    /// 1 on a member that its name proves together with its type's: a constant, and a method that is
    /// the one of its name its type has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_type: Option<u32>,
    /// 1 on such a method when it is static, on a member type that is, and on a static field that is no
    /// constant.
    #[serde(default, rename = "static", skip_serializing_if = "Option::is_none")]
    pub is_static: Option<u32>,
}

/// One reference of a file (`ExtractedEdge`), with the fields the languages ported so far write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtractedEdge {
    pub src: usize,
    pub kind: String,
    pub dst_name: String,
    pub line: u32,
    pub hint: Option<String>,
    /// Where the language finds the name before the file's own names and imports (`bound`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound: Option<String>,
    /// On an `imports` edge, the name the import binds when it is not the imported one (`local`); on a
    /// name bound as LOADED or LOADED_VARIABLE, the name the code writes, absent on a member's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<String>,
    /// 1 on a call written in the symbol it starts from (`call`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call: Option<u32>,
    /// On an edge to a data source, its kind (`data`), such as a table.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    /// Where the name it resolves is written, in UTF-16 code units of the file's text; absent when
    /// the language does not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<usize>,
    /// On a call: where the language's lookup ends outside the file's definitions (`external`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external: Option<ExternalLookup>,
    /// On a call or a use of a type: the one symbol of the file the language's rules prove it goes to
    /// (`target`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<usize>,
    /// 1 on a name written as a call inside a macro's input, which the parser cannot see as code (`inMacro`).
    #[serde(rename = "inMacro", skip_serializing_if = "Option::is_none")]
    pub in_macro: Option<u32>,
    /// What the proof of an edge in Rust rests on beyond its file, as bits, 1 to 3; absent when on neither
    /// (`unlessIncluded`). The bit of value 1: that no `include!` takes the file in, since the name is one the file gives in
    /// some builds alone, and no other scope of the file may give in the rest. That of value 2 (`RESTS_ON_STANDARD`):
    /// that the macros the file assumes to be the standard library's are. Where one does not hold, the
    /// edge is not proven.
    #[serde(rename = "unlessIncluded", skip_serializing_if = "Option::is_none")]
    pub unless_included: Option<u32>,
    /// On a `reads_config` edge, the path of the key the code reads, outermost part first (`key`).
    /// In Python, on an edge that names a member of a dotted name, the module that name may be: a
    /// module as an import writes it, then each name looked up from there; on an `import`
    /// statement's edge, the module the statement binds. On a use of a type, see `TYPE_USE`. On a
    /// call in Rust of a name the file's own scopes do not prove, the module that may declare it, as
    /// `ModuleItem::Used` writes one, then its name there. On a use of a field in Rust, the path of
    /// the type that declares the field, with the `hint` and the `bound` a use of that type has.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<Vec<String>>,
    /// On a call of a holder, a parameter or a class's field, the default value the file gives it
    /// (`held`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held: Option<Box<HeldDefault>>,
    /// In Python, on a use of a name the module binds to more than one thing, where no one of them is
    /// proven to hold: each that may (`several`). The edge itself then proves nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub several: Option<Vec<Meaning>>,
    /// 1 on an `instantiates` edge that is no call expression where a class's body makes the object
    /// outside a method, such as a JSX element in a field initializer (`made`). It records a state as
    /// a call does, and no tool is asked about it. So a class's `extends` clause is its one
    /// `instantiates` edge with no state.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub made: Option<u32>,
    /// 1 on a `uses_type` edge a heritage clause writes: a class's `implements`, the `extends` of an
    /// interface, in Java that of a class too, or the trait of a Rust `impl` (`heritage`). The graph stores it with the hint `HERITAGE`, so a reader tells the
    /// types a class implements from those it only names.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heritage: Option<u32>,
    /// On a field, a method reference, a call or a use of a type that another Java file may
    /// declare: how the file names the type (`java`). `key` holds the canonical names its first
    /// name may have.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java: Option<Box<JavaUse>>,
    /// On a use of a type in C or C++ that a scope of the file or a header may declare: its name, and
    /// where it is written (`c`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub c: Option<Box<CUse>>,
    /// On a `reads_field` or a `writes_field` edge in C or C++: how the object whose field it names is
    /// written (`field`). One with none is for a tool alone to answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<Box<CAccess>>,
    /// On a `calls` edge of C++ that no call expression writes: what the syntax says of it. It is a
    /// call only where its target is a class of the repo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declares: Option<Declares>,
    /// 1 on an `imports` or a `re_exports` edge whose statement says it takes a type alone and loads
    /// no code (`typeOnly`): `import type` in TypeScript, an import under `if TYPE_CHECKING:` in
    /// Python. It is read from the syntax, never from how the name is used.
    #[serde(rename = "typeOnly", skip_serializing_if = "Option::is_none")]
    pub type_only: Option<u32>,
    /// 1 on a `reads_field` edge in Python whose attribute gives no value: a loop's, a
    /// comprehension's or a `with`'s target, a callee in parentheses, or a name in an annotation
    /// (`noValue`). It is an access of a field all the same, and no use of a method.
    #[serde(rename = "noValue", skip_serializing_if = "Option::is_none")]
    pub no_value: Option<u32>,
    /// On an edge to a data source: the call whose argument its SQL is, without which it is none
    /// (`passed`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passed: Option<Box<PassedString>>,
}

/// What the syntax says of a C++ construction with no call expression (rust/extract/src/cpp/constructions.rs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Declares {
    /// An object of the type it names: `T x(3);`, `T x;`, `T{3}`. Where that is no class, it is a use of the type.
    Object,
    /// The same, or none: `T x(y);` is a function where `y` is a type, and in `T x(f());` the result
    /// of `f` may be the object itself. Only a tool tells.
    Maybe,
    /// A constructor's initializer, `x(3)`, which writes no type.
    Initializer,
}

/// What a name written in a Java file is by where it stands (JLS 6.5.1), which says what else of
/// the name would be nearer than a type or a static import of another file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JavaName {
    /// What is before a `.` or a `::` in an expression: a variable or a type.
    #[default]
    Value,
    /// An expression's simple name, or the name after `this.` or `super.`: a variable, here a field.
    Constant,
    /// A type's: the edge goes to that type, not to a member of it.
    Type,
    /// The simple name of a method called.
    Method,
}

/// How a Java file names a type of another file, `Outer.Inner`, or a member of one,
/// `Outer.Inner.NAME`, or `NAME` alone when a static import or a type above gives it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct JavaUse {
    /// The first name written, `Outer`, or `NAME`, which a type around it may inherit a member by.
    pub name: String,
    /// What that name is.
    #[serde(default)]
    pub is: JavaName,
    /// The names between it and the member, `Inner`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<String>,
    /// 1 when the first name may be a package's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<u32>,
    /// 1 when `java.lang` has a type of the first name and no import of one type gives it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub java_lang: Option<u32>,
    /// The types around it that have a supertype, from the innermost out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub within: Vec<JavaScope>,
}

/// A type around a name that has a supertype, which may pass on a member of that name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JavaScope {
    /// A type the file declares, by its row.
    Type(usize),
    /// An anonymous class, by its place in the file's `JavaFacts::anonymous`.
    Anonymous { anonymous: usize },
}

/// One thing a Python module binds a name to (`Meaning`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "is", rename_all = "lowercase")]
pub enum Meaning {
    /// The function or class of the file on that line.
    Defined { line: u32 },
    /// What `from module import name` gives.
    Imported { name: String, module: String },
    /// The module itself, as `import module` binds it.
    Module { module: String },
    /// A value assigned to it.
    Value,
}

/// The default value of what a call calls (`HeldDefault`): a call that nothing resolves may run it,
/// since the holder can be given another value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeldDefault {
    /// The may edge rule that reads such a holder, as type-based resolution names it.
    pub rule: String,
    /// The default, as a name read as a value where it is written.
    pub value: ExtractedEdge,
}

/// Where a call's lookup ends outside the file's own definitions (`ExternalLookup`): a built-in by
/// its name, or an import of `module`, with the paths the language finds that module at when it
/// gives them (`searched`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ExternalLookup {
    Builtin {
        name: String,
    },
    Import {
        module: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        searched: Option<Vec<String>>,
    },
}

impl ExternalLookup {
    /// `{ kind: 'builtin', name }`.
    pub fn builtin(name: &str) -> Self {
        Self::Builtin {
            name: name.to_string(),
        }
    }
}

/// The name of what a CommonJS module exports as a whole, `f` in `module.exports = f`, as
/// TypeScript's own symbol for it is called. No code can import a name written so.
pub const WHOLE_EXPORT: &str = "export=";

/// A name a file gives other files (`ExtractedExport`). In TypeScript and JavaScript every exported
/// name is one; in Python, those the file does not declare.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ExtractedExport {
    /// `name` is `original` from `source`, or the file's own `original` with none. `target` is the
    /// one symbol it is, for a function written in place, which no name of the file need reach: its
    /// row in the file, and its candidate's id once handed to the resolver.
    Name {
        name: String,
        original: String,
        source: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<usize>,
    },
    /// `name` is what the module `source` exports as a whole, which the file's own variable
    /// `original` holds, as `const original = require(source)` makes it; the variable itself when
    /// that module names no such symbol.
    Held {
        name: String,
        original: String,
        source: String,
    },
    /// Every name of `source` its language's star rule gives.
    Star { source: String },
    /// `name` is the whole module `source`, as `export * as name from` makes it.
    Namespace { name: String, source: String },
    /// A Python module's `__all__`: its names, `None` when code builds it.
    All { names: Option<Vec<String>> },
    /// A name a Python module's top binds to more than one thing, with the line of the function or
    /// class it is once the module has run; no line when no one definition is proven to hold then,
    /// with each thing that may hold in `may`.
    Settled {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        line: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        may: Vec<Meaning>,
    },
    /// What a module of a Rust file has under `name`: one entry for its values, when one item is
    /// proven to give them, and one for each of its modules. `module` is the path of an inline
    /// module from the file's own, '' for that one. The name `self` is the file's own module, which each file
    /// that was read has.
    Item {
        module: String,
        name: String,
        is: ModuleItem,
    },
    /// A file a Rust `mod` line may make a module of at a place the lookup does not follow: `path`
    /// as a `#[path]` attribute writes it, or as the line of a macro's input implies it. `module`
    /// as in `Item`, an inline module that a `#[path]` moves by that path. `in_macro` when what
    /// writes it is no `mod` line or `#[path]` of one, which `Loads` tells: a macro's input, or an
    /// attribute with a `path` of its own.
    Placed {
        module: String,
        path: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        in_macro: bool,
    },
    /// A line `mod a;` of a Rust file, one entry for each place some build may look for its file at.
    /// `path` is the file, where a `#[path]` attribute names it (`by_path`), else the module's
    /// place, `a` for `a.rs` and `a/mod.rs`. It starts at the folder of the file's child modules, or
    /// with `beside` at the file's own folder. `in_test` when only a test build takes it from there.
    Loads {
        path: String,
        by_path: bool,
        beside: bool,
        in_test: bool,
    },
    /// A module of a Rust file calls a macro in an item's place, which may write a `mod` line of any
    /// name: `module` as in `Placed`, for the folder that line looks for its file in, and `by_path`
    /// when a `#[path]` moves it. The macro is `include!` of the file `includes`, a path from the
    /// file's folder: what it writes is in that file.
    Macro {
        module: String,
        by_path: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        includes: Option<String>,
    },
    /// A `use` of a Rust file starts at a name of its scope that stands for the module `path`, from the
    /// file's own module. Before the 2018 edition that name is one of the crate's root, so the module
    /// is `root` there: None where the file means `path` by another way to write it too.
    FromRoot { path: String, root: Option<String> },
    /// A Rust file takes in the file at `path`, from its own folder, by an `include!` in any place.
    Included { path: String },
    /// What a C or C++ file, and each file that includes it, may name a type by.
    Header(Box<HeaderFacts>),
}

/// The types a C or C++ file declares outside its functions, and what a lookup of one passes. Each
/// `when` holds the conditions of the `#if` groups around what it is of, less an include guard's:
/// what is written holds only where they do (C11 6.10.1; C++ [cpp.cond]).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderFacts {
    /// Whether the file is C++, whose names stand in scopes.
    pub cpp: bool,
    pub includes: Vec<CInclude>,
    pub names: Vec<CDeclared>,
    /// Each namespace whose names are seen in a scope, by the scope: what `using namespace` names, and
    /// an `inline namespace`.
    pub nominated: Vec<(String, CName)>,
    /// The macros the file defines as something that may be a type.
    pub macros: Vec<String>,
    /// The members of the file's types.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<CMember>,
}

/// A member of a type of a C or C++ file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CMember {
    /// The type's row in the file, and its candidate's id once handed to the resolver, as `field`'s.
    pub of: usize,
    pub name: String,
    /// The row of the field. None for a name that is no field's: it hides what a base, or the class
    /// around, has under that name. With no name, the class may have a member of any name.
    pub field: Option<usize>,
    /// The one type a field is declared with, looked up in its own, and how many pointers away.
    pub is: Option<(CName, i32)>,
    pub when: Vec<String>,
}

/// An `#include` of a path as the file writes it, in `<` and `>` when `system`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CInclude {
    pub path: String,
    pub system: bool,
    pub when: Vec<String>,
}

/// A name a C or C++ file declares in `scope`, the namespaces and classes around it joined by `::`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CDeclared {
    pub scope: String,
    pub name: String,
    pub is: CNameIs,
    pub when: Vec<String>,
}

/// What a name of a `CDeclared` is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CNameIs {
    /// A type with a body: its row in the file, and its candidate's id once handed to the resolver.
    /// `tag` when the name is written after `struct`, `union`, `enum` or `class`, and not given by a
    /// `typedef` (C11 6.2.3). `internal` in an unnamed namespace, whose names no other file means.
    /// `bases` are a class's, None for one no lookup follows. `open` when it may have a member of any
    /// name: a template's parameter makes one more base, which `bases` leaves out, or a macro is called
    /// among its members.
    Type {
        row: usize,
        tag: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        internal: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        bases: Vec<Option<CName>>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        open: bool,
    },
    /// A type declared with no body, `struct foo;`.
    Forward,
    /// Another name of one type, `typedef struct foo foo_t;`.
    Same(CName),
    /// A name of a type made from others, `typedef struct foo *foo_p;`, or of a template.
    Derived,
    Namespace,
}

/// A type's name as C or C++ code writes it, `a::B`: `global` when it starts with `::`, `tag` when it
/// follows `struct` or another such word.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CName {
    pub path: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub global: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tag: bool,
}

/// Where a C or C++ file writes a type's name: `scope` and `when` as on a `CDeclared`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CUse {
    pub name: CName,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
}

/// How C or C++ code names a field, whose own name is the edge's: the object it starts at, the
/// members read from there on the way, `at` in `p->at.x`, and how many pointers the field is away from
/// the last of them. `scope` and `when` are where it is written, as on a `CUse`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CAccess {
    pub object: CObject,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<CStep>,
    #[serde(default, skip_serializing_if = "is_at_hand")]
    pub through: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub scope: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
}

fn is_at_hand(n: &i32) -> bool {
    *n == 0
}

/// One member read from an object, by its name, and how many pointers away it is from what is before
/// it: 1 in `p->x` and in `a[0].x`, 0 in `v.x`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CStep(pub String, pub i32);

/// What an access of a field starts at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CObject {
    /// `this`.
    This,
    /// The first name, a step's or the field's, is written alone: a member of the class around or of
    /// one around that; where none has it, the file's variable of that name, when one is declared with
    /// a type. `until` is the scope of the innermost class around whose template has a parameter of the
    /// name: nothing around that class is meant ([temp.local]).
    Bare {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        variable: Option<CTyped>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<String>,
    },
    /// A variable, a cast or a class's name, by its type.
    Typed(CTyped),
}

/// A type's name, and how many pointers to it a value holds. `at` is where it is written, its scope
/// and conditions, when not where the access is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CTyped {
    pub name: CName,
    pub pointers: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<(String, Vec<String>)>,
}

/// What a name of a Rust module is (`ExtractedExport::Item`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModuleItem {
    /// A function, a tuple struct, a `const` or a `static`: its row in the file, and its candidate's
    /// id once handed to the resolver.
    Value(usize),
    /// A module written in a file of its own, `mod m;`.
    File,
    /// A module written with a body, `mod m { … }`.
    Inline,
    /// What a `use` brings in: `original` of the module `source`, whose path starts at the file's
    /// own module, `self`, or the crate's root, `crate`. `original` is `self` for that module itself.
    Used { source: String, original: String },
    /// The module of the name may be another one or none, in some build: two items declare it, as
    /// `cfg` writes them, or one under `cfg` beside a glob or a macro. Alone, it is in the file a
    /// `#[path]` attribute names. For a file's own module, the
    /// file is under `cfg` as a whole.
    Unproven,
    /// Some build leaves out what the file's own module has under the name, and nothing else written
    /// there may give it then; an `include!` that takes the file in may.
    Conditional,
    /// The file may hold the `main` a binary starts at: an item, a glob or a macro gives it.
    Entry,
    /// What the module has under the name among types (names/namespaces.html), one entry for each name
    /// an item or a `use` gives there. `some_builds` when a build may leave that one out.
    Type {
        is: TypeItem,
        seen: Seen,
        some_builds: bool,
    },
    /// Under the name `self`: more names the module may have among types, those of the module `source`,
    /// a path as in `Used`, by a glob import; None for what a macro in an item's place writes and for
    /// a glob whose path nothing proves.
    Glob {
        source: Option<String>,
        seen: Seen,
        some_builds: bool,
    },
    /// Under the name `self`: the module has a `mod` line, and a glob import or a macro in an item's
    /// place, which may give a name where the file of that line is left out.
    Open,
}

/// What a name of a Rust module is among types (`ModuleItem::Type`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TypeItem {
    /// A struct, an enum, a union, a type alias or a trait: its row in the file, and its candidate's
    /// id once handed to the resolver.
    Declared(usize),
    /// What a `use` brings in, as in `ModuleItem::Used`; `source` starts with `::` and the crate's
    /// name when it is another crate's.
    Used {
        source: String,
        original: String,
    },
    Module,
    /// More than one item, as `cfg` writes them, or one no rule follows.
    Unproven,
}

/// The modules that may name an item of a Rust module (visibility-and-privacy.html).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Seen {
    /// `pub`.
    Everywhere,
    /// `pub(crate)`.
    InCrate,
    /// `pub(super)`: the module around its own, and those in that one.
    Around,
    /// No visibility: its own module and those in it.
    Inside,
    /// `pub(in …)`, whose path is not followed.
    Unproven,
}

/// One column of a table's shape (`ShapeColumn`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShapeColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub data_type: String,
    pub notnull: bool,
    pub primary: bool,
}

/// A foreign key a statement states (`ShapeForeignKey`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShapeForeignKey {
    pub columns: Vec<String>,
    pub table: String,
    pub referred: Vec<String>,
}

/// What one statement states about a table's shape, at `line` of its file (`ExtractedShape`):
/// `op` is `create` or `alter`, and only an `alter` has `reshapes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtractedShape {
    pub line: u32,
    pub op: String,
    pub table: String,
    pub columns: Vec<ShapeColumn>,
    pub foreign: Vec<ShapeForeignKey>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reshapes: Option<bool>,
    /// As on an edge to a data source (`ExtractedEdge::passed`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passed: Option<Box<PassedString>>,
}

/// A `const` a TypeScript or JavaScript file exports whose value may be a path or a part of one
/// (`PathConstant`), by the name the file declares it under.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathConstant {
    pub name: String,
    pub value: Value,
}

/// What a TypeScript or JavaScript file's references are when a path that other files give a part of
/// stays unknown (`UnfinishedPath`): just what they would be had the file itself shown it unknown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnfinishedPath {
    /// What the path is made of, as the hints of the edges that need it hold it (`Value::as_hint`).
    pub path: String,
    pub changes: Vec<EdgeChange>,
}

/// The `count` edges from the `at`th on give way to `edges`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeChange {
    pub at: usize,
    pub count: usize,
    pub edges: Vec<ExtractedEdge>,
}

/// A file's symbols, the file's own row first, and its references (`Extraction`), with the names
/// it gives other files, the statements its parser could not read, the table shapes it states,
/// the constants other files may make a path of and the paths other files may leave unknown, each
/// absent when there are none.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Extraction {
    pub symbols: Vec<ExtractedSymbol>,
    pub edges: Vec<ExtractedEdge>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub exports: Vec<ExtractedExport>,
    #[serde(rename = "statementsNotRead", skip_serializing_if = "is_zero")]
    pub statements_not_read: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shapes: Vec<ExtractedShape>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub constants: Vec<PathConstant>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unfinished: Vec<UnfinishedPath>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

impl Extraction {
    /// The JSON text of the extraction, as `JSON.stringify` writes the TypeScript one.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("an Extraction holds only strings and numbers")
    }
}
