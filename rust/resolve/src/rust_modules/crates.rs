//! The packages of the commit by their Cargo.toml: which crate of the repo a name stands for in the
//! code of another one, and the edition a package is written in. A name is a crate of the repo only
//! where the manifest names its folder: one from a registry or a git address is another's, whatever
//! packages the repo has.
use std::collections::{BTreeSet, HashMap, HashSet};

use code_graph_extract::rust::manifest::{Dependency, Manifest, crate_name};

use super::{LIBRARY, SOURCES};
use crate::posix;

/// The manifests that could be read, by the folder of each.
#[derive(Default)]
pub(super) struct Crates {
    manifests: HashMap<String, Manifest>,
}

impl Crates {
    /// `texts` holds the text of each Cargo.toml, by its path.
    pub fn new(texts: &HashMap<String, String>) -> Self {
        let read = texts.iter().filter_map(|(path, text)| {
            let manifest = Manifest::read(path, text)?;
            Some((posix::dirname(path), manifest))
        });
        Self {
            manifests: read.collect(),
        }
    }

    /// Whether a `use` path in the package of the folder `package` starts at its crate's root.
    pub fn starts_at_root(&self, package: &str) -> bool {
        let manifest = self.manifests.get(package);
        manifest
            .and_then(|m| m.edition(self.workspace_of(package).map(|(_, shared)| shared)))
            .is_some_and(Manifest::starts_at_root)
    }

    /// The workspace the package of `folder` is in: the nearest one around it, its own included.
    fn workspace_of(&self, folder: &str) -> Option<(String, &Manifest)> {
        let mut folder = folder.to_string();
        loop {
            if let Some(found) = self.manifests.get(&folder).filter(|m| m.is_workspace()) {
                return Some((folder, found));
            }
            let above = posix::dirname(&folder);
            if above == folder {
                return None;
            }
            folder = above;
        }
    }

    /// The root of the library that the crates of the package `package` name `name`: its own, or one
    /// its manifest, or for it the workspace's, says the folder of. None when two may be it.
    pub fn library(&self, package: &str, name: &str, files: &HashSet<String>) -> Option<String> {
        let own = self.manifests.get(package)?;
        let mut found: BTreeSet<Option<String>> = BTreeSet::new();
        if own.package().is_some() && own.library().as_deref() == Some(name) {
            found.extend(self.root_of(package, files).map(Some));
        }
        let workspace = self.workspace_of(package);
        for dependency in own.dependencies() {
            let stated = if dependency.inherited {
                workspace.as_ref().and_then(|(folder, shared)| {
                    let mut shared = shared.shared().into_iter();
                    let stated = shared.find(|d| d.key == dependency.key)?;
                    Some((folder.as_str(), stated))
                })
            } else {
                Some((package, dependency.clone()))
            };
            let folder = stated.as_ref().and_then(|(base, d)| {
                let folder = posix::join(&[base, d.path.as_deref()?]);
                Some(folder.trim_end_matches('/').to_string())
            });
            let dependency = stated.map_or(dependency, |(_, stated)| stated);
            let there = folder.as_ref().and_then(|f| self.manifests.get(f));
            if self.name_of(&dependency, there) != name {
                continue;
            }
            let wanted = dependency.package.as_ref().unwrap_or(&dependency.key);
            let is_it = there.is_some_and(|m| m.package() == Some(wanted.as_str()));
            let root = folder.filter(|_| is_it);
            found.insert(root.and_then(|folder| self.root_of(&folder, files)));
        }
        let mut found = found.into_iter();
        found.next().filter(|_| found.next().is_none())?
    }

    /// The name code writes for a dependency: the manifest's own for it when it renames the package,
    /// else the library's.
    fn name_of(&self, dependency: &Dependency, there: Option<&Manifest>) -> String {
        let library = there
            .filter(|_| dependency.package.is_none())
            .and_then(Manifest::library);
        library.unwrap_or_else(|| crate_name(&dependency.key))
    }

    /// The root of the library of the package in `folder`.
    fn root_of(&self, folder: &str, files: &HashSet<String>) -> Option<String> {
        let stated = self.manifests.get(folder)?.library_file();
        let by_layout = posix::join(&[SOURCES, LIBRARY]);
        let root = posix::join(&[folder, stated.unwrap_or(&by_layout)]);
        files.contains(&root).then_some(root)
    }
}
