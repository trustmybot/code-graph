//! Rust's own marks of test code: an attribute that makes a function a test, and `cfg` predicates
//! that hold only in a test build. A name, such as a module's `tests`, is never a mark.
use tree_sitter::Node;

use super::{TOKEN_TREE, leading};
use crate::tree16::{Source16, children, named};

/// The attribute that compiles an item only when its predicate holds
/// (conditional-compilation.html#the-cfg-attribute).
pub(super) const CFG: &str = "cfg";
/// The configuration option set in a test build (conditional-compilation.html#test), and the last
/// segment of an attribute that makes a function a test (attributes/testing.html), as in `#[tokio::test]`.
pub(super) const TEST: &str = "test";
/// The attributes that make a function a test under a name of their own: rstest's, test-case's two,
/// quickcheck_macros', proptest's and wasm-bindgen-test's.
const FRAMEWORK_TESTS: &[&str] = &[
    "rstest",
    "test_case",
    "test_matrix",
    "quickcheck",
    "property_test",
    "wasm_bindgen_test",
];
/// The built-in benchmark, which only `rustc --test` builds. Its whole path: a `bench` of another
/// crate, as `#[divan::bench]`, is built without the test harness.
const BENCH: &str = "bench";
/// An attribute before an item, and one inside what it is for (attributes.html).
pub(super) const OUTER: &str = "attribute_item";
pub(super) const INNER: &str = "inner_attribute_item";

/// Whether the item, or the file's root, `node` is test code by an attribute of its own.
pub fn marks_test(node: Node<'_>, src: &Source16) -> bool {
    let function = node.kind() == "function_item";
    let holder = node.child_by_field_name("body").unwrap_or(node);
    let outer = leading(node).into_iter().filter(|n| n.kind() == OUTER);
    let inner = children(holder).into_iter().filter(|n| n.kind() == INNER);
    outer.chain(inner).any(|item| {
        let Some(attribute) = named(item).into_iter().find(|n| n.kind() == "attribute") else {
            return false;
        };
        let Some(path) = attribute_path(attribute, src) else {
            return false;
        };
        if path == CFG {
            return attribute
                .child_by_field_name("arguments")
                .is_some_and(|input| predicates(input).iter().any(|p| only_in_tests(p, src)));
        }
        function && makes_test(&path)
    })
}

/// The path of an `attribute`, `cfg` or `tokio::test`.
pub(super) fn attribute_path(attribute: Node<'_>, src: &Source16) -> Option<String> {
    named(attribute).first().map(|path| src.text(*path))
}

/// Whether the attribute of the path `path` makes a function a test.
pub(super) fn makes_test(path: &str) -> bool {
    let last = path.rsplit("::").next().unwrap_or_default().trim();
    last == TEST || FRAMEWORK_TESTS.contains(&last) || path == BENCH
}

