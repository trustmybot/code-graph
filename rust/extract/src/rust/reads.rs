//! Where a Rust name is read as a value and not called, told from its place in the tree alone
//! (expressions.html, patterns.html).
use tree_sitter::Node;

use crate::tree16::ancestors;

/// The nodes that bind the name in their `pattern` field and read the ones in their other fields
/// (statements.html#let-statements, expressions/loop-expr.html, items/functions.html).
const BINDERS: &[&str] = &[
    "parameter",
    "variadic_parameter",
    "let_declaration",
    "for_expression",
    "let_condition",
];
/// An assignment and a compound assignment (expressions/operator-expr.html#assignment-expressions):
/// the name on the left is written, not read.
const ASSIGNMENTS: &[&str] = &["assignment_expression", "compound_assignment_expr"];
/// The nodes whose own identifiers are no value: a closure's parameters, an attribute's path, a
/// lifetime, a label, a path in a visibility, an `extern crate`, a type with generic arguments, a
/// macro's name and what the parser could not read.
const NO_VALUE: &[&str] = &[
    "closure_parameters",
    "attribute",
    "lifetime",
    "label",
    "visibility_modifier",
    "extern_crate_declaration",
    "generic_type",
    "macro_invocation",
    "macro_definition",
    "ERROR",
];

/// Whether an identifier, or a path of more than one name, is read as a value: any use of it as an
/// expression but the callee of a call, the left side of an assignment, a name a declaration or a
/// pattern writes, a segment of a longer path, a name in a `use`, and a token of a macro's input or of a
/// `macro_rules!` body. The object of a field access or an index that is assigned to is read.
pub fn is_read(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    let kind = parent.kind();
    let is_field = |field: &str| parent.child_by_field_name(field) == Some(node);
    if kind == "match_pattern" {
        // A match arm's guard is an expression (expressions/match-expr.html#match-guards).
        return is_field("condition");
    }
    if kind.ends_with("_pattern")
        || kind.starts_with("token_")
        || kind.starts_with("use_")
        || kind.starts_with("scoped_")
        || NO_VALUE.contains(&kind)
    {
        return false;
    }
    if BINDERS.contains(&kind) {
        return !is_field("pattern");
    }
    if ASSIGNMENTS.contains(&kind) {
        return !is_field("left");
    }
    !is_field("name") && !is_callee(node)
}

