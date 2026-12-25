//! The file a module of a Rust crate is written in (items/modules.html#module-source-filenames of
//! the Rust Reference), read off the names of the commit's files. A crate's root is the nearest
//! `lib.rs` or `main.rs` above a file, or the file itself in Cargo's `src/bin`; a `#[path]`
//! attribute and a root of another name are not read.
use std::collections::HashSet;

use crate::posix;

/// How the name of a Rust file ends.
pub const RUST_FILE: &str = ".rs";
/// The names of the files that are a crate's root, by Cargo's layout.
const ROOTS: [&str; 2] = ["lib.rs", "main.rs"];
/// The file a module is that names its folder.
const FOLDER_MODULE: &str = "mod.rs";
/// The folder of a package's binaries, each file or folder of it a crate of its own.
const BINARIES: &str = "bin";

/// A module: the folder of its child modules, and the files that may be it, two for the root of a
/// package that holds a library and a binary.
struct Module {
    children: String,
    files: Vec<String>,
}

fn those_of(files: &HashSet<String>, asked: impl IntoIterator<Item = String>) -> Vec<String> {
    asked.into_iter().filter(|f| files.contains(f)).collect()
}

/// The roots of a crate in `folder`.
fn roots_in(folder: &str, files: &HashSet<String>) -> Vec<String> {
    those_of(files, ROOTS.map(|root| posix::join(&[folder, root])))
}

/// Whether `file` is a crate's root.
fn is_root(file: &str) -> bool {
    ROOTS.contains(&posix::basename(file).as_str())
        || posix::basename(&posix::dirname(file)) == BINARIES
}

/// The module the file `file` is.
fn module_of(file: &str) -> Module {
    let folder = posix::dirname(file);
    let own_folder = is_root(file) || posix::basename(file) == FOLDER_MODULE;
    let stem = posix::basename(file)
        .trim_end_matches(RUST_FILE)
        .to_string();
    Module {
        children: if own_folder {
            folder
        } else {
            posix::join(&[folder, stem])
        },
        files: vec![file.to_string()],
    }
}

/// The root of the crate `file` is in.
fn root_of(file: &str, files: &HashSet<String>) -> Option<Module> {
    if is_root(file) {
        return Some(module_of(file));
    }
    let mut folder = posix::dirname(file);
    loop {
        let roots = roots_in(&folder, files);
        if !roots.is_empty() {
            return Some(Module {
                children: folder,
                files: roots,
            });
        }
        let above = posix::dirname(&folder);
        if above == folder {
            return None;
        }
        folder = above;
    }
}

/// The module around the one whose child modules are in `children`.
fn parent_of(module: &Module, files: &HashSet<String>) -> Option<Module> {
    if module.files.iter().any(|file| is_root(file)) {
        return None;
    }
    let children = posix::dirname(&module.children);
    let mut found = roots_in(&children, files);
    found.extend(those_of(
        files,
        [
            posix::join(&[children.as_str(), FOLDER_MODULE]),
            format!("{children}{RUST_FILE}"),
        ],
    ));
    Some(Module {
        children,
        files: found,
    })
}

/// The file of the module at `path`, written in `from` as `crate::a`, `self::a` or `self::super::a`:
/// None when no file, or no one file, is that module.
pub fn module_at(from: &str, path: &str, files: &HashSet<String>) -> Option<String> {
    let mut names = path.split("::");
    let mut at = match names.next()? {
        "crate" => root_of(from, files)?,
        "self" => module_of(from),
        _ => return None,
    };
    for name in names {
        at = if name == "super" {
            parent_of(&at, files)?
        } else {
            let children = posix::join(&[at.children.as_str(), name]);
            Module {
                files: those_of(
                    files,
                    [
                        format!("{children}{RUST_FILE}"),
                        posix::join(&[children.as_str(), FOLDER_MODULE]),
                    ],
                ),
                children,
            }
        };
        if at.files.is_empty() {
            return None;
        }
    }
    match &mut at.files[..] {
        [one] => Some(std::mem::take(one)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::module_at;

    #[test]
    fn a_module_is_found_by_its_place_in_the_crate() {
        let files = [
            "src/lib.rs",
            "src/main.rs",
            "src/a.rs",
            "src/a/b.rs",
            "src/c/mod.rs",
            "src/c/d.rs",
            "src/bin/tool.rs",
            "src/bin/helper.rs",
            "one/main.rs",
            "one/x.rs",
        ]
        .map(str::to_string)
        .into();
        let at = |from: &str, path: &str| module_at(from, path, &files);
        let some = |file: &str| Some(file.to_string());
        assert_eq!(at("src/lib.rs", "self::a"), some("src/a.rs"));
        assert_eq!(at("src/lib.rs", "crate"), some("src/lib.rs"));
        assert_eq!(at("src/a/b.rs", "crate::c::d"), some("src/c/d.rs"));
        assert_eq!(at("src/a/b.rs", "self::super"), some("src/a.rs"));
        assert_eq!(at("src/c/d.rs", "self::super"), some("src/c/mod.rs"));
        assert_eq!(at("src/c/d.rs", "self::super::super::a"), some("src/a.rs"));
        assert_eq!(at("src/a.rs", "self::b"), some("src/a/b.rs"));
        assert_eq!(at("one/x.rs", "crate"), some("one/main.rs"));
        // The library and the binary of one package are both the root of `src/a.rs`.
        assert_eq!(at("src/a.rs", "crate"), None);
        assert_eq!(
            at("src/bin/tool.rs", "crate::helper"),
            some("src/bin/helper.rs")
        );
        assert_eq!(at("src/lib.rs", "self::missing"), None);
        assert_eq!(at("src/lib.rs", "serde"), None);
    }
}
