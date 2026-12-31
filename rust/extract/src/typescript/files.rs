//! The files a TypeScript or JavaScript file runs in a process or a worker of their own, and those it
//! reads as text, by a call of the runtime's own functions with a path the file itself gives, or makes of the
//! constants of other files.
use tree_sitter::Node;

use super::load::{Loads, arguments_of, bare, is_exported, member_name, wrapped_whole};
use super::paths::{By, Value, make, relative};
use super::scope::{Binder, ReceiverTypes};
use super::{FUNCTION_NODES, field, is_field, is_target, key_text, lone_export, named, text};
use crate::contract::{READS_FILE, RUNS};
use crate::tree16::descendants_of_type;

/// Node's functions that start a program: `f(program, [arguments])`.
const PROGRAM_FUNCTIONS: [&str; 4] = ["spawn", "spawnSync", "execFile", "execFileSync"];
/// Node's functions that read a file whole.
const READ_FUNCTIONS: [&str; 2] = ["readFile", "readFileSync"];

/// The most constants one argument list is read through, so that constants that spread each other end.
const CONSTANTS_MAX: usize = 32;
/// The methods of an array that leave it as it is, hand it to no function and give no part of it to
/// write to.
const READING_METHODS: [&str; 15] = [
    "at",
    "concat",
    "entries",
    "includes",
    "indexOf",
    "join",
    "keys",
    "lastIndexOf",
    "slice",
    "toReversed",
    "toSorted",
    "toSpliced",
    "toString",
    "values",
    "with",
];
/// Values that are no array: options, a callback or a text where an argument list may stand.
const NO_LISTS: [&str; 7] = [
    "object",
    "string",
    "template_string",
    "number",
    "null",
    "undefined",
    "false",
];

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

/// What a call runs or reads.
#[derive(Debug, Default)]
pub struct FilesUsed<'t> {
    pub files: Vec<FileUse<'t>>,
    /// The part of the argument list whose content the file does not prove, when the call names no
    /// file beside it: it may name one there.
    pub unread: Option<Node<'t>>,
}

/// The elements of an argument list, those of the constants it is made of in their place.
#[derive(Default)]
struct Elements<'t> {
    /// Each element, and where the call names it: the constant that holds it, else the element.
    written: Vec<(Node<'t>, Node<'t>)>,
    /// The first part whose content is not proven.
    unread: Option<Node<'t>>,
    /// How many constants were read.
    constants: usize,
}

impl<'t, 's> Loads<'t, 's> {
    /// The files a call or a `new` runs or reads whose paths the file itself gives, or makes
    /// of other files' constants. A relative path
    /// starts at the process's working folder, which the file does not give.
    pub fn files_used(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> FilesUsed<'t> {
        let Some(uses) = self.function_used(call, types) else {
            return FilesUsed::default();
        };
        let first = (uses != Uses::Command)
            .then(|| arguments_of(call).first().copied().map(bare))
            .flatten();
        let mut elements = Elements::default();
        if let Some(list) = self.argument_list(uses, call) {
            self.read_list(list, None, types, &mut elements);
        }
        let kind = if uses == Uses::Read { READS_FILE } else { RUNS };
        // The program is a plain string to the process, as each argument is.
        let first = first.map(|f| (f, f, uses != Uses::Program));
        let written = elements.written.into_iter().map(|(e, at)| (e, at, false));
        let files: Vec<FileUse<'t>> = first
            .into_iter()
            .chain(written)
            .filter_map(|(element, at, url)| {
                let by = if url { By::File } else { By::Argument };
                let path = match make(by, vec![self.value(element, types)?])? {
                    Value::Path(path) | Value::Url(path) => {
                        relative(&path).filter(|p| !p.ends_with('/'))?
                    }
                    made => made.as_hint(),
                };
                Some(FileUse { kind, path, at })
            })
            .collect();
        let unread = elements.unread.filter(|_| files.is_empty());
        FilesUsed { files, unread }
    }

