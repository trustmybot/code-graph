//! The files a TypeScript or JavaScript file runs in a process or a worker of their own, and those it
//! reads as text, by a call of the runtime's own functions with a path the file itself gives, or makes of the
//! constants of other files.
use tree_sitter::Node;

use super::load::{Loads, arguments_of, bare, member_name};
use super::paths::{By, Value, make, relative};
use super::scope::ReceiverTypes;
use super::{field, key_text, named, text};
use crate::contract::{READS_FILE, RUNS};

/// Node's functions that start a program: `f(program, [arguments])`.
const PROGRAM_FUNCTIONS: [&str; 4] = ["spawn", "spawnSync", "execFile", "execFileSync"];
/// Node's functions that read a file whole.
const READ_FUNCTIONS: [&str; 2] = ["readFile", "readFileSync"];

/// How a function of the runtime takes its paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Uses {
    /// The program, then an array of its arguments.
    Program,
    /// A script, as a path or a file URL, then an array of its arguments.
    Script,
    /// One array of the program and its arguments, or an object that holds it as `cmd`.
    Command,
    /// A script, as a path or a file URL.
    Worker,
    /// A file to read, as a path or a file URL.
    Read,
}

/// A file a call runs or reads: the kind of its edge, its path from the file's folder, or the text of
/// what it is made of when another file gives a part (`Value::as_hint`), and where the call names it.
#[derive(Debug)]
pub struct FileUse<'t> {
    pub kind: &'static str,
    pub path: String,
    pub at: Node<'t>,
}

impl<'t, 's> Loads<'t, 's> {
    /// The files a call or a `new` runs or reads whose paths the file itself gives, or makes
    /// of other files' constants. A relative path
    /// starts at the process's working folder, which the file does not give.
    pub fn files_used(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Vec<FileUse<'t>> {
        let Some(uses) = self.function_used(call, types) else {
            return Vec::new();
        };
        let arguments = arguments_of(call);
        let first = arguments.first().copied().map(bare);
        let list = arguments.get(1).copied().map(bare);
        // Each expression that may name a file, and whether a file URL names one there.
        let mut written: Vec<(Node<'t>, bool)> = Vec::new();
        match uses {
            Uses::Program => {
                written.extend(first.map(|f| (f, false)));
                written.extend(elements(list));
            }
            Uses::Script => {
                written.extend(first.map(|f| (f, true)));
                written.extend(elements(list));
            }
            Uses::Command => {
                let command = first.and_then(|f| match f.kind() {
                    "object" => self.member_of_object(f, "cmd"),
                    _ => Some(f),
                });
                written.extend(elements(command));
            }
            Uses::Worker | Uses::Read => written.extend(first.map(|f| (f, true))),
        }
        let kind = if uses == Uses::Read { READS_FILE } else { RUNS };
        written
            .into_iter()
            .filter_map(|(at, url)| {
                let by = if url { By::File } else { By::Argument };
                let path = match make(by, vec![self.value(at, types)?])? {
                    Value::Path(path) | Value::Url(path) => {
                        relative(&path).filter(|p| !p.ends_with('/'))?
                    }
                    made => made.as_hint(),
                };
                Some(FileUse { kind, path, at })
            })
            .collect()
    }

    /// The runtime's function a call names, through the import or the global that holds it.
    fn function_used(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Uses> {
        if call.kind() == "new_expression" {
            let constructor = field(call, "constructor")?;
            let global = constructor.kind() == "identifier"
                && text(self.src(), constructor) == "Worker"
                && self.is_free(constructor, "Worker", types);
            let worker = global
                || self
                    .library_name(constructor, "worker_threads", types)
                    .is_some_and(|name| name == "Worker");
            return worker.then_some(Uses::Worker);
        }
        let callee = bare(field(call, "function")?);
        if let Some(name) = self.library_name(callee, "child_process", types) {
            return match name.as_str() {
                "fork" => Some(Uses::Script),
                name => PROGRAM_FUNCTIONS.contains(&name).then_some(Uses::Program),
            };
        }
        if let Some(name) = self.bun_name(callee, types) {
            return match name.as_str() {
                "spawn" | "spawnSync" => Some(Uses::Command),
                "file" => Some(Uses::Read),
                _ => None,
            };
        }
        let name = self
            .library_name(callee, "fs", types)
            .or_else(|| self.library_name(callee, "fs/promises", types))
            .or_else(|| {
                // `fs.promises.readFile`, or a name that holds `fs.promises`.
                let object = bare(field(callee, "object")?);
                let promises = self.library_name(object, "fs", types)? == "promises";
                member_name(self.src(), callee).filter(|_| promises)
            })?;
        READ_FUNCTIONS
            .contains(&name.as_str())
            .then_some(Uses::Read)
    }

    /// The member of Bun's own module a callee names, by the global `Bun` or an import.
    fn bun_name(&self, callee: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<String> {
        let global = field(callee, "object").map(bare).filter(|object| {
            object.kind() == "identifier"
                && text(self.src(), *object) == "Bun"
                && self.is_free(*object, "Bun", types)
        });
        match global {
            Some(_) => member_name(self.src(), callee),
            None => self.library_name(callee, "bun", types),
        }
    }

    /// The value an object literal gives `key`.
    fn member_of_object(&self, object: Node<'t>, key: &str) -> Option<Node<'t>> {
        named(object)
            .into_iter()
            .filter(|pair| pair.kind() == "pair")
            .find(|pair| field(*pair, "key").is_some_and(|k| key_text(self.src(), k) == key))
            .and_then(|pair| field(pair, "value"))
    }
}

/// The elements an array literal writes out, each a plain string to the process it is passed to.
fn elements(list: Option<Node<'_>>) -> Vec<(Node<'_>, bool)> {
    list.map(bare)
        .filter(|l| l.kind() == "array")
        .map(named)
        .unwrap_or_default()
        .into_iter()
        .map(|element| (element, false))
        .collect()
}
