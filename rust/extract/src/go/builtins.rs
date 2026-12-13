//! The names Go predeclares that a call can name (src/languages/go/builtins.ts), read from that
//! file itself, which builtins.gen.ts writes from go/types: both halves hold the same list.
use std::collections::HashSet;
use std::sync::LazyLock;

/// The text of src/languages/go/builtins.ts.
const SOURCE: &str = include_str!("../../../../src/languages/go/builtins.ts");

/// `BUILTINS`: each predeclared function and type of Go's universe scope.
pub static BUILTINS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| names(SOURCE).into_iter().collect());

/// The names of `new Set("a b c".split(" "))` in the file's text, in the order written.
fn names(source: &'static str) -> Vec<&'static str> {
    let list = source
        .split_once("new Set(\"")
        .and_then(|(_, rest)| rest.split_once("\".split(\" \")"))
        .map(|(list, _)| list)
        .expect("src/languages/go/builtins.ts holds BUILTINS as new Set(\"…\".split(\" \"))");
    list.split(' ').collect()
}

/// The names in the order builtins.ts writes them, for the parity test of the lists.
pub fn builtin_names() -> Vec<&'static str> {
    names(SOURCE)
}

#[cfg(test)]
mod tests {
    use super::BUILTINS;

    #[test]
    fn the_universe_scope_has_its_functions_and_types() {
        for name in ["len", "append", "int", "string", "any", "min"] {
            assert!(BUILTINS.contains(name), "{name}");
        }
        assert!(!BUILTINS.contains("nil"));
        assert!(!BUILTINS.contains(""));
    }
}