/// Whether an expression is what a call calls, in parentheses or with generic arguments or not
/// (expressions/call-expr.html).
fn is_callee(node: Node<'_>) -> bool {
    let mut at = node;
    for parent in ancestors(node) {
        match parent.kind() {
            "parenthesized_expression" | "generic_function" => at = parent,
            "call_expression" => return parent.child_by_field_name("function") == Some(at),
            _ => return false,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use crate::rust::extract_rust;

    /// The value reads of `text`, as `reader -> target`, in the order stored; a read in a macro's
    /// input ends with ` (macro)`. The target of one the resolver is to find is its module's path
    /// and the name there.
    fn reads(text: &str) -> Vec<String> {
        let extraction = extract_rust("src/till.rs", text).expect("a Rust file");
        extraction
            .edges
            .iter()
            .filter(|e| e.kind == "references")
            .map(|e| {
                let name = |row: usize| extraction.symbols[row].qualified_name.clone();
                let target = match (&e.hint, e.target) {
                    (Some(module), None) => format!("{module} {}", e.dst_name),
                    (_, target) => name(target.expect("the file or a module gives the name")),
                };
                let mark = if e.in_macro == Some(1) {
                    " (macro)"
                } else {
                    ""
                };
                format!("{} -> {target}{mark}", name(e.src))
            })
            .collect()
    }

    const ITEMS: &str = "const RATE: u32 = 3;\nstatic LIMIT: u32 = 9;\nstruct Coin(u32);\nfn double(n: u32) -> u32 { n * 2 }\nfn apply(f: fn(u32) -> u32, n: u32) -> u32 { f(n) }\n";

    fn in_function(body: &str) -> Vec<String> {
        reads(&format!(
            "{ITEMS}fn pay(xs: Vec<u32>) -> u32 {{ {body} }}\n"
        ))
    }

    #[test]
    fn a_constant_a_static_and_a_function_read_as_values_are_referenced_once_each() {
        assert_eq!(in_function("RATE + RATE"), ["pay -> RATE"]);
        assert_eq!(in_function("let n = LIMIT; n"), ["pay -> LIMIT"]);
        assert_eq!(in_function("apply(double, 1)"), ["pay -> double"]);
        assert_eq!(
            in_function("xs.iter().map(Coin).count() as u32"),
            ["pay -> Coin"]
        );
        assert_eq!(
            in_function("if xs[RATE as usize] > LIMIT { return *&RATE; } 0"),
            ["pay -> RATE", "pay -> LIMIT"]
        );
        // With generic arguments and in parentheses, a function not called is still a value.
        assert_eq!(
            reads("fn first<T>(x: T) -> T { x }\nfn pick() -> fn(u8) -> u8 { (first::<u8>) }\n"),
            ["pick -> first"]
        );
    }

    #[test]
    fn a_callee_an_assigned_name_a_path_and_a_declared_name_are_no_reads() {
        assert_eq!(in_function("double(1)"), [""; 0]);
        assert_eq!(in_function("(double)(1)"), [""; 0]);
        assert_eq!(in_function("far::RATE + xs.RATE"), [""; 0]);
        assert_eq!(
            reads("static mut SEEN: u32 = 0;\nfn mark() { unsafe { SEEN = 1; SEEN += 1; } }\n"),
            [""; 0]
        );
        // An index or a field that is assigned to reads its object.
        assert_eq!(
            reads("static mut SEEN: [u32; 2] = [0; 2];\nfn mark() { unsafe { SEEN[0] = 1; } }\n"),
            ["mark -> SEEN"]
        );
        assert_eq!(in_function("'RATE: loop { break 'RATE; } 0"), [""; 0]);
    }

    #[test]
    fn a_name_bound_nearer_hides_the_item() {
        assert_eq!(
            reads("const RATE: u32 = 3;\nfn pay(RATE: u32) -> u32 { RATE }\n"),
            [""; 0]
        );
        assert_eq!(in_function("let double = 1; double"), [""; 0]);
        assert_eq!(
            in_function("match xs.first() { Some(double) => **double, None => 0 }"),
            [""; 0]
        );
        assert_eq!(
            in_function("if let Some(double) = xs.first() { return **double; } 0"),
            [""; 0]
        );
        assert_eq!(in_function("for double in xs { drop(double); } 0"), [""; 0]);
        assert_eq!(
            in_function("xs.iter().map(|double| double + 1).sum()"),
            [""; 0]
        );
        // A generic constant of the name, and an item of a block, hide the module's too.
        assert_eq!(
            reads("const N: usize = 2;\nfn size<const N: usize>() -> usize { N }\n"),
            [""; 0]
        );
        assert_eq!(in_function("const RATE: u32 = 1; RATE"), [""; 0]);
    }

    #[test]
    fn a_read_belongs_to_the_symbol_that_owns_it() {
        // A table is the reader of the functions it holds, and its reader the table's.
        assert_eq!(
            reads(
                "fn hook_a() {}\nfn hook_b() {}\nstatic HOOKS: &[fn()] = &[hook_a, hook_b];\nfn run() { for hook in HOOKS { hook(); } }\n"
            ),
            ["HOOKS -> hook_a", "HOOKS -> hook_b", "run -> HOOKS"]
        );
        // A closure is a function of its own; an array type's length and a discriminant are read
        // by their type.
        assert_eq!(
            reads(
                "const RATE: usize = 3;\nstruct Till { coins: [u32; RATE] }\nenum Size { Small = RATE as isize }\nfn pay(xs: Vec<usize>) -> usize { xs.iter().map(|x| x * RATE).sum() }\n"
            ),
            ["Till -> RATE", "Size -> RATE", "callback of `map` -> RATE"]
        );
    }

    #[test]
    fn a_module_reads_its_own_items_and_not_its_parents() {
        assert_eq!(
            reads(
                "const RATE: u32 = 3;\nmod shop {\n    const FEE: u32 = 1;\n    fn helper() -> u32 { 0 }\n    fn pay() -> u32 { FEE + RATE }\n    static TABLE: &[fn() -> u32] = &[helper];\n}\n"
            ),
            ["shop.pay -> shop.FEE", "shop -> shop.helper"]
        );
    }

    const USES: &str = "mod rates;\nmod shade;\nuse rates::{self as r, helper, sub::{self}, LIMIT as MOST, RATE};\nuse shade::shade;\nuse serde::FAR;\nmod twice;\n#[cfg(test)]\nmod twice {}\n";

    fn across(body: &str) -> Vec<String> {
        reads(&format!("{USES}fn pay(xs: Vec<u32>) -> u32 {{ {body} }}\n"))
    }

    #[test]
    fn a_read_through_a_use_or_a_module_names_the_module_and_the_name_there() {
        assert_eq!(across("RATE + RATE"), ["pay -> self::rates RATE"]);
        assert_eq!(across("MOST"), ["pay -> self::rates LIMIT"]);
        assert_eq!(across("run(helper)"), ["pay -> self::rates helper"]);
        assert_eq!(across("run(rates::helper)"), ["pay -> self::rates helper"]);
        assert_eq!(
            across("run((r::helper::<u8>))"),
            ["pay -> self::rates helper"]
        );
        assert_eq!(across("sub::RATE"), ["pay -> self::rates::sub RATE"]);
        assert_eq!(across("self::RATE"), ["pay -> self RATE"]);
        assert_eq!(across("crate::a::RATE"), ["pay -> crate::a RATE"]);
        assert_eq!(across("super::RATE"), ["pay -> self::super RATE"]);
        // A module and what a `use` through it brings in share the name.
        assert_eq!(
            across("run(shade, shade::RATE)"),
            ["pay -> self::shade shade", "pay -> self::shade RATE"]
        );
        assert_eq!(across("dbg!(RATE)"), ["pay -> self::rates RATE (macro)"]);
        // A local variable hides no module.
        assert_eq!(
            across("let rates = 1; rates::RATE"),
            ["pay -> self::rates RATE"]
        );
        assert_eq!(
            reads(
                "mod shop { mod till { fn pay() -> u32 { super::RATE + super::super::FEE } } }\n"
            ),
            [
                "shop.till.pay -> self::shop RATE",
                "shop.till.pay -> self FEE"
            ]
        );
    }

    #[test]
    fn a_read_the_scopes_of_the_file_do_not_tie_to_a_module_names_none() {
        for body in [
            "helper(1) + rates::helper(1) + (rates::helper)(1)",
            "let helper = 1; helper",
            "const RATE: u32 = 1; RATE",
            "use other::RATE; RATE",
            "use rates::*; RATE",
            "mod rates { pub const RATE: u32 = 1; } rates::RATE",
            "rates::RATE = 1; 0",
            "match 1 { rates::RATE => 0, _ => 1 }",
            "FAR + twice::RATE + far::RATE + ::serde::RATE + u32::MAX + sub",
            "rates!(1); RATE",
        ] {
            assert_eq!(across(body), [""; 0], "{body}");
        }
        // Each `T` and `RATE` here is a generic parameter.
        assert_eq!(
            reads(
                "mod T;\nuse T::RATE;\nfn pay<T: Till, const RATE: u32>() -> u32 { T::RATE + RATE }\n"
            ),
            [""; 0]
        );
        assert_eq!(
            reads("use a::*;\nfn pay() -> u32 { RATE + a::RATE }\n"),
            [""; 0]
        );
    }

    #[test]
    fn an_item_some_builds_leave_out_is_read_only_where_nothing_else_may_give_its_name() {
        let fee = "#[cfg(windows)]\nconst FEE: u32 = 1;\n";
        let reader = "fn pay() -> u32 { FEE }\n";
        assert_eq!(reads(&format!("{fee}{reader}")), ["pay -> FEE"]);
        assert_eq!(reads(&format!("use a::*;\n{fee}{reader}")), [""; 0]);
        assert_eq!(reads(&format!("fees!();\n{fee}{reader}")), [""; 0]);
        // The prelude gives every module a `drop`; an item always there hides it.
        let of_drop = "fn drop() {}\nfn pay() { run(drop); }\n";
        assert_eq!(reads(of_drop), ["pay -> drop"]);
        assert_eq!(reads(&format!("#[cfg(windows)]\n{of_drop}")), [""; 0]);
        // A test function is in a test build alone.
        let test = "#[test]\nfn checks() {}\nfn pay() { run(checks); }\n";
        assert_eq!(reads(test), ["pay -> checks"]);
        assert_eq!(reads(&format!("use a::*;\n{test}")), [""; 0]);
        // In a macro's input too: the macro of a statement may declare no item, a glob brings any.
        let printed = "fn pay() { dbg!(FEE); }\n";
        assert_eq!(reads(&format!("{fee}{printed}")), ["pay -> FEE (macro)"]);
        assert_eq!(reads(&format!("use a::*;\n{fee}{printed}")), [""; 0]);
    }

    #[test]
    fn an_item_whose_cfg_the_one_around_the_read_proves_hides_a_glob() {
        let cases = [
            ("a", "a", true),
            ("all(a, b)", "all(b, a)", true),
            ("a", "all(b, a)", true),
            ("any(a, feature = \"x\")", "feature = \"x\"", true),
            ("not(a)", "not(any(a, b))", true),
            (
                "all(a, any(b, c))",
                "all(a, not(all(not(b), not(c))))",
                true,
            ),
            ("a", "b", false),
            ("a", "not(a)", false),
            ("a", "any(a, b)", false),
            ("all(a, b)", "a", false),
            ("feature = \"x\"", "feature = \"y\"", false),
        ];
        for (of_item, of_read, want) in cases {
            let item = format!("use a::*;\n#[cfg({of_item})]\nconst FEE: u32 = 1;\n");
            let proven: &[&str] = if want { &["pay -> FEE"] } else { &[] };
            for reader in [
                format!("#[cfg({of_read})]\nfn pay() -> u32 {{ FEE }}\n"),
                format!("fn pay() -> u32 {{ #[cfg({of_read})] {{ return FEE; }} 0 }}\n"),
                format!("fn pay() -> Till {{ Till {{ #[cfg({of_read})] fee: 1 + FEE }} }}\n"),
                format!(
                    "fn pay(n: u32) {{ match n {{ #[cfg({of_read})] 1 => run(FEE), _ => {{}} }} }}\n"
                ),
            ] {
                assert_eq!(
                    reads(&format!("{item}{reader}")),
                    proven,
                    "{of_item}: {reader}"
                );
            }
        }
        // The file's own attribute, an attribute that writes a `cfg`, and a test function's.
        for text in [
            "#![cfg(a)]\nuse a::*;\n#[cfg(a)]\nconst FEE: u32 = 1;\nfn pay() -> u32 { FEE }\n",
            "use a::*;\n#[cfg_attr(b, cfg(a))]\nconst FEE: u32 = 1;\n#[cfg(a)]\nfn pay() -> u32 { FEE }\n",
            "use a::*;\n#[cfg(test)]\nconst FEE: u32 = 1;\n#[test]\nfn pay() { run(FEE); }\n",
        ] {
            assert_eq!(reads(text), ["pay -> FEE"], "{text}");
        }
        // An attribute macro may write the test under another `cfg`; an attribute before an item
        // says nothing of the one after it.
        for text in [
            "use a::*;\n#[tokio::test]\nfn fee() {}\n#[test]\nfn pay() { run(fee); }\n",
            "use a::*;\n#[cfg(a)]\nconst FEE: u32 = 1;\n#[cfg(a)]\nfn none() {}\nfn pay() -> u32 { FEE }\n",
        ] {
            assert_eq!(reads(text), [""; 0], "{text}");
        }
    }

    /// What each call written as code is linked to in its file, by name.
    fn calls(text: &str) -> Vec<String> {
        let extraction = extract_rust("src/till.rs", text).expect("a Rust file");
        let edges = extraction.edges.iter();
        let targets = edges.filter(|e| e.call == Some(1)).filter_map(|e| e.target);
        targets
            .map(|row| extraction.symbols[row].qualified_name.clone())
            .collect()
    }

    #[test]
    fn a_call_is_linked_to_an_item_under_cfg_as_a_read_is() {
        let fee = "#[cfg(windows)]\nfn fee() -> u32 { 1 }\n";
        let pay = "fn pay() -> u32 { fee() }\n";
        assert_eq!(calls(&format!("{fee}{pay}")), ["fee"]);
        assert_eq!(calls(&format!("use a::*;\n{fee}{pay}")), [""; 0]);
        assert_eq!(calls(&format!("fees!();\n{fee}{pay}")), [""; 0]);
        assert_eq!(
            calls(&format!("use a::*;\n{fee}#[cfg(windows)]\n{pay}")),
            ["fee"]
        );
        let within = "fn fee() -> u32 { 2 }\nfn pay() -> u32 { #[cfg(windows)] fn fee() -> u32 { 1 } fee() }\n";
        assert_eq!(calls(within), [""; 0]);
        assert_eq!(
            calls("#[cfg(windows)]\nfn drop(n: u8) {}\nfn pay() { drop(1); }\n"),
            [""; 0]
        );
        // An enum hides no more.
        let made = "#[cfg(windows)]\nenum Fee { Of(u8) }\nfn pay() { Fee::Of(1); }\n";
        assert_eq!(calls(made), ["Fee"]);
        assert_eq!(calls(&format!("use a::*;\n{made}")), [""; 0]);
        // What the scopes give for a name in a macro's input is a candidate, and no proof.
        let printed = format!("use a::*;\n{fee}fn pay() {{ dbg!(fee()); }}\n");
        assert_eq!(calls(&printed), ["fee"]);
    }

    #[test]
    fn a_name_in_a_guard_is_a_use_and_one_the_pattern_binds_hides_the_item() {
        const FEES: &str = "const FEE: u8 = 1;\nfn is_fee(n: u8) -> bool { n == 1 }\n";
        for body in [
            "match o { Some(c) if is_fee(c) => true, _ => is_fee(FEE) }",
            "match o { Some(c) if c == FEE && is_fee(c) => true, _ => is_fee(2) }",
            "match o { Some(c) if let Some(d) = c.next(FEE) && is_fee(d) => true, _ => is_fee(2) }",
            "if let Some(c) = o && is_fee(c) && c != FEE { return true; } is_fee(2)",
            "while let Some(c) = o && is_fee(c) { run(FEE); } is_fee(2)",
        ] {
            let text = format!("{FEES}fn pay(o: Option<u8>) -> bool {{ {body} }}\n");
            assert_eq!(reads(&text), ["pay -> FEE"], "{body}");
            assert_eq!(calls(&text), ["is_fee", "is_fee"], "{body}");
        }
        let text = format!(
            "{FEES}fn pay(o: Option<u8>) -> bool {{ matches!(o, Some(c) if is_fee(c) && c == FEE) || is_fee(FEE) }}\n"
        );
        assert_eq!(reads(&text), ["pay -> FEE"]);
        assert_eq!(calls(&text), ["is_fee", "is_fee"]);
        for body in [
            "match o { Some(is_fee) if is_fee(1) => is_fee(2), _ => true }",
            "match o { (is_fee, n) if n == 1 && is_fee(n) => true, _ => true }",
            "match o { Some(f) if let Some(is_fee) = f && is_fee(1) => true, _ => true }",
            "match o { Some(n) if n.any(|is_fee| is_fee(1)) => true, _ => true }",
        ] {
            let text = format!("{FEES}fn pay(o: Till) -> bool {{ {body} }}\n");
            assert_eq!(calls(&text), [""; 0], "{body}");
        }
    }

    #[test]
    fn a_read_in_a_macro_input_is_a_candidate_by_its_shape() {
        assert_eq!(
            in_function("println!(\"{}\", RATE); 0"),
            ["pay -> RATE (macro)"]
        );
        assert_eq!(
            in_function("let fs = vec![double, double]; assert_eq!(LIMIT, 9); 0"),
            ["pay -> double (macro)", "pay -> LIMIT (macro)"]
        );
        // Written as code too, the read is proven and stored once.
        assert_eq!(in_function("let n = dbg!(RATE); n + RATE"), ["pay -> RATE"]);
        // A macro written as a statement may declare an item of the name: the block proves none.
        assert_eq!(in_function("make!(1); RATE"), [""; 0]);
        assert_eq!(in_function("dbg!(1); RATE"), ["pay -> RATE"]);
        // A member, a path's segment, a macro's name, a declared or bound name, a named argument,
        // a field's name, a tuple struct and a name in an attribute are no reads there.
        assert_eq!(
            in_function("dbg!(xs.RATE, far::RATE, RATE::far, double!(1)); 0"),
            [""; 0]
        );
        assert_eq!(
            in_function("make!(const RATE: u32 = 1; let LIMIT = 2; fn double() {}); 0"),
            [""; 0]
        );
        assert_eq!(
            in_function("println!(\"{RATE}\", RATE = 1); make!(Till { LIMIT: 1 }); 0"),
            [""; 0]
        );
        assert_eq!(in_function("dbg!(Coin); make!(#[RATE] x); 0"), [""; 0]);
        // A name the input binds, as a closure's parameter or after `let`, is read nowhere in it;
        // a `|` after an operand is an operator.
        assert_eq!(
            in_function("each!(|double| double + 1); each!(|n, RATE| RATE); 0"),
            [""; 0]
        );
        assert_eq!(in_function("make!(let LIMIT = 2; LIMIT); 0"), [""; 0]);
        assert_eq!(
            in_function("dbg!(xs[0] | RATE | LIMIT)"),
            ["pay -> RATE (macro)", "pay -> LIMIT (macro)"]
        );
        // A local variable around the macro hides the item, as for a read written as code.
        assert_eq!(
            reads("const RATE: u32 = 3;\nfn pay(RATE: u32) { dbg!(RATE); }\n"),
            [""; 0]
        );
    }
}
