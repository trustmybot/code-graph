//! `Collector` in src/languages/contract.ts: gathers one file's symbols and references as a
//! language's rules find them, and gives every symbol a container.
use std::collections::HashMap;

use crate::contract::{
    ExternalLookup, ExtractedEdge, ExtractedExport, ExtractedShape, ExtractedSymbol, Extraction,
    PassedString,
};

/// What a call edge carries besides its source, name and line: its receiver hint, where its name is
/// bound, its position (`CallAt`) and what the rules prove of it.
#[derive(Debug, Default)]
pub struct CallAt {
    pub hint: Option<String>,
    pub bound: Option<&'static str>,
    pub pos: usize,
    pub external: Option<ExternalLookup>,
    pub target: Option<usize>,
    /// 1 on a name written as a call in a macro's input (`inMacro`).
    pub in_macro: Option<u32>,
    /// `ExtractedEdge::unless_included`.
    pub unless_included: Option<u32>,
    /// Where another module declares the name (`ExtractedEdge::key`).
    pub key: Option<Vec<String>>,
}

#[derive(Debug, Default)]
pub struct Collector {
    symbols: Vec<ExtractedSymbol>,
    edges: Vec<ExtractedEdge>,
    exports: Vec<ExtractedExport>,
    shapes: Vec<ExtractedShape>,
    statements_not_read: u32,
    by_key: HashMap<String, usize>,
}

impl Collector {
    /// A collector holding the file's own row, at index 0.
    pub fn with_file(file_row: ExtractedSymbol) -> Self {
        let mut out = Self::default();
        out.symbol(file_row, None);
        out
    }

    /// The row of `symbol`; one seen before under the same key is the same row. The key is by
    /// default its kind and name; a language passes its own to keep two of one name apart.
    pub fn symbol(&mut self, symbol: ExtractedSymbol, key: Option<String>) -> usize {
        let key = key.unwrap_or_else(|| format!("{}\u{0}{}", symbol.kind, symbol.qualified_name));
        if let Some(&known) = self.by_key.get(&key) {
            return known;
        }
        self.symbols.push(symbol);
        self.by_key.insert(key, self.symbols.len() - 1);
        self.symbols.len() - 1
    }

    /// The row of the symbol a language made under `key`.
    pub fn row_of(&self, key: &str) -> Option<usize> {
        self.by_key.get(key).copied()
    }

    /// A reference from row `src`; `pos` is where a use writes its name.
    pub fn edge(&mut self, src: usize, kind: &str, dst_name: &str, line: u32, pos: Option<usize>) {
        self.edges.push(ExtractedEdge {
            src,
            kind: kind.to_string(),
            dst_name: dst_name.to_string(),
            line,
            hint: None,
            pos,
            ..Default::default()
        });
    }

    /// An edge as the language built it, for the fields `edge` and `call` do not set.
    pub fn push_edge(&mut self, edge: ExtractedEdge) {
        self.edges.push(edge);
    }

    /// How many edges there are.
    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }

    /// The edges from the `at`th on, taken out.
    pub fn take_edges(&mut self, at: usize) -> Vec<ExtractedEdge> {
        self.edges.split_off(at)
    }

    /// An edge to a data source of kind `data` and name `name` ('' when the code does not state
    /// it), with `hint` as its detail (`dataLink`).
    pub fn data_link(
        &mut self,
        src: usize,
        kind: &str,
        data: &str,
        name: &str,
        line: u32,
        hint: Option<&str>,
    ) {
        self.edges.push(ExtractedEdge {
            src,
            kind: kind.to_string(),
            dst_name: name.to_string(),
            line,
            hint: hint.map(str::to_string),
            data: Some(data.to_string()),
            ..Default::default()
        });
    }

    /// A name the file gives other files (`export`).
    pub fn export(&mut self, export: ExtractedExport) {
        self.exports.push(export);
    }

    /// A table's shape a statement states (`shape`).
    pub fn shape(&mut self, shape: ExtractedShape) {
        self.shapes.push(shape);
    }

    /// Takes the edges and shapes `read` finds in a string of code passed to a call as `passed`. A
    /// string that creates code that runs in the store gives nothing: a node cannot wait for the call.
    pub fn passed_string(&mut self, passed: &PassedString, read: impl FnOnce(&mut Self)) {
        let mut found = Self::default();
        read(&mut found);
        if !found.symbols.is_empty() {
            return;
        }
        let passed = Some(Box::new(passed.clone()));
        self.edges
            .extend(found.edges.into_iter().map(|edge| ExtractedEdge {
                passed: passed.clone(),
                ..edge
            }));
        self.shapes
            .extend(found.shapes.into_iter().map(|shape| ExtractedShape {
                passed: passed.clone(),
                ..shape
            }));
    }

    /// One more statement the parser could not read (`statementsNotRead++`).
    pub fn statement_not_read(&mut self) {
        self.statements_not_read += 1;
    }

    /// The symbols made so far, by row.
    pub fn symbols(&self) -> &[ExtractedSymbol] {
        &self.symbols
    }

    /// The symbol at row `index`, to mark after it is made, as a class's `makesObjects`.
    pub fn symbol_mut(&mut self, index: usize) -> &mut ExtractedSymbol {
        &mut self.symbols[index]
    }

    /// A `calls` edge from row `src` (`edge` with a `CallAt`): `pos` is where the name it calls is
    /// written, `external` and `target` what the language's rules prove of it.
    pub fn call(&mut self, src: usize, dst_name: &str, line: u32, at: CallAt) {
        self.edges.push(ExtractedEdge {
            src,
            kind: "calls".to_string(),
            dst_name: dst_name.to_string(),
            line,
            hint: at.hint,
            bound: at.bound.map(str::to_string),
            call: Some(1),
            pos: Some(at.pos),
            external: at.external,
            target: at.target,
            in_macro: at.in_macro,
            unless_included: at.unless_included,
            key: at.key,
            ..Default::default()
        });
    }

    /// The extraction, every symbol but the file's own row held by the file when its rules gave it no container.
    pub fn finish(mut self) -> Extraction {
        for symbol in self.symbols.iter_mut().skip(1) {
            symbol.parent.get_or_insert(0);
        }
        Extraction {
            symbols: self.symbols,
            edges: self.edges,
            exports: self.exports,
            statements_not_read: self.statements_not_read,
            shapes: self.shapes,
            constants: Vec::new(),
            unfinished: Vec::new(),
        }
    }
}
