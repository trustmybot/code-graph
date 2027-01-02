//! The links from markup to the stylesheet selectors it names (CODE_GRAPH.md, "Markup that names a
//! selector"). A class or an id written as text is matched to the `selector` nodes of exactly that
//! name. One that a `<style>` block of the markup's own file defines is that block's alone, and a
//! block defines nothing for another file. Else the stylesheet files count: a must edge when the
//! markup's file loads the stylesheet or one stylesheet alone defines the name, a may edge to each
//! definer when a few do, and none past that. A name that is an object's key gives may edges alone.
use std::collections::{HashMap, HashSet};

use code_graph_extract::contract::{
    ExtractedEdge, SELECTOR_KEY, SELECTOR_USE, UNBOUND_IMPORT, labels,
};
use code_graph_resolve::Resolver;

/// The most stylesheets that may define a name for its uses to get may edges. On the repos the rule
/// was measured on, no name of 1,750 had more than two definers (CODE_GRAPH.md); a name defined in
/// more files than this is one many pages share, and an edge to each would say nothing.
pub(crate) const MAY_DEFINERS_MAX: usize = 3;

/// The may edge rule of a name that several stylesheets define and the file loads none of.
pub(crate) const SELECTOR_NAME_RULE: &str = "selector-name";

/// The may edge rule of a name that is the key of an object passed to a call: `clsx({ active: on })`
/// names the class `active`, and `button({ active: on })`, of the same shape, an option of `button`.
pub(crate) const SELECTOR_KEY_RULE: &str = "selector-key";

/// The name a default import binds its module under, as the extraction writes it.
const DEFAULT_EXPORT: &str = "default";

/// The part of a stylesheet's file name that says its classes are scoped to the files that import
/// it, as CSS Modules name such a file: markup elsewhere that writes the class as text does not
/// get its style.
const SCOPED_MARK: &str = ".module.";

/// One link from the symbol at row `src` to the selector at row `dst`, first written at `line`:
/// a must edge, or a may edge by a rule among a number of candidates (`possible`).
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SelectorLink {
    pub src: usize,
    pub dst: usize,
    pub line: u32,
    pub possible: Option<(&'static str, usize)>,
}

/// Whether `edge` only feeds these links: the build makes no edge of it by any other rule.
pub(crate) fn feeds_selector_links(edge: &ExtractedEdge) -> bool {
    edge.kind == SELECTOR_USE || edge.kind == UNBOUND_IMPORT
}

/// The stylesheets a file loads: their paths, and the path of each one a default import binds, by
/// the name it binds.
#[derive(Default)]
struct Loaded<'a> {
    files: HashSet<&'a str>,
    by_name: HashMap<&'a str, &'a str>,
}

fn is_scoped(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .unwrap_or(path)
        .contains(SCOPED_MARK)
}

/// The links of every use in `pending`, a reference with its file and the row of its symbol, in
/// the order written. `symbols` is each row's file, kind and qualified name; `styled_markup` the
/// files whose selectors are those of their `<style>` blocks.
pub(crate) fn selector_links(
    pending: &[(&str, usize, &ExtractedEdge)],
    symbols: &[(&str, &str, &str)],
    styled_markup: &HashSet<&str>,
    resolver: &Resolver,
) -> Vec<SelectorLink> {
    let mut definers: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut stylesheets: HashSet<&str> = HashSet::new();
    for (row, (file, kind, name)) in symbols.iter().enumerate() {
        if *kind == labels::SELECTOR {
            definers.entry(name).or_default().push(row);
            if !styled_markup.contains(file) {
                stylesheets.insert(file);
            }
        }
    }
    let mut links = Vec::new();
    if definers.is_empty() {
        return links;
    }
    let mut loaded: HashMap<&str, Loaded> = pending
        .iter()
        .filter(|(_, _, edge)| edge.kind == SELECTOR_USE)
        .map(|(file, _, _)| (*file, Loaded::default()))
        .collect();
    for (file, _, edge) in pending {
        let Some(of_file) = loaded.get_mut(file) else {
            continue;
        };
        let import = match edge.kind.as_str() {
            "imports" => (*edge).clone(),
            UNBOUND_IMPORT => ExtractedEdge {
                kind: "imports".to_string(),
                dst_name: DEFAULT_EXPORT.to_string(),
                ..(*edge).clone()
            },
            _ => continue,
        };
        let Some(target) = resolver.resolve(file, &import) else {
            continue;
        };
        let path = symbols[target.dst as usize].0;
        if !stylesheets.contains(path) {
            continue;
        }
        of_file.files.insert(path);
        if edge.kind == "imports"
            && edge.dst_name == DEFAULT_EXPORT
            && let Some(name) = &edge.local
        {
            of_file.by_name.insert(name, path);
        }
    }
    let mut linked: HashSet<(usize, usize)> = HashSet::new();
    let is_key = |edge: &ExtractedEdge| edge.bound.as_deref() == Some(SELECTOR_KEY);
    let uses = || {
        pending
            .iter()
            .filter(|(_, _, edge)| edge.kind == SELECTOR_USE)
    };
    // The names written as text first: one that a key names too keeps the edge of the text.
    let (texts, by_key) = (
        uses().filter(|(_, _, edge)| !is_key(edge)),
        uses().filter(|(_, _, edge)| is_key(edge)),
    );
    for (file, src, edge) in texts.chain(by_key) {
        let of_file = &loaded[file];
        let named = definers
            .get(edge.dst_name.as_str())
            .map(Vec::as_slice)
            .unwrap_or_default();
        let (proven, possible): (Vec<usize>, Vec<usize>) = match &edge.local {
            // A name read from what an import binds is that module's alone.
            Some(name) => {
                let sheet = of_file.by_name.get(name.as_str());
                let there = named
                    .iter()
                    .copied()
                    .filter(|&row| Some(&symbols[row].0) == sheet)
                    .collect();
                (there, Vec::new())
            }
            None => {
                let own: Vec<usize> = named
                    .iter()
                    .copied()
                    .filter(|&row| symbols[row].0 == *file)
                    .collect();
                let open: Vec<usize> = named
                    .iter()
                    .copied()
                    .filter(|&row| {
                        let path = symbols[row].0;
                        stylesheets.contains(path) && !is_scoped(path)
                    })
                    .collect();
                let here: Vec<usize> = open
                    .iter()
                    .copied()
                    .filter(|&row| of_file.files.contains(symbols[row].0))
                    .collect();
                if !own.is_empty() {
                    (own, Vec::new())
                } else if !here.is_empty() {
                    (here, Vec::new())
                } else if open.len() == 1 {
                    (open, Vec::new())
                } else if open.len() <= MAY_DEFINERS_MAX {
                    (Vec::new(), open)
                } else {
                    (Vec::new(), Vec::new())
                }
            }
        };
        // A key proves no use, whatever defines its name.
        let (proven, possible, rule) = if is_key(edge) {
            let named = if proven.is_empty() { possible } else { proven };
            (Vec::new(), named, SELECTOR_KEY_RULE)
        } else {
            (proven, possible, SELECTOR_NAME_RULE)
        };
        let possible_by = (!possible.is_empty()).then_some((rule, possible.len()));
        for dst in proven.into_iter().chain(possible) {
            if linked.insert((*src, dst)) {
                links.push(SelectorLink {
                    src: *src,
                    dst,
                    line: edge.line,
                    possible: possible_by,
                });
            }
        }
    }
    links
}
