//! `Collector` in src/languages/contract.ts: gathers one file's symbols and references as a
//! language's rules find them, and `withParents` in src/extract.ts, which gives every symbol a container.
use std::collections::HashMap;

use crate::contract::{ExtractedEdge, ExtractedSymbol, Extraction};

#[derive(Debug, Default)]
pub struct Collector {
    symbols: Vec<ExtractedSymbol>,
    edges: Vec<ExtractedEdge>,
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

    /// The extraction, every symbol but the file's own row held by the file when its rules gave it no container.
    pub fn finish(mut self) -> Extraction {
        for symbol in self.symbols.iter_mut().skip(1) {
            symbol.parent.get_or_insert(0);
        }
        Extraction {
            symbols: self.symbols,
            edges: self.edges,
            ..Default::default()
        }
    }
}
