//! The contract every language of the code graph meets, as src/languages/contract.ts gives it: a
//! file's definitions and its references out. Fields serialize in the TypeScript objects' key order
//! and an optional field is left out when absent, so the JSON text is the TypeScript side's.
use serde::Serialize;

/// The node labels a language module writes (`NODE_LABELS`).
pub mod labels {
    pub const FILE: &str = "file";
    pub const FUNCTION: &str = "function";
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
    /// How far a function's bare name reaches (`reach`): `none` on code a store runs on its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reach: Option<String>,
}

/// One reference of a file (`ExtractedEdge`), with the fields the languages ported so far write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ExtractedEdge {
    pub src: usize,
    pub kind: String,
    pub dst_name: String,
    pub line: u32,
    pub hint: Option<String>,
    /// On an edge to a data source, its kind (`data`), such as a table.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    /// Where the name it resolves is written, in UTF-16 code units of the file's text; absent when
    /// the language does not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<usize>,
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
