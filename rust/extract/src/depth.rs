//! How deeply nested a file may be, and the stack that holds a walk down to that depth. The walks of
//! every language recurse once or more per level of the syntax tree, and tree-sitter finds a node's
//! parent by walking down from the root, so without a limit one file can overflow the stack, which
//! ends the process, or take minutes.
use tree_sitter::Tree;

/// The most levels a syntax tree may have below its root, in every language; the readers of nested
/// input without a syntax tree (the JSON of the import settings, a chain of SQL operands) hold to it too.
pub const MAX_DEPTH: usize = 1000;

/// Why a file nested deeper than `MAX_DEPTH` has no symbols.
pub const TOO_DEEP: &str = "nested deeper than 1000 levels; not parsed";

/// The stack of the thread a build or an extraction runs on, whatever the platform gives its other
/// threads. A page never touched costs no memory, so it is far larger than a walk to `MAX_DEPTH` needs.
pub const STACK_BYTES: usize = 64 << 20;

/// Whether no node of `tree` is more than `MAX_DEPTH` levels below its root. Walks with a cursor,
/// never by recursion, and stops at the first node too deep.
pub fn within_max_depth(tree: &Tree) -> bool {
    let mut cursor = tree.walk();
    let mut depth = 0;
    loop {
        if cursor.goto_first_child() {
            depth += 1;
            if depth > MAX_DEPTH {
                return false;
            }
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return true;
            }
            depth -= 1;
        }
    }
}

/// What `run` gives, run on a thread of its own with a stack of `STACK_BYTES`; a panic in it goes on
/// in the caller. An error when the thread cannot be started.
pub fn on_deep_stack<T: Send>(run: impl FnOnce() -> T + Send) -> Result<T, String> {
    std::thread::scope(|scope| {
        let thread = std::thread::Builder::new()
            .name("code-graph build".to_string())
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, run)
            .map_err(|error| format!("the thread that reads the files cannot start: {error}"))?;
        match thread.join() {
            Ok(value) => Ok(value),
            Err(panic) => std::panic::resume_unwind(panic),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{MAX_DEPTH, TOO_DEEP, on_deep_stack, within_max_depth};
    use crate::extract_file;

    /// The tree of `n` nested JSON arrays: the document, each array, then the innermost's brackets.
    fn arrays(n: usize) -> tree_sitter::Tree {
        let mut parser = tree_sitter::Parser::new();
        parser
            .set_language(&tree_sitter_json::LANGUAGE.into())
            .expect("the JSON grammar loads");
        let text = "[".repeat(n) + &"]".repeat(n);
        parser.parse(text, None).expect("a tree")
    }

    #[test]
    fn a_tree_is_within_the_limit_up_to_its_last_level() {
        assert!(TOO_DEEP.contains(&format!(" {MAX_DEPTH} levels")));
        assert!(within_max_depth(&arrays(1)));
        assert!(within_max_depth(&arrays(MAX_DEPTH - 1)));
        assert!(!within_max_depth(&arrays(MAX_DEPTH)));
        assert!(!within_max_depth(&arrays(400_000)));
    }

    #[test]
    fn a_file_too_deep_says_so_and_one_at_the_limit_is_read() {
        let read = |n: usize| {
            let text = format!("const a = {}1{};\n", "(".repeat(n), ")".repeat(n));
            on_deep_stack(move || extract_file("typescript", "a.ts", &text)).expect("a thread")
        };
        // The declaration, its declarator and the parentheses are below the program.
        assert_eq!(read(MAX_DEPTH - 3).expect("read").symbols.len(), 2);
        assert_eq!(read(MAX_DEPTH - 2).unwrap_err(), TOO_DEEP);
    }

    #[test]
    fn a_panic_on_the_deep_stack_reaches_the_caller() {
        let caught = std::panic::catch_unwind(|| on_deep_stack(|| panic!("broken rule")));
        let message = caught.expect_err("the panic goes on");
        assert_eq!(message.downcast_ref::<&str>(), Some(&"broken rule"));
    }
}
