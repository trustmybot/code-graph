//! The files whose proofs rest on a macro of the standard library that the repo or an import may give
//! another meaning there (macros-by-example.html#scoping-exporting-and-importing). A `macro_rules!`
//! is in scope in the modules inside the one that writes it, and past a `#[macro_use]` on its module,
//! or on the crate, in those around it too.
use std::collections::{BTreeMap, HashMap, HashSet};

use code_graph_extract::contract::{ExtractedExport, ModuleItem};
use code_graph_extract::rust::statement_macros::{ASSUMES, DEFINES, MACRO_USE};

use super::{FOLDER_MODULE, Reading, folder_name};
use crate::posix;

/// The names each file gives under `role`.
fn under<'a>(
    exports: &'a HashMap<String, Vec<ExtractedExport>>,
    role: &str,
) -> BTreeMap<&'a str, Vec<&'a str>> {
    let mut found: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (file, given) in exports {
        for export in given {
            if let ExtractedExport::Item { module, name, is } = export
                && module == role
                && *is == ModuleItem::Open
            {
                found.entry(file).or_default().push(name);
            }
        }
    }
    found
}

/// The name of the module a file is by its place: `a` for `a.rs` and `a/mod.rs`.
fn module_name(file: &str) -> String {
    let name = posix::basename(file);
    if name == FOLDER_MODULE {
        return folder_name(file);
    }
    name.trim_end_matches(".rs").to_string()
}

/// Whether the file is in the folder or in one below it.
fn is_below(file: &str, folder: &str) -> bool {
    folder == "." || file.starts_with(&format!("{folder}/"))
}

impl Reading<'_> {
    /// The files in which a macro they take for the standard library's may be another.
    pub(super) fn with_own_macros(
        &self,
        exports: &HashMap<String, Vec<ExtractedExport>>,
    ) -> HashSet<String> {
        let defines = under(exports, DEFINES);
        let taken = under(exports, MACRO_USE);
        if defines.is_empty() && taken.is_empty() {
            return HashSet::new();
        }
        let taken_modules: HashSet<&str> = taken
            .values()
            .flatten()
            .copied()
            .filter(|n| !n.is_empty())
            .collect();
        // The macros of a file that a `#[path]` or an `include!` places may be taken in by any name.
        let is_taken = |file: &str| {
            taken_modules.contains(module_name(file).as_str())
                || (!taken_modules.is_empty() && self.written.placed.contains(file))
                || self.written.included.contains(file)
        };
        let assumes = under(exports, ASSUMES);
        let rests = assumes.into_iter().filter(|(file, names)| {
            let mut around = None;
            let mut is_in = |outer: &str| {
                let around = around.get_or_insert_with(|| self.files_around(file));
                match around {
                    Some(files) => files.contains(outer),
                    // The modules in a file are below its folder, but for one a `#[path]` places.
                    None => {
                        self.written.placed.contains(*file)
                            || is_below(file, &posix::dirname(outer))
                    }
                }
            };
            let of_crates = taken
                .iter()
                .any(|(outer, modules)| modules.contains(&"") && (outer == file || is_in(outer)));
            of_crates
                || defines.iter().any(|(outer, own)| {
                    own.iter().any(|name| names.contains(name))
                        && (is_taken(outer) || (outer != file && is_in(outer)))
                })
        });
        rests.map(|(file, _)| file.to_string()).collect()
    }

    /// The files of the modules `file` is in; None when one of them is not proven.
    fn files_around(&self, file: &str) -> Option<HashSet<String>> {
        let mut found = HashSet::new();
        let mut asked = vec![file.to_string()];
        while let Some(file) = asked.pop() {
            for (outer, _) in self.parents(&file)? {
                if found.insert(outer.clone()) {
                    asked.push(outer.clone());
                }
            }
        }
        Some(found)
    }
}