/// The predicates a `cfg`, an `all` or an `any` is given, each as its tokens.
pub(super) fn predicates(input: Node<'_>) -> Vec<Vec<Node<'_>>> {
    let tokens: Vec<Node<'_>> = children(input)
        .into_iter()
        .filter(|n| !super::is_comment(*n) && !matches!(n.kind(), "(" | ")"))
        .collect();
    tokens
        .split(|n| n.kind() == ",")
        .filter(|p| !p.is_empty())
        .map(<[Node<'_>]>::to_vec)
        .collect()
}

/// Whether a `cfg` predicate can hold only in a test build: `test`, an `all` with such a part, or an
/// `any` whose every part is one. A `not` and an option of another name or with a value are none.
pub(super) fn only_in_tests(predicate: &[Node<'_>], src: &Source16) -> bool {
    match predicate {
        [option] => src.text(*option) == TEST,
        [combinator, input] if input.kind() == TOKEN_TREE => {
            let parts = predicates(*input);
            let mut held = parts.iter().map(|p| only_in_tests(p, src));
            match src.text(*combinator).as_str() {
                "all" => held.any(|only| only),
                "any" => !parts.is_empty() && held.all(|only| only),
                _ => false,
            }
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use crate::rust::extract_rust;

    /// The names of the symbols of `text` marked as test code, in the order the file holds them.
    fn marked(text: &str) -> Vec<String> {
        let extraction = extract_rust("src/cart.rs", text).expect("a Rust file");
        extraction
            .symbols
            .into_iter()
            .filter(|s| s.marked_test == Some(1))
            .map(|s| s.qualified_name)
            .collect()
    }

    #[test]
    fn an_attribute_that_makes_a_function_a_test_marks_it() {
        for attribute in [
            "#[test]",
            "#[tokio::test]",
            "#[tokio::test(flavor = \"multi_thread\")]",
            "#[async_std::test]",
            "#[rstest]",
            "#[rstest::rstest]",
            "#[test_case(1, 2; \"adds\")]",
            "#[test_matrix([1, 2])]",
            "#[quickcheck]",
            "#[property_test]",
            "#[wasm_bindgen_test]",
            "#[bench]",
            "#[test]\n#[should_panic(expected = \"empty\")]",
            "/// Adds.\n#[ignore]\n// why\n#[test]",
        ] {
            let text = format!("{attribute}\nfn adds() {{ fn inner() {{}} }}\nfn total() {{}}\n");
            assert_eq!(marked(&text), ["adds", "inner"], "{attribute}");
        }
    }

    #[test]
    fn an_attribute_of_another_name_marks_nothing() {
        for attribute in [
            "#[testing]",
            "#[test::helper]",
            "#[fixture]",
            "#[divan::bench]",
            "#[doc = \"test\"]",
            "#[cfg_attr(test, allow(dead_code))]",
            "#[cfg_attr(feature = \"slow\", test)]",
            "#[inline]",
        ] {
            let text = format!("{attribute}\nfn adds() {{}}\n");
            assert_eq!(marked(&text), [""; 0], "{attribute}");
        }
        assert_eq!(marked("mod tests { fn adds() {} }\nfn test() {}"), [""; 0]);
    }

    #[test]
    fn a_cfg_marks_when_it_can_hold_only_in_a_test_build() {
        for (predicate, marks) in [
            ("test", true),
            ("test,", true),
            ("all(test, unix)", true),
            ("all(unix, test)", true),
            ("all(feature = \"x\", all(test))", true),
            ("any(test, all(test, unix))", true),
            ("any(test, feature = \"x\")", false),
            ("any(all(test, unix), windows)", false),
            ("all(any(test, unix), windows)", false),
            ("all(unix, not(test))", false),
            ("not(test)", false),
            ("any()", false),
            ("all()", false),
            ("feature = \"test\"", false),
            ("test = \"unit\"", false),
            ("unix", false),
        ] {
            let text = format!("#[cfg({predicate})]\nfn adds() {{}}\n");
            assert_eq!(marked(&text) == ["adds"], marks, "cfg({predicate})");
        }
    }

    #[test]
    fn everything_a_marked_item_holds_is_marked() {
        let text = "struct Cart { items: u32, #[cfg(test)] seen: u32 }
#[cfg(test)]
impl Cart { const FULL: u32 = 9; fn sample() -> Cart { todo!() } }
impl Cart { fn add(&self) {} }
#[cfg(test)]
mod checks {
    static LIMIT: u32 = 1;
    struct Fake { size: u32 }
    impl Fake { fn new() -> Fake { [1].map(|n| n); todo!() } }
    mod deep { trait Shop { fn buy(&self); } }
}
#[cfg(test)]
const RATE: u32 = 2;
fn total() {}
";
        assert_eq!(
            marked(text),
            [
                "Cart.seen",
                "checks",
                "checks.LIMIT",
                "checks.Fake",
                "checks.Fake.size",
                "checks.deep",
                "checks.deep.Shop",
                "checks.deep.Shop.buy",
                "checks.Fake.new",
                "callback of `map`",
                "RATE",
                "Cart.FULL",
                "Cart.sample",
            ]
        );
    }

    #[test]
    fn an_inner_cfg_marks_what_its_file_or_module_holds() {
        assert_eq!(
            marked("//! Checks.\n#![cfg(test)]\nfn adds() {}\nmod deep { fn takes() {} }"),
            ["adds", "deep", "deep.takes"]
        );
        assert_eq!(
            marked("mod checks { #![cfg(test)] fn adds() {} }\nfn total() {}"),
            ["checks", "checks.adds"]
        );
        assert_eq!(marked("#![cfg(not(test))]\nfn adds() {}"), [""; 0]);
    }

    #[test]
    fn a_module_in_a_file_of_its_own_marks_nothing_here() {
        assert_eq!(marked("#[cfg(test)]\nmod checks;\nfn total() {}"), [""; 0]);
    }
}
