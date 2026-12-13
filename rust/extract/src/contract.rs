//! The contract every language of the code graph meets, as src/languages/contract.ts gives it: a
//! file's definitions and its references out. Fields serialize in the TypeScript objects' key order
//! and an optional field is left out when absent, so the JSON text is the TypeScript side's.
use serde::Serialize;

/// The node labels a language module writes (`NODE_LABELS`).
pub mod labels {
    pub const FILE: &str = "file";
    pub const TYPE: &str = "type";
    pub const FUNCTION: &str = "function";
    pub const METHOD: &str = "method";
    pub const FIELD: &str = "field";
    pub const GLOBAL_VARIABLE: &str = "global_variable";
    pub const SETTING: &str = "setting";
}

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
    /// What contains it, as an index into `Extraction::symbols`; absent only on the file's own row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<usize>,
    /// 1 on a function with no name of its own (`unnamed`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unnamed: Option<u32>,
    /// The nearest named symbol around an unnamed function, which lookups name in its place (`owner`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<usize>,
    /// How far a function's bare name reaches (`reach`): `none` on code a store runs on its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reach: Option<String>,
    /// 1 on a type whose objects are made from it, a class (`makesObjects`).
    #[serde(rename = "makesObjects", skip_serializing_if = "Option::is_none")]
    pub makes_objects: Option<u32>,
    /// 1 on a method a construction of its class runs, a constructor (`constructs`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub constructs: Option<u32>,
}

/// One reference of a file (`ExtractedEdge`), with the fields the languages ported so far write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ExtractedEdge {
    pub src: usize,
    pub kind: String,
    pub dst_name: String,
    pub line: u32,
    pub hint: Option<String>,
    /// Where the language finds the name before the file's own names and imports (`bound`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound: Option<String>,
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
    /// On a call: the one symbol of the file the language's rules prove it goes to (`target`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<usize>,
    /// 1 on a name written as a call inside a macro's input, which the parser cannot see as code (`inMacro`).
    #[serde(rename = "inMacro", skip_serializing_if = "Option::is_none")]
    pub in_macro: Option<u32>,
}

/// Where a call's lookup ends outside the file's own definitions (`ExternalLookup`): the languages
/// ported so far give only a built-in, by its name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalLookup {
    pub kind: String,
    pub name: String,
}

impl ExternalLookup {
    /// `{ kind: 'builtin', name }`.
    pub fn builtin(name: &str) -> Self {
        Self {
            kind: "builtin".to_string(),
            name: name.to_string(),
        }
    }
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
}

/// A file's symbols, the file's own row first, and its references (`Extraction`), with the
/// statements its parser could not read and the table shapes it states, each absent when there
/// are none. Exports are absent: no language ported so far has them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Extraction {
    pub symbols: Vec<ExtractedSymbol>,
    pub edges: Vec<ExtractedEdge>,
    #[serde(rename = "statementsNotRead", skip_serializing_if = "is_zero")]
    pub statements_not_read: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shapes: Vec<ExtractedShape>,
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
