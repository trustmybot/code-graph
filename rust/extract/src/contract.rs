//! The contract every language of the code graph meets, as src/languages/contract.ts gives it: a
//! file's definitions and its references out. Fields serialize in the TypeScript objects' key order
//! and an optional field is left out when absent, so the JSON text is the TypeScript side's.
use serde::Serialize;

/// The node labels a language module writes (`NODE_LABELS`).
pub mod labels {
    pub const FILE: &str = "file";
    pub const SETTING: &str = "setting";
}

/// One definition of a file (`ExtractedSymbol`), with the fields the languages ported so far write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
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
}

/// One reference of a file (`ExtractedEdge`), with its required fields; the languages ported so
/// far make none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtractedEdge {
    pub src: usize,
    pub kind: String,
    pub dst_name: String,
    pub line: u32,
    pub hint: Option<String>,
}

/// A file's symbols, the file's own row first, and its references (`Extraction`). Its optional
/// parts, exports, statements not read and shapes, are absent: no language ported so far has them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Extraction {
    pub symbols: Vec<ExtractedSymbol>,
    pub edges: Vec<ExtractedEdge>,
}

impl Extraction {
    /// The JSON text of the extraction, as `JSON.stringify` writes the TypeScript one.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("an Extraction holds only strings and numbers")
    }
}