    /// The expression that gives the arguments of the process `call` starts.
    fn argument_list(&self, uses: Uses, call: Node<'t>) -> Option<Node<'t>> {
        let argument = |at: usize| arguments_of(call).get(at).copied().map(bare);
        match uses {
            Uses::Program | Uses::Script => argument(1),
            Uses::Command => argument(0).and_then(|first| match first.kind() {
                "object" => self.member_of_object(first, "cmd").map(bare),
                _ => Some(first),
            }),
            Uses::Worker | Uses::Read => None,
        }
    }

    /// Reads the elements of `list` in their order, each as if it were written there: those of an
    /// array literal, and of a constant that holds one, whole or spread. `at` is where the call names
    /// a constant that holds them all.
    fn read_list(
        &self,
        list: Node<'t>,
        at: Option<Node<'t>>,
        types: &ReceiverTypes<'t, 's>,
        into: &mut Elements<'t>,
    ) {
        let list = bare(list);
        if list.kind() == "array" {
            for element in named(list).into_iter().filter(|e| e.kind() != "comment") {
                let at = at.unwrap_or(element);
                if element.kind() != "spread_element" {
                    into.written.push((element, at));
                } else if let Some(spread) = past_comments(element) {
                    self.read_list(spread, Some(at), types, into);
                }
            }
            return;
        }
        let no_list = |n: Node<'_>| {
            at.is_none() && (NO_LISTS.contains(&n.kind()) || FUNCTION_NODES.contains(&n.kind()))
        };
        if no_list(list) {
            return;
        }
        let held = self.constant(list, types);
        if let Some((_, value)) = held
            && no_list(value)
        {
            return;
        }
        let array = held.filter(|(declarator, value)| {
            value.kind() == "array"
                && into.constants < CONSTANTS_MAX
                && self.stays_as_written(*declarator, types)
        });
        match array {
            Some((_, value)) => {
                into.constants += 1;
                self.read_list(value, Some(at.unwrap_or(list)), types, into);
            }
            None => {
                into.unread.get_or_insert(list);
            }
        }
    }

    /// Whether nothing in the file can change the array the `const` at `declarator` holds: no other
    /// file has it, and each use of its name only reads it.
    fn stays_as_written(&self, declarator: Node<'t>, types: &ReceiverTypes<'t, 's>) -> bool {
        if let Some(known) = self.unchanged.borrow().get(&declarator.id()) {
            return *known;
        }
        let statement = declarator.parent();
        let scope = statement.and_then(|s| s.parent());
        let own = !is_exported(declarator)
            && statement.is_some_and(|s| lone_export(self.src(), s).is_none());
        let stays = field(declarator, "name")
            .zip(scope)
            .is_some_and(|(name, scope)| {
                let written = text(self.src(), name);
                own && descendants_of_type(scope, &["identifier", "shorthand_property_identifier"])
                    .into_iter()
                    .filter(|n| *n != name && text(self.src(), *n) == written)
                    .filter(|n| types.binder(*n, &written) == Binder::Node(declarator))
                    .all(|n| self.only_reads(n, types))
            });
        self.unchanged.borrow_mut().insert(declarator.id(), stays);
        stays
    }

    /// Whether the array the name at `node` holds is only read there: it is copied, asked for an
    /// element or its length, or given to a process as its arguments. Any other use may write to it,
    /// or hand it to code that does.
    fn only_reads(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> bool {
        let whole = wrapped_whole(node);
        let Some(up) = whole.parent() else {
            return false;
        };
        let read = |link: Node<'t>| {
            let link = wrapped_whole(link);
            let deleted = link.parent().is_some_and(|p| {
                field(p, "operator").is_some_and(|o| text(self.src(), o) == "delete")
            });
            !deleted && !is_target(link)
        };
        let called = |link: Node<'t>| {
            let link = wrapped_whole(link);
            link.parent()
                .is_some_and(|p| p.kind() == "call_expression" && is_field(p, "function", link))
        };
        match up.kind() {
            "spread_element" | "type_query" => true,
            "for_in_statement" => is_field(up, "right", whole),
            // A method called by a key that is not known may be one that writes.
            "subscript_expression" => is_field(up, "object", whole) && read(up) && !called(up),
            "member_expression" => member_name(self.src(), up).is_some_and(|name| {
                if called(up) {
                    READING_METHODS.contains(&name.as_str())
                } else {
                    name == "length" && read(up)
                }
            }),
            "arguments" => self.starts_with(up, node, types),
            // `{ cmd: args }`, given to the call that starts the process.
            "pair" | "object" => {
                let object = if up.kind() == "pair" {
                    up.parent()
                } else {
                    Some(up)
                };
                object
                    .and_then(|o| wrapped_whole(o).parent())
                    .is_some_and(|given| {
                        given.kind() == "arguments" && self.starts_with(given, node, types)
                    })
            }
            _ => false,
        }
    }

    /// Whether the call of these `arguments` starts a process with `list` as its argument list, of
    /// which the runtime takes a copy.
    fn starts_with(
        &self,
        arguments: Node<'t>,
        list: Node<'t>,
        types: &ReceiverTypes<'t, 's>,
    ) -> bool {
        arguments.parent().is_some_and(|call| {
            self.function_used(call, types)
                .and_then(|uses| self.argument_list(uses, call))
                == Some(list)
        })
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
            .find_map(|part| match part.kind() {
                "pair" => field(part, "key")
                    .filter(|k| key_text(self.src(), *k) == key)
                    .and_then(|_| field(part, "value")),
                "shorthand_property_identifier" => (text(self.src(), part) == key).then_some(part),
                _ => None,
            })
    }
}

/// What a spread element spreads.
fn past_comments(spread: Node<'_>) -> Option<Node<'_>> {
    named(spread).into_iter().find(|c| c.kind() != "comment")
}
